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
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 document deltas across two mirror generations, through the operator CLI (`m4 doccheck`, `doccopy`, `docpromote`).
// Each journey runs one complete cycle on a first generation (every linked person's documents promoted), then changes
// legacy the way a later refresh can, records a new mirror generation and runs the cycle again. It pins what the CLI and
// the M-2 document store actually do, not what they should do:
//   - DOC_DELTA_REPLACED: a promoted document's file is replaced in legacy (the same object name with other bytes, or a
//     new object name with other bytes) or renamed with the same bytes, and a person who kept their own upload over a
//     legacy document has that legacy file replaced too. The changed bytes are reported (`sincePromoted.changed`, counts
//     in the receipt, legacy id and kind in the private report), never promoted: the live copy, the slot and the
//     promotion record stay as they were. A rename with the same bytes and a person-held slot are not reported.
//   - DOC_DELTA_DELETED: a person is archived in legacy (`deleted = 1`) and another person's row is gone from legacy.
//     Every document they had promoted is reported gone; every one stays live, in the person's slot, as promoted.
//   - DOC_DELTA_OWNER: a document's file moves from one legacy candidate to another between generations. Moved into an
//     empty slot of a linked person, it is held (`promotedElsewhere`), never promoted to that person, because the same
//     file is already promoted to the earlier owner; the earlier owner's copy is reported as moved, with the legacy id
//     that now holds it (private report only). Moved over the other person's promoted document, it is reported as
//     changed for them and moved for the earlier owner, and promoted to no one. Claimed by both rows at once, it is held
//     from both (`document.sharedObject`) and the earlier owner's copy is reported gone.
//   - DOC_DELTA_TWIN: two legacy candidates name two objects holding identical bytes in one selection. Neither is promoted
//     (`promotedElsewhere`); once one no longer names it, it is promoted to the other.
//   - DOC_DELTA_RELINK: a legacy candidate whose document is promoted is relinked to another person. The same file under the
//     same legacy id is held for the new person (`promotedElsewhere`) and the earlier copy is reported moved.
//   - DOC_DELTA_RELINK_TWIN: the same relink while an unrelated candidate now selects the same bytes: the earlier copy is
//     reported moved to the relinked candidate alone, never to the other selection of that digest.
//   - DOC_DELTA_REFILL: a promoted file moves to another legacy candidate and its old slot is refilled with other bytes:
//     the earlier copy is reported changed and moved, naming the new owner.
//   - DOC_DELTA_SWAP: two candidates with promoted documents in both slots swap their links: nothing is pending, and both
//     earlier copies are reported moved.
//   - DOC_DELTA_INELIGIBLE: a promoted document's candidate is relinked to a principal the store cannot own: that pair is
//     settled `ineligible` (no read), not held open, and the earlier copy is reported moved.
//   - DOC_DELTA_HANDOFF: the promotion step itself, called as two runs past their CLI checks would (a run that lost the
//     writer lock and its successor), promotes one file to at most one person: the second waits on the digest's lock and
//     is answered `promotedElsewhere`.
//   - DOC_DELTA_RERUN: after all of the above in one database, doccheck, doccopy and docpromote run again on the same
//     generation with fresh invocation names: every row of every public table, the live bucket and the staging bucket are
//     unchanged, and the report names the same documents.
// No file carries a person, an object name or a byte, and no receipt carries a legacy id. Synthetic data only: the legacy
// mirror, the legacy bucket, the staging bucket and the live document bucket are in memory; the staging table, the copy
// checkpoint, the promotion record and the person document store are real PostgreSQL. Each journey has a database of its
// own (helpers/isolated-import-database): created, migrated, proven fresh, used by every CLI connection and the document
// store, and dropped afterwards. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (DOC_DELTA_RUN, `r` and ten hex digits), and every database
 * of that child is named under it and recorded in the run's ledger (below), so the harness can drop what a child killed by
 * its timeout left behind without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.DOC_DELTA_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("DOC_DELTA_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `ddlt_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (DOC_DELTA_LEDGER, only with a run name): before each CREATE the
 * suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the
 * databases this run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.DOC_DELTA_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("DOC_DELTA_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * DOC_DELTA_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.DOC_DELTA_RECORD_DELAY_MS ?? 0);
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
const C = 950_000_000_000, R = "ddelta01";
const id = (n: number) => String(C + n);
const principalOf = (n: number) => `ddl-${R}-${n}-principal`;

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
const SECRETS = ["Delta Person", "@example.invalid", "+9655", `ddl-${R}`, "2000-01-15", `National ${R}`, objectName(""), "candidate-profile-photos/", "candidate-resume/", "photos/"];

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
      candidate_id: C + n, deleted: 0, candidate_name: "Delta Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
      country_id: C, university_id: C, candidate_area_uuid: `${R}-a1`,
      candidate_phone: `+9655${String(C + n).slice(-7)}`, profile_url: `ddl-${R}-${n}`, candidate_civil_id: `2${String(C + n).slice(-11)}`, candidate_civil_need_verification: 0,
      candidate_email: `ddl-${R}-${n}@example.invalid`, candidate_email_verification: 1,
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
  const dir = mkdtempSync(path.join(tmpdir(), "doc-delta-"));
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
        return { promote: (p, s, b, binding) => promotion.promote(p, s, b, binding), close: async () => { await partitions.close(); } };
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
  return { run, cycle, refresh, files, staging, live, legacyReads, get generation() { return generation; } };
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
      const a = (await service.authorizeUpload(credential, createIdempotencyKey(), { type: "personal-photo", mime: "image/png", size: bytes.length, expectedVersion: null })).body as { uploadId: string; objectKey: string; credential: string };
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
  photo0: png(10), photo0b: png(11), cv0: pdf(0), cv0b: pdf(50), front0: png(20),
  photo1: png(30), photo2: png(40), cv2: pdf(2), photo3: png(50), photo3b: png(51), own3: png(90), photo8: png(80),
  front4: png(60), photo5: png(70), cv6: pdf(6), cv7: pdf(7), back9: png(100), photo10: png(110),
};

test("DOC_DELTA_REPLACED: a promoted document whose file legacy replaces is reported changed, counts only, and never promoted; a rename with the same bytes and a person-held slot are not reported", async (t) => {
  const world = legacyWorld();
  for (const n of [0, 3, 8]) world.add(n);
  world.put(0, "personal-photo", "photo-0", B.photo0);
  world.put(0, "resume", "cv-0", B.cv0);
  world.put(0, "civil-id-front", "front-0", B.front0);
  world.put(3, "personal-photo", "photo-3", B.photo3);
  world.put(8, "personal-photo", "photo-8", B.photo8);
  const { db, cli } = await fresh(t, "ddreplaced", world);
  for (const n of [0, 3, 8]) await link(db, n);
  // 3 uploaded a photo of their own on the new site before the first promotion: that slot is theirs.
  await asPerson(db, cli, 3, (own) => own.upload(B.own3));
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted, first.p.rules.personHeld, first.p.sincePromoted], [0, 4, 1, { changed: 0, gone: 0, moved: 0, unlinked: 0 }], "generation 1 promotes 0's three and 8's photo; 3's slot is held");
  const recordsBefore = await promotions(db.pool), slotsBefore = await slots(db.pool), liveBefore = cli.live.contents();

  // Generation 2: 0's photo object now holds other bytes under the same name; 0's resume column names a new object with
  // other bytes; 0's civil front column names a new object with the same bytes; 3's legacy photo now holds other bytes.
  world.objects.set(`candidate-profile-photos/${objectName("photo-0")}.png`, B.photo0b);
  world.put(0, "resume", "cv-0-new", B.cv0b);
  world.put(0, "civil-id-front", "front-0-renamed", B.front0);
  world.objects.set(`candidate-profile-photos/${objectName("photo-3")}.png`, B.photo3b);
  const g2 = cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.check.exit, second.check.receipt.mirror?.generation, second.check.receipt.documents!.checked], [0, g2, 5], "generation 2 admits all five documents again");
  assert.deepEqual(await stagedRows(db.pool, g2), [
    `${id(0)}|civil-id-front|${sha256(B.front0)}`, `${id(0)}|personal-photo|${sha256(B.photo0b)}`, `${id(0)}|resume|${sha256(B.cv0b)}`,
    `${id(3)}|personal-photo|${sha256(B.photo3b)}`, `${id(8)}|personal-photo|${sha256(B.photo8)}`,
  ].sort(), "generation 2 stages legacy's new bytes in rows of its own");
  assert.deepEqual([second.copy.exit, second.copy.receipt.copy!.complete], [0, true], "the generation 2 copy completes");
  assert.deepEqual(second.p.sincePromoted, { changed: 2, gone: 0, moved: 0, unlinked: 0 }, "the receipt counts the two replaced files");
  assert.deepEqual([second.promote.exit, second.promote.receipt.status, second.p.complete, second.p.handled, second.p.rules.promoted],
    [3, "incomplete", true, 0, 0], "nothing is pending, nothing is promoted, and the run ends incomplete");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [ref(0, "personal-photo"), ref(0, "resume")], gone: [], moved: [], unlinked: [], movedTo: [] },
    "the private report names the replaced photo and resume; the renamed front with the same bytes and 3's held slot are not reported");
  assert.deepEqual(await promotions(db.pool), recordsBefore, "every promotion record is unchanged");
  assert.deepEqual(recordsBefore, [record(0, "civil-id-front", "promoted", B.front0), record(0, "personal-photo", "promoted", B.photo0), record(0, "resume", "promoted", B.cv0),
    record(3, "personal-photo", "personHeld", B.photo3), record(8, "personal-photo", "promoted", B.photo8)].sort(), "generation 1 recorded four promotions and 3's held slot");
  assert.deepEqual(await slots(db.pool), slotsBefore, "every slot is unchanged");
  assert.deepEqual(cli.live.contents(), liveBefore, "the live bucket is unchanged: no replaced file reaches it");
  assert.ok(![B.photo0b, B.cv0b, B.photo3b].some((b) => liveDigests(cli).includes(sha256(b))), "legacy's new bytes are in no live object");
  noLeaks(cli, [0, 3, 8]);
});

