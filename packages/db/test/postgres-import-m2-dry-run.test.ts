import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M2_CANDIDATE_COUNT_SQL } from "../../../tools/legacy-import/src/m2-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PartitionedR2DocumentStore, PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { CandidateDocuments } from "../../../packages/private-documents/src/candidate-lifecycle.js";
import { InMemoryAuthzStore } from "../../../packages/contracts/src/index.js";
import { createIdempotencyKey } from "../../../packages/idempotency-contract/src/index.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, variantsOf, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-2 dry-run journey (release matrix gate `dryRun`): legacy documents through the operator CLI,
// doccheck, then doccopy into staging, then docpromote into linked people's empty slots (a slot the
// person already filled with their own upload on the new site is left alone, recorded personHeld). One
// candidate per document rule: four admitted documents, a missing object, a key that cannot name an
// object, bytes that are not an admitted type, an object two people claim, an archived person's
// object, and an object over the size limit. The legacy bucket, staging bucket and live document
// bucket are in memory; the staging table, copy checkpoint, promotion record and person document
// store are real PostgreSQL. Receipts carry counts and digests only; no file carries an object name
// or a byte. Synthetic data only: no legacy copy or bucket is read and nothing here is a rehearsal
// on staging. It runs in a database of its own (helpers/isolated-import-database): created,
// migrated and proven fresh before any write, used by the test, every CLI connection and the
// promotion's document store, and dropped afterwards, so every table it checks is read whole and
// nothing shared is deleted. The file is named postgres-* so test:db also runs it in the serial lane.
const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-09T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };

type Row = Record<string, unknown>;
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
const pdf = () => {
  let s = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, obj] of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"].entries()) {
    offsets.push(s.length); s += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const x = s.length;
  s += `xref\n0 4\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(s);
};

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
  return { objects, log, staging, live };
}

/**
 * A staging-marked target with its staging document bucket and promotion destination recorded, a
 * refresh report with mirror provenance for `candidates` rows, the CLI's deps over three in-memory
 * buckets, and the receipts it wrote.
 */
async function harness(db: IsolatedImportDatabase, sourcesOf: () => Record<string, Row[]>, legacyObjects: ReadonlyMap<string, Buffer>, tooLarge: ReadonlySet<string>) {
  const { pool } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m2-dry-run-"));
  let generation = randomUUID();
  const { rows: [marker] } = await pool.query<{ target_id: string }>(
    `INSERT INTO legacy_import_target (environment, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
     VALUES ('staging', $1, $2, $3, $4, $5) RETURNING target_id::text`, [STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  const lock = path.join(dir, "lock");
  const writeRefresh = () => writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-09T01:00:00.000Z", finishedAt: "2026-12-09T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: sourcesOf().candidate!.length } }));
  writeRefresh();
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
    M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
    M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org,
  };
  const staging = memoryBucket(), live = memoryBucket();
  const legacyReads: string[] = [], sql: string[] = [];
  const legacy: LegacyObjectReader = {
    read: async (key, max) => {
      legacyReads.push(key);
      if (tooLarge.has(key)) return { kind: "tooLarge" };
      const o = legacyObjects.get(key);
      return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) };
    },
  };
  // The legacy reader answers only the CLI's own statements, from the synthetic rows.
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      sql.push(q);
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      if (q === M2_CANDIDATE_COUNT_SQL) return [{ n: sourcesOf().candidate!.length }];
      return sourcesOf()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
    } }),
    // Every CLI connection is to this test's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), "unused-operator", { digest: Buffer.alloc(32, 1), civilId: Buffer.alloc(32, 2) }),
    bucket: () => legacy,
    staging: () => staging.staging,
    promoter: (e) => {
      const partitions = new PostgresDocumentPartitions(db.own(e.M4_DATABASE_URL));
      const promotion = new LegacyDocumentPromotion({ partitions, objects: live.live, orgId: LIVE.org });
      return { promote: (p, s, b, binding) => promotion.promote(p, s, b, binding), close: async () => { await partitions.close(); } };
    },
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, kind: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.${what}.json`), "utf8"));
  const run = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main([mode], d);
    return { exit, invocation: d.env.M4_INVOCATION!, receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as Record<string, any> };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  // Only this run's files; the database is dropped by its owner.
  const close = async () => { rmSync(dir, { recursive: true, force: true }); };
  // A later legacy refresh (M-7): a new mirror generation, recorded as the refresh report and answered by the mirror.
  const refresh = () => { generation = randomUUID(); writeRefresh(); return generation; };
  return { run, files, get generation() { return generation; }, refresh, staging, live, legacyReads, sql, close };
}

