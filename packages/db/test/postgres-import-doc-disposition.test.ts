import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M2_CANDIDATE_COUNT_SQL } from "../../../tools/legacy-import/src/m2-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PartitionedR2DocumentStore, PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { CandidateDocuments } from "../../../packages/private-documents/src/candidate-lifecycle.js";
import { InMemoryAuthzStore } from "../../../packages/contracts/src/index.js";
import { createIdempotencyKey } from "../../../packages/idempotency-contract/src/index.js";
import { parseDispositionInput } from "../../../tools/legacy-import/src/m4-dispose.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 document dispositions today: what an operator can do about the three doc-delta findings that #1204 leaves open
// (docs/parity/cutover/doc-delta-evidence.md, findings 2 to 4), through the operator CLI (`m4 doccheck`, `doccopy`,
// `docpromote`, `dispose`). It pins what the CLI and the M-2 document store actually do, not what they should do:
//   - DOC_DISP_GONE (finding 2: archived and removed people keep promoted documents live). Every docpromote reports
//     them gone and ends incomplete, on every run. `m4 dispose` has no route for them: it refuses a docpromote
//     invocation as the write it covers (`dispositionWrite`), and its input parser takes no docpromote finding. The
//     one way back to an ok docpromote is legacy itself: once the person is unarchived and the removed row is back
//     with the same file, the next generation's docpromote ends ok and promotes nothing twice. Back with another file,
//     it is reported changed instead.
//   - DOC_DISP_COPIES (finding 3: a doccopy under a new doccheck adds a checkpoint row; since the importer's fix, an
//     accepted copy of an earlier generation is refused `generationMismatch`). Each new doccheck of the same
//     generation adds exactly one checkpoint row whose entries are all `unchanged`; a replay of a doccheck's own copy
//     adds none; no object is written. docpromote still takes an older copy of the same generation, and also a copy of
//     an earlier generation: run against the generation 1 copy after legacy replaced a file in generation 2, it ends ok
//     and promotes the generation 1 bytes to a person linked since.
//   - DOC_DISP_MIDWALK (the importer's fix, continued): a refresh that records a new generation after docpromote's first
//     promotion stops the walk before the next pair (`m4.generationChanged`); the old copy is then refused.
//   - DOC_DISP_HELD (finding 4: a person-held slot is never compared). Legacy replacing or clearing the document
//     under a slot the person filled first is never reported and never promoted, whatever the person uploads later.
//     A person who replaces a promoted document with their own upload is still reported `changed` when legacy later
//     replaces it, and their own upload stays.
// No file carries a person, an object name or a byte, and no receipt carries a legacy id. Synthetic data only: the legacy
// mirror, the legacy bucket, the staging bucket and the live document bucket are in memory; the staging table, the copy
// checkpoints, the promotion record and the person document store are real PostgreSQL. Each journey has a database of
// its own (helpers/isolated-import-database): created, migrated, proven fresh, used by every CLI connection and the
// document store, and dropped afterwards. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (DOC_DISPOSITION_RUN, `r` and ten hex digits), and every database
 * of that child is named under it and recorded in the run's ledger (below), so the harness can drop what a child killed by
 * its timeout left behind without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.DOC_DISPOSITION_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("DOC_DISPOSITION_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `ddsp_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (DOC_DISPOSITION_LEDGER, only with a run name): before each CREATE the
 * suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the
 * databases this run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.DOC_DISPOSITION_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("DOC_DISPOSITION_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * DOC_DISPOSITION_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between
 * a CREATE's commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.DOC_DISPOSITION_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
function ownDatabase(t: TestContext, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER || !RUN_PREFIX) return isolatedImportDatabase(URL, label, (drop) => t.after(drop), RUN_PREFIX);
  const name = `${RUN_PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, (drop) => t.after(drop), RUN_PREFIX, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${RUN_PREFIX}admin`);
}
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;
const NOW = "2026-12-24T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
/** The legacy id block: each database is fresh, so a fixed block is free. */
const C = 960_000_000_000, R = "ddisp001";
const id = (n: number) => String(C + n);
const principalOf = (n: number) => `dds-${R}-${n}-principal`;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const crc32 = (bytes: Buffer) => {
  let c = 0xffffffff;
  for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0); }
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
};
const png = (color: number) => {
  const h = Buffer.alloc(13); h.writeUInt32BE(1, 0); h.writeUInt32BE(1, 4); h[8] = 8; h[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", h), chunk("IDAT", deflateSync(Buffer.from([0, color, 0, 0]))), chunk("IEND", Buffer.alloc(0))]);
};
const pdf = (n: number) => {
  let s = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, obj] of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${100 + n} 100] >>`].entries()) {
    offsets.push(s.length); s += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const x = s.length;
  s += `xref\n0 4\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(s);
};

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}