test("DOC_DELTA_DELETED: a person archived or removed in legacy after promotion has every promoted document reported gone, and every one stays live in their slot", async (t) => {
  const world = legacyWorld();
  for (const n of [1, 2, 8]) world.add(n);
  world.put(1, "personal-photo", "photo-1", B.photo1);
  world.put(2, "personal-photo", "photo-2", B.photo2);
  world.put(2, "resume", "cv-2", B.cv2);
  world.put(8, "personal-photo", "photo-8", B.photo8);
  const { db, cli } = await fresh(t, "dddeleted", world);
  for (const n of [1, 2, 8]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 4], "generation 1 promotes all four documents");
  const recordsBefore = await promotions(db.pool), slotsBefore = await slots(db.pool), liveBefore = cli.live.contents();
  const mine = (n: number) => asPerson(db, cli, n, (own) => own.list());
  const lists = { 1: await mine(1), 2: await mine(2) };

  // Generation 2: 1 is archived in legacy; 2's row is gone from the mirror; 8 is unchanged.
  world.archive(1);
  world.remove(2);
  const g2 = cli.refresh();
  const readsBefore = cli.legacyReads.length;
  const second = await cli.cycle();
  const docs = second.check.receipt.documents!;
  assert.deepEqual([second.check.exit, docs.candidates, docs.mapped, docs.checked], [0, 2, 1, 1], "the archived row maps nothing and the removed row is not read");
  assert.deepEqual(cli.legacyReads.slice(readsBefore), [`candidate-profile-photos/${objectName("photo-8")}.png`, `candidate-profile-photos/${objectName("photo-8")}.png`],
    "only 8's object is read again, once by doccheck and once by doccopy");
  assert.deepEqual(await stagedRows(db.pool, g2), [`${id(8)}|personal-photo|${sha256(B.photo8)}`], "generation 2 stages 8's photo only");
  assert.deepEqual(second.p.sincePromoted, { changed: 0, gone: 3, moved: 0, unlinked: 0 }, "every promoted document of the archived and the removed person is counted gone");
  assert.deepEqual([second.promote.exit, second.promote.receipt.status, second.p.handled], [3, "incomplete", 0], "nothing is promoted and the run ends incomplete");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [], gone: [ref(1, "personal-photo"), ref(2, "personal-photo"), ref(2, "resume")], moved: [], unlinked: [], movedTo: [] },
    "the private report names all three documents of the archived and the removed person");
  assert.deepEqual(await promotions(db.pool), recordsBefore, "every promotion record is kept, as promoted");
  assert.deepEqual(await slots(db.pool), slotsBefore, "every slot stays active");
  assert.deepEqual(cli.live.contents(), liveBefore, "every live object is kept");
  assert.deepEqual({ 1: await mine(1), 2: await mine(2) }, lists,
    "the archived and the removed person still see the same documents");
  noLeaks(cli, [1, 2, 8]);
});

