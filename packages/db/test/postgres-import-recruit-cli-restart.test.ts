import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_LOCK_KEY, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { RECRUIT_SLICES } from "../../../tools/legacy-import/src/recruit-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic restart safety for the recruit import through the operator CLI (`m4 recruit`). The chain restart suite
// (postgres-import-recruit-chain-restart) stops the chain at the store; this one stops the CLI run, as the write
// restart suite (postgres-import-write-restart-safety) does for `m4 write` and `staffwork`. It is not a host or process
// restart and not a real import: each journey interrupts the first run inside this test process, then runs the same
// command again with a fresh M4_INVOCATION, as docs/lanes/cutover/PLAN.md tells the operator to:
//   - a run that fails part way (a store call that commits part of its rows and then throws an error the CLI does not
//     map, or the one writer session terminated while its transaction waits on a row lock) exits 1 with a `failed`
//     receipt naming every slice as unconfirmed and no counts, holds only what committed, and leaves no session in the
//     fixture database holding the writer lock;
//   - a stuck writer that still holds the one-writer lock makes the next run refuse with `writerBusy` (exit 2) and change
//     nothing; reusing that run's invocation name is refused and leaves its receipt as it was; a fresh name runs;
//   - the re-run completes clean (every slice planned whole, nothing conflicting, refused, missing or held), and the whole
//     database then matches a twin database that ran the same command once without interruption, row for row in every
//     enumerated public table (pg_tables);
//   - a third run writes nothing: every row of every table is byte-identical before and after;
//   - receipts carry counts and codes only: no legacy uuid, person, organization, address, name, text or legacy time.
// The twin comparison leaves out only the columns the database fills from its own clock or a sequence (their names are
// asserted for the recruit tables); a clock-default column the import writes itself (a legacy time) stays in the
// comparison. Each recruit row's own id, which the store draws at random, is written as the legacy uuid it stands for,
// wherever it appears, because two databases can never agree on those. Every other column of every table is compared
// as text. Every seeded id is fixed, so the interrupted and twin databases start equal; the world has no native recruit
// row (the dry run proves native rows are left alone), so every recruit row carries its legacy uuid.
// Each database, interrupted or twin, is its own (helpers/isolated-import-database): created, migrated, proven fresh,
// used by every CLI connection and dropped afterwards. Synthetic data only; the mode stays dormant until the recruit
// activation gates are met. Test-only: no store or CLI code is changed; the interruption is a wrapped target or the
// termination of the one session that holds the writer lock. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness gives each child run a name of its own (RECRUIT_RESTART_RUN, `r` and ten hex digits), and every
 * database of that child is named under it, so the harness can drop what a child killed by its timeout left behind
 * without touching anything else. Run directly, the suite uses the helper's usual prefix.
 */
const RUN = process.env.RECRUIT_RESTART_RUN;
if (RUN !== undefined && !/^r[0-9a-f]{10}$/.test(RUN)) throw new Error("RECRUIT_RESTART_RUN is not a harness run name");
const RUN_PREFIX = RUN ? `rcrs_${RUN}_` : undefined;
/**
 * The harness's ownership ledger for this run (RECRUIT_RESTART_LEDGER, only with a run name): before each CREATE the suite appends
 * `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the databases this
 * run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.RECRUIT_RESTART_LEDGER;
if (LEDGER !== undefined && (RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("RECRUIT_RESTART_LEDGER is not this run's ledger");
/**
 * RECRUIT_RESTART_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a CREATE's
 * commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.RECRUIT_RESTART_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
function ownDatabase(t: TestContext, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER || !RUN_PREFIX) return isolatedImportDatabase(URL, label, (drop) => t.after(drop), RUN_PREFIX);
  const name = `${RUN_PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, (drop) => t.after(drop), RUN_PREFIX, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${RUN_PREFIX}admin`);
}
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;
type Wrap = (target: WriteTarget) => WriteTarget;
const NOW = "2026-12-17T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const GENERATION = "6b0d2c1e-4f3a-4e5b-9c7d-8e1f2a3b4c5d";
const TARGET_ID = "2d8f4a61-7c3e-4b9a-8e15-6f2a9c0d7b34";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
const OPERATOR = "import-operator-recruit-restart", ORG = "import-company-recruit-restart";
const AREA = "a7e5c3b1-0000-4000-8000-000000000077";
const PEOPLE = { "41": "rcrs-person-41", "42": "rcrs-person-42", "43": "rcrs-person-43" } as const;
const RECRUITER = { id: "rcrs-staff-9", email: "recruiter-rcrs@Example.invalid" };

/** The recruit tables, each with the column that holds the legacy uuid its row stands for. */
const RECRUIT_LEGACY: Record<string, string> = {
  "public.recruit_checklist_items": "legacy_uuid",
  "public.recruit_fulltimers": "legacy_fulltimer_uuid",
  "public.recruit_interviews": "legacy_interview_uuid",
  "public.recruit_invitations": "legacy_invitation_uuid",
  "public.recruit_job_applications": "legacy_job_interest_uuid",
  "public.recruit_jobs": "legacy_job_uuid",
  "public.recruit_legacy_checklist_ticks": "legacy_note_uuid",
  "public.recruit_legacy_stories": "legacy_story_uuid",
  "public.recruit_pipeline_cards": "legacy_suggestion_uuid",
  "public.recruit_request_applications": "legacy_application_uuid",
  "public.recruit_requests": "legacy_request_uuid",
};
const RECRUIT_TABLES = Object.keys(RECRUIT_LEGACY);

