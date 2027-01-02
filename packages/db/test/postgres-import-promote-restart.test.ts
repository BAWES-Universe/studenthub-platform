import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, postgresTarget, WRITER_LOCK_KEY, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic restart safety for M-1 contact promotion through the operator CLI (`m4 promote`), the operator write the
// other restart suites leave out (postgres-import-restart-safety: payhistory, candidatework; -write-restart-safety: write,
// staffwork; -recruit-cli-restart: recruit). It is not a host or process restart and not a real import. Each journey
// first runs plan, keycheck and write on synthetic legacy candidates and links four of the imported people to accounts,
// then interrupts the first promote inside this test process and runs it again with a fresh M4_INVOCATION against the
// same accepted write, as docs/lanes/cutover/PLAN.md tells the operator to:
//   - a promote that fails part way (a person's promotion throws an error the CLI does not map, or the one writer
//     session terminated while a person's promotion waits on a row lock) exits 1 with a `failed` receipt whose counts
//     are the people promoted before it, holds exactly those people's promotions (each person commits on their own, so
//     the person in flight has none), and leaves no session in the fixture database holding the writer lock;
//   - a stuck writer that still holds the one-writer lock makes the next promote refuse with `writerBusy` (exit 2) and
//     change nothing; reusing that run's invocation name is refused and leaves its receipt as it was; a fresh name runs;
//   - the re-run promotes only the people still pending, and the whole database then matches a twin database that ran
//     the same plan, keycheck, write and one uninterrupted promote, row for row in every enumerated public table;
//   - a third promote finds nothing pending and changes no byte of any row;
//   - receipts carry counts and codes only: no legacy id, person, value or address.
// The twin comparison leaves out the columns the database fills from its own clock or a sequence, the profile write
// times the promotion stamps from the clock (`person_profiles.*_written_at`), and the values sealed with a fresh nonce
// (a staged or promoted civil number's ciphertext, the keycheck's sealed check value) with the keycheck's time; every
// left-out name in the tables the promotion writes is asserted. Platform ids the import draws at random are written as
// the legacy row they stand for. Every other column of every table is compared as text.
// Each database, interrupted or twin, is its own (helpers/isolated-import-database): created, migrated, proven fresh,
// used by every CLI connection and dropped afterwards. Every seeded id and key is fixed, so both start equal.
// Test-only: no store or CLI code is changed. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (PROMOTE_RESTART_RUN, `r` and ten hex digits), and every
 * database of that child is named under it, so the harness can drop what a child killed by its timeout left behind
 * without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.PROMOTE_RESTART_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("PROMOTE_RESTART_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `prrs_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (PROMOTE_RESTART_LEDGER, only with a run name): before each CREATE the suite appends
 * `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the databases this
 * run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.PROMOTE_RESTART_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("PROMOTE_RESTART_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * PROMOTE_RESTART_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a CREATE's
 * commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.PROMOTE_RESTART_RECORD_DELAY_MS ?? 0);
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
type Wrap = (target: WriteTarget) => WriteTarget;
const NOW = "2026-12-18T06:00:00.000Z";
const TARGET_ID = "7c2e9b41-5a3d-4f68-8e17-2b9d0c4a6f53";
const OPERATOR = "import-operator-promote-restart";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
const ACTOR = createHash("sha256").update("legacy-import:promote-restart").digest("hex");
const KEYS = { digest: createHash("sha256").update("promote-restart:digest").digest(), civilId: createHash("sha256").update("promote-restart:civil").digest() };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
/** The legacy id block: each database is fresh, so the fixed block is free in both. */
const C = 920_000_000_000, R = "prstart1";
const id = (n: number) => String(C + n);
/** The imported people that get linked accounts, in the order promote walks them (legacy candidate id). */
const LINKED = [0, 1, 2, 3] as const;
const principalOf = (n: number) => `prs-${R}-${n}-principal`;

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
 * Columns two databases never agree on although no default fills them: values sealed with a fresh nonce (a staged civil
 * number, a promoted civil number, the keycheck's sealed check value), the time keycheck set that value, the latest
 * write's invocation (each database runs its own accepted write), and the times
 * the promotion stamps on a profile value from the clock in its own statement
 * (packages/db/src/import/person-contact-promotion.ts).
 */
const RANDOMIZED: Record<string, string[]> = {
  "public.legacy_candidate_contacts": ["civil_number_ciphertext"],
  "public.legacy_import_target": ["civil_key_check", "civil_key_check_set_at"],
  // The latest write's invocation (0665): each database's own accepted write; its status stays in the comparison.
  "public.legacy_import_last_write": ["invocation"],
  // The legacy access handoff (0417) names the same invocation, and when it was reconciled and activated.
  "public.legacy_access_handoff": ["reconciled_invocation", "reconciled_at", "activated_invocation", "activated_at"],
  "public.person_civil_ids": ["number_ciphertext"],
  "public.person_profiles": ["phone_written_at", "profile_handle_written_at"],
};
/** The columns left out of the twin comparison. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const defaulted = await defaultedColumns(pool);
  const tables = new Set([...Object.keys(defaulted), ...Object.keys(RANDOMIZED)]);
  return Object.fromEntries([...tables].map((t) => [t, [...new Set([...(defaulted[t] ?? []), ...(RANDOMIZED[t] ?? [])])].sort()]));
}
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Platform ids the import draws at random, each named for the legacy row it stands for (every id map row's platform id that is a UUID). */
async function randomIds(pool: pg.Pool): Promise<{ id: string; name: string }[]> {
  const { rows } = await pool.query<{ id: string; name: string }>(
    "SELECT platform_id::text AS id, format('<%s:%s:%s>', entity, legacy_table, legacy_id) AS name FROM legacy_id_maps WHERE platform_id IS NOT NULL");
  return rows.filter((x) => UUID_TEXT.test(x.id));
}
/** Every public table's rows as text, without the left-out columns, with each random platform id written as its legacy row. */
async function comparable(pool: pg.Pool): Promise<Record<string, string[]>> {
  const skip = await generatedColumns(pool);
  const ids = await randomIds(pool);
  const named = (text: string) => ids.reduce((acc, x) => acc.replaceAll(x.id, x.name), text);
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [skip[t] ?? []])).rows.map((x) => named(x.r)).sort()] as const)));
}

/** A second session that blocks the writer on one row (FOR UPDATE) when asked, rolled back and closed afterwards. */
async function blocker(t: TestContext, db: Db) {
  const client = new pg.Client({ connectionString: db.url });
  client.on("error", () => undefined);
  t.after(() => client.end().catch(() => undefined));
  await client.connect();
  return client;
}
/** The one session holding the writer lock, once it waits on a row lock; then it is terminated. */
async function terminateWriterWhenBlocked(pool: pg.Pool) {
  for (let i = 0; i < 400; i++) {
    const { rows } = await pool.query<{ pid: number; waiting: boolean }>(`SELECT a.pid, a.wait_event_type = 'Lock' AND a.state = 'active' AS waiting
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid WHERE a.datname = current_database() AND ${WRITER_HELD}`);
    assert.ok(rows.length <= 1, "at most one session holds the writer lock");
    const w = rows[0];
    if (w?.waiting) {
      const { rows: [done] } = await pool.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [w.pid]);
      let gone = false;
      for (let j = 0; j < 200 && !gone; j++) {
        gone = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [w.pid])).rowCount === 0;
        if (!gone) await new Promise((r) => setTimeout(r, 10));
      }
      return { terminated: done!.ok, gone };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the writer never waited on the held row");
}
/** A stuck writer: another session of the fixture database that holds the CLI's writer lock until it is terminated. */
async function stuckWriter(t: TestContext, db: Db) {
  const client = await blocker(t, db);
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

// ---------------------------------------------------------------------------------------------------------------------
// The world: legacy candidates with lookups, written by the M-4 write, and four imported people linked to accounts.

/** Four importable candidates, each with a phone, handle, civil ID and verified address, and the lookups they reference. */
function legacy(): Record<M4Table, Row[]> {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Row[]>;
  const person = (n: number): Row => ({
    candidate_id: C + n, deleted: 0, candidate_name: "Restart Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: C, university_id: C, candidate_area_uuid: `${R}-a1`,
    candidate_phone: `+9655${String(C + n).slice(-7)}`, profile_url: `prs-${R}-${n}`, candidate_civil_id: `2${String(C + n).slice(-11)}`, candidate_civil_need_verification: 0,
    candidate_email: `prs-${R}-${n}@example.invalid`, candidate_email_verification: 1,
  });
  return {
    ...empty,
    country: [{ country_id: C, country_name_en: `Country ${R}`, country_nationality_name_en: `National ${R}` }],
    university: [{ university_id: C, university_name_en: `University ${R}`, deleted: 0 }],
    area: [{ area_uuid: `${R}-a1`, area_name_en: `Area ${R}` }],
    candidate: LINKED.map((n) => person(n)),
  };
}
const SECRETS = ["Restart Person", "@example.invalid", "+9655", `prs-${R}`, "2000-01-15", `National ${R}`, ...LINKED.flatMap((n) => [id(n), `2${id(n).slice(-11)}`, principalOf(n)])];

/** The CLI on one database, with an optional wrapped target and invocation name. */
function cliOn(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "promote-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-18T01:00:00.000Z", finishedAt: "2026-12-18T01:05:00.000Z", totalRows: 1 }));
  const sources = legacy();
  const run = async (mode: string, opts: { extra?: Record<string, string>; wrap?: Wrap; invocation?: string } = {}) => {
    const invocation = opts.invocation ?? randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"), M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url,
        ...KEY_ENV, ...opts.extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (sql) => sources[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => (opts.wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, OPERATOR, { digest: KEYS.digest, civilId: KEYS.civilId })),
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
  return { run, files };
}
type Cli = ReturnType<typeof cliOn>;

/** A fresh database of its own: operator, staging marker, plan, keycheck and write, then four linked accounts. Returns the accepted write. */
async function written(t: TestContext, label: string): Promise<{ db: Db; cli: Cli; accepted: Record<string, string> }> {
  const db = await ownDatabase(t, label);
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await db.pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  const cli = cliOn(t, db);
  const plan = await cli.run("plan");
  assert.equal(plan.exit, 0, "the plan completes");
  assert.equal((await cli.run("keycheck")).exit, 0, "the keycheck completes");
  const write = await cli.run("write", { extra: { M4_EXPECTED_PLAN: plan.receipt().plan! } });
  assert.deepEqual([write.exit, write.receipt().status], [0, "ok"], "the write completes");
  for (const n of LINKED) {
    await db.pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Restart Person', $2)", [principalOf(n), `prs-${R}-${n}@example.invalid`]);
    await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principalOf(n), id(n), "a".repeat(64)]);
  }
  return { db, cli, accepted: { M4_ACCEPTED_WRITE: write.invocation, M4_EXPECTED_PLAN: plan.receipt().plan! } };
}

const promotedPeople = async (pool: pg.Pool) => (await pool.query<{ p: string }>("SELECT principal_id AS p FROM legacy_contact_promotions ORDER BY 1")).rows.map((x) => x.p);

async function twin(t: TestContext) {
  const { db, cli, accepted } = await written(t, "prstwin");
  const once = await cli.run("promote", { extra: accepted });
  assert.deepEqual([once.exit, once.receipt().status], [0, "ok"], "the uninterrupted twin completes");
  assert.equal(once.receipt().promotion!.promoted, LINKED.length, "the twin promotes every linked person");
  return await comparable(db.pool);
}

async function converges(db: Db, cli: Cli, accepted: Record<string, string>, theTwin: Record<string, string[]>, rerun: number) {
  const second = await cli.run("promote", { extra: accepted });
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.equal(second.receipt().promotion!.promoted, rerun, "the re-run promotes only the people still pending");
  assert.deepEqual(second.receipt().promotion!.skipped, {}, "the re-run takes up no person a promotion already holds");
  assert.deepEqual(await promotedPeople(db.pool), LINKED.map(principalOf).sort(), "every linked person is promoted once");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(theTwin), "the same tables");
  for (const n of Object.keys(theTwin)) assert.deepEqual(mine[n], theTwin[n], `${n} matches the uninterrupted twin row for row`);
  const before = await exact(db.pool);
  const third = await cli.run("promote", { extra: accepted });
  assert.deepEqual([third.exit, third.receipt().status, third.receipt().promotion!.promoted], [0, "ok", 0], "a third promote finds nothing pending");
  assert.deepEqual(await exact(db.pool), before, "a third promote changes no row in any table, clock columns included");
  for (const f of cli.files().filter((x) => x.name.endsWith(".receipt.json"))) {
    for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no legacy id, person, value or address`);
  }
}