/** Legacy-shaped candidates, one per document rule, with the lookups M-1 needs to import them. */
function legacy(c: number, r: string) {
  const person = (n: number, extra: Row = {}): Row => ({
    candidate_id: c + n, deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: c, university_id: c, candidate_area_uuid: `${r}-a1`,
    candidate_phone: `+9655${String(c + n).slice(-7)}`, profile_url: `m2-${r}-${n}`, candidate_civil_id: `2${String(c + n).slice(-11)}`, candidate_civil_need_verification: 0,
    candidate_email: `m2-${r}-${n}@example.invalid`, candidate_email_verification: 1,
    candidate_personal_photo: null, candidate_resume: null, candidate_civil_photo_front: null, candidate_civil_photo_back: null, ...extra,
  });
  // Object names that look personal: none may leave memory.
  const name = (what: string) => `Named-Person-${r}-${what}`;
  const bytes = { photo0: png(10), resume0: pdf(), front0: png(20), back0: png(30), photo7: png(70), shared: png(40), archived: png(50), back8: png(80), own0: png(90) };
  const objects = new Map<string, Buffer>([
    [`candidate-profile-photos/${name("photo-0")}.png`, bytes.photo0],
    [`candidate-resume/${name("cv-0")}.pdf`, bytes.resume0],
    [`photos/${name("front-0")}.png`, bytes.front0],
    [`photos/${name("back-0")}.png`, bytes.back0],
    [`photos/${name("photo-3")}.png`, Buffer.from("not an image at all")],
    [`candidate-profile-photos/${name("shared")}.png`, bytes.shared],
    [`candidate-profile-photos/${name("archived-6")}.png`, bytes.archived],
    [`candidate-profile-photos/${name("photo-7")}.png`, bytes.photo7],
  ]);
  const tooLarge = new Set([`photos/${name("back-8")}.png`]);
  const candidate = [
    person(0, { candidate_personal_photo: `${name("photo-0")}.png`, candidate_resume: `${name("cv-0")}.pdf`,
      candidate_civil_photo_front: `${name("front-0")}.png`, candidate_civil_photo_back: `${name("back-0")}.png` }),
    person(1, { candidate_personal_photo: `${name("photo-1")}.png` }),
    person(2, { candidate_resume: ` ${name("cv-2")}.pdf` }),
    person(3, { candidate_personal_photo: `${name("photo-3")}.png` }),
    person(4, { candidate_personal_photo: `${name("shared")}.png` }),
    person(5, { candidate_personal_photo: `${name("shared")}.png` }),
    person(6, { deleted: 1, candidate_personal_photo: `${name("archived-6")}.png` }),
    person(7, { candidate_personal_photo: `${name("photo-7")}.png` }),
    person(8, { candidate_civil_photo_back: `${name("back-8")}.png` }),
  ];
  const sources = {
    candidate,
    country: [{ country_id: c, country_name_en: `Country ${r}`, country_nationality_name_en: `National ${r}` }],
    university: [{ university_id: c, university_name_en: `University ${r}`, deleted: 0 }],
    area: [{ area_uuid: `${r}-a1`, area_name_en: `Area ${r}` }],
  };
  const names = candidate.flatMap((row) => ["candidate_personal_photo", "candidate_resume", "candidate_civil_photo_front", "candidate_civil_photo_back"]
    .map((k) => row[k]).filter((v): v is string => typeof v === "string").map((v) => v.trim()));
  return { sources, objects, tooLarge, bytes, names };
}