/** A bucket in memory: create-only puts, never a delete. */
function memoryBucket() {
  const objects = new Map<string, Buffer>();
  const log = { reads: [] as string[], puts: [] as string[] };
  const staging: StagingObjects = {
    async read(key, max) { log.reads.push(key); const o = objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
    async put(key, bytes) { log.puts.push(key); if (objects.has(key)) return "exists"; objects.set(key, Buffer.from(bytes)); return "written"; },
    async list(prefix, page) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (page.after === undefined || k > page.after)).sort();
      return keys.length > page.limit ? { keys: keys.slice(0, page.limit), next: keys[page.limit - 1]! } : { keys };
    },
  };
  const live = {
    read: async (k: string, n: number) => { log.reads.push(k); const b = objects.get(k); if (!b || b.length > n) throw new Error("unavailable"); return Buffer.from(b); },
    writeImmutable: async (k: string, b: Buffer) => { log.puts.push(k); const old = objects.get(k); if (old) { if (!old.equals(b)) throw new Error("unavailable"); return; } objects.set(k, Buffer.from(b)); },
  };
  /** The objects as key and digest, for an exact comparison. */
  const contents = () => [...objects].map(([k, b]) => `${k}=${sha256(b)}`).sort();
  return { objects, log, staging, live, contents };
}

type Kind = "personal-photo" | "resume" | "civil-id-front" | "civil-id-back";
/** Each kind's legacy column and bucket folder (m2-documents). */
const COLUMN: Record<Kind, { column: string; folder: string; ext: string }> = {
  "personal-photo": { column: "candidate_personal_photo", folder: "candidate-profile-photos/", ext: "png" },
  resume: { column: "candidate_resume", folder: "candidate-resume/", ext: "pdf" },
  "civil-id-front": { column: "candidate_civil_photo_front", folder: "photos/", ext: "png" },
  "civil-id-back": { column: "candidate_civil_photo_back", folder: "photos/", ext: "png" },
};
/** Object names that look personal: none may leave memory. */
const objectName = (what: string) => `Named-Person-${R}-${what}`;
/** What no file may carry: names, values, object names and bucket keys. */
const SECRETS = ["Disposition Person", "@example.invalid", "+9655", `dds-${R}`, "2000-01-15", `National ${R}`, objectName(""), "candidate-profile-photos/", "candidate-resume/", "photos/"];

/**
 * Legacy as the mirror shows it: candidate rows with document columns, and the legacy bucket. `put` gives a candidate's
 * column an object (an existing name, or a new one with its bytes); `clear` empties the column; `archive` marks the row
 * deleted; `remove` drops the row from the mirror.
 */