/** Holders of the CLI's writer lock in the fixture database only (advisory locks are per database; pg_locks lists the whole server). */
const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const WRITER_HELD = `l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = ${THIS_DATABASE}
  AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`;
const writerHolders = async (pool: pg.Pool) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l WHERE ${WRITER_HELD}`)).rows[0]!.n;
/**
 * Holders of the writer lock once the run's own session has had time to end. The CLI ends that session by destroying
 * it (pg-pool does not wait for the socket to close), so for a moment after `main` returns the server may still list
 * the ending backend; a holder that stays past two seconds is a real one.
 */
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

/**
 * Clock-default columns the recruit import writes itself on every imported row, from the legacy times
 * (packages/db/src/recruit/import-store.ts), so they stay in the twin comparison.
 */
const IMPORT_WRITTEN: Record<string, readonly string[]> = {
  "public.recruit_checklist_items": ["created_at", "updated_at"],
  "public.recruit_fulltimers": ["created_at", "updated_at"],
  "public.recruit_interviews": ["created_at"],
  "public.recruit_invitations": ["created_at", "updated_at"],
  "public.recruit_job_applications": ["created_at"],
  "public.recruit_jobs": ["created_at", "updated_at"],
  "public.recruit_pipeline_cards": ["created_at", "updated_at"],
  "public.recruit_request_applications": ["created_at"],
  "public.recruit_requests": ["created_at", "updated_at"],
};
/** Every clock- or sequence-default column per public table, as the database reports them. */
async function defaultedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ t: string; cols: string[] }>(`SELECT format('%I.%I', table_schema, table_name) AS t, array_agg(column_name::text ORDER BY column_name) AS cols
    FROM information_schema.columns WHERE table_schema = 'public'
      AND (is_identity = 'YES' OR column_default ~* '(now\\(\\)|clock_timestamp\\(\\)|current_timestamp|transaction_timestamp|statement_timestamp|localtimestamp|nextval\\()')
    GROUP BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.cols]));
}
/** The columns left out of the twin comparison: clock- or sequence-filled, and not written by the import. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const defaulted = await defaultedColumns(pool);
  // Every column the import is said to write itself really has a clock default: otherwise the list is stale.
  for (const [t, cols] of Object.entries(IMPORT_WRITTEN)) for (const c of cols) assert.ok(defaulted[t]?.includes(c), `${t}.${c} is a clock-default column`);
  return Object.fromEntries(Object.entries(defaulted).map(([t, cols]) => [t, cols.filter((c) => !(IMPORT_WRITTEN[t] ?? []).includes(c))]));
}
/** Each recruit row's own id with a name for the legacy uuid it stands for; every recruit row must carry one. */
async function randomIds(pool: pg.Pool): Promise<{ id: string; name: string }[]> {
  return (await Promise.all(RECRUIT_TABLES.map(async (t) => {
    const { rows } = await pool.query<{ id: string; legacy: string | null }>(`SELECT id::text AS id, ${RECRUIT_LEGACY[t]} AS legacy FROM ${t}`);
    for (const r of rows) assert.ok(r.legacy, `${t}: every row is an imported row with its legacy uuid`);
    return rows.map((r) => ({ id: r.id, name: `<${t}:${r.legacy}>` }));
  }))).flat();
}
/** Every public table's rows as text, without the clock- and sequence-filled columns, with each recruit row id written as its legacy uuid. */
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
      return { terminated: done!.ok, gone };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the writer never waited on the held row");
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