test("DOC_DELTA_OWNER: a document whose file moves to another legacy candidate is never promoted to the new owner (held promotedElsewhere) and the earlier owner's copy is reported as moved, naming the new owner; over a promoted document it is changed and moved; claimed twice it is held", async (t) => {
  const world = legacyWorld();
  for (const n of [4, 5, 6, 7, 9, 10]) world.add(n);
  world.put(4, "civil-id-front", "front-4", B.front4);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  world.put(6, "resume", "cv-6", B.cv6);
  world.put(7, "resume", "cv-7", B.cv7);
  world.put(9, "civil-id-back", "back-9", B.back9);
  world.put(10, "personal-photo", "photo-10", B.photo10);
  const { db, cli } = await fresh(t, "ddowner", world);
  for (const n of [4, 5, 6, 7, 9, 10]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 6], "generation 1 promotes each person's own document");
  const liveBefore = liveDigests(cli);

  // Generation 2, three moves:
  //  - 4's civil ID front now sits on 5's row (5 had no civil ID); 4's column is cleared;
  //  - 7's resume now sits on 6's row, over 6's own; 7's column is cleared;
  //  - 9's civil ID back is now also claimed by 10's row; 9's column still names it.
  world.clear(4, "civil-id-front"); world.put(5, "civil-id-front", "front-4");
  world.clear(7, "resume"); world.put(6, "resume", "cv-7");
  world.put(10, "civil-id-back", "back-9");
  const g2 = cli.refresh();
  const second = await cli.cycle();
  const docs = second.check.receipt.documents!;
  assert.deepEqual([second.check.exit, docs.checked, docs.rules["document.sharedObject"]], [0, 4, 2], "5's front, 6's resume, 5's and 10's photos admitted; 9's and 10's back held as shared");
  assert.deepEqual(await stagedRows(db.pool, g2), [
    `${id(10)}|personal-photo|${sha256(B.photo10)}`, `${id(5)}|civil-id-front|${sha256(B.front4)}`, `${id(5)}|personal-photo|${sha256(B.photo5)}`, `${id(6)}|resume|${sha256(B.cv7)}`,
  ].sort(), "generation 2 stages the moved files under their new owners' legacy ids");
  assert.deepEqual([second.promote.exit, second.promote.receipt.status, second.p.handled, second.p.rules.promoted, second.p.rules.promotedElsewhere], [3, "incomplete", 1, 0, 1],
    "the moved civil ID front is held, not promoted into 5's empty slot, because it is already promoted to 4; the run ends incomplete");
  assert.deepEqual(second.p.sincePromoted, { changed: 1, gone: 1, moved: 2, unlinked: 0 }, "the receipt counts one changed, one gone and two moved");
  assert.deepEqual(second.promote.report()!.sincePromoted, {
    changed: [ref(6, "resume")],
    gone: [ref(9, "civil-id-back")],
    moved: [{ ...ref(4, "civil-id-front"), to: 0 }, { ...ref(7, "resume"), to: 1 }],
    unlinked: [], movedTo: [[id(5)], [id(6)]],
  }, "the report names 6's resume as changed, 9's back as gone, and 4's front and 7's resume as moved, with the legacy id now holding each");
  assert.deepEqual(await promotions(db.pool), [
    record(10, "personal-photo", "promoted", B.photo10),
    record(4, "civil-id-front", "promoted", B.front4), record(5, "personal-photo", "promoted", B.photo5),
    record(6, "resume", "promoted", B.cv6), record(7, "resume", "promoted", B.cv7), record(9, "civil-id-back", "promoted", B.back9),
  ].sort(), "no second promotion record of the civil ID front; 6 keeps their own resume; 7 and 9 keep theirs");
  assert.deepEqual(await slots(db.pool), [
    `${principalOf(10)}|personal-photo|active`, `${principalOf(4)}|civil-id-front|active`, `${principalOf(5)}|personal-photo|active`,
    `${principalOf(6)}|resume|active`, `${principalOf(7)}|resume|active`, `${principalOf(9)}|civil-id-back|active`,
  ].sort(), "5 gets no civil ID front slot");
  assert.deepEqual(liveDigests(cli), liveBefore, "the live bucket gains no copy of 4's civil ID front");
  const mine = (n: number) => asPerson(db, cli, n, (own) => own.list());
  assert.deepEqual([await mine(4), await mine(5)], [[`civil-id-front=${sha256(B.front4)}`], [`personal-photo=${sha256(B.photo5)}`]],
    "only the earlier owner can download the civil ID front; the new owner cannot until it is disposed of");
  assert.deepEqual([await mine(6), await mine(7)], [[`resume=${sha256(B.cv6)}`], [`resume=${sha256(B.cv7)}`]], "6 still downloads their own resume and 7 still downloads the moved one");
  assert.deepEqual([await mine(9), await mine(10)], [[`civil-id-back=${sha256(B.back9)}`], [`personal-photo=${sha256(B.photo10)}`]], "the twice-claimed back stays with 9 only");
  noLeaks(cli, [4, 5, 6, 7, 9, 10]);
});