function legacyWorld() {
  const objects = new Map<string, Buffer>();
  const candidate: Row[] = [];
  const row = (n: number) => candidate.find((r) => r.candidate_id === C + n)!;
  const add = (n: number) => {
    candidate.push({
      candidate_id: C + n, deleted: 0, candidate_name: "Disposition Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
      country_id: C, university_id: C, candidate_area_uuid: `${R}-a1`,
      candidate_phone: `+9655${String(C + n).slice(-7)}`, profile_url: `dds-${R}-${n}`, candidate_civil_id: `2${String(C + n).slice(-11)}`, candidate_civil_need_verification: 0,
      candidate_email: `dds-${R}-${n}@example.invalid`, candidate_email_verification: 1,
      candidate_personal_photo: null, candidate_resume: null, candidate_civil_photo_front: null, candidate_civil_photo_back: null,
    });
  };
  /** Points n's column for `kind` at the object `name` (with `bytes`, written to the legacy bucket, when given). */
  const put = (n: number, kind: Kind, name: string, bytes?: Buffer) => {
    const { column, folder, ext } = COLUMN[kind];
    if (bytes) objects.set(`${folder}${objectName(name)}.${ext}`, bytes);
    row(n)[column] = `${objectName(name)}.${ext}`;
  };
  const clear = (n: number, kind: Kind) => { row(n)[COLUMN[kind].column] = null; };
  const archive = (n: number) => { row(n).deleted = 1; };
  const remove = (n: number) => { candidate.splice(candidate.indexOf(row(n)), 1); };
  const sources = () => ({
    candidate,
    country: [{ country_id: C, country_name_en: `Country ${R}`, country_nationality_name_en: `National ${R}` }],
    university: [{ university_id: C, university_name_en: `University ${R}`, deleted: 0 }],
    area: [{ area_uuid: `${R}-a1`, area_name_en: `Area ${R}` }],
  }) as Record<string, Row[]>;
  return { objects, add, put, clear, archive, remove, sources };
}
type Legacy = ReturnType<typeof legacyWorld>;

/** The CLI on one database over one legacy world, with its staging and live buckets and a mirror generation to refresh. */
function cliOn(t: TestContext, db: Db, world: Legacy) {
  const dir = mkdtempSync(path.join(tmpdir(), "doc-disposition-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  let generation = randomUUID();
  const writeRefresh = () => writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-24T01:00:00.000Z", finishedAt: "2026-12-24T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: world.sources().candidate!.length } }));
  writeRefresh();
  const staging = memoryBucket(), live = memoryBucket();
  const legacyReads: string[] = [];
  const legacyBucket: LegacyObjectReader = {
    read: async (key, max) => { legacyReads.push(key); const o = world.objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
  };
  let target: string | undefined;
  /** Called after each promotion the CLI makes, for a journey that changes the world mid-walk. */
  let afterPromote: (() => void) | undefined;
  const run = async (mode: string, extra: Record<string, string> = {}) => {
    target ??= (await db.pool.query<{ target_id: string }>("SELECT target_id::text FROM legacy_import_target")).rows[0]!.target_id;
    const invocation = randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: target,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
        M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
        M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org,
        ...extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      // The legacy reader answers only the CLI's own statements, from the synthetic rows.
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        if (q === M2_CANDIDATE_COUNT_SQL) return [{ n: world.sources().candidate!.length }];
        return world.sources()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
      } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), "unused-operator", { digest: Buffer.alloc(32, 1), civilId: Buffer.alloc(32, 2) }),
      bucket: () => legacyBucket,
      staging: () => staging.staging,
      promoter: (e) => {
        const partitions = new PostgresDocumentPartitions(db.own(e.M4_DATABASE_URL));
        const promotion = new LegacyDocumentPromotion({ partitions, objects: live.live, orgId: LIVE.org, now: () => Date.parse(NOW) });
        return { promote: async (p, s, b, binding) => { const out = await promotion.promote(p, s, b, binding); afterPromote?.(); return out; }, close: async () => { await partitions.close(); } };
      },
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const file = (what: string) => path.join(dir, "out", `${invocation}.${mode}.${what}.json`);
    return { exit, invocation, receipt: JSON.parse(readFileSync(file("receipt"), "utf8")) as M4Receipt,
      report: () => (existsSync(file("report")) ? JSON.parse(readFileSync(file("report"), "utf8")) : undefined) as Record<string, any> | undefined };
  };
  /** doccheck, doccopy of that check, docpromote of that copy: the operator's documented order. */
  const cycle = async () => {
    const check = await run("doccheck");
    const copy = await run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
    const promote = await run("docpromote", { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set! });
    return { check, copy, promote, p: promote.receipt.docPromotion! };
  };
  /** A later legacy refresh: a new mirror generation, recorded in the refresh report and answered by the mirror. */
  const refresh = () => { generation = randomUUID(); writeRefresh(); return generation; };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, cycle, refresh, files, staging, live, legacyReads, get generation() { return generation; }, set afterPromote(f: (() => void) | undefined) { afterPromote = f; } };
}
type Cli = ReturnType<typeof cliOn>;