// ---------------------------------------------------------------------------------------------------------------------
// The world and its legacy rows: every id fixed, so the interrupted database and its twin start equal.

const L = (p: string, n: number) => `${p}-5ec7a1e0-0000-4000-8000-${String(n).padStart(12, "0")}`;
const R1 = L("rq", 1), R2 = L("rq", 2), F1 = L("ft", 1), A1 = L("ap", 1), A2 = L("ap", 2), J1 = L("jb", 1), J2 = L("jb", 2), C1 = L("rc", 1), C2 = L("rc", 2);
const S1 = L("sg", 1), S2 = L("sg", 2), S3 = L("sg", 3);
const FT_NAME = "Restart Test Fulltimer";

/** Two requests, each with children in every slice (the dry run's shape). */
function legacyRows(): Record<string, Row[]> {
  const request = (uuid: string, title: string): Row => ({
    request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: title, request_job_description: "Front till",
    request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
    request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
  });
  return {
    request: [request(R1, "Restart Test Cashier"), request(R2, "Restart Test Barista")],
    fulltimer: [{
      fulltimer_uuid: F1, fulltimer_name: FT_NAME, fulltimer_phone: "+96550000041", fulltimer_email: null, nationality_id: 0, country_id: 0, university_id: 0,
      fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null, fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1,
      fulltimer_driving_license: 2, fulltimer_current_salary: null, fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf",
      fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: null,
    }],
    fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [],
    suggestion: [
      { suggestion_uuid: S1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" },
      { suggestion_uuid: S2, request_uuid: R1, candidate_id: null, fulltimer_uuid: F1, suggestion_status: 3, suggestion_datetime: "2024-03-02 11:00:00" },
      { suggestion_uuid: S3, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, suggestion_status: 2, suggestion_datetime: "2024-03-02 12:00:00" },
    ],
    story: [
      { story_uuid: L("st", 1), request_uuid: R1, suggestion_uuid: S1, staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 2, is_old: 0,
        story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" },
      { story_uuid: L("st", 2), request_uuid: R1, suggestion_uuid: S2, staff_id: null, story_status: 0, story_time_spent: null, number_of_employees: null, is_old: 1,
        story_created_at: "2024-03-02 11:30:00", story_last_updated_at: null },
      { story_uuid: L("st", 3), request_uuid: R2, suggestion_uuid: S3, staff_id: 9, story_status: 5, story_time_spent: 45, number_of_employees: 1, is_old: null,
        story_created_at: "2024-03-02 12:30:00", story_last_updated_at: "2024-03-04 08:00:00" },
    ],
    invitation: [R1, R2].map((r, i) => ({
      invitation_uuid: L("iv", i + 1), request_uuid: r, candidate_id: i ? 41 : 42, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00",
    })),
    request_application: [
      { application_uuid: A1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { application_uuid: A2, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, status: 2, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_interview: [
      { request_interview_uuid: L("in", 1), request_uuid: R1, application_uuid: A1, candidate_id: 41, fulltimer_uuid: null, status: 1,
        interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
      { request_interview_uuid: L("in", 2), request_uuid: R2, application_uuid: A2, candidate_id: 42, fulltimer_uuid: null, status: 0,
        interview_at: "2024-03-05 14:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
    ],
    job: ([[J1, R1, 1], [J2, R2, 2]] as const).map(([j, r, s]) => ({
      job_uuid: j, request_uuid: r, area_uuid: "77", position: "Restart Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: s, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null,
    })),
    job_skills: [],
    job_interest: [
      { job_interest_uuid: L("ji", 1), job_uuid: J1, candidate_id: 43, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { job_interest_uuid: L("ji", 2), job_uuid: J2, candidate_id: 41, status: "SHORTLISTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_checklist: [
      { request_checklist_uuid: C1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" },
      { request_checklist_uuid: C2, is_require: 0, created_at: "2021-11-26 10:00:00", updated_at: null },
    ],
    note: [
      { note_uuid: L("nt", 1), request_uuid: R1, request_checklist_uuid: C1 },
      { note_uuid: L("nt", 2), request_uuid: R2, request_checklist_uuid: C2 },
    ],
    staff: [
      { staff_id: 9, staff_email: `  ${RECRUITER.email.toUpperCase()} `, deleted: 0, hours_per_day: 8 },
      { staff_id: 10, staff_email: null, deleted: 0, hours_per_day: 8 },
    ],
  };
}
/** Strings no receipt may carry: every legacy uuid, person, organization, address, name, text and legacy month. */
const SECRETS = [...new Set(Object.values(legacyRows()).flat().flatMap((r) => Object.entries(r).filter(([k, v]) => k.endsWith("_uuid") && typeof v === "string" && v.length > 2).map(([, v]) => v as string)))]
  .concat(ORG, AREA, RECRUITER.id, RECRUITER.email, ...Object.values(PEOPLE), "example.invalid", FT_NAME, "+96550000041", "Restart Test", "Front till", "KWD an hour", "cv/test.pdf", "2024-03", "2021-11");

/** A fresh database of its own: operator, company 7, area 77, people 41-43 (id maps as M-4 and M-1 leave them), recruiter for legacy staff 9, the staging marker. */
async function seeded(t: TestContext, label: string): Promise<Db> {
  const db = await ownDatabase(t, label);
  const { pool } = db;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Company', $2)", [ORG, OPERATOR]);
  const map = (table: string, id: string, entity: string, platform: string) => pool.query(
    "INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, id, entity, platform, "f".repeat(64)]);
  await map("company", "7", "organization", ORG);
  for (const [legacyId, id] of Object.entries(PEOPLE)) {
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, `${id}@example.invalid`]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [id, OPERATOR]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacyId, "e".repeat(64)]);
  }
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [RECRUITER.id, RECRUITER.email]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [RECRUITER.id, RECRUITER.email]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [RECRUITER.id, OPERATOR]);
  await pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', 'Restart Test Area', 'restart test area', NULL, 'active', $2, $2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, [AREA, "c".repeat(64)]);
  await map("area", "77", "catalogue_item", AREA);
  await pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  return db;
}

/** The recruit CLI on one database, with mirror provenance, a synthetic legacy reader, and an optional wrapped target and invocation name. */
function cliOn(t: TestContext, db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "recruit-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-17T01:00:00.000Z", finishedAt: "2026-12-17T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION }, lock, tables: { candidate: 3 } }));
  const run = async (opts: { wrap?: Wrap; invocation?: string } = {}) => {
    const invocation = opts.invocation ?? randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION, markers: 1 }];
        const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
        if (table === "interview_evaluation") return [{ n: 0 }];
        const rows = legacyRows()[table];
        assert.ok(rows, `the CLI reads only the recruit sources and staff: ${table}`);
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => (opts.wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), OPERATOR, null)),
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main(["recruit"], d);
    const file = path.join(dir, "out", `${invocation}.recruit.receipt.json`);
    return { exit, invocation, receiptText: existsSync(file) ? readFileSync(file, "utf8") : undefined, receipt: () => JSON.parse(readFileSync(file, "utf8")) as M4Receipt };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files };
}
type Cli = ReturnType<typeof cliOn>;

const SIZES = { requests: 2, fulltimers: 1, suggestions: 3, stories: 3, invitations: 2, applications: 2, interviews: 2, jobs: 2, interests: 2, steps: 2, ticks: 2 } as const;
type Slice = keyof typeof SIZES;
type Written = Record<Slice, [inserted: number, unchanged: number]>;
const ALL: Written = Object.fromEntries(RECRUIT_SLICES.map((k) => [k, [SIZES[k], 0]])) as Written;
const STILL: Written = Object.fromEntries(RECRUIT_SLICES.map((k) => [k, [0, SIZES[k]]])) as Written;
/** Per slice: [inserted, unchanged], with every row planned and nothing conflicting, refused, missing, changed, extra, held or edited; complete and clean. */
function written(r: M4Receipt): Written {
  const c = r.recruit!;
  for (const k of RECRUIT_SLICES) {
    const s = c.slices[k];
    assert.deepEqual([s.planned, s.issues, s.conflicts, s.refused, s.missing, s.changed, s.extra, s.held, s.edited, s.receiptMatchesPlan, s.liveMatchesPlan],
      [SIZES[k], {}, 0, {}, 0, 0, 0, 0, 0, true, true], `${k}: planned whole and reconciled clean`);
  }
  assert.deepEqual([c.complete, c.clean], [true, true], "complete and clean");
  return Object.fromEntries(RECRUIT_SLICES.map((k) => [k, [c.slices[k].inserted, c.slices[k].unchanged]])) as Written;
}
/** The legacy uuids each recruit table holds. */
const legacyRefs = async (pool: pg.Pool) => Object.fromEntries(await Promise.all(RECRUIT_TABLES.map(async (t) =>
  [t, (await pool.query<{ r: string }>(`SELECT ${RECRUIT_LEGACY[t]} AS r FROM ${t} ORDER BY 1`)).rows.map((x) => x.r)] as const)));
const none = Object.fromEntries(RECRUIT_TABLES.map((t) => [t, [] as string[]]));

async function twin(t: TestContext) {
  const db = await seeded(t, "rcrstwin");
  const once = await cliOn(t, db).run();
  assert.deepEqual([once.exit, once.receipt().status], [0, "ok"], "the uninterrupted twin completes");
  assert.deepEqual(written(once.receipt()), ALL, "the twin writes every row once");
  return await comparable(db.pool);
}

async function converges(db: Db, cli: Cli, theTwin: Record<string, string[]>, rerun: Written) {
  const second = await cli.run();
  assert.deepEqual([second.exit, second.receipt().status, second.receipt().code], [0, "ok", undefined], "the plain re-run with a fresh invocation completes");
  assert.deepEqual(written(second.receipt()), rerun, "the re-run inserts what run 1 did not commit and finds the rest unchanged");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(theTwin), "the same tables");
  for (const n of Object.keys(theTwin)) assert.deepEqual(mine[n], theTwin[n], `${n} matches the uninterrupted twin row for row`);
  const before = await exact(db.pool);
  const third = await cli.run();
  assert.deepEqual([third.exit, third.receipt().status], [0, "ok"], "the third run completes");
  assert.deepEqual(written(third.receipt()), STILL, "the third run finds every row unchanged");
  assert.deepEqual(await exact(db.pool), before, "a third run changes no row in any table, clock columns included");
  for (const f of cli.files().filter((x) => x.name.endsWith(".receipt.json"))) {
    for (const v of SECRETS) assert.ok(!f.text.toLowerCase().includes(v.toLowerCase()), `${f.name} carries no legacy uuid, person, text or legacy time`);
  }
}

test("RECRUIT_RESTART_PARTIAL: m4 recruit, an invitations call that commits its first invitation and then throws ends failed with every slice unconfirmed, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await seeded(t, "rcrspart");
  const cli = cliOn(t, db);
  const before = await exact(db.pool);

  // Run 1: requests, full-timers, suggestions and stories commit; the invitations store commits the first invitation
  // as its own call, then the run fails.
  let committed: string[] = [];
  const first = await cli.run({ wrap: (target) => ({ ...target, recruitImport: (links) => {
    const store = target.recruitImport(links);
    return override(store, { importInvitations: async (rows) => {
      const done = await store.importInvitations(rows.slice(0, 1));
      committed = rows.slice(0, 1).map((x) => x.legacyUuid);
      assert.equal(done.inserted, 1);
      throw new Error("interrupted after the first invitation");
    } });
  } }) });
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "recruit.write"], "run 1 ends failed with recruit.write");
  assert.deepEqual(r1.unconfirmed, [...RECRUIT_SLICES], "every slice listed as unconfirmed, in write order");
  assert.equal(r1.recruit, undefined, "a failed run reports no counts");
  assert.equal(committed.length, 1);
  assert.deepEqual(await legacyRefs(db.pool), { ...none,
    "public.recruit_requests": [R1, R2], "public.recruit_fulltimers": [F1], "public.recruit_pipeline_cards": [S1, S2, S3],
    "public.recruit_legacy_stories": [L("st", 1), L("st", 2), L("st", 3)], "public.recruit_invitations": committed,
  }, "the slices before invitations and the one committed invitation; nothing later");
  assert.deepEqual(changedTables(before, await exact(db.pool)), ["public.recruit_fulltimers", "public.recruit_invitations", "public.recruit_legacy_stories",
    "public.recruit_pipeline_cards", "public.recruit_requests"], "only those recruit tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await converges(db, cli, theTwin, { ...ALL, requests: [0, 2], fulltimers: [0, 1], suggestions: [0, 3], stories: [0, 3], invitations: [1, 1] });
});

