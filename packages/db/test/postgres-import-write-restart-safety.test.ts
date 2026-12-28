import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_LOCK_KEY, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Report, M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic restart safety for the two operator CLI writes the M-7 suite leaves out: `m4 write` (M-4, after plan and
// keycheck) and `m4 staffwork` (M-5 staff time). It is not a host or process restart and not a real import: each journey
// interrupts the first run inside this test process, then runs the same command again with a fresh M4_INVOCATION, as
// docs/lanes/cutover/PLAN.md tells the operator to:
//   - a write that fails part way (a store call that commits part of its rows and then throws an error the CLI does not
//     map, or the one writer session terminated while its transaction waits on a row lock) exits 1 with a `failed`
//     receipt naming the steps it could not confirm, holds only what committed, and leaves no session in the fixture
//     database holding the writer lock;
//   - a stuck writer that still holds the one-writer lock makes the next run refuse with `writerBusy` (exit 2) and change
//     nothing; reusing the crashed run's invocation name is refused with `invocationUsed` and leaves that run's receipt
//     as it was; a fresh name runs;
//   - the re-run completes with no conflict and no refused row, the id map has no duplicate legacy row, and the whole
//     database then matches a twin database that ran the same command once without interruption, row for row in every
//     enumerated public table (pg_tables);
//   - a third run writes nothing: every row of every table is byte-identical before and after, except the target's
//     latest-write stamp (legacy_import_last_write, 0665), which every write sets to its own invocation: it is asserted
//     to name run 2, then run 3, as ok;
//   - receipts carry counts and codes only: no legacy id, value, person or address.
// The twin comparison leaves out only the columns the database fills from its own clock or a sequence on an imported
// row (their names are asserted); a clock-default column the import writes itself (a legacy time, or the run's fixed
// clock where legacy has none) stays in the comparison, and writes each platform id the import draws at random as the legacy row it stands for, wherever it
// appears, because two databases can never agree on those. Every other column of every table is compared as text.
// Each database, interrupted or twin, is its own (helpers/isolated-import-database): created, migrated, proven fresh,
// used by every CLI connection and dropped afterwards. Both are seeded with the same fixed ids.
// Test-only: no store or CLI code is changed; the interruption is a wrapped target or the termination of the one session
// that holds the writer lock. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;
const OPERATOR = "import-operator-write-restart";
const TARGET_ID = "4c1e7a2d-3b5f-4e60-9a71-8d2c3b4a5f61";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);

/** Holders of the CLI's writer lock in the fixture database only (advisory locks are per database; pg_locks lists the whole server). */
const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const WRITER_HELD = `l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = ${THIS_DATABASE}
  AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`;
const writerHolders = async (pool: pg.Pool) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l WHERE ${WRITER_HELD}`)).rows[0]!.n;
/**
 * The writer lock holders once a session has ended: a CLI run that returned, or a crashed writer. The server can list a
 * just-destroyed session's lock for a moment after the client is gone, so this polls for up to 2 seconds (as
 * postgres-import-recruit-cli-restart does) before it reports what is still held.
 */
async function writerHoldersAfterExit(pool: pg.Pool): Promise<number> {
  let n = await writerHolders(pool);
  for (let i = 0; i < 40 && n !== 0; i++) { await new Promise((r) => setTimeout(r, 50)); n = await writerHolders(pool); }
  return n;
}

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  // Every write stamps the latest-write row (0665) and its legacy access handoff (0417) with its own invocation;
  // callers assert the latest-write row on its own.
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('legacy_import_last_write', 'legacy_access_handoff') ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
const changedTables = (a: Record<string, string[]>, b: Record<string, string[]>) => Object.keys(b).filter((n) => JSON.stringify(a[n]) !== JSON.stringify(b[n])).sort();

/**
 * Clock-default columns the import writes itself on every imported row, so they stay in the twin comparison: legacy
 * times, or the run's fixed clock (`now`) where legacy has none (contact-import.ts, store-import.ts), and the stand-up
 * question and answer times (postgres-work-import.ts importStandupQuestions, importStandupAnswers).
 */
const IMPORT_WRITTEN: Record<string, readonly string[]> = {
  "public.company_contacts": ["created_at", "updated_at"],
  "public.organization_stores": ["created_at", "updated_at"],
  "public.work_standup_answers": ["created_at"],
  "public.work_standup_questions": ["created_at", "updated_at"],
};
/** Every clock- or sequence-default column per public table, as the database reports them. */
async function defaultedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ t: string; cols: string[] }>(`SELECT format('%I.%I', table_schema, table_name) AS t, array_agg(column_name::text ORDER BY column_name) AS cols
    FROM information_schema.columns WHERE table_schema = 'public'
      AND (is_identity = 'YES' OR column_default ~* '(now\\(\\)|clock_timestamp\\(\\)|current_timestamp|transaction_timestamp|statement_timestamp|localtimestamp|nextval\\()')
    GROUP BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.cols]));
}
/** The columns left out of the twin comparison: clock- or sequence-filled on an imported row, or sealed with a fresh nonce. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const defaulted = await defaultedColumns(pool);
  // Every column the import is said to write itself really has a clock default: otherwise the list is stale.
  for (const [t, cols] of Object.entries(IMPORT_WRITTEN)) for (const c of cols) assert.ok(defaulted[t]?.includes(c), `${t}.${c} is a clock-default column`);
  const tables = new Set([...Object.keys(defaulted), ...Object.keys(RANDOMIZED)]);
  return Object.fromEntries([...tables].map((t) => [t, [...(defaulted[t] ?? []).filter((c) => !(IMPORT_WRITTEN[t] ?? []).includes(c)), ...(RANDOMIZED[t] ?? [])].sort()]));
}
/**
 * Columns sealed with a fresh nonce, or stamped from the clock by an UPDATE rather than a default, so two databases never
 * agree on them: a staged civil number's ciphertext (the keyed hash of the same number, civil_number_hash, stays in the
 * comparison), and the keycheck's sealed check value and the time it was set (keycheck runs once per database, before
 * any write, in both).
 */