/** The tables a promotion writes, and the columns of each left out of the twin comparison (names asserted). */
const PROMOTION_TABLES = ["public.legacy_contact_promotions", "public.person_civil_ids", "public.person_profiles", "public.principal_email_verifications"];

test("PROMOTE_RESTART_PARTIAL: m4 promote, a person's promotion that throws after two people were promoted ends failed with their counts, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await written(t, "prspart");
  const before = await exact(db.pool);

  // Run 1: the first two people are promoted (each commits on its own); the third person's promotion throws.
  let calls = 0;
  const first = await cli.run("promote", { extra: accepted, wrap: (target) => ({ ...target, promoter: () => {
    const p = target.promoter();
    return { pending: (limit, after) => p.pending(limit, after), promote: async (who) => {
      if (++calls === 3) throw new Error("interrupted before the third person");
      return p.promote(who);
    } };
  } }) });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.failed"], "run 1 ends failed with m4.failed");
  assert.equal(r1.promotion!.promoted, 2, "the failed receipt counts the two people promoted before it");
  assert.deepEqual(await promotedPeople(db.pool), LINKED.slice(0, 2).map(principalOf).sort(), "exactly those two people are promoted");
  assert.deepEqual(changedTables(before, await exact(db.pool)), PROMOTION_TABLES, "only the promotion tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await converges(db, cli, accepted, theTwin, 2);
});