test("RECRUIT_RESTART_KILLED: m4 recruit, a writer session terminated while its interviews transaction waits on a row lock ends failed with writerLost, holds no interview, releases the writer lock, and a plain re-run converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await seeded(t, "rcrskill");
  const cli = cliOn(t, db);
  const before = await exact(db.pool);
  const client = await blocker(t, db);

  // Run 1: everything up to applications commits; then a second session holds the first application's row, so the
  // interviews write (which share-locks each interview's application before inserting it) waits inside its transaction, and the writer session
  // is terminated there.
  let killer: ReturnType<typeof terminateWriterWhenBlocked> | undefined;
  let first;
  try {
    first = await cli.run({ wrap: (target) => ({ ...target, recruitImport: (links) => {
      const store = target.recruitImport(links);
      return override(store, { importInterviews: async (rows) => {
        await client.query("BEGIN");
        await client.query("SELECT 1 FROM recruit_request_applications WHERE legacy_application_uuid = $1 FOR UPDATE", [A1]);
        killer = terminateWriterWhenBlocked(db.pool, /FROM recruit_request_applications a JOIN/i).finally(() => client.query("ROLLBACK"));
        return store.importInterviews(rows);
      } });
    } }) });
  } finally { await killer?.catch(() => undefined); }
  const killedAt = await killer!;
  assert.deepEqual([killedAt.terminated, killedAt.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
  const r1 = first.receipt();
  assert.deepEqual([first.exit, r1.status, r1.code], [1, "failed", "m4.writerLost"], "run 1 ends failed with writerLost");
  assert.deepEqual(r1.unconfirmed, [...RECRUIT_SLICES], "every slice listed as unconfirmed, in write order");
  assert.equal(r1.recruit, undefined);
  assert.deepEqual(await legacyRefs(db.pool), { ...none,
    "public.recruit_requests": [R1, R2], "public.recruit_fulltimers": [F1], "public.recruit_pipeline_cards": [S1, S2, S3],
    "public.recruit_legacy_stories": [L("st", 1), L("st", 2), L("st", 3)], "public.recruit_invitations": [L("iv", 1), L("iv", 2)],
    "public.recruit_request_applications": [A1, A2],
  }, "everything up to applications committed; the interviews transaction died with the session");
  assert.deepEqual(changedTables(before, await exact(db.pool)), ["public.recruit_fulltimers", "public.recruit_invitations", "public.recruit_legacy_stories",
    "public.recruit_pipeline_cards", "public.recruit_request_applications", "public.recruit_requests"]);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await converges(db, cli, theTwin, { ...ALL, requests: [0, 2], fulltimers: [0, 1], suggestions: [0, 3], stories: [0, 3], invitations: [0, 2], applications: [0, 2] });
  // The columns left out of the twin comparison in the recruit tables, named for the evidence.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(Object.fromEntries(RECRUIT_TABLES.map((n) => [n, skip[n] ?? []])), LEFT_OUT);
});
/** Clock-filled columns of the recruit tables that the import leaves to the database: the import time of a story or a tick. */
const LEFT_OUT: Record<string, string[]> = { ...Object.fromEntries(RECRUIT_TABLES.map((n) => [n, [] as string[]])),
  "public.recruit_legacy_checklist_ticks": ["imported_at"], "public.recruit_legacy_stories": ["imported_at"] };

test("RECRUIT_RESTART_STALE: m4 recruit, a stuck writer holding the writer lock makes the next run refuse writerBusy and change nothing; that run's invocation name is refused; a fresh name converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await seeded(t, "rcrsstale");
  const cli = cliOn(t, db);
  const before = await exact(db.pool);

  const stuck = await stuckWriter(t, db);
  const busy = await cli.run();
  assert.deepEqual([busy.exit, busy.receipt().status, busy.receipt().code], [2, "refused", "writerBusy"], "a held writer lock refuses before any write");
  assert.deepEqual(await exact(db.pool), before, "a refused run changes no row in any table");

  await stuck.crash();
  assert.equal(await writerHolders(db.pool), 0, "an ended session holds no writer lock");
  const reused = await cli.run({ invocation: busy.invocation });
  assert.equal(reused.exit, 2, "a reused invocation name is refused");
  assert.equal(reused.receiptText, busy.receiptText, "and the earlier run's receipt is left exactly as it was");
  assert.deepEqual(await exact(db.pool), before, "nothing was written");

  await converges(db, cli, theTwin, ALL);
});