const RANDOMIZED: Record<string, string[]> = {
  "public.legacy_candidate_contacts": ["civil_number_ciphertext"],
  "public.legacy_import_target": ["civil_key_check", "civil_key_check_set_at"],
  // The latest write's invocation (0665): each database's own run; its status stays in the comparison.
  "public.legacy_import_last_write": ["invocation"],
  // The legacy access handoff (0417) names the same invocation, and when it was reconciled and activated.
  "public.legacy_access_handoff": ["reconciled_invocation", "reconciled_at", "activated_invocation", "activated_at"],
};

/**
 * Platform ids the import draws at random, each with a name for the legacy row it stands for: every id map row's platform
 * id (by entity, legacy table and legacy id), and the id of every row of a public table that carries its own legacy_ref.
 */
async function randomIds(pool: pg.Pool): Promise<{ id: string; name: string }[]> {
  const { rows: maps } = await pool.query<{ id: string; name: string }>(
    "SELECT platform_id::text AS id, format('<%s:%s:%s>', entity, legacy_table, legacy_id) AS name FROM legacy_id_maps WHERE platform_id IS NOT NULL");
  const { rows: refTables } = await pool.query<{ t: string }>(`SELECT format('%I.%I', c.table_schema, c.table_name) AS t FROM information_schema.columns c
    JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name AND i.column_name = 'id'
    JOIN pg_tables p ON p.schemaname = c.table_schema AND p.tablename = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'legacy_ref' ORDER BY 1`);
  const refs = (await Promise.all(refTables.map(async ({ t }) =>
    (await pool.query<{ id: string; name: string }>(`SELECT id::text AS id, format('<%s:%s>', $1::text, legacy_ref) AS name FROM ${t} WHERE legacy_ref IS NOT NULL`, [t])).rows))).flat();
  // Only drawn ids (UUIDs); a platform id that is the legacy id itself (a person snapshot) is the same in both databases.
  return [...maps, ...refs].filter((x) => UUID_TEXT.test(x.id));
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Every public table's rows as text, without the clock- and sequence-filled columns, with each random platform id written as its legacy row. */
async function comparable(pool: pg.Pool): Promise<Record<string, string[]>> {
  const skip = await generatedColumns(pool);
  const ids = await randomIds(pool);
  const named = (text: string) => ids.reduce((acc, x) => acc.replaceAll(x.id, x.name), text);
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [skip[t] ?? []])).rows.map((x) => named(x.r)).sort()] as const)));
}

/** Run 2 matches the twin in every table, and run 3 changes no byte of any row. */
async function convergedAndStill(db: Db, twin: Record<string, string[]>, third: () => Promise<void>) {
  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(twin), "the same tables");
  for (const n of Object.keys(twin)) assert.deepEqual(mine[n], twin[n], `${n} matches the uninterrupted twin row for row`);
  const before = await exact(db.pool);
  await third();
  assert.deepEqual(await exact(db.pool), before, "a third run changes no row in any table, clock columns included");
}

/**
 * The intended writer: the one session in the fixture database that holds the CLI's writer lock, once it waits on a row
 * lock while running a statement that matches `pattern`. Then the session is terminated; the result says whether
 * termination succeeded and the session is gone.
 */
async function terminateWriterWhenBlocked(pool: pg.Pool, pattern: RegExp) {
  for (let i = 0; i < 400; i++) {
    const { rows } = await pool.query<{ pid: number; query: string; waiting: boolean }>(`SELECT a.pid, a.query, a.wait_event_type = 'Lock' AND a.state = 'active' AS waiting
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid WHERE a.datname = current_database() AND ${WRITER_HELD}`);
    assert.ok(rows.length <= 1, "at most one session holds the writer lock");
    const w = rows[0];
    if (w?.waiting && pattern.test(w.query)) {
      const { rows: [done] } = await pool.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [w.pid]);
      let gone = false;
      for (let j = 0; j < 200 && !gone; j++) {
        gone = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [w.pid])).rowCount === 0;
        if (!gone) await new Promise((r) => setTimeout(r, 10));
      }
      return { query: w.query.trim().slice(0, 40), terminated: done!.ok, gone };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the writer never waited on the held row");
}