test("DOC_DELTA_TWIN: the same file under two legacy candidates in one selection (two objects, identical bytes) is promoted to neither, and to the one left once the other no longer names it", async (t) => {
  const world = legacyWorld();
  for (const n of [4, 5]) world.add(n);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  const { db, cli } = await fresh(t, "ddtwin", world);
  for (const n of [4, 5]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.check.receipt.documents!.rules["document.sharedObject"], first.p.handled, first.p.rules.promoted, first.p.rules.promotedElsewhere, first.promote.exit, first.promote.receipt.status],
    [0, 2, 0, 2, 3, "incomplete"], "two objects with the same bytes pass doccheck, but the run promotes the file to neither person");
  assert.deepEqual([await promotions(db.pool), await slots(db.pool), liveDigests(cli)], [[], [], []], "no record, no slot, no live object");
  world.clear(5, "personal-photo");
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.p.rules.promoted, second.p.rules.promotedElsewhere, second.promote.exit, second.p.sincePromoted], [1, 0, 0, { changed: 0, gone: 0, moved: 0, unlinked: 0 }],
    "once only 4 names it, it is promoted to 4");
  assert.deepEqual(await promotions(db.pool), [record(4, "personal-photo", "promoted", B.photo5)], "promoted to 4 only");
  noLeaks(cli, [4, 5]);
});