const linkAs = async (pool: IsolatedImportDatabase["pool"], principal: string, id: string) => {
  await pool.query("INSERT INTO principals (id) VALUES ($1)", [principal]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principal, id, "a".repeat(64)]);
};
/**
 * The person's own document service over the same per-owner store and live bucket the promotion
 * uses: an upload through it is an independently uploaded current document, as on the live site.
 */
async function ownDocuments(db: IsolatedImportDatabase, live: ReturnType<typeof memoryBucket>, principal: string) {
  const partitions = new PostgresDocumentPartitions(db.own(db.url));
  const credential = randomUUID();
  const authz = new InMemoryAuthzStore({ organizations: [{ id: LIVE.org, name: "Synthetic" }], principals: [{ id: principal, pbuuids: [] }] });
  const service = new CandidateDocuments({ store: new PartitionedR2DocumentStore(partitions, live.live), authz, orgId: LIVE.org,
    origin: "https://documents.example.test", signingKey: Buffer.alloc(32, 7), authenticate: async (c: unknown) => c === credential ? { kind: "principal", principalId: principal } : null });
  return {
    async upload(bytes: Buffer) {
      const a = (await service.authorizeUpload(credential, createIdempotencyKey(), { type: "personal-photo", mime: "image/png", size: bytes.length, expectedVersion: null })).body as { uploadId: string; objectKey: string; credential: string };
      await service.put(credential, createIdempotencyKey(), a.uploadId, a.objectKey, a.credential, bytes);
      return ((await service.finalize(credential, createIdempotencyKey(), { uploadId: a.uploadId })).body as { metadata: { id: string; version: string } }).metadata;
    },
    list: () => service.list(credential),
    close: () => partitions.close(),
  };
}
/** The whole promotion record, unfiltered: the database is this test's own. */
const promotions = async (pool: IsolatedImportDatabase["pool"]) => (await pool.query<{ principal_id: string; kind: string; legacy_candidate_id: string; outcome: string; sha256: string }>(
  "SELECT principal_id, kind, legacy_candidate_id, outcome, sha256 FROM legacy_document_promotions ORDER BY principal_id, kind")).rows;
/** Every row a promotion touches, as text, for an exact before/after comparison. */
const promotionRows = async (pool: IsolatedImportDatabase["pool"]) => (await pool.query<{ row: string }>(
  `SELECT 'p' || p::text AS row FROM legacy_document_promotions p UNION ALL SELECT 's' || s::text FROM candidate_document_slots s
   UNION ALL SELECT 'd' || d::text FROM candidate_document_partitions d ORDER BY 1`)).rows.map((x) => x.row);
const slots = async (pool: IsolatedImportDatabase["pool"], principal: string) => (await pool.query<{ type: string; state: string }>(
  "SELECT type, state FROM candidate_document_slots WHERE person_id = $1 ORDER BY type", [principal])).rows.map((s) => `${s.type}:${s.state}`);