/** A second session that blocks the writer on one row (FOR UPDATE) when asked, rolled back and closed afterwards. */
async function blocker(t: TestContext, db: Db) {
  const client = new pg.Client({ connectionString: db.url });
  client.on("error", () => undefined);
  t.after(() => client.end().catch(() => undefined));
  await client.connect();
  return client;
}

/** A stuck writer: another session of the fixture database that holds the CLI's writer lock until it is terminated. */
async function stuckWriter(t: TestContext, db: Db) {
  const client = await blocker(t, db);
  const { rows: [held] } = await client.query<{ held: boolean }>(`SELECT pg_try_advisory_lock(${WRITER_LOCK_KEY}) AS held`);
  const { rows: [me] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  assert.equal(held!.held, true);
  return { crash: async () => {
    await db.pool.query("SELECT pg_terminate_backend($1)", [me!.pid]);
    for (let j = 0; j < 200 && (await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [me!.pid])).rowCount !== 0; j++) await new Promise((r) => setTimeout(r, 10));
  } };
}

/** `store` with some methods replaced; every other method still runs on the store itself (a class instance's methods are not own properties, so a spread would lose them). */
function override<T extends object>(store: T, methods: Partial<T>): T {
  return new Proxy(store, { get: (target, key) => {
    if (key in methods) return (methods as Record<PropertyKey, unknown>)[key];
    const value = Reflect.get(target, key, target) as unknown;
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
  } });
}

/** The id map has at most one row per legacy row and entity. */
async function noDuplicateMaps(pool: pg.Pool) {
  const { rows } = await pool.query("SELECT legacy_table, legacy_id, entity, count(*)::int AS n FROM legacy_id_maps GROUP BY 1, 2, 3 HAVING count(*) > 1");
  assert.deepEqual(rows, [], "no legacy row is mapped twice");
}

// ---------------------------------------------------------------------------------------------------------------------
// M-4 write

const C = 910_000_000_000, R = "wrstart1";
const KEYS = { digest: createHash("sha256").update("write-restart:digest").digest(), civilId: createHash("sha256").update("write-restart:civil").digest() };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
const ACTOR = createHash("sha256").update("legacy-import:write-restart").digest("hex");
const M4_NOW = "2026-12-11T06:00:00.000Z";

