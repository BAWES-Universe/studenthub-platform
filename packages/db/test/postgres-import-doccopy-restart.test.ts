import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_LOCK_KEY, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M2_CANDIDATE_COUNT_SQL } from "../../../tools/legacy-import/src/m2-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic restart safety for M-2 document staging through the operator CLI (`m4 doccopy`), the last operator write
// without a restart suite (the others: postgres-import-restart-safety, -write-restart-safety, -recruit-cli-restart,
// -promote-restart, -docpromote-restart). It is not a host or process restart and not a real import. Each journey first
// runs doccheck on synthetic legacy candidates (a fixed invocation name and mirror generation, so every database
// accepts the same set), then interrupts the first doccopy inside this test process and runs it again with a fresh
// M4_INVOCATION against the same accepted doccheck, as docs/lanes/cutover/PLAN.md tells the operator to:
//   - a doccopy that fails part way (the staging bucket refuses the third object's write, or the one writer session is
//     terminated while the third document's legacy object is read) exits 1 with a `failed` receipt, holds exactly the
//     staged rows and checkpoint entries of the documents finished before it (every staged row and checkpoint is
//     written on the writer session), reports a lost writer as `m4.writerLost`, and leaves no session in the fixture
//     database holding the writer lock;
//   - a stuck writer that still holds the one-writer lock makes the next doccopy refuse with `writerBusy` (exit 2) and
//     change nothing, in the database or the staging bucket; reusing that run's invocation name is refused;
//   - the re-run resumes from its own checkpoint (`resumed`, from the first unfinished document), reads from legacy
//     only the documents still to stage, adopts an object an interrupted run already put (never writing it twice),
//     and the whole database and staging bucket then match a twin that ran the same doccheck and one uninterrupted
//     doccopy, row for row in every enumerated public table and object for object;
//   - a third doccopy resumes at the end, reads and writes nothing, and changes no byte of any row or object;
//   - files carry counts, digests and codes only: no person, object name or byte; receipts no legacy id.
// The twin comparison leaves out the columns the database fills from its own clock or a sequence and the copy run that
// staged a row. The checkpoint document is compared whole except each entry's run, which is asserted separately (the
// interrupted run's entries name it, the re-run's name the re-run); the one difference a restart may make is named
// (an object adopted rather than staged). Each database is its own (helpers/isolated-import-database): created,
// migrated, proven fresh, used by every CLI connection and dropped afterwards. Named postgres-* so test:db runs it in
// the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (DOCCOPY_RESTART_RUN, `r` and ten hex digits), and every
 * database of that child is named under it, so the harness can drop what a child killed by its timeout left behind
 * without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.DOCCOPY_RESTART_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("DOCCOPY_RESTART_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `dcrs_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (DOCCOPY_RESTART_LEDGER, only with a run name): before each CREATE the suite appends
 * `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the databases this
 * run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.DOCCOPY_RESTART_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("DOCCOPY_RESTART_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * DOCCOPY_RESTART_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a CREATE's
 * commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.DOCCOPY_RESTART_RECORD_DELAY_MS ?? 0);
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
const NOW = "2026-12-19T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
/** Fixed in every database, so the staged rows, object keys and checkpoint key are the same in the twin. */
const GENERATION = "6c1e8d3b-4f52-4a7b-8e29-8b3d5f7c9a12";
const TARGET_ID = "b5d2f803-ac4e-4f69-9b37-2a1c8e4d6f05";
const CHECK_INVOCATION = "2f4d0a63-8c5e-4f79-a03a-4d9e7f1c6b82";
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
/** The legacy id block: each database is fresh, so the fixed block is free in both. */
const C = 940_000_000_000, R = "dcrstrt1";
const id = (n: number) => String(C + n);
const CANDIDATES = [0, 1, 2, 3] as const;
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

/** Holders of the CLI's writer lock in the fixture database only (advisory locks are per database; pg_locks lists the whole server). */
const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const WRITER_HELD = `l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = ${THIS_DATABASE}
  AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`;
const writerHolders = async (pool: pg.Pool) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l WHERE ${WRITER_HELD}`)).rows[0]!.n;
/** Holders once the run's own session has had time to end: the CLI destroys it without waiting for the socket to close. */
async function writerHoldersAfterExit(pool: pg.Pool): Promise<number> {
  let n = await writerHolders(pool);
  for (let i = 0; i < 100 && n !== 0; i++) { await new Promise((r) => setTimeout(r, 50)); n = await writerHolders(pool); }
  return n;
}
/** Terminates the one session holding the writer lock and waits until it is gone. */
async function terminateWriter(pool: pg.Pool) {
  const { rows } = await pool.query<{ pid: number }>(`SELECT l.pid FROM pg_locks l WHERE ${WRITER_HELD}`);
  assert.equal(rows.length, 1, "exactly one session holds the writer lock");
  const { rows: [done] } = await pool.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [rows[0]!.pid]);
  let gone = false;
  for (let j = 0; j < 200 && !gone; j++) {
    gone = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [rows[0]!.pid])).rowCount === 0;
    if (!gone) await new Promise((r) => setTimeout(r, 10));
  }
  return { terminated: done!.ok, gone };
}
/** A stuck writer: another session of the fixture database that holds the CLI's writer lock until it is terminated. */
async function stuckWriter(t: TestContext, db: Db) {
  const client = new pg.Client({ connectionString: db.url });
  client.on("error", () => undefined);
  t.after(() => client.end().catch(() => undefined));
  await client.connect();
  // A CLI that just exited may still hold its session lock while its backend leaves: wait for it (bounded), then take it.
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session holds the writer lock before the stuck writer takes it");
  const { rows: [held] } = await client.query<{ held: boolean }>(`SELECT pg_try_advisory_lock(${WRITER_LOCK_KEY}) AS held`);
  const { rows: [me] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  assert.equal(held!.held, true, "the stuck writer holds the writer lock");
  return { crash: async () => {
    await db.pool.query("SELECT pg_terminate_backend($1)", [me!.pid]);
    for (let j = 0; j < 200 && (await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [me!.pid])).rowCount !== 0; j++) await new Promise((r) => setTimeout(r, 10));
  } };
}

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
const changedTables = (a: Record<string, string[]>, b: Record<string, string[]>) => Object.keys(b).filter((n) => JSON.stringify(a[n]) !== JSON.stringify(b[n])).sort();