test("DOC_DELTA_RELINK: a promoted document whose legacy candidate is relinked to another person is held for the new person, never promoted to them, and reported moved", async (t) => {
  const world = legacyWorld();
  world.add(4);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  const { db, cli } = await fresh(t, "ddrelink", world);
  await link(db, 4);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 4's photo to 4's person");
  // The platform relinks legacy candidate 4 to another person (14's principal). Same generation, same accepted copy.
  await db.pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principalOf(4)]);
  await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [principalOf(14)]);
  await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(14), id(4), "a".repeat(64)]);
  const stagingReads = cli.staging.log.reads.length;
  const again = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: first.copy.invocation, M4_EXPECTED_STAGED: first.check.receipt.documents!.set! });
  assert.equal(cli.staging.log.reads.length, stagingReads, "the CLI holds the pair before any staged read: it never reaches the promotion step");
  const p = again.receipt.docPromotion!;
  assert.deepEqual([again.exit, again.receipt.status, p.handled, p.rules.promoted, p.rules.promotedElsewhere, p.sincePromoted], [3, "incomplete", 1, 0, 1, { changed: 0, gone: 0, moved: 1, unlinked: 0 }],
    "the relinked candidate's file is held for the new person and the earlier copy is counted moved");
  assert.deepEqual(again.report()!.sincePromoted, { changed: [], gone: [], moved: [{ ...ref(4, "personal-photo"), to: 0 }], unlinked: [], movedTo: [[id(4)]] },
    "the private report names the earlier copy as moved, to the same legacy id");
  assert.deepEqual(await promotions(db.pool), [record(4, "personal-photo", "promoted", B.photo5)], "no second promotion record");
  const mine = (n: number) => asPerson(db, cli, n, (own) => own.list());
  assert.deepEqual([await mine(4), await mine(14)], [[`personal-photo=${sha256(B.photo5)}`], []], "only the earlier person has the file");
  noLeaks(cli, [4, 14]);
});

test("DOC_DELTA_RELINK_TWIN: a relinked candidate's unchanged file, when another legacy candidate now selects the same bytes, is reported moved to the relinked candidate alone", async (t) => {
  const world = legacyWorld();
  world.add(4);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  const { db, cli } = await fresh(t, "ddrelinktwin", world);
  await link(db, 4);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 4's photo to 4's person");
  // The platform relinks legacy candidate 4 to 14's principal, and generation 2 has an unrelated candidate 5 naming a second
  // object with the same bytes.
  await db.pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principalOf(4)]);
  await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [principalOf(14)]);
  await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(14), id(4), "a".repeat(64)]);
  world.add(5);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  await link(db, 5);
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.promote.exit, second.p.rules.promoted, second.p.sincePromoted], [3, 0, { changed: 0, gone: 0, moved: 1, unlinked: 0 }],
    "neither the relinked candidate nor the twin is promoted, and the earlier copy is counted moved once");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [], gone: [], moved: [{ ...ref(4, "personal-photo"), to: 0 }], unlinked: [], movedTo: [[id(4)]] },
    "the destination is the relinked candidate only: 5's selection of the same digest is not named");
  assert.deepEqual(await promotions(db.pool), [record(4, "personal-photo", "promoted", B.photo5)], "no second promotion record");
  noLeaks(cli, [4, 5, 14]);
});