/** A fresh database of its own with the staging marker and both document destinations, and the CLI over `world`. */
async function fresh(t: TestContext, label: string, world: Legacy): Promise<{ db: Db; cli: Cli }> {
  const db = await ownDatabase(t, label);
  await db.pool.query(`INSERT INTO legacy_import_target (environment, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5)`, [STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  return { db, cli: cliOn(t, db, world) };
}
const link = async (db: Db, n: number) => {
  await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [principalOf(n)]);
  await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(n), id(n), "a".repeat(64)]);
};
/**
 * A person's own document service over the same per-owner store and live bucket the promotion uses: what the person sees
 * when they open their documents on the new site, and how they upload one of their own.
 */
async function ownDocuments(db: Db, cli: Cli, n: number) {
  const partitions = new PostgresDocumentPartitions(db.own(db.url));
  const credential = randomUUID(), principal = principalOf(n);
  const authz = new InMemoryAuthzStore({ organizations: [{ id: LIVE.org, name: "Synthetic" }], principals: [{ id: principal, pbuuids: [] }] });
  const service = new CandidateDocuments({ store: new PartitionedR2DocumentStore(partitions, cli.live.live), authz, orgId: LIVE.org,
    origin: "https://documents.example.test", signingKey: Buffer.alloc(32, 7), authenticate: async (c: unknown) => c === credential ? { kind: "principal", principalId: principal } : null });
  return {
    async upload(bytes: Buffer) {
      // A new version over the current photo names that version, as the site does.
      const current = (await service.list(credential)).find((d) => d.type === "personal-photo");
      const a = (await service.authorizeUpload(credential, createIdempotencyKey(), { type: "personal-photo", mime: "image/png", size: bytes.length, expectedVersion: current?.version ?? null })).body as { uploadId: string; objectKey: string; credential: string };
      await service.put(credential, createIdempotencyKey(), a.uploadId, a.objectKey, a.credential, bytes);
      await service.finalize(credential, createIdempotencyKey(), { uploadId: a.uploadId });
    },
    /** The person's current documents as kind and the digest of the bytes they would download. */
    async list() {
      const out: string[] = [];
      for (const d of await service.list(credential)) {
        const { url } = await service.issueDelivery(credential, d.id);
        out.push(`${d.type}=${sha256((await service.deliver(credential, url)).bytes)}`);
      }
      return out.sort();
    },
    close: () => partitions.close(),
  };
}
/** Opens the person's own documents, runs `work` and closes them (before the database is dropped). */
async function asPerson<T>(db: Db, cli: Cli, n: number, work: (own: Awaited<ReturnType<typeof ownDocuments>>) => Promise<T>): Promise<T> {
  const own = await ownDocuments(db, cli, n);
  try { return await work(own); } finally { await own.close(); }
}
/** The whole promotion record, as (principal, kind, legacy id, outcome, digest): the database is this journey's own. */
const promotions = async (pool: pg.Pool) => (await pool.query<{ r: string }>(
  "SELECT principal_id || '|' || kind || '|' || legacy_candidate_id || '|' || outcome || '|' || sha256 AS r FROM legacy_document_promotions ORDER BY 1")).rows.map((x) => x.r);
const record = (n: number, kind: Kind, outcome: string, bytes: Buffer, legacyN = n) => `${principalOf(n)}|${kind}|${id(legacyN)}|${outcome}|${sha256(bytes)}`;
const slots = async (pool: pg.Pool) => (await pool.query<{ r: string }>(
  "SELECT person_id || '|' || type || '|' || state AS r FROM candidate_document_slots ORDER BY 1")).rows.map((x) => x.r);
const stagedRows = async (pool: pg.Pool, generation: string) => (await pool.query<{ r: string }>(
  "SELECT legacy_candidate_id || '|' || kind || '|' || sha256 AS r FROM legacy_candidate_documents WHERE generation = $1 ORDER BY 1", [generation])).rows.map((x) => x.r);