/** Every clock- or sequence-default column per public table, as the database reports them. */
async function defaultedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ t: string; cols: string[] }>(`SELECT format('%I.%I', table_schema, table_name) AS t, array_agg(column_name::text ORDER BY column_name) AS cols
    FROM information_schema.columns WHERE table_schema = 'public'
      AND (is_identity = 'YES' OR column_default ~* '(now\\(\\)|clock_timestamp\\(\\)|current_timestamp|transaction_timestamp|statement_timestamp|localtimestamp|nextval\\()')
    GROUP BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.cols]));
}
/**
 * Columns two databases never agree on although no default fills them: the copy run that staged a row (each run has a
 * fresh invocation name; the accepted doccheck it names is fixed and compared) and the checkpoint document, whose
 * entries name the run that handled them. The checkpoint is compared on its own below, with each entry's run asserted.
 */
const RANDOMIZED: Record<string, string[]> = {
  "public.legacy_candidate_documents": ["copy_invocation"],
  "public.legacy_document_copy_checkpoints": ["checkpoint"],
};
/** The columns left out of the twin comparison. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const defaulted = await defaultedColumns(pool);
  const tables = new Set([...Object.keys(defaulted), ...Object.keys(RANDOMIZED)]);
  return Object.fromEntries([...tables].map((t) => [t, [...new Set([...(defaulted[t] ?? []), ...(RANDOMIZED[t] ?? [])])].sort()]));
}
/** Every public table's rows as text, without the left-out columns. */
async function comparable(pool: pg.Pool): Promise<Record<string, string[]>> {
  const skip = await generatedColumns(pool);
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [skip[t] ?? []])).rows.map((x) => x.r).sort()] as const)));
}

// ---------------------------------------------------------------------------------------------------------------------
// The world: legacy candidates with documents, staged by doccheck and doccopy, four of them linked to accounts.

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

/** Object names that look personal: none may leave memory. */
const objectName = (what: string) => `Named-Person-${R}-${what}`;
/** Four candidates: 0 with a photo, a CV and a civil ID front; 1 to 3 with a photo and a CV. Nine documents. */
function legacy() {
  const objects = new Map<string, Buffer>();
  const person = (n: number): Row => {
    const photo = objectName(`photo-${n}`), cv = objectName(`cv-${n}`);
    objects.set(`candidate-profile-photos/${photo}.png`, png(10 + n));
    objects.set(`candidate-resume/${cv}.pdf`, pdf(n));
    const front = n === 0 ? objectName("front-0") : null;
    if (front) objects.set(`photos/${front}.png`, png(60));
    return {
      candidate_id: C + n, deleted: 0, candidate_name: "Restart Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
      country_id: C, university_id: C, candidate_area_uuid: `${R}-a1`,
      candidate_phone: `+9655${String(C + n).slice(-7)}`, profile_url: `dcs-${R}-${n}`, candidate_civil_id: `2${String(C + n).slice(-11)}`, candidate_civil_need_verification: 0,
      candidate_email: `dcs-${R}-${n}@example.invalid`, candidate_email_verification: 1,
      candidate_personal_photo: `${photo}.png`, candidate_resume: `${cv}.pdf`, candidate_civil_photo_front: front ? `${front}.png` : null, candidate_civil_photo_back: null,
    };
  };
  const candidate = CANDIDATES.map((n) => person(n));
  return {
    sources: {
      candidate,
      country: [{ country_id: C, country_name_en: `Country ${R}`, country_nationality_name_en: `National ${R}` }],
      university: [{ university_id: C, university_name_en: `University ${R}`, deleted: 0 }],
      area: [{ area_uuid: `${R}-a1`, area_name_en: `Area ${R}` }],
    } as Record<string, Row[]>,
    objects,
  };
}
const DOCS = 9;
/** What no file may carry: names, values, object names and bucket keys. */
const SECRETS = ["Restart Person", "@example.invalid", "+9655", `dcs-${R}`, "2000-01-15", `National ${R}`, objectName(""), "candidate-profile-photos/", "candidate-resume/", "photos/"];
/** What no receipt may carry either: a legacy id (the private reports name the selected documents by legacy id). */
const RECEIPT_SECRETS = CANDIDATES.map((n) => id(n));
/** The CLI on one database, with its own in-memory legacy and staging buckets, optional hooks and invocation name. */
function cliOn(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "doccopy-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  const world = legacy();
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-19T01:00:00.000Z", finishedAt: "2026-12-19T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION }, lock, tables: { candidate: world.sources.candidate!.length } }));
  const staging = memoryBucket();
  const legacyReads: string[] = [];
  const legacyBucket: LegacyObjectReader = {
    read: async (key, max) => { legacyReads.push(key); const o = world.objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
  };
  const run = async (mode: string, opts: { extra?: Record<string, string>; invocation?: string;
    onLegacyRead?: () => Promise<void>; onStagingPut?: () => Promise<void> } = {}) => {
    const invocation = opts.invocation ?? randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
        M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
        M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org,
        ...opts.extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      // The legacy reader answers only the CLI's own statements, from the synthetic rows.
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION, markers: 1 }];
        if (q === M2_CANDIDATE_COUNT_SQL) return [{ n: world.sources.candidate!.length }];
        return world.sources[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
      } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), "unused-operator", { digest: Buffer.alloc(32, 1), civilId: Buffer.alloc(32, 2) }),
      // Hooks awaited inside a legacy object read or a staging write, for the journeys that interrupt there.
      bucket: () => (opts.onLegacyRead ? { read: async (k, m, signal) => { await opts.onLegacyRead!(); return legacyBucket.read(k, m, signal); } } : legacyBucket),
      staging: () => (opts.onStagingPut ? { ...staging.staging, put: async (k, b, mime, signal) => { await opts.onStagingPut!(); return staging.staging.put(k, b, mime, signal); } } : staging.staging),
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const file = path.join(dir, "out", `${invocation}.${mode}.receipt.json`);
    return { exit, invocation, receiptText: existsSync(file) ? readFileSync(file, "utf8") : undefined, receipt: () => JSON.parse(readFileSync(file, "utf8")) as M4Receipt };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files, staging, legacyReads };
}
type Cli = ReturnType<typeof cliOn>;

/** A fresh database of its own: the staging marker with its document identity, then the doccheck the copies accept. */
async function checked(t: TestContext, label: string): Promise<{ db: Db; cli: Cli; accepted: Record<string, string>; set: string }> {
  const db = await ownDatabase(t, label);
  await db.pool.query(`INSERT INTO legacy_import_target (environment, target_id, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5, $6)`, [TARGET_ID, STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  const cli = cliOn(t, db);
  const check = await cli.run("doccheck", { invocation: CHECK_INVOCATION });
  assert.deepEqual([check.exit, check.receipt().documents!.checked], [0, DOCS], "the doccheck admits every document");
  cli.legacyReads.length = 0;
  return { db, cli, accepted: { M4_ACCEPTED_DOCCHECK: CHECK_INVOCATION }, set: check.receipt().documents!.set! };
}

type Entry = { index: number; rule: string; invocation: string } & Record<string, unknown>;
/** The one checkpoint, as stored: its entries and its revision. */
async function checkpoint(pool: pg.Pool): Promise<{ revision: number; entries: Entry[]; rest: string }> {
  const { rows } = await pool.query<{ revision: number; checkpoint: { entries: Entry[] } & Record<string, unknown> }>("SELECT revision, checkpoint FROM legacy_document_copy_checkpoints");
  assert.equal(rows.length, 1, "exactly one checkpoint");
  const { entries, ...rest } = rows[0]!.checkpoint;
  return { revision: rows[0]!.revision, entries, rest: JSON.stringify(rest) };
}
/** Each entry without the run that handled it. */
const withoutRun = (entries: Entry[]) => entries.map(({ invocation: _, ...e }) => JSON.stringify(e));
const stagedIds = async (pool: pg.Pool) => (await pool.query<{ k: string }>("SELECT legacy_candidate_id || '/' || kind AS k FROM legacy_candidate_documents ORDER BY 1")).rows.map((x) => x.k);

type World = { db: Record<string, string[]>; checkpoint: Awaited<ReturnType<typeof checkpoint>>; staging: string[] };
async function twin(t: TestContext): Promise<World> {
  const { db, cli, accepted, set } = await checked(t, "dcrstwin");
  const once = await cli.run("doccopy", { extra: accepted });
  const c = once.receipt().copy!;
  assert.deepEqual([once.exit, once.receipt().status, c.handled, c.rules.staged, c.staged, c.complete], [0, "ok", DOCS, DOCS, set, true], "the uninterrupted twin stages every document");
  return { db: await comparable(db.pool), checkpoint: await checkpoint(db.pool), staging: cli.staging.contents() };
}

/**
 * The re-run resumes from the interrupted run's checkpoint and converges on the twin. `adopted` names the entries whose
 * object the interrupted run had already put: the re-run adopts them rather than staging them again.
 */
async function converges(db: Db, cli: Cli, accepted: Record<string, string>, set: string, theTwin: World, first: string, done: number, adopted: number[]) {
  const second = await cli.run("doccopy", { extra: accepted });
  const c = second.receipt().copy!;
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.deepEqual(c.checkpoint, { credit: done === 0 ? "none" : "resumed", from: done, next: DOCS }, "the re-run resumes from the first unfinished document");
  assert.deepEqual([c.handled, c.rules.staged, c.rules.adopted, c.staged, c.matchesAccepted, c.complete, c.orphans],
    [DOCS - done, DOCS - adopted.length, adopted.length, set, true, true, 0], "the re-run handles only the documents still to stage and adopts any object already put (rules count the whole checkpoint)");
  assert.equal(cli.legacyReads.length, DOCS - done, "the re-run reads from legacy only the documents it handles");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");

  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(theTwin.db), "the same tables");
  for (const n of Object.keys(theTwin.db)) assert.deepEqual(mine[n], theTwin.db[n], `${n} matches the uninterrupted twin row for row`);
  const cp = await checkpoint(db.pool);
  assert.equal(cp.rest, theTwin.checkpoint.rest, "the checkpoint's key and version match the twin's");
  assert.deepEqual(withoutRun(cp.entries), withoutRun(theTwin.checkpoint.entries.map((e) => (adopted.includes(e.index) ? { ...e, rule: "adopted" } : e))),
    "every checkpoint entry matches the twin's, an adopted object aside");
  assert.deepEqual(cp.entries.map((e) => e.invocation), [...Array(DOCS).keys()].map((i) => (i < done ? first : second.invocation)), "each entry names the run that handled it");
  assert.equal(cp.revision, theTwin.checkpoint.revision, "one checkpoint save per document, as in the twin");
  assert.deepEqual(cli.staging.contents(), theTwin.staging, "the staging bucket matches the twin's object for object");

  const before = { rows: await exact(db.pool), staging: cli.staging.contents(), puts: cli.staging.log.puts.length, reads: cli.legacyReads.length };
  const third = await cli.run("doccopy", { extra: accepted });
  assert.deepEqual([third.exit, third.receipt().status, third.receipt().copy!.handled, third.receipt().copy!.checkpoint], [0, "ok", 0, { credit: "resumed", from: DOCS, next: DOCS }],
    "a third doccopy resumes at the end");
  assert.deepEqual(await exact(db.pool), before.rows, "a third doccopy changes no row in any table, clock columns included");
  assert.deepEqual([cli.staging.contents(), cli.staging.log.puts.length, cli.legacyReads.length], [before.staging, before.puts, before.reads], "and reads no legacy object and writes no staging object");
  for (const f of cli.files()) {
    for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no person, value, object name or bucket key`);
    for (const b of [...legacy().objects.values()]) assert.ok(!f.text.includes(b.toString("base64")), `${f.name} carries no bytes`);
    if (f.name.endsWith(".receipt.json")) for (const v of RECEIPT_SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no legacy id`);
  }
}

/** The tables a copy writes, and the columns of each left out of the twin comparison (names asserted). */
const COPY_TABLES = ["public.legacy_candidate_documents", "public.legacy_document_copy_checkpoints"];

test("DOCCOPY_RESTART_PARTIAL: m4 doccopy, a staging write refused on the third document ends failed with two documents staged and checkpointed, and a re-run resumes and converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted, set } = await checked(t, "dcrspart");
  const before = await exact(db.pool);

  let puts = 0;
  const first = await cli.run("doccopy", { extra: accepted, onStagingPut: async () => { if (++puts === 3) throw new Error("staging refused the third object"); } });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m2.copy.staging"], "run 1 ends failed with m2.copy.staging");
  assert.equal((await stagedIds(db.pool)).length, 2, "exactly the two documents finished before it are staged");
  const cp = await checkpoint(db.pool);
  assert.deepEqual([cp.revision, cp.entries.map((e) => [e.index, e.rule, e.invocation])], [2, [[0, "staged", first.invocation], [1, "staged", first.invocation]]],
    "and checkpointed by run 1");
  assert.equal(cli.staging.objects.size, 2, "the refused object was not written");
  assert.deepEqual(changedTables(before, await exact(db.pool)), COPY_TABLES, "only the copy tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  cli.legacyReads.length = 0;
  await converges(db, cli, accepted, set, theTwin, first.invocation, 2, []);
});

test("DOCCOPY_RESTART_KILLED: m4 doccopy, a writer session terminated while the third document is read from legacy ends failed with writerLost, stages no row for it, and a re-run adopts its object and converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted, set } = await checked(t, "dcrskill");
  const before = await exact(db.pool);

  // Run 1: two documents are staged and checkpointed. While the third document's legacy object is read, the session
  // holding the writer lock is terminated; the object is still put in staging, but its row and checkpoint entry cannot be written.
  let reads = 0;
  let killedAt: Awaited<ReturnType<typeof terminateWriter>> | undefined;
  const first = await cli.run("doccopy", { extra: accepted, onLegacyRead: async () => { if (++reads === 3) killedAt = await terminateWriter(db.pool); } });
  assert.deepEqual([killedAt?.terminated, killedAt?.gone], [true, true], "the writer-lock holder was terminated during the third read and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"], "run 1 ends failed with writerLost");
  assert.equal((await stagedIds(db.pool)).length, 2, "exactly the two documents finished before the loss are staged");
  const cp = await checkpoint(db.pool);
  assert.deepEqual([cp.revision, cp.entries.map((e) => [e.index, e.rule, e.invocation])], [2, [[0, "staged", first.invocation], [1, "staged", first.invocation]]],
    "and checkpointed by run 1");
  assert.equal(cli.staging.objects.size, 3, "the third object reached staging without its row");
  assert.deepEqual(changedTables(before, await exact(db.pool)), COPY_TABLES);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  cli.legacyReads.length = 0;
  await converges(db, cli, accepted, set, theTwin, first.invocation, 2, [2]);
  // The columns left out of the twin comparison in the tables a copy writes, named for the evidence.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(Object.fromEntries(COPY_TABLES.map((n) => [n, skip[n] ?? []])), LEFT_OUT);
});
const LEFT_OUT: Record<string, string[]> = {
  "public.legacy_candidate_documents": ["copy_invocation", "staged_at"],
  "public.legacy_document_copy_checkpoints": ["checkpoint", "updated_at"],
};

test("DOCCOPY_RESTART_STALE: m4 doccopy, a stuck writer holding the writer lock makes the next doccopy refuse writerBusy and change nothing; that run's invocation name is refused; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted, set } = await checked(t, "dcrsstale");
  const before = { rows: await exact(db.pool), staging: cli.staging.contents() };

  const stuck = await stuckWriter(t, db);
  const busy = await cli.run("doccopy", { extra: accepted });
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any copy");
  assert.deepEqual([await exact(db.pool), cli.staging.contents(), cli.legacyReads.length], [before.rows, before.staging, 0], "a refused run reads no legacy object and changes no row or staging object");

  await stuck.crash();
  assert.equal(await writerHolders(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.run("doccopy", { extra: accepted, invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual([await exact(db.pool), cli.staging.contents()], [before.rows, before.staging], "nothing was written");

  await converges(db, cli, accepted, set, theTwin, "", 0, []);
});