test("M-2 dry run: doccheck, doccopy and docpromote move exactly the admitted documents into linked people's empty slots, never over a person's own upload, and a replay changes nothing", async (t) => {
  const db = await isolatedImportDatabase(URL, "m2", (drop) => t.after(drop)), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const id = (n: number) => String(c + n);
  const fx = legacy(c, r);
  const h = await harness(db, () => fx.sources, fx.objects, fx.tooLarge);
  const principal = (n: number) => `m2-${r}-${n}`;
  let closeOwn = async () => {};
  try {
    assert.throws(() => db.own(URL), /isolation/, "a connection to the shared database is refused");
    for (const other of variantsOf(db.url)) assert.throws(() => db.own(other), /isolation/, "the same name on another server, user or option is refused");
    assert.equal(db.own(db.url), db.url);
    // doccheck: reads the candidate table whole and each mapped object once; writes nothing.
    const check = await h.run("doccheck");
    assert.deepEqual([check.exit, check.receipt.status, check.receipt.mirror?.generation], [0, "ok", h.generation]);
    const docs = check.receipt.documents!;
    assert.deepEqual([docs.candidates, docs.mapped, docs.checked, docs.diagnostic], [9, 8, 5, undefined], "9 rows; 0's four, 1, 3, 7 and 8 mapped; 0's four and 7 admitted");
    assert.deepEqual(docs.rules, { "document.badKey": 1, "document.sharedObject": 2, "document.missing": 1, "document.tooLarge": 1, "document.admission": 1, "document.readFailed": 0 });
    assert.equal(docs.bytes, fx.bytes.photo0.length + fx.bytes.resume0.length + fx.bytes.front0.length + fx.bytes.back0.length + fx.bytes.photo7.length);
    const checkReport = check.report();
    assert.deepEqual(checkReport.documents.map((d: { legacyId: string; kind: string; sha256: string }) => [d.legacyId, d.kind, d.sha256]), [
      [id(0), "personal-photo", sha256(fx.bytes.photo0)], [id(0), "resume", sha256(fx.bytes.resume0)],
      [id(0), "civil-id-front", sha256(fx.bytes.front0)], [id(0), "civil-id-back", sha256(fx.bytes.back0)],
      [id(7), "personal-photo", sha256(fx.bytes.photo7)],
    ]);
    assert.deepEqual(checkReport.issues.map((i: { rule: string; legacyId: string; field: string }) => [i.rule, i.legacyId, i.field]).sort(), [
      ["document.admission", id(3), "candidate_personal_photo"], ["document.badKey", id(2), "candidate_resume"],
      ["document.missing", id(1), "candidate_personal_photo"], ["document.sharedObject", id(4), "candidate_personal_photo"],
      ["document.sharedObject", id(5), "candidate_personal_photo"], ["document.tooLarge", id(8), "candidate_civil_photo_back"],
    ]);
    assert.ok(!h.legacyReads.some((k) => k.includes("archived-6") || k.includes("shared") || k.includes("cv-2")), "unmapped objects are never read");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM legacy_candidate_documents")).rows[0].n, 0, "doccheck stages nothing");

    // doccopy: stages exactly the accepted set in this generation; a replay resumes and stages nothing new.
    const copy = await h.run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
    assert.deepEqual([copy.exit, copy.receipt.status], [0, "ok"]);
    const counts = copy.receipt.copy!;
    assert.deepEqual([counts.approved, counts.handled, counts.staged, counts.matchesAccepted, counts.complete, counts.orphans, counts.orphansTruncated],
      [5, 5, docs.set, true, true, 0, false]);
    const staged = async () => (await pool.query<{ id: string; kind: string; sha256: string; object_key: string }>(
      "SELECT legacy_candidate_id AS id, kind, sha256, object_key FROM legacy_candidate_documents WHERE generation = $1 ORDER BY 1, 2", [h.generation])).rows;
    const allStaged = async () => (await pool.query<{ row: string }>("SELECT d::text AS row FROM legacy_candidate_documents d ORDER BY 1")).rows.map((x) => x.row);
    const stagedRows = await staged();
    assert.deepEqual(stagedRows.map((s) => [s.id, s.kind]), [[id(0), "civil-id-back"], [id(0), "civil-id-front"], [id(0), "personal-photo"], [id(0), "resume"], [id(7), "personal-photo"]]);
    assert.deepEqual([...h.staging.objects.keys()].sort(), stagedRows.map((s) => s.object_key).sort(), "the staging bucket holds exactly the staged rows' objects");
    for (const s of stagedRows) assert.equal(sha256(h.staging.objects.get(s.object_key)!), s.sha256);
    const legacyReads = h.legacyReads.length, stagingPuts = h.staging.log.puts.length, stagedBefore = await allStaged();
    assert.equal(stagedBefore.length, 5, "the whole staging table is this generation's five rows");
    const recopy = await h.run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
    assert.deepEqual([recopy.exit, recopy.receipt.copy!.staged, recopy.receipt.copy!.complete], [0, docs.set, true]);
    assert.deepEqual([counts.checkpoint, recopy.receipt.copy!.checkpoint], [{ credit: "none", from: 0, next: 5 }, { credit: "resumed", from: 5, next: 5 }], "the replay resumes from its own checkpoint");
    assert.equal(h.legacyReads.length, legacyReads, "a replay reads no legacy object");
    assert.equal(h.staging.log.puts.length, stagingPuts, "a replay writes no staging object");
    assert.deepEqual(await allStaged(), stagedBefore, "a replay changes no staged row");

    // docpromote: only the linked person's empty slots are filled; 7 is staged but not linked yet.
    // 0 has already uploaded a photo of their own on the new site: that slot is theirs.
    await linkAs(pool, principal(0), id(0));
    const own = await ownDocuments(db, h.live, principal(0));
    closeOwn = () => own.close();
    const ownPhoto = await own.upload(fx.bytes.own0);
    const ownBefore = JSON.stringify(await own.list());
    assert.deepEqual(JSON.parse(ownBefore).map((d: { id: string; type: string }) => [d.id, d.type]), [[ownPhoto.id, "personal-photo"]]);
    const ownKeys = [...h.live.objects.keys()];
    assert.ok(ownKeys.length > 0 && ownKeys.every((k) => h.live.objects.get(k)!.equals(fx.bytes.own0)), "the live bucket holds the person's own photo only");
    const expected = { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: docs.set };
    const wrong = await h.run("docpromote", { ...expected, M4_EXPECTED_STAGED: "e".repeat(64) });
    assert.deepEqual([wrong.exit, wrong.receipt.status, wrong.receipt.code], [2, "refused", "acceptedCopy"]);
    assert.deepEqual(await promotions(pool), [], "a refused run records nothing");
    const promote = await h.run("docpromote", expected);
    assert.deepEqual([promote.exit, promote.receipt.status], [0, "ok"]);
    const p = promote.receipt.docPromotion!;
    assert.deepEqual([p.selected, p.handled, p.rules.promoted, p.rules.personHeld, p.complete, p.bounded, p.staged], [5, 4, 3, 1, true, false, docs.set]);
    assert.deepEqual(Object.entries(p.rules).filter(([k, n]) => k !== "promoted" && k !== "personHeld" && n !== 0), [], "no other outcome");
    const byKind = new Map(stagedRows.map((s) => [`${s.id}/${s.kind}`, s.sha256]));
    assert.deepEqual((await promotions(pool)).map((x) => [x.principal_id, x.kind, x.legacy_candidate_id, x.outcome, x.sha256]),
      ["civil-id-back", "civil-id-front", "personal-photo", "resume"].map((k) => [principal(0), k, id(0), k === "personal-photo" ? "personHeld" : "promoted", byKind.get(`${id(0)}/${k}`)]));
    assert.deepEqual(await slots(pool, principal(0)), ["civil-id-back:active", "civil-id-front:active", "personal-photo:active", "resume:active"]);
    const ownAfter = (await own.list()).find((d) => d.type === "personal-photo");
    assert.deepEqual(ownAfter, JSON.parse(ownBefore)[0], "the person's own photo is not overwritten: same id, version and metadata");
    assert.ok(ownKeys.every((k) => h.live.objects.get(k)!.equals(fx.bytes.own0)), "and its objects are unchanged");
    const liveObjects = [...h.live.objects].filter(([k]) => !ownKeys.includes(k)).map(([, b]) => sha256(b)).sort();
    assert.deepEqual(liveObjects, [fx.bytes.resume0, fx.bytes.front0, fx.bytes.back0].map(sha256).sort(), "besides the person's own photo, the live bucket gains 0's three promoted documents only");

    // Linking 7 later: a fresh run promotes 7 only; 0's slots are not walked again.
    await linkAs(pool, principal(7), id(7));
    const later = await h.run("docpromote", expected);
    assert.deepEqual([later.exit, later.receipt.docPromotion!.handled, later.receipt.docPromotion!.rules.promoted, later.receipt.docPromotion!.complete], [0, 1, 1, true]);
    assert.deepEqual(await slots(pool, principal(7)), ["personal-photo:active"]);
    // A replay finds nothing left and writes nothing.
    const before = { rows: await promotionRows(pool), puts: h.live.log.puts.length };
    const replay = await h.run("docpromote", expected);
    assert.deepEqual([replay.exit, replay.receipt.docPromotion!.handled, replay.receipt.docPromotion!.complete], [0, 0, true]);
    assert.deepEqual(await promotionRows(pool), before.rows, "a replay changes no promotion, slot or document store row");
    assert.equal(h.live.log.puts.length, before.puts);

    // No file carries an object name or a byte; receipts carry no legacy id.
    const all = h.files();
    assert.ok(all.length >= 12);
    for (const f of all) {
      for (const n of fx.names) assert.ok(!f.text.includes(n), `${f.name} carries no object name`);
      assert.ok(!f.text.includes("candidate-profile-photos/") && !f.text.includes("candidate-resume/") && !f.text.includes("photos/"), `${f.name} carries no bucket key`);
      for (const b of Object.values(fx.bytes)) assert.ok(!f.text.includes(b.toString("base64")) && !f.text.includes(b.toString("hex")), `${f.name} carries no bytes`);
      if (f.name.endsWith(".receipt.json")) for (let n = 0; n <= 8; n++) assert.ok(!f.text.includes(id(n)), `${f.name} carries no legacy id`);
    }
    assert.ok(h.sql.every((q) => !/password|token|secret/i.test(q)), "only the allowlisted statements are read");
  } finally {
    await closeOwn();
    await h.close();
  }
});