/** The live objects as digests only (the keys are per-owner and random). */
const liveDigests = (cli: Cli) => [...cli.live.objects.values()].map(sha256).sort();
const ref = (n: number, kind: Kind) => ({ legacyId: id(n), kind });
/** No file carries a person, value, object name or bucket key; no receipt carries a legacy id or a person. */
function noLeaks(cli: Cli, people: readonly number[]) {
  const files = cli.files();
  assert.ok(files.length > 0, "the runs wrote their receipts and reports");
  for (const f of files) {
    for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no person, value, object name or bucket key`);
    if (f.name.endsWith(".receipt.json")) for (const n of people) assert.ok(!f.text.includes(id(n)) && !f.text.includes(principalOf(n)), `${f.name} carries no legacy id or person`);
  }
}


const B = {
  photo1: png(30), photo2: png(40), photo2b: png(41), cv2: pdf(2), photo3: png(50), photo3b: png(51), own3: png(90), own3b: png(91),
  photo8: png(80), photo8b: png(81), own8: png(92), photo9: png(100), photo9b: png(101), photo0: png(10),
};
const DISPOSITION_DIR = mkdtempSync(path.join(tmpdir(), "doc-disposition-input-"));
process.on("exit", () => rmSync(DISPOSITION_DIR, { recursive: true, force: true }));

test("DOC_DISP_GONE: archived and removed people stay reported gone on every run, m4 dispose has no route for them, and only legacy restoring them ends the gone report", async (t) => {
  const world = legacyWorld();
  for (const n of [1, 2, 8]) world.add(n);
  world.put(1, "personal-photo", "photo-1", B.photo1);
  world.put(2, "personal-photo", "photo-2", B.photo2);
  world.put(2, "resume", "cv-2", B.cv2);
  world.put(8, "personal-photo", "photo-8", B.photo8);
  const { db, cli } = await fresh(t, "ddgone", world);
  for (const n of [1, 2, 8]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 4], "generation 1 promotes all four documents");
  const records = await promotions(db.pool);

  // Generation 2: 1 is archived and 2's row is gone. Two runs in a row report the same three documents.
  world.archive(1);
  const row2 = world.sources().candidate!.find((r) => r.candidate_id === C + 2)!;
  world.remove(2);
  cli.refresh();
  const second = await cli.cycle(), again = await cli.cycle();
  for (const [label, run] of [["generation 2", second], ["a rerun of generation 2", again]] as const) {
    assert.deepEqual(run.p.sincePromoted, { changed: 0, gone: 3, moved: 0, unlinked: 0 }, `${label}: the three documents are counted gone`);
    assert.deepEqual([run.promote.exit, run.promote.receipt.status], [3, "incomplete"], `${label}: docpromote ends incomplete`);
  }
  assert.deepEqual(again.promote.report()!.sincePromoted, { changed: [], gone: [ref(1, "personal-photo"), ref(2, "personal-photo"), ref(2, "resume")], moved: [], unlinked: [], movedTo: [] });

  // m4 dispose: a docpromote is not a write it can cover, and its input takes no docpromote finding.
  const before = await exact(db.pool);
  const input = path.join(DISPOSITION_DIR, `${randomUUID()}.json`);
  writeFileSync(input, JSON.stringify({ entries: [{ mode: "write", bucket: "stale", step: "candidate_contact", legacyId: id(1), kind: null, decision: "retain_history", reason: "archived_in_legacy" }] }));
  const dispose = await cli.run("dispose", { M4_DISPOSE_WRITE: again.promote.invocation, M4_EXPECTED_PLAN: "e".repeat(64), M4_DISPOSE_INPUT: input, M4_DISPOSE_OPERATOR: "operator-one" });
  assert.deepEqual([dispose.exit, dispose.receipt.status, dispose.receipt.code], [2, "refused", "dispositionWrite"], "m4 dispose refuses a docpromote invocation as the write it covers");
  for (const entry of [
    { mode: "docpromote", bucket: "gone", step: "personal-photo", legacyId: id(1), kind: "personal-photo", decision: "retain_history", reason: "archived_in_legacy" },
    // Fails only the mode guard: a write's bucket, step, id, kind, decision and reason, under a document mode.
    { mode: "docpromote", bucket: "stale", step: "candidate_contact", legacyId: id(2), kind: null, decision: "exclude", reason: "deleted_in_legacy" },
    { mode: "write", bucket: "gone", step: "candidate_contact", legacyId: id(2), kind: null, decision: "exclude", reason: "deleted_in_legacy" },
    { mode: "write", bucket: "stale", step: "candidate_contact", legacyId: id(2), kind: "resume", decision: "exclude", reason: "deleted_in_legacy" },
  ]) assert.equal(parseDispositionInput({ entries: [entry] }), null, `the disposition input takes no document finding (${entry.mode}/${entry.bucket}/${entry.kind})`);
  assert.deepEqual(await exact(db.pool), before, "the refused dispose changes no row");

  // Generation 3: legacy restores 1, and 2's row comes back with the same files. docpromote ends ok and promotes nothing twice.
  world.sources().candidate!.find((r) => r.candidate_id === C + 1)!.deleted = 0;
  world.sources().candidate!.push(row2);
  cli.refresh();
  const restored = await cli.cycle();
  assert.deepEqual([restored.p.sincePromoted, restored.promote.exit, restored.promote.receipt.status, restored.p.handled], [{ changed: 0, gone: 0, moved: 0, unlinked: 0 }, 0, "ok", 0],
    "once legacy has them again, nothing is reported, nothing is promoted and docpromote ends ok");
  assert.deepEqual(await promotions(db.pool), records, "the promotion records are the generation 1 ones");

  // Generation 4: 2's photo comes back with other bytes: reported changed, and the promoted copy stays.
  world.objects.set(`candidate-profile-photos/${objectName("photo-2")}.png`, B.photo2b);
  cli.refresh();
  const replaced = await cli.cycle();
  assert.deepEqual([replaced.p.sincePromoted, replaced.promote.exit], [{ changed: 1, gone: 0, moved: 0, unlinked: 0 }, 3], "a person restored with another file is reported changed");
  assert.deepEqual(await asPerson(db, cli, 2, (own) => own.list()), [`personal-photo=${sha256(B.photo2)}`, `resume=${sha256(B.cv2)}`], "and still downloads the generation 1 photo");
  noLeaks(cli, [1, 2, 8]);
});

test("DOC_DISP_COPIES: each new doccheck of a generation adds one all-unchanged checkpoint row, a replay adds none, docpromote still takes an older copy of the current generation, and refuses a copy of an earlier one", async (t) => {
  const world = legacyWorld();
  for (const n of [0, 9]) world.add(n);
  world.put(0, "personal-photo", "photo-0", B.photo0);
  world.put(9, "personal-photo", "photo-9", B.photo9);
  const { db, cli } = await fresh(t, "ddcopies", world);
  await link(db, 0);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 0's photo; 9 is not linked yet");
  const checkpoints = async () => (await db.pool.query<{ doccheck: string; generation: string; rules: string[] }>(
    `SELECT c.accepted_doccheck::text AS doccheck, c.generation::text AS generation, array_agg(e->>'rule' ORDER BY (e->>'index')::int) AS rules
       FROM legacy_document_copy_checkpoints c, jsonb_array_elements(c.checkpoint->'entries') e GROUP BY 1, 2`)).rows;
  // Generation 2: 9's photo is replaced in legacy. Three more doccheck and doccopy pairs, and a replay of the last copy.
  world.objects.set(`candidate-profile-photos/${objectName("photo-9")}.png`, B.photo9b);
  const g2 = cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.promote.exit, second.p.sincePromoted], [0, { changed: 0, gone: 0, moved: 0, unlinked: 0 }], "generation 2 has nothing promoted that changed");
  const puts = { staging: cli.staging.log.puts.length, live: cli.live.log.puts.length };
  const checks: string[] = [second.check.invocation];
  for (let i = 0; i < 3; i++) {
    const check = await cli.run("doccheck");
    const copy = await cli.run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
    assert.deepEqual([check.exit, copy.exit, copy.receipt.copy!.complete], [0, 0, true], `doccheck and doccopy ${i + 2} of generation 2 complete`);
    checks.push(check.invocation);
  }
  const replay = await cli.run("doccopy", { M4_ACCEPTED_DOCCHECK: checks[3]! });
  assert.deepEqual([replay.exit, replay.receipt.copy!.checkpoint], [0, { credit: "resumed", from: 2, next: 2 }], "a replay of the last copy resumes from its own checkpoint");
  const ofG2 = (await checkpoints()).filter((c) => c.generation === g2);
  assert.deepEqual(ofG2.map((c) => c.doccheck).sort(), [...checks].sort(), "generation 2 has exactly one checkpoint row per doccheck: the replay added none");
  assert.deepEqual(ofG2.filter((c) => c.doccheck !== checks[0]).map((c) => c.rules), [["unchanged", "unchanged"], ["unchanged", "unchanged"], ["unchanged", "unchanged"]],
    "every later row's entries are unchanged: nothing is staged again");
  assert.deepEqual([cli.staging.log.puts.length, cli.live.log.puts.length], [puts.staging, puts.live], "and no object is written");

  // An older copy of generation 2 is still taken.
  const older = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: second.copy.invocation, M4_EXPECTED_STAGED: second.check.receipt.documents!.set! });
  assert.deepEqual([older.exit, older.receipt.status, older.receipt.docPromotion!.handled], [0, "ok", 0], "docpromote takes the first copy of generation 2, a no-op");
  // 9 links now. docpromote with generation 1's copy is refused before any staged read: legacy has replaced that photo.
  await link(db, 9);
  const rowsBefore = await promotions(db.pool);
  const stale = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: first.copy.invocation, M4_EXPECTED_STAGED: first.check.receipt.documents!.set! });
  assert.deepEqual([stale.exit, stale.receipt.status, stale.receipt.code], [2, "refused", "generationMismatch"],
    "docpromote refuses generation 1's copy once the refresh recorded generation 2");
  assert.deepEqual(await promotions(db.pool), rowsBefore, "nothing is promoted");
  assert.deepEqual(await asPerson(db, cli, 9, (own) => own.list()), [], "9 has no document from the replaced generation");
  // Under another refresh lock than the one the last ok refresh took, the current copy is refused before any staged read.
  const otherLock = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: second.copy.invocation, M4_EXPECTED_STAGED: second.check.receipt.documents!.set!,
    LEGACY_REFRESH_LOCK: path.join(tmpdir(), "other-refresh.lock") });
  assert.deepEqual([otherLock.exit, otherLock.receipt.status, otherLock.receipt.code], [2, "refused", "lockMismatch"],
    "docpromote refuses a refresh lock other than the one the last ok refresh took");
  assert.deepEqual(await promotions(db.pool), rowsBefore, "nothing is promoted under another lock");
  // The current generation's copy promotes generation 2's photo to 9.
  const current = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: second.copy.invocation, M4_EXPECTED_STAGED: second.check.receipt.documents!.set! });
  assert.deepEqual([current.exit, current.receipt.docPromotion!.rules.promoted, current.receipt.docPromotion!.sincePromoted], [0, 1, { changed: 0, gone: 0, moved: 0, unlinked: 0 }],
    "the generation 2 copy promotes 9's current photo");
  assert.deepEqual(await asPerson(db, cli, 9, (own) => own.list()), [`personal-photo=${sha256(B.photo9b)}`], "and 9 downloads the current photo");
  noLeaks(cli, [0, 9]);
});

test("DOC_DISP_MIDWALK: a new generation recorded after the first promotion stops docpromote before the next pair, and the old copy is then refused", async (t) => {
  const world = legacyWorld();
  for (const n of [0, 9]) world.add(n);
  world.put(0, "personal-photo", "photo-0", B.photo0);
  world.put(9, "personal-photo", "photo-9", B.photo9);
  const { db, cli } = await fresh(t, "ddmidwalk", world);
  for (const n of [0, 9]) await link(db, n);
  const check = await cli.run("doccheck");
  const copy = await cli.run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
  assert.deepEqual([check.exit, copy.exit], [0, 0], "generation 1 is checked and copied");
  // Legacy replaces 9's photo and a refresh records generation 2 right after docpromote's first promotion.
  let refreshed = false;
  cli.afterPromote = () => { if (!refreshed) { refreshed = true; world.objects.set(`candidate-profile-photos/${objectName("photo-9")}.png`, B.photo9b); cli.refresh(); } };
  const walk = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set! });
  cli.afterPromote = undefined;
  assert.deepEqual([walk.exit, walk.receipt.status, walk.receipt.code, walk.receipt.docPromotion!.rules.promoted], [1, "failed", "m4.generationChanged", 1],
    "the walk stops at the next pair's boundary once generation 2 is recorded");
  assert.deepEqual(await promotions(db.pool), [record(0, "personal-photo", "promoted", B.photo0)], "only the pair before the change is promoted");
  assert.deepEqual(await asPerson(db, cli, 9, (own) => own.list()), [], "9 gets nothing from generation 1");
  const stale = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set! });
  assert.deepEqual([stale.exit, stale.receipt.code], [2, "generationMismatch"], "the generation 1 copy is refused from then on");
  noLeaks(cli, [0, 9]);
});

test("DOC_DISP_HELD: legacy changes under a slot the person filled first are never reported or promoted, whatever the person uploads later; a person's own upload over a promoted document is still reported changed and stays", async (t) => {
  const world = legacyWorld();
  for (const n of [3, 8]) world.add(n);
  world.put(3, "personal-photo", "photo-3", B.photo3);
  world.put(8, "personal-photo", "photo-8", B.photo8);
  const { db, cli } = await fresh(t, "ddheld", world);
  for (const n of [3, 8]) await link(db, n);
  await asPerson(db, cli, 3, (own) => own.upload(B.own3));
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted, first.p.rules.personHeld], [0, 1, 1], "generation 1 promotes 8's photo and holds 3's slot");
  // After the promotion, 3 uploads a newer photo and 8 replaces the promoted photo with their own.
  await asPerson(db, cli, 3, (own) => own.upload(B.own3b));
  await asPerson(db, cli, 8, (own) => own.upload(B.own8));

  // Generation 2: legacy replaces both people's photos.
  world.objects.set(`candidate-profile-photos/${objectName("photo-3")}.png`, B.photo3b);
  world.objects.set(`candidate-profile-photos/${objectName("photo-8")}.png`, B.photo8b);
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual(second.p.sincePromoted, { changed: 1, gone: 0, moved: 0, unlinked: 0 }, "only 8's promoted photo is counted changed; 3's held slot is not compared");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [ref(8, "personal-photo")], gone: [], moved: [], unlinked: [], movedTo: [] });
  assert.deepEqual([second.promote.exit, second.p.handled, second.p.rules.promoted], [3, 0, 0], "nothing is promoted and the run ends incomplete");
  // Generation 3: legacy clears 3's photo too.
  world.clear(3, "personal-photo");
  cli.refresh();
  const third = await cli.cycle();
  assert.deepEqual(third.p.sincePromoted, { changed: 1, gone: 0, moved: 0, unlinked: 0 }, "clearing 3's legacy photo is not reported either");
  assert.deepEqual(await promotions(db.pool), [record(3, "personal-photo", "personHeld", B.photo3), record(8, "personal-photo", "promoted", B.photo8)].sort(),
    "the records are generation 1's: 3 held, 8 promoted");
  assert.deepEqual([await asPerson(db, cli, 3, (own) => own.list()), await asPerson(db, cli, 8, (own) => own.list())],
    [[`personal-photo=${sha256(B.own3b)}`], [`personal-photo=${sha256(B.own8)}`]], "each person downloads their own latest upload");
  assert.ok(![B.photo3b, B.photo8b].some((b) => liveDigests(cli).includes(sha256(b))), "legacy's new bytes are in no live object");
  noLeaks(cli, [3, 8]);
});