test("DOC_DELTA_RELINK_REPLACED: a promoted document whose legacy candidate is relinked to another person while legacy replaces its file is reported both changed and moved, to its own legacy id", async (t) => {
  const world = legacyWorld();
  world.add(4);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  const { db, cli } = await fresh(t, "ddrelinkrepl", world);
  await link(db, 4);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 4's photo to 4's person");
  // The platform relinks legacy candidate 4 to 14's principal, and generation 2 names a new photo on 4's row.
  await db.pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principalOf(4)]);
  await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [principalOf(14)]);
  await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(14), id(4), "a".repeat(64)]);
  world.put(4, "personal-photo", "photo-3", B.photo3);
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.promote.exit, second.promote.receipt.status, second.p.sincePromoted], [3, "incomplete", { changed: 1, gone: 0, moved: 1, unlinked: 0 }],
    "the earlier copy is counted changed (other bytes) and moved (another person), not only changed");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [ref(4, "personal-photo")], gone: [], moved: [{ ...ref(4, "personal-photo"), to: 0 }], unlinked: [], movedTo: [[id(4)]] },
    "the report names the ownership change apart from the content change, to the same legacy id");
  const mine = (n: number) => asPerson(db, cli, n, (own) => own.list());
  assert.deepEqual(await mine(4), [`personal-photo=${sha256(B.photo5)}`], "the earlier person keeps the earlier file");
  noLeaks(cli, [4, 14]);
});

test("DOC_DELTA_REFILL: a promoted file that moves to another legacy candidate while its old slot is refilled with other bytes is reported both changed and moved, naming the new owner", async (t) => {
  const world = legacyWorld();
  for (const n of [5, 6]) world.add(n);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  const { db, cli } = await fresh(t, "ddrefill", world);
  for (const n of [5, 6]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 5's photo to 5's person");
  // Generation 2: 5's photo now sits on 6's row, and 5's row names a new photo.
  world.put(6, "personal-photo", "photo-5");
  world.put(5, "personal-photo", "photo-3", B.photo3);
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.promote.exit, second.promote.receipt.status, second.p.handled, second.p.rules.promoted, second.p.rules.promotedElsewhere], [3, "incomplete", 1, 0, 1],
    "the moved photo is held for 6's person, and 5's new photo is not promoted over 5's promoted one");
  assert.deepEqual(second.p.sincePromoted, { changed: 1, gone: 0, moved: 1, unlinked: 0 }, "5's earlier photo is counted changed and moved");
  assert.deepEqual(second.promote.report()!.sincePromoted, { changed: [ref(5, "personal-photo")], gone: [], moved: [{ ...ref(5, "personal-photo"), to: 0 }], unlinked: [], movedTo: [[id(6)]] },
    "the report names the legacy id now holding 5's earlier photo");
  assert.deepEqual(await promotions(db.pool), [record(5, "personal-photo", "promoted", B.photo5)], "no second promotion record");
  noLeaks(cli, [5, 6]);
});

test("DOC_DELTA_SWAP: two candidates whose promoted documents fill both slots swap their account links; nothing is pending, and both earlier copies are reported moved", async (t) => {
  const world = legacyWorld();
  for (const n of [4, 5]) world.add(n);
  world.put(4, "personal-photo", "photo-4", B.photo3);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  const { db, cli } = await fresh(t, "ddswap", world);
  for (const n of [4, 5]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 2], "generation 1 promotes each person's own photo");
  // The platform swaps the two links: 4's legacy candidate to 5's person and back. Same generation, same accepted copy.
  await db.pool.query("DELETE FROM legacy_account_links WHERE principal_id = ANY($1)", [[principalOf(4), principalOf(5)]]);
  for (const [who, cand] of [[5, 4], [4, 5]] as const)
    await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(who), id(cand), "a".repeat(64)]);
  const stagingReads = cli.staging.log.reads.length;
  const again = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: first.copy.invocation, M4_EXPECTED_STAGED: first.check.receipt.documents!.set! });
  assert.equal(cli.staging.log.reads.length, stagingReads, "both people already hold a photo: nothing is pending or read");
  const p = again.receipt.docPromotion!;
  assert.deepEqual([again.exit, again.receipt.status, p.handled, p.rules.promoted, p.sincePromoted], [3, "incomplete", 0, 0, { changed: 0, gone: 0, moved: 2, unlinked: 0 }],
    "the run ends incomplete with both earlier copies counted moved");
  assert.deepEqual(again.report()!.sincePromoted, { changed: [], gone: [], moved: [{ ...ref(4, "personal-photo"), to: 0 }, { ...ref(5, "personal-photo"), to: 1 }], unlinked: [], movedTo: [[id(4)], [id(5)]] },
    "the private report names both copies, each to its own legacy id");
  assert.deepEqual(await promotions(db.pool), [record(4, "personal-photo", "promoted", B.photo3), record(5, "personal-photo", "promoted", B.photo5)].sort(), "no new promotion record");
  noLeaks(cli, [4, 5]);
});