/** Legacy-shaped rows for every M-4 table, all clean, with fixed ids so both databases plan the same rows. */
function m4Legacy(): Record<M4Table, Row[]> {
  const c = C, r = R;
  return {
    country: [{ country_id: c, country_name_en: `Country ${r}`, country_nationality_name_en: `National ${r}` }],
    currency: [{ currency_id: c, title: `Dinar ${r}`, code: "WRS", currency_symbol: "KD", decimal_place: 3, status: 1, datetime: "2020-01-01 10:00:00" }],
    bank: [{ bank_id: c, bank_name: `Bank ${r}`, bank_swift_code: null, bank_iban_code: null, bank_code_abk: null, bank_transfer_type: null, deleted: 0 }],
    tag: [{ tag_id: c, tag: `Tag ${r}`, created_at: "2020-01-01 10:00:00", updated_at: "2020-01-01 10:00:00" }],
    brand: [{ brand_uuid: `${r}-b1`, company_id: c, brand_name_en: `Brand ${r}`, brand_created_datetime: null, brand_updated_datetime: null }],
    mall: [{ mall_uuid: `${r}-m1`, mall_name_en: `Mall ${r}`, mall_created_datetime: null, mall_updated_datetime: null }],
    university: [{ university_id: c, university_name_en: `University ${r}`, university_created_at: null, university_updated_at: null, deleted: 0 }],
    area: [{ area_uuid: `${r}-a1`, area_name_en: `Area ${r}`, area_created_at: null, area_updated_at: null }],
    company: [
      { company_id: c, parent_company_id: null, deleted: 0, company_name: `Company ${r}` },
      { company_id: c + 1, parent_company_id: c, deleted: 0, company_name: `Branch ${r}` },
    ],
    store: [
      { store_id: c, company_id: c + 1, brand_uuid: null, mall_uuid: `${r}-m1`, store_name: `Store A ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
      { store_id: c + 1, company_id: c, brand_uuid: `${r}-b1`, mall_uuid: null, store_name: `Store B ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
      { store_id: c + 2, company_id: c, brand_uuid: null, mall_uuid: null, store_name: `Store C ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
    ],
    store_manager: [],
    contact: [
      { contact_uuid: `${r}-p1`, contact_name: `Person ${r}`, contact_email: `p1-${r}@example.invalid`, deleted: 0 },
      { contact_uuid: `${r}-p2`, contact_name: `Member ${r}`, contact_email: `p2-${r}@example.invalid`, deleted: 0 },
    ],
    company_contact: [
      { company_contact_uuid: `${r}-l1`, contact_uuid: `${r}-p1`, company_id: c + 1, contact_position: "Manager", allow_access: 0, created_at: null, updated_at: null },
      { company_contact_uuid: `${r}-l2`, contact_uuid: `${r}-p2`, company_id: c, contact_position: null, allow_access: 0, created_at: null, updated_at: null },
    ],
    contact_email: [{ email_uuid: `${r}-e1`, contact_uuid: `${r}-p1`, email_address: `p1-${r}@example.invalid`, email_created_datetime: null }],
    contact_phone: [{ phone_uuid: `${r}-t1`, contact_uuid: `${r}-p1`, phone_number: "+96550000001", phone_created_datetime: null }],
    candidate: [
      { candidate_id: c, deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en", country_id: c, university_id: c, candidate_area_uuid: `${r}-a1`,
        candidate_phone: "+96550000002", profile_url: `wr-${c}`, candidate_civil_id: String(c), candidate_civil_need_verification: 0,
        candidate_email: `s-${r}@example.invalid`, candidate_email_verification: 1 },
      { candidate_id: c + 1, deleted: 0, candidate_name: "Other Person", candidate_language_pref: "en", country_id: c, university_id: c, candidate_area_uuid: `${r}-a1`,
        candidate_phone: "+96550000003", profile_url: `wr-${c + 1}`, candidate_civil_id: String(c + 1), candidate_civil_need_verification: 0,
        candidate_email: `o-${r}@example.invalid`, candidate_email_verification: 1 },
    ],
  };
}
const M4_VALUES = [`Country ${R}`, `Company ${R}`, `Branch ${R}`, `Store A ${R}`, `Person ${R}`, "Test Person", "Other Person", "@example.invalid", "+965", "Manager", `wr-${C}`];

/** M-4's steps in run order. */
const STEPS = ["catalogue.country", "catalogue.currency", "catalogue.bank", "catalogue.tag", "catalogue.brand", "catalogue.mall", "catalogue.university", "catalogue.area",
  "company", "brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"];

/** A fresh database of its own with the operator organization and the staging marker. */
async function m4Seeded(t: TestContext, label: string): Promise<Db> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await db.pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  return db;
}

type Wrap = (target: WriteTarget) => WriteTarget;
/** The M-4 CLI on one database: plan once, keycheck once, then `write` with an optional wrapped target and invocation name. */
async function m4Cli(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "write-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-11T01:00:00.000Z", finishedAt: "2026-12-11T01:05:00.000Z", totalRows: 1 }));
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"), M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  const reads: string[] = [];
  const run = async (mode: string, opts: { extra?: Record<string, string>; wrap?: Wrap; invocation?: string } = {}) => {
    const invocation = opts.invocation ?? randomUUID();
    const d: CliDeps = {
      env: { ...env, ...opts.extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (sql) => { const table = /FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table; reads.push(table); return m4Legacy()[table]; } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => (opts.wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, OPERATOR,
        { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") })),
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(M4_NOW),
      log: () => undefined,
      error: () => undefined,
    };
    reads.length = 0;
    const exit = await main([mode], d);
    const file = (what: "receipt" | "report") => path.join(dir, "out", `${invocation}.${mode}.${what}.json`);
    return { exit, invocation, receiptText: existsSync(file("receipt")) ? readFileSync(file("receipt"), "utf8") : undefined,
      receipt: () => JSON.parse(readFileSync(file("receipt"), "utf8")) as M4Receipt, report: () => JSON.parse(readFileSync(file("report"), "utf8")) as M4Report };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  const plan = await run("plan");
  assert.equal(plan.exit, 0);
  assert.equal((await run("keycheck")).exit, 0);
  const expected = plan.receipt().plan!;
  const write = (opts: { wrap?: Wrap; invocation?: string } = {}) => run("write", { ...opts, extra: { M4_EXPECTED_PLAN: expected } });
  return { write, files, reads };
}

/** Per step: [inserted + merged + adopted, unchanged], with no conflict and no refused row. */
function writes(report: M4Report): Record<string, [number, number]> {
  for (const s of report.steps) assert.deepEqual([s.write!.conflicts, s.write!.refused], [[], {}], `${s.step}: no conflict and no refused row`);
  return Object.fromEntries(report.steps.map((s) => [s.step, [s.write!.inserted + s.write!.merged + s.write!.adopted, s.write!.unchanged]]));
}
const allNew = (report: M4Report): Record<string, [number, number]> => Object.fromEntries(report.steps.map((s) => [s.step, [s.mapped, 0]]));
const allUnchanged = (report: M4Report): Record<string, [number, number]> => Object.fromEntries(report.steps.map((s) => [s.step, [0, s.mapped]]));

/** The twin: plan, keycheck and one uninterrupted write on a database of its own; its comparable snapshot. */
async function m4Twin(t: TestContext) {
  const twin = await m4Seeded(t, "wrtwin");
  const once = await (await m4Cli(t, twin)).write();
  assert.deepEqual([once.exit, once.receipt().status], [0, "ok"]);
  const report = once.report();
  assert.deepEqual(report.steps.map((s) => s.step), STEPS);
  assert.deepEqual(writes(report), allNew(report), "the twin imports every mapped row once");
  return await comparable(twin.pool);
}

/** Run 2 completes with no conflict, converges on the twin, and run 3 writes nothing; receipts carry counts only. */
async function m4Converges(db: Db, cli: Awaited<ReturnType<typeof m4Cli>>, twin: Record<string, string[]>, rerun: (report: M4Report) => Record<string, [number, number]>) {
  const second = await cli.write();
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.deepEqual(writes(second.report()), rerun(second.report()));
  assert.deepEqual([...cli.reads].sort(), Object.keys(m4Legacy()).sort(), "the re-run reads each legacy table exactly once");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  await noDuplicateMaps(db.pool);
  const lastWrite = async () => (await db.pool.query("SELECT invocation::text AS invocation, status FROM legacy_import_last_write")).rows;
  assert.deepEqual(await lastWrite(), [{ invocation: second.invocation, status: "ok" }], "run 2 is the target's latest write, ok");
  await convergedAndStill(db, twin, async () => {
    const third = await cli.write();
    assert.deepEqual([third.exit, third.receipt().status], [0, "ok"]);
    assert.deepEqual(writes(third.report()), allUnchanged(third.report()));
    assert.deepEqual(await lastWrite(), [{ invocation: third.invocation, status: "ok" }], "run 3 is then the latest write, ok");
  });
  for (const f of cli.files().filter((x) => x.name.endsWith(".receipt.json"))) {
    for (const v of [...M4_VALUES, R, String(C)]) assert.ok(!f.text.includes(v), `${f.name} carries no legacy id or value`);
  }
}

test("WRITE_RESTART_PARTIAL m4 write: a store call that commits its first store and then throws an unmapped error ends failed with the later steps unconfirmed, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await m4Twin(t);
  const db = await m4Seeded(t, "wrpart");
  const cli = await m4Cli(t, db);
  const before = await exact(db.pool);

  // Run 1: catalogues, companies and brand links commit; the stores call commits the first store as its own call, then throws.
  let committed = 0;
  const first = await cli.write({ wrap: (target) => ({ ...target, writers: () => {
    const w = target.writers();
    return override(w, { stores: async (rows, now) => {
      const r = await w.stores(rows.slice(0, 1), now);
      committed = r.inserted;
      throw new Error("interrupted after the first store");
    } });
  } }) });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.failed"], "an unmapped error prints the fixed code only");
  assert.deepEqual(r1.steps.map((s) => s.step), STEPS.slice(0, 10), "the confirmed steps, in order");
  assert.deepEqual(r1.unconfirmed, ["store", "company_contact", "legacy_access", "candidate", "candidate_contact"], "the first unconfirmed step may have committed in part");
  assert.equal(committed, 1);
  const { rows: stores } = await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_id_maps WHERE legacy_table = 'store'");
  assert.deepEqual(stores, [{ n: 1 }], "exactly the one committed store is mapped");
  const { rows: people } = await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_id_maps WHERE legacy_table IN ('company_contact', 'candidate')");
  assert.deepEqual(people, [{ n: 0 }], "no later step wrote");
  assert.ok(changedTables(before, await exact(db.pool)).includes("public.legacy_id_maps"));
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await m4Converges(db, cli, twin, (report) => Object.fromEntries(report.steps.map((s) => [s.step,
    STEPS.indexOf(s.step) < 10 ? [0, s.mapped] : s.step === "store" ? [s.mapped - 1, 1] : [s.mapped, 0]])));
});

test("WRITE_RESTART_KILLED m4 write: a writer session terminated while its stores transaction waits on a row lock ends failed with writerLost, holds no store, releases the writer lock, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await m4Twin(t);
  const db = await m4Seeded(t, "wrkill");
  const beforeAll = await exact(db.pool);
  const cli = await m4Cli(t, db);
  const client = await blocker(t, db);

  // Run 1: companies commit; then a second session holds the branch organization's row, so the stores write (which must
  // key-share-lock each store's organization) waits inside its transaction, and the writer session is terminated there.
  let killer: ReturnType<typeof terminateWriterWhenBlocked> | undefined;
  let first;
  try {
    first = await cli.write({ wrap: (target) => ({ ...target, writers: () => {
      const w = target.writers();
      return override(w, { stores: async (rows, now) => {
        const { rows: [org] } = await db.pool.query<{ id: string }>("SELECT platform_id::text AS id FROM legacy_id_maps WHERE legacy_table = 'company' AND legacy_id = $1", [String(C + 1)]);
        await client.query("BEGIN");
        await client.query("SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE", [org!.id]);
        killer = terminateWriterWhenBlocked(db.pool, /organization_stores/i).finally(() => client.query("ROLLBACK"));
        return w.stores(rows, now);
      } });
    } }) });
  } finally { await killer?.catch(() => undefined); }
  const killedAt = await killer!;
  assert.deepEqual([killedAt.terminated, killedAt.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"]);
  assert.deepEqual(r1.steps.map((s) => s.step), STEPS.slice(0, 10));
  assert.deepEqual(r1.unconfirmed, ["store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
  const { rows } = await db.pool.query<{ maps: number; stores: number }>(`SELECT (SELECT count(*)::int FROM legacy_id_maps WHERE legacy_table = 'store') AS maps,
    (SELECT count(*)::int FROM organization_stores) AS stores`);
  assert.deepEqual(rows, [{ maps: 0, stores: 0 }], "the whole stores transaction died with the session: no store and no store map row");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await m4Converges(db, cli, twin, (report) => Object.fromEntries(report.steps.map((s) => [s.step, STEPS.indexOf(s.step) < 10 ? [0, s.mapped] : [s.mapped, 0]])));
  // The columns left out of the twin comparison in every table the write changed, named for the evidence.
  const skip = await generatedColumns(db.pool);
  const touched = changedTables(beforeAll, await exact(db.pool));
  assert.deepEqual(Object.fromEntries(touched.map((n) => [n, skip[n] ?? []])), {
    "public.catalogue_currency_details": [], "public.catalogue_items": [], "public.company_contact_channels": [],
    "public.company_contacts": [], "public.legacy_access_key": [], "public.legacy_candidate_contacts": ["civil_number_ciphertext", "imported_at"],
    "public.legacy_candidate_snapshots": ["imported_at"], "public.legacy_company_snapshots": ["imported_at"], "public.legacy_id_maps": ["imported_at"],
    "public.legacy_import_target": ["civil_key_check", "civil_key_check_set_at", "set_at"], "public.organization_brands": ["linked_at"],
    "public.organization_stores": [], "public.organizations": [],
  });
});

test("WRITE_RESTART_STALE m4 write: a stuck writer holding the writer lock makes the next write refuse writerBusy and change nothing; the crashed run's invocation name is refused invocationUsed; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await m4Twin(t);
  const db = await m4Seeded(t, "wrstale");
  const cli = await m4Cli(t, db);
  const before = await exact(db.pool);

  const stuck = await stuckWriter(t, db);
  const busy = await cli.write();
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any write");
  assert.deepEqual(await exact(db.pool), before, "a refused write changes no row in any table");

  // The stuck writer's process ends (its session closes, which releases the advisory lock); the operator first retries with the old name.
  await stuck.crash();
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.write({ invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual(await exact(db.pool), before, "nothing was written");

  await m4Converges(db, cli, twin, allNew);
});

// ---------------------------------------------------------------------------------------------------------------------
// M-5 staff time (staffwork)

const STAFF_NOW = "2026-12-11T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const GENERATION = "7a2e2e4f-3c1b-4b54-8a62-7b6c4d1e8f22";
const S1 = "5e552011-0000-4000-8000-000000000001", S2 = "5e552011-0000-4000-8000-000000000002", S3 = "5e552011-0000-4000-8000-000000000003";
const Q1 = "9e552011-0000-4000-8000-000000000001", Q2 = "9e552011-0000-4000-8000-000000000002";
const A1 = "ae552011-0000-4000-8000-000000000001", A2 = "ae552011-0000-4000-8000-000000000002", A3 = "ae552011-0000-4000-8000-000000000003";
const QUESTION = "What did you finish yesterday?", ANSWER = "Synthetic answer text";
const STAFF = { amna: { id: "wrstaff-amna", email: "amna-wrstart@example.invalid", role: "staff" }, bader: { id: "wrstaff-bader", email: "bader-wrstart@example.invalid", role: "admin" } } as const;

/** Two resolved staff (Amna, Bader), one unresolved row; three sessions (one open), two questions, three answers. */
const staffLegacy = (): Record<string, Row[]> => ({
  staff: [
    { staff_id: 1, staff_email: STAFF.amna.email, deleted: 0, hours_per_day: 6 },
    { staff_id: 2, staff_email: STAFF.bader.email, deleted: 0, hours_per_day: 8 },
    { staff_id: 3, staff_email: "nobody-wrstart@example.invalid", deleted: 0, hours_per_day: 8 },
  ],
  staff_work_session: [
    { work_session_uuid: S1, staff_id: 1, total_minutes: 90, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:30:00" },
    { work_session_uuid: S2, staff_id: 2, total_minutes: 120, created_at: "2026-11-01 08:00:00", updated_at: "2026-11-01 10:00:00" },
    { work_session_uuid: S3, staff_id: 1, total_minutes: null, created_at: "2026-11-02 08:00:00", updated_at: "2026-11-02 08:00:00" },
  ],
  daily_standup_question: [
    { question_uuid: Q1, question: QUESTION, created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" },
    { question_uuid: Q2, question: "What will you do today?", created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" },
  ],
  daily_standup_answer: [
    { answer_uuid: A1, staff_id: 1, question_uuid: Q1, question: QUESTION, answer: ANSWER, created_at: "2026-11-01 09:30:00" },
    { answer_uuid: A2, staff_id: 2, question_uuid: Q1, question: QUESTION, answer: ANSWER, created_at: "2026-11-01 09:35:00" },
    { answer_uuid: A3, staff_id: 1, question_uuid: Q2, question: "What will you do today?", answer: ANSWER, created_at: "2026-11-01 09:40:00" },
  ],
});
const STAFF_TABLES = ["work_standup_questions", "work_staff_sessions", "work_standup_answers", "work_staff_hours_per_day"] as const;
const STAFF_WORK = STAFF_TABLES.map((n) => `public.${n}`).sort();

/** A fresh database of its own with the operator, the two staff principals (issuer-verified, with grants) and the staging marker. */
async function staffSeeded(t: TestContext, label: string): Promise<Db> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  const { pool } = db;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [OPERATOR]);
  for (const p of Object.values(STAFF)) {
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [p.id, p.email]);
    await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [p.id, p.email]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, 'subtree')", [p.id, OPERATOR, p.role]);
  }
  await pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  return db;
}

/** The staffwork CLI on one database, with mirror provenance, a synthetic legacy reader, and an optional wrapped target and invocation name. */
function staffCli(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "staff-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-11T01:00:00.000Z", finishedAt: "2026-12-11T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION }, lock, tables: { candidate: 4 } }));
  const run = async (opts: { wrap?: Wrap; invocation?: string } = {}) => {
    const invocation = opts.invocation ?? randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION, markers: 1 }];
        const rows = staffLegacy()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => (opts.wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), OPERATOR, null)),
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(STAFF_NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main(["staffwork"], d);
    const file = path.join(dir, "out", `${invocation}.staffwork.receipt.json`);
    return { exit, invocation, receiptText: existsSync(file) ? readFileSync(file, "utf8") : undefined, receipt: () => JSON.parse(readFileSync(file, "utf8")) as M4Receipt };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files };
}

type StaffCounts = Record<(typeof STAFF_TABLES)[number], [inserted: number, unchanged: number]>;
/** Per staff table: [inserted, unchanged], with no update, conflict, refused, missing, extra or held row. */
function staffWrite(r: M4Receipt): StaffCounts {
  const x = r.staffWork!.tables;
  for (const n of STAFF_TABLES) assert.deepEqual([x[n].updated, x[n].conflicts, x[n].refused, x[n].missing, x[n].extra, x[n].held], [0, 0, {}, 0, 0, 0], `${n}: nothing updated, held or refused`);
  return Object.fromEntries(STAFF_TABLES.map((n) => [n, [x[n].inserted, x[n].unchanged]])) as StaffCounts;
}
const STAFF_ALL: StaffCounts = { work_standup_questions: [2, 0], work_staff_sessions: [3, 0], work_standup_answers: [3, 0], work_staff_hours_per_day: [2, 0] };
const STAFF_STILL: StaffCounts = { work_standup_questions: [0, 2], work_staff_sessions: [0, 3], work_standup_answers: [0, 3], work_staff_hours_per_day: [0, 2] };
const staffRefs = async (pool: pg.Pool) => Object.fromEntries(await Promise.all(STAFF_TABLES.map(async (n) => [n,
  n === "work_staff_hours_per_day" ? (await pool.query<{ r: string }>(`SELECT staff_principal_id AS r FROM ${n} ORDER BY 1`)).rows.map((x) => x.r)
    : (await pool.query<{ r: string }>(`SELECT legacy_ref AS r FROM ${n} ORDER BY 1`)).rows.map((x) => x.r)] as const)));

async function staffTwin(t: TestContext) {
  const twin = await staffSeeded(t, "sttwin");
  const once = await staffCli(t, twin).run();
  assert.deepEqual([once.exit, once.receipt().status], [0, "ok"]);
  assert.deepEqual(staffWrite(once.receipt()), STAFF_ALL);
  assert.deepEqual(once.receipt().staffWork!.staff, { rows: 3, resolved: 2, unresolved: { unresolved: 1 } });
  return await comparable(twin.pool);
}

async function staffConverges(db: Db, cli: ReturnType<typeof staffCli>, twin: Record<string, string[]>, rerun: StaffCounts) {
  const second = await cli.run();
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.deepEqual(staffWrite(second.receipt()), rerun);
  assert.equal(second.receipt().staffWork!.complete, true);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  await convergedAndStill(db, twin, async () => {
    const third = await cli.run();
    assert.deepEqual([third.exit, third.receipt().status], [0, "ok"]);
    assert.deepEqual(staffWrite(third.receipt()), STAFF_STILL);
  });
  for (const f of cli.files().filter((x) => x.name.endsWith(".receipt.json"))) {
    for (const v of [S1, S2, S3, Q1, Q2, A1, A2, A3, QUESTION, ANSWER, STAFF.amna.id, STAFF.bader.id, STAFF.amna.email, STAFF.bader.email, "example.invalid", "2026-11"]) {
      assert.ok(!f.text.includes(v), `${f.name} carries no person, legacy ref, text or legacy time`);
    }
  }
}

test("STAFF_RESTART_PARTIAL m4 staffwork: a sessions call that commits its first session and then throws ends failed with every staff table unconfirmed, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await staffTwin(t);
  const db = await staffSeeded(t, "stpart");
  const cli = staffCli(t, db);
  const before = await exact(db.pool);

  // Run 1: questions commit; the sessions store commits the first session as its own call, then the write fails.
  let committed: string[] = [];
  const first = await cli.run({ wrap: (target) => ({ ...target, workImport: (links) => {
    const store = target.workImport(links);
    return override(store, { importStaffSessions: async (rows) => {
      const done = await store.importStaffSessions(rows.slice(0, 1));
      committed = rows.slice(0, 1).map((x) => x.legacyRef);
      assert.equal(done.inserted, 1);
      throw new Error("interrupted after the first session");
    } });
  } }) });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m5.staff.write"]);
  assert.deepEqual(r1.unconfirmed, [...STAFF_TABLES], "every staff table listed as unconfirmed, in write order");
  assert.equal(r1.staffWork, undefined, "a failed run reports no counts");
  assert.deepEqual(await staffRefs(db.pool), { work_standup_questions: [Q1, Q2], work_staff_sessions: committed, work_standup_answers: [], work_staff_hours_per_day: [] },
    "the questions and the one committed session; no answer or hours");
  assert.deepEqual(changedTables(before, await exact(db.pool)), ["public.work_staff_sessions", "public.work_standup_questions"], "only those two work tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await staffConverges(db, cli, twin, { work_standup_questions: [0, 2], work_staff_sessions: [2, 1], work_standup_answers: [3, 0], work_staff_hours_per_day: [2, 0] });
});

test("STAFF_RESTART_KILLED m4 staffwork: a writer session terminated while its answers transaction waits on a row lock ends failed with writerLost, holds no answer, releases the writer lock, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await staffTwin(t);
  const db = await staffSeeded(t, "stkill");
  const cli = staffCli(t, db);
  const before = await exact(db.pool);
  const client = await blocker(t, db);

  // Run 1: questions and sessions commit; then a second session holds the first question's row, so the answers write
  // (which must key-share-lock its question) waits inside its transaction, and the writer session is terminated there.
  let killer: ReturnType<typeof terminateWriterWhenBlocked> | undefined;
  let first;
  try {
    first = await cli.run({ wrap: (target) => ({ ...target, workImport: (links) => {
      const store = target.workImport(links);
      return override(store, { importStandupAnswers: async (rows) => {
        await client.query("BEGIN");
        await client.query("SELECT 1 FROM work_standup_questions WHERE legacy_ref = $1 FOR UPDATE", [Q1]);
        killer = terminateWriterWhenBlocked(db.pool, /work_standup_answers/i).finally(() => client.query("ROLLBACK"));
        return store.importStandupAnswers(rows);
      } });
    } }) });
  } finally { await killer?.catch(() => undefined); }
  const killedAt = await killer!;
  assert.deepEqual([killedAt.terminated, killedAt.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"]);
  assert.deepEqual(r1.unconfirmed, [...STAFF_TABLES]);
  assert.equal(r1.staffWork, undefined);
  assert.deepEqual(await staffRefs(db.pool), { work_standup_questions: [Q1, Q2], work_staff_sessions: [S1, S2, S3], work_standup_answers: [], work_staff_hours_per_day: [] },
    "questions and sessions committed; the answers transaction died with the session");
  assert.deepEqual(changedTables(before, await exact(db.pool)), ["public.work_staff_sessions", "public.work_standup_questions"]);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await staffConverges(db, cli, twin, { work_standup_questions: [0, 2], work_staff_sessions: [0, 3], work_standup_answers: [3, 0], work_staff_hours_per_day: [2, 0] });
  // The columns left out of the twin comparison in the staff tables, named for the evidence.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(STAFF_WORK.map((n) => skip[n] ?? []), STAFF_LEFT_OUT);
});
/** Clock- or sequence-filled columns of the four staff tables (hours, sessions, answers, questions) that the import leaves to the database. */
const STAFF_LEFT_OUT: string[][] = [["created_at", "updated_at"], ["created_at"], [], []];

test("STAFF_RESTART_STALE m4 staffwork: a stuck writer holding the writer lock makes the next run refuse writerBusy and change nothing; the crashed run's invocation name is refused invocationUsed; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const twin = await staffTwin(t);
  const db = await staffSeeded(t, "ststale");
  const cli = staffCli(t, db);
  const before = await exact(db.pool);

  const stuck = await stuckWriter(t, db);
  const busy = await cli.run();
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any write");
  assert.deepEqual(await exact(db.pool), before, "a refused run changes no row in any table");

  await stuck.crash();
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.run({ invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual(await exact(db.pool), before, "nothing was written");

  await staffConverges(db, cli, twin, STAFF_ALL);
});
