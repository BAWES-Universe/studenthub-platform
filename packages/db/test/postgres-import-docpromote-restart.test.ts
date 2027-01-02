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
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic restart safety for M-2 document promotion through the operator CLI (`m4 docpromote`), the operator write
// the other restart suites leave out (postgres-import-restart-safety: payhistory, candidatework; -write-restart-safety:
// write, staffwork; -recruit-cli-restart: recruit; -promote-restart: promote). It is not a host or process restart and
// not a real import. Each journey first runs doccheck and doccopy on synthetic legacy candidates (with fixed invocation
// names, so every database stages the same set) and links four of them to accounts, then interrupts the first
// docpromote inside this test process and runs it again with a fresh M4_INVOCATION against the same accepted copy, as
// docs/lanes/cutover/PLAN.md tells the operator to:
//   - a docpromote that fails part way (a person's promotion throws an error the CLI does not map, or the one writer
//     session is terminated between two pairs or while a pair's staged read is awaited) exits 1 with a `failed` receipt whose counts are the pairs handled
//     before it, holds exactly those pairs' promotions (each person commits on their own), and leaves no session in
//     the fixture database holding the writer lock. A lost writer stops the walk at the next pair with
//     `m4.writerLost`: the promotion commits on the document store's own sessions, so without that check it would go
//     on promoting with no writer lock. The check runs again after each staged read, so a writer lost while a read
//     is awaited never hands that pair to the promotion either;
//   - a stuck writer that still holds the one-writer lock makes the next docpromote refuse with `writerBusy` (exit 2)
//     and change nothing; reusing that run's invocation name is refused and leaves its receipt as it was;
//   - the re-run promotes only the pairs still pending, and the whole database, the live bucket and the staging bucket
//     then match a twin that ran the same doccheck, doccopy and one uninterrupted docpromote, row for row in every
//     enumerated public table and object for object;
//   - a third docpromote finds nothing pending and changes no byte of any row or object;
//   - files carry counts, digests and codes only: no legacy id, person, object name or byte.
// The twin comparison leaves out the columns the database fills from its own clock or a sequence, and the ones named
// in RANDOMIZED (the run that recorded a promotion, a random job id, the times the store stamps from the clock); every
// left-out name in the tables a promotion writes is asserted. Every other column of every table is compared as text.
// Each database, interrupted or twin, is its own (helpers/isolated-import-database): created, migrated, proven fresh,
// used by every CLI connection and the promotion's document store, and dropped afterwards. Named postgres-* so test:db
// runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (DOCPROMOTE_RESTART_RUN, `r` and ten hex digits), and every
 * database of that child is named under it, so the harness can drop what a child killed by its timeout left behind
 * without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.DOCPROMOTE_RESTART_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("DOCPROMOTE_RESTART_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `dprs_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (DOCPROMOTE_RESTART_LEDGER, only with a run name): before each CREATE the suite appends
 * `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the databases this
 * run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.DOCPROMOTE_RESTART_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("DOCPROMOTE_RESTART_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * DOCPROMOTE_RESTART_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a CREATE's
 * commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.DOCPROMOTE_RESTART_RECORD_DELAY_MS ?? 0);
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
/** Fixed in every database, so the staged rows and object keys are the same in the twin. */
const GENERATION = "5b0d7c2a-3e41-4f6a-9d18-7a2c4e6b8f01";
const TARGET_ID = "a4c1e7f2-9b3d-4e58-8a26-1f0b7d3c5e94";
const CHECK_INVOCATION = "0f2c8e41-6a3b-4d57-9e18-2b7c5d9a4f60", COPY_INVOCATION = "1e3d9f52-7b4c-4e68-8f29-3c8d6e0b5a71";
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
/** The legacy id block: each database is fresh, so the fixed block is free in both. */
const C = 930_000_000_000, R = "dprstrt1";
const id = (n: number) => String(C + n);
/** The candidates that get linked accounts, in the order docpromote walks them. */
const LINKED = [0, 1, 2, 3] as const;
const principalOf = (n: number) => `dps-${R}-${n}-principal`;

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
 * Columns two databases never agree on although no default fills them: the run that recorded a promotion (each run has
 * a fresh invocation name; the accepted copy it names is fixed and compared), and the values the store draws at random
 * or stamps from the clock in its own statements (packages/private-documents/src/legacy-promotion.ts).
 */
const RANDOMIZED: Record<string, string[]> = {
  "public.candidate_document_store_authority": ["first_write_at"],
  "public.civil_id_ocr_jobs": ["created_at", "id", "not_before", "updated_at"],
  "public.legacy_document_promotions": ["invocation"],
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
/** Four candidates: 0 with a photo, a CV and a civil ID front; 1 to 3 with a photo and a CV. Nine (person, kind) pairs. */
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
      candidate_phone: `+9655${String(C + n).slice(-7)}`, profile_url: `dps-${R}-${n}`, candidate_civil_id: `2${String(C + n).slice(-11)}`, candidate_civil_need_verification: 0,
      candidate_email: `dps-${R}-${n}@example.invalid`, candidate_email_verification: 1,
      candidate_personal_photo: `${photo}.png`, candidate_resume: `${cv}.pdf`, candidate_civil_photo_front: front ? `${front}.png` : null, candidate_civil_photo_back: null,
    };
  };
  const candidate = LINKED.map((n) => person(n));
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
const PAIRS = 9;
/** What no file may carry: names, values, object names and bucket keys. */
const SECRETS = ["Restart Person", "@example.invalid", "+9655", `dps-${R}`, "2000-01-15", `National ${R}`, objectName(""), "candidate-profile-photos/", "candidate-resume/", "photos/"];
/** What no receipt may carry either: a legacy id or a person (the private reports name the selected documents by legacy id). */
const RECEIPT_SECRETS = LINKED.flatMap((n) => [id(n), principalOf(n)]);

type PromoterWrap = (p: NonNullable<CliDeps["promoter"]> extends (e: never) => infer P ? P : never) => NonNullable<CliDeps["promoter"]> extends (e: never) => infer P ? P : never;

/** The CLI on one database, with its own three in-memory buckets, an optional wrapped promoter and invocation name. */
function cliOn(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "docpromote-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  const world = legacy();
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-19T01:00:00.000Z", finishedAt: "2026-12-19T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION }, lock, tables: { candidate: world.sources.candidate!.length } }));
  const staging = memoryBucket(), live = memoryBucket();
  const legacyBucket: LegacyObjectReader = {
    read: async (key, max) => { const o = world.objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
  };
  const run = async (mode: string, opts: { extra?: Record<string, string>; wrap?: PromoterWrap; invocation?: string; onStagingRead?: () => Promise<void> } = {}) => {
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
      bucket: () => legacyBucket,
      // A hook awaited inside each staged object read, for the journey that loses the writer while a read is awaited.
      staging: () => (opts.onStagingRead ? { ...staging.staging, read: async (k, m, signal) => { await opts.onStagingRead!(); return staging.staging.read(k, m, signal); } } : staging.staging),
      promoter: (e) => {
        const partitions = new PostgresDocumentPartitions(db.own(e.M4_DATABASE_URL));
        const promotion = new LegacyDocumentPromotion({ partitions, objects: live.live, orgId: LIVE.org, now: () => Date.parse(NOW) });
        const p = { promote: (who: string, s: Parameters<LegacyDocumentPromotion["promote"]>[1], b: Buffer, binding: Parameters<LegacyDocumentPromotion["promote"]>[3]) => promotion.promote(who, s, b, binding),
          close: async () => { await partitions.close(); } };
        return opts.wrap ? opts.wrap(p) : p;
      },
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
  return { run, files, staging, live };
}
type Cli = ReturnType<typeof cliOn>;

/** A fresh database of its own: staging marker with both document destinations, doccheck and doccopy, then four linked accounts. */
async function staged(t: TestContext, label: string): Promise<{ db: Db; cli: Cli; accepted: Record<string, string> }> {
  const db = await ownDatabase(t, label);
  await db.pool.query(`INSERT INTO legacy_import_target (environment, target_id, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5, $6)`, [TARGET_ID, STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  const cli = cliOn(t, db);
  const check = await cli.run("doccheck", { invocation: CHECK_INVOCATION });
  assert.deepEqual([check.exit, check.receipt().documents!.checked], [0, PAIRS], "the doccheck admits every document");
  const copy = await cli.run("doccopy", { invocation: COPY_INVOCATION, extra: { M4_ACCEPTED_DOCCHECK: CHECK_INVOCATION } });
  assert.deepEqual([copy.exit, copy.receipt().copy!.complete], [0, true], "the doccopy stages every document");
  for (const n of LINKED) {
    await db.pool.query("INSERT INTO principals (id) VALUES ($1)", [principalOf(n)]);
    await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(n), id(n), "a".repeat(64)]);
  }
  return { db, cli, accepted: { M4_ACCEPTED_DOCCOPY: COPY_INVOCATION, M4_EXPECTED_STAGED: check.receipt().documents!.set! } };
}

const promotedPairs = async (pool: pg.Pool) => (await pool.query<{ p: string }>("SELECT principal_id || '/' || kind AS p FROM legacy_document_promotions ORDER BY 1")).rows.map((x) => x.p);
/** The (person, kind) pairs in the order docpromote walks them (C order of principal, then kind). */
const WALK = LINKED.flatMap((n) => (n === 0 ? ["civil-id-front", "personal-photo", "resume"] : ["personal-photo", "resume"]).map((k) => `${principalOf(n)}/${k}`));

type World = { db: Record<string, string[]>; live: string[]; staging: string[] };
async function twin(t: TestContext): Promise<World> {
  const { db, cli, accepted } = await staged(t, "dprstwin");
  const once = await cli.run("docpromote", { extra: accepted });
  assert.deepEqual([once.exit, once.receipt().status], [0, "ok"], "the uninterrupted twin completes");
  assert.equal(once.receipt().docPromotion!.rules.promoted, PAIRS, "the twin promotes every pair");
  return { db: await comparable(db.pool), live: cli.live.contents(), staging: cli.staging.contents() };
}

async function converges(db: Db, cli: Cli, accepted: Record<string, string>, theTwin: World, rerun: number) {
  const second = await cli.run("docpromote", { extra: accepted });
  const p = second.receipt().docPromotion!;
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.deepEqual([p.handled, p.rules.promoted, p.complete, p.bounded], [rerun, rerun, true, false], "the re-run promotes only the pairs still pending");
  assert.deepEqual(Object.entries(p.rules).filter(([k, n]) => k !== "promoted" && n !== 0), [], "and meets no other outcome");
  assert.deepEqual(await promotedPairs(db.pool), [...WALK].sort(), "every pair is promoted once");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(theTwin.db), "the same tables");
  for (const n of Object.keys(theTwin.db)) assert.deepEqual(mine[n], theTwin.db[n], `${n} matches the uninterrupted twin row for row`);
  assert.deepEqual(cli.live.contents(), theTwin.live, "the live bucket matches the twin's object for object");
  assert.deepEqual(cli.staging.contents(), theTwin.staging, "the staging bucket matches the twin's object for object");
  const before = { rows: await exact(db.pool), live: cli.live.contents(), puts: cli.live.log.puts.length };
  const third = await cli.run("docpromote", { extra: accepted });
  assert.deepEqual([third.exit, third.receipt().status, third.receipt().docPromotion!.handled], [0, "ok", 0], "a third docpromote finds nothing pending");
  assert.deepEqual(await exact(db.pool), before.rows, "a third docpromote changes no row in any table, clock columns included");
  assert.deepEqual([cli.live.contents(), cli.live.log.puts.length], [before.live, before.puts], "and writes no live object");
  for (const f of cli.files()) {
    for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no person, value, object name or bucket key`);
    if (f.name.endsWith(".receipt.json")) for (const v of RECEIPT_SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no legacy id or person`);
  }
}

/** The tables a promotion writes, and the columns of each left out of the twin comparison (names asserted). */
const PROMOTION_TABLES = ["public.candidate_document_ids", "public.candidate_document_object_reservations", "public.candidate_document_partitions",
  "public.candidate_document_slots", "public.candidate_document_store_authority", "public.civil_id_ocr_jobs", "public.legacy_document_promotions"];

test("DOCPROMOTE_RESTART_PARTIAL: m4 docpromote, a promotion that throws after three pairs were promoted ends failed with their counts, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await staged(t, "dprspart");
  const before = await exact(db.pool);

  // Run 1: person 0's three pairs are promoted (each person commits on their own); the fourth pair's promotion throws.
  let calls = 0;
  const first = await cli.run("docpromote", { extra: accepted, wrap: (p) => ({ ...p, promote: async (...a) => {
    if (++calls === 4) throw new Error("interrupted before the fourth pair");
    return p.promote(...a);
  } }) });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m2.promote"], "run 1 ends failed with m2.promote");
  assert.deepEqual([r1.docPromotion!.handled, r1.docPromotion!.rules.promoted, r1.docPromotion!.complete], [4, 3, false], "the failed receipt counts the pairs handled before it");
  assert.deepEqual(await promotedPairs(db.pool), WALK.slice(0, 3), "exactly person 0's pairs are promoted");
  assert.deepEqual(changedTables(before, await exact(db.pool)), PROMOTION_TABLES, "only the promotion tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await converges(db, cli, accepted, theTwin, PAIRS - 3);
});

test("DOCPROMOTE_RESTART_KILLED: m4 docpromote, a writer session terminated after three pairs stops the walk at the next pair with writerLost, promotes nothing after it, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await staged(t, "dprskill");
  const before = await exact(db.pool);

  // Run 1: once the third pair is promoted, the session holding the writer lock is terminated. The promotion commits on
  // the document store's own sessions, so only the writer check before each pair stops the walk.
  let calls = 0;
  let killedAt: Awaited<ReturnType<typeof terminateWriter>> | undefined;
  const first = await cli.run("docpromote", { extra: accepted, wrap: (p) => ({ ...p, promote: async (...a) => {
    const outcome = await p.promote(...a);
    if (++calls === 3) killedAt = await terminateWriter(db.pool);
    return outcome;
  } }) });
  assert.deepEqual([killedAt?.terminated, killedAt?.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"], "run 1 ends failed with writerLost");
  assert.deepEqual([calls, r1.docPromotion!.handled, r1.docPromotion!.rules.promoted], [3, 3, 3], "no pair is handed to the promotion after the writer is lost");
  assert.deepEqual(await promotedPairs(db.pool), WALK.slice(0, 3), "exactly the three pairs promoted before the loss are held");
  assert.deepEqual(changedTables(before, await exact(db.pool)), PROMOTION_TABLES);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await converges(db, cli, accepted, theTwin, PAIRS - 3);
  // The columns left out of the twin comparison in the tables a promotion writes, named for the evidence.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(Object.fromEntries(PROMOTION_TABLES.map((n) => [n, skip[n] ?? []])), LEFT_OUT);
});
const LEFT_OUT: Record<string, string[]> = {
  "public.candidate_document_ids": [],
  "public.candidate_document_object_reservations": ["reserved_at"],
  "public.candidate_document_partitions": [],
  "public.candidate_document_slots": ["first_held_at", "updated_at"],
  "public.candidate_document_store_authority": ["first_write_at", "switched_at"],
  "public.civil_id_ocr_jobs": ["created_at", "id", "not_before", "updated_at"],
  "public.legacy_document_promotions": ["invocation", "promoted_at"],
};

test("DOCPROMOTE_RESTART_READLOST: m4 docpromote, a writer session terminated while the fourth pair's staged read is awaited ends failed with writerLost, never hands that pair to the promotion, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await staged(t, "dprsread");
  const before = await exact(db.pool);

  // Run 1: three pairs are promoted. The fourth pair passes the writer check, then its staged read is held while the
  // session holding the writer lock is terminated; the read then returns the right bytes.
  let reads = 0, calls = 0;
  let killedAt: Awaited<ReturnType<typeof terminateWriter>> | undefined;
  const first = await cli.run("docpromote", { extra: accepted,
    onStagingRead: async () => { if (++reads === 4) killedAt = await terminateWriter(db.pool); },
    wrap: (p) => ({ ...p, promote: async (...a) => { calls++; return p.promote(...a); } }) });
  assert.deepEqual([killedAt?.terminated, killedAt?.gone], [true, true], "the writer-lock holder was terminated during the fourth read and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"], "run 1 ends failed with writerLost");
  assert.deepEqual([reads, calls, r1.docPromotion!.handled, r1.docPromotion!.rules.promoted], [4, 3, 4, 3], "the pair whose read outlived the writer is never handed to the promotion");
  assert.deepEqual(await promotedPairs(db.pool), WALK.slice(0, 3), "exactly the three pairs promoted before the loss are held");
  assert.deepEqual(changedTables(before, await exact(db.pool)), PROMOTION_TABLES);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await converges(db, cli, accepted, theTwin, PAIRS - 3);
});

test("DOCPROMOTE_RESTART_STALE: m4 docpromote, a stuck writer holding the writer lock makes the next docpromote refuse writerBusy and change nothing; that run's invocation name is refused; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await staged(t, "dprsstale");
  const before = { rows: await exact(db.pool), live: cli.live.contents() };

  const stuck = await stuckWriter(t, db);
  const busy = await cli.run("docpromote", { extra: accepted });
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any promotion");
  assert.deepEqual([await exact(db.pool), cli.live.contents()], [before.rows, before.live], "a refused run changes no row and no live object");

  await stuck.crash();
  assert.equal(await writerHolders(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.run("docpromote", { extra: accepted, invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual([await exact(db.pool), cli.live.contents()], [before.rows, before.live], "nothing was written");

  await converges(db, cli, accepted, theTwin, PAIRS);
});