test("DOC_DELTA_INELIGIBLE: a promoted document whose candidate is relinked to a principal the store cannot own is settled ineligible for that principal, not left open as a hold, and the earlier copy is reported moved", async (t) => {
  const world = legacyWorld();
  world.add(4);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  const { db, cli } = await fresh(t, "ddinelig", world);
  await link(db, 4);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 1], "generation 1 promotes 4's photo to 4's person");
  // Legacy candidate 4 is relinked to a principal whose id the document store cannot own ('@' and '.').
  const unownable = `ddl-${R}@unownable.test`;
  await db.pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principalOf(4)]);
  await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [unownable]);
  await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [unownable, id(4), "a".repeat(64)]);
  const stagingReads = cli.staging.log.reads.length;
  const again = await cli.run("docpromote", { M4_ACCEPTED_DOCCOPY: first.copy.invocation, M4_EXPECTED_STAGED: first.check.receipt.documents!.set! });
  assert.equal(cli.staging.log.reads.length, stagingReads, "decided from the id alone: no staged read");
  const p = again.receipt.docPromotion!;
  assert.deepEqual([again.exit, p.handled, p.rules.ineligible, p.rules.promotedElsewhere, p.complete, p.sincePromoted], [3, 1, 1, 0, true, { changed: 0, gone: 0, moved: 1, unlinked: 0 }],
    "the pair is settled ineligible, not held; the run is incomplete only for the moved earlier copy");
  assert.deepEqual(await promotions(db.pool), [record(4, "personal-photo", "promoted", B.photo5)], "no new promotion record");
  noLeaks(cli, [4]);
});

test("DOC_DELTA_HANDOFF: two promotions of one file to two people, as a run that lost the writer lock and its successor would make them, take turns on the digest's lock and promote it to one person only", async (t) => {
  const world = legacyWorld();
  for (const n of [4, 5]) world.add(n);
  world.put(4, "personal-photo", "photo-4", B.photo5);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  const { db, cli } = await fresh(t, "ddhandoff", world);
  for (const n of [4, 5]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.p.rules.promoted, first.p.rules.promotedElsewhere], [0, 2], "the CLI holds both");
  const staged = (await db.pool.query<{ id: string; kind: "personal-photo"; mime: string; size: string; sha256: string; object_key: string }>(
    "SELECT legacy_candidate_id AS id, kind, mime, size, sha256, object_key FROM legacy_candidate_documents WHERE generation = $1", [cli.generation])).rows;
  const row = (n: number) => { const r = staged.find((x) => x.id === id(n))!; return { legacyId: r.id, kind: r.kind, generation: cli.generation, mime: r.mime, size: Number(r.size), sha256: r.sha256, objectKey: r.object_key }; };
  // Closed and released in this journey, before the database's own teardown ends its pool.
  const partitions = new PostgresDocumentPartitions(db.own(db.url));
  const promotion = new LegacyDocumentPromotion({ partitions, objects: cli.live.live, orgId: LIVE.org, now: () => Date.parse(NOW) });
  const binding = { acceptedCopy: first.copy.invocation, invocation: randomUUID() };
  // Another session holds the digest's lock, as an in-flight promotion of the same file would.
  const other = await db.pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended('legacy-document-digest:' || $1, 0))", [sha256(B.photo5)]);
    let settled = false;
    const toFour = promotion.promote(principalOf(4), row(4), B.photo5, binding).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(settled, false, "the promotion waits on the digest's lock");
    await other.query("COMMIT");
    const toFive = promotion.promote(principalOf(5), row(5), B.photo5, { ...binding, invocation: randomUUID() });
    const outcomes = [await toFour, await toFive];
    assert.deepEqual(outcomes.slice().sort(), ["promoted", "promotedElsewhere"], "one person gets the file; the other is answered promotedElsewhere");
    const winner = outcomes[0] === "promoted" ? 4 : 5;
    assert.deepEqual(await promotions(db.pool), [record(winner, "personal-photo", "promoted", B.photo5)], "one promotion record; nothing recorded for the other");
    assert.equal(await promotion.promote(principalOf(9 - winner), row(9 - winner), B.photo5, { ...binding, invocation: randomUUID() }), "promotedElsewhere", "and again on a retry");
  } finally { await other.query("ROLLBACK").catch(() => {}); other.release(); await partitions.close(); }
  noLeaks(cli, [4, 5]);
});