test("PROMOTE_RESTART_KILLED: m4 promote, a writer session terminated while the third person's promotion waits on a row lock ends failed with writerLost, holds no promotion for that person, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await written(t, "prskill");
  const before = await exact(db.pool);
  const client = await blocker(t, db);

  // Run 1: two people are promoted; then a second session holds the third person's account row, so that person's
  // promotion (whose rows reference the account) waits inside its transaction, and the writer session is terminated.
  let killer: ReturnType<typeof terminateWriterWhenBlocked> | undefined;
  let calls = 0;
  let first;
  try {
    first = await cli.run("promote", { extra: accepted, wrap: (target) => ({ ...target, promoter: () => {
      const p = target.promoter();
      return { pending: (limit, after) => p.pending(limit, after), promote: async (who) => {
        if (++calls === 3) {
          await client.query("BEGIN");
          await client.query("SELECT 1 FROM principals WHERE id = $1 FOR UPDATE", [principalOf(LINKED[2])]);
          killer = terminateWriterWhenBlocked(db.pool).finally(() => client.query("ROLLBACK"));
        }
        return p.promote(who);
      } };
    } }) });
  } finally { await killer?.catch(() => undefined); }
  const killedAt = await killer!;
  assert.deepEqual([killedAt.terminated, killedAt.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"], "run 1 ends failed with writerLost");
  assert.equal(r1.promotion!.promoted, 2, "the failed receipt counts the two people promoted before it");
  assert.deepEqual(await promotedPeople(db.pool), LINKED.slice(0, 2).map(principalOf).sort(), "the third person's promotion died with the session");
  assert.deepEqual(changedTables(before, await exact(db.pool)), PROMOTION_TABLES);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await converges(db, cli, accepted, theTwin, 2);
  // The columns left out of the twin comparison in the tables a promotion writes, named for the evidence.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(Object.fromEntries(PROMOTION_TABLES.map((n) => [n, skip[n] ?? []])), LEFT_OUT);
});
const LEFT_OUT: Record<string, string[]> = {
  "public.legacy_contact_promotions": ["promoted_at"],
  "public.person_civil_ids": ["number_ciphertext", "updated_at", "written_at"],
  "public.person_profiles": ["phone_written_at", "profile_handle_written_at"],
  "public.principal_email_verifications": ["recorded_at"],
};

test("PROMOTE_RESTART_STALE: m4 promote, a stuck writer holding the writer lock makes the next promote refuse writerBusy and change nothing; that run's invocation name is refused; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const { db, cli, accepted } = await written(t, "prsstale");
  const before = await exact(db.pool);

  const stuck = await stuckWriter(t, db);
  const busy = await cli.run("promote", { extra: accepted });
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any promotion");
  assert.deepEqual(await exact(db.pool), before, "a refused run changes no row in any table");

  await stuck.crash();
  assert.equal(await writerHolders(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.run("promote", { extra: accepted, invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual(await exact(db.pool), before, "nothing was written");

  await converges(db, cli, accepted, theTwin, LINKED.length);
});