test("M-7 documents: after a complete doccheck, doccopy and docpromote, a later refresh where legacy replaces, clears or loses a promoted document is reported by docpromote, counts only, and nothing promoted is replaced or removed; a new document is promoted", async (t) => {
  const db = await isolatedImportDatabase(URL, "m2delta", (drop) => t.after(drop)), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const id = (n: number) => String(c + n);
  const fx = legacy(c, r);
  const objects = fx.objects as Map<string, Buffer>;
  const h = await harness(db, () => fx.sources, objects, fx.tooLarge);
  const principal = (n: number) => `m2d-${r}-${n}`;
  try {
    const cycle = async () => {
      const check = await h.run("doccheck");
      const copy = await h.run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
      const promote = await h.run("docpromote", { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set });
      return { check, copy, promote };
    };
    for (const n of [0, 1, 7]) await linkAs(pool, principal(n), id(n));
    const first = await cycle();
    assert.deepEqual([first.check.exit, first.copy.exit, first.promote.exit, first.promote.receipt.status], [0, 0, 0, "ok"]);
    assert.deepEqual([first.promote.receipt.docPromotion!.rules.promoted, first.promote.receipt.docPromotion!.sincePromoted], [5, { changed: 0, gone: 0, moved: 0, unlinked: 0 }]);
    const liveBefore = new Map([...h.live.objects].map(([k, b]) => [k, Buffer.from(b)]));
    const recordsBefore = await promotions(pool);

    // Legacy, refreshed (a new mirror generation): 0's resume object now holds other bytes, 0's civil back column is
    // cleared, 7's photo object is gone from the bucket, and 1's photo object now exists.
    const generation = h.refresh();
    const name = (what: string) => `Named-Person-${r}-${what}`;
    const resume2 = Buffer.from(pdf().toString("latin1").replace("100 100", "200 200"), "latin1");
    objects.set(`candidate-resume/${name("cv-0")}.pdf`, resume2);
    fx.sources.candidate.find((x) => x.candidate_id === c)!.candidate_civil_photo_back = null;
    objects.delete(`candidate-profile-photos/${name("photo-7")}.png`);
    const photo1 = png(11);
    objects.set(`candidate-profile-photos/${name("photo-1")}.png`, photo1);
    const second = await cycle();
    assert.equal(second.check.receipt.mirror?.generation, generation);
    const docs = second.check.receipt.documents!;
    assert.deepEqual([second.check.exit, docs.mapped, docs.checked], [0, 7, 4], "0's photo, front and new resume, and 1's photo are admitted");
    assert.deepEqual([docs.rules["document.missing"], docs.rules["document.admission"]], [1, 1], "7's photo is now missing; 1's is found");
    assert.deepEqual([second.copy.exit, second.copy.receipt.copy!.rules.staged, second.copy.receipt.copy!.complete], [0, 4, true], "the new generation stages its own four");
    const p = second.promote.receipt.docPromotion!;
    assert.deepEqual([second.promote.exit, second.promote.receipt.status, p.complete, p.selected, p.handled, p.rules.promoted], [3, "incomplete", true, 4, 1, 1],
      "only 1's new photo is promoted; the run ends incomplete");
    assert.deepEqual(p.sincePromoted, { changed: 1, gone: 2, moved: 0, unlinked: 0 });
    assert.deepEqual(second.promote.report().sincePromoted, {
      changed: [{ legacyId: id(0), kind: "resume" }],
      gone: [{ legacyId: id(0), kind: "civil-id-back" }, { legacyId: id(7), kind: "personal-photo" }],
      moved: [],
      unlinked: [], movedTo: [],
    }, "the private report names them by legacy id and kind");
    // Nothing promoted is replaced or removed: the records, the slots and every live object are kept as they were.
    const records = await promotions(pool);
    assert.deepEqual(records.filter((x) => x.principal_id !== principal(1)), recordsBefore, "the earlier promotion records are unchanged");
    assert.deepEqual(records.filter((x) => x.principal_id === principal(1)).map((x) => [x.kind, x.outcome, x.sha256]), [["personal-photo", "promoted", sha256(photo1)]]);
    assert.deepEqual([await slots(pool, principal(0)), await slots(pool, principal(7))],
      [["civil-id-back:active", "civil-id-front:active", "personal-photo:active", "resume:active"], ["personal-photo:active"]]);
    assert.ok([...liveBefore].every(([k, b]) => h.live.objects.get(k)?.equals(b)), "every live object promoted earlier is unchanged");
    assert.ok(![...h.live.objects.values()].some((b) => b.equals(resume2)), "the changed resume never reaches the live bucket");

    // A third run on the same legacy rows promotes nothing new, changes nothing, and reports the same until disposition.
    const rows = await promotionRows(pool), puts = h.live.log.puts.length;
    const third = await cycle();
    const q = third.promote.receipt.docPromotion!;
    assert.deepEqual([third.promote.exit, q.handled, q.sincePromoted], [3, 0, { changed: 1, gone: 2, moved: 0, unlinked: 0 }]);
    assert.deepEqual(await promotionRows(pool), rows, "a third run changes no promotion, slot or document store row");
    assert.equal(h.live.log.puts.length, puts);
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) {
      for (let n = 0; n <= 8; n++) assert.ok(!f.text.includes(`"${id(n)}"`), `${f.name} carries no legacy id`);
      for (const n of fx.names) assert.ok(!f.text.includes(n), `${f.name} carries no object name`);
    }
  } finally {
    await h.close();
  }
});