test("DOC_DELTA_RERUN: after replaced, deleted and moved documents, doccheck, doccopy and docpromote again on the same generation change no row, no object and no report entry", async (t) => {
  const world = legacyWorld();
  for (const n of [0, 1, 4, 5, 8]) world.add(n);
  world.put(0, "personal-photo", "photo-0", B.photo0);
  world.put(0, "resume", "cv-0", B.cv0);
  world.put(1, "personal-photo", "photo-1", B.photo1);
  world.put(4, "civil-id-front", "front-4", B.front4);
  world.put(5, "personal-photo", "photo-5", B.photo5);
  world.put(8, "personal-photo", "photo-8", B.photo8);
  const { db, cli } = await fresh(t, "ddrerun", world);
  for (const n of [0, 1, 4, 5, 8]) await link(db, n);
  const first = await cli.cycle();
  assert.deepEqual([first.promote.exit, first.p.rules.promoted], [0, 6], "generation 1 promotes all six documents");
  world.objects.set(`candidate-profile-photos/${objectName("photo-0")}.png`, B.photo0b);
  world.archive(1);
  world.clear(4, "civil-id-front"); world.put(5, "civil-id-front", "front-4");
  cli.refresh();
  const second = await cli.cycle();
  assert.deepEqual([second.promote.exit, second.p.rules.promoted, second.p.rules.promotedElsewhere, second.p.sincePromoted], [3, 0, 1, { changed: 1, gone: 1, moved: 1, unlinked: 0 }],
    "generation 2 holds the moved front (already promoted to 4) and reports the rest");
  const report = second.promote.report()!.sincePromoted;
  const before = { rows: await exact(db.pool), live: cli.live.contents(), staging: cli.staging.contents(), livePuts: cli.live.log.puts.length, stagingPuts: cli.staging.log.puts.length };

  const third = await cli.cycle();
  assert.equal(third.check.receipt.mirror?.generation, second.check.receipt.mirror?.generation, "the same generation");
  assert.equal(third.check.receipt.documents!.set, second.check.receipt.documents!.set, "doccheck selects the same documents");
  assert.deepEqual([third.copy.exit, third.copy.receipt.copy!.complete, third.copy.receipt.copy!.staged], [0, true, second.copy.receipt.copy!.staged], "the rerun copy completes over the same staged set");
  assert.deepEqual([third.promote.exit, third.promote.receipt.status, third.p.handled, third.p.rules.promoted, third.p.rules.promotedElsewhere, third.p.sincePromoted],
    [3, "incomplete", 1, 0, 1, { changed: 1, gone: 1, moved: 1, unlinked: 0 }], "the rerun holds the moved front again, promotes nothing and reports the same counts");
  assert.deepEqual(third.promote.report()!.sincePromoted, report, "and names the same documents");
  const after = await exact(db.pool);
  assert.deepEqual(Object.keys(after), Object.keys(before.rows), "the same tables");
  const changed = Object.keys(after).filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before.rows[n]));
  assert.deepEqual(changed, ["public.legacy_document_copy_checkpoints"], "every table but the copy checkpoints is unchanged row for row, clock columns included");
  const added = after["public.legacy_document_copy_checkpoints"]!.filter((r) => !before.rows["public.legacy_document_copy_checkpoints"]!.includes(r));
  assert.deepEqual([added.length, after["public.legacy_document_copy_checkpoints"]!.length - before.rows["public.legacy_document_copy_checkpoints"]!.length], [1, 1],
    "the copy checkpoints gain exactly one row, for the new doccheck, and keep every earlier row");
  const entries = (await db.pool.query<{ rules: string[] }>("SELECT array_agg(e->>'rule') AS rules FROM legacy_document_copy_checkpoints c, jsonb_array_elements(c.checkpoint->'entries') e WHERE c.accepted_doccheck = $1",
    [third.check.invocation])).rows[0]!.rules;
  assert.deepEqual([entries.length, [...new Set(entries)]], [second.copy.receipt.copy!.approved, ["unchanged"]], "and every entry of that row is unchanged: nothing is staged again");
  assert.deepEqual([cli.live.contents(), cli.live.log.puts.length], [before.live, before.livePuts], "the live bucket is unchanged and gets no write");
  assert.deepEqual([cli.staging.contents(), cli.staging.log.puts.length], [before.staging, before.stagingPuts], "the staging bucket is unchanged and gets no write");
  noLeaks(cli, [0, 1, 4, 5, 8]);
});
