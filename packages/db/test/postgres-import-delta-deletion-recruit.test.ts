import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 deltas and deletions for `m4 recruit` and `m4 staffwork`: what the operator CLI does today when legacy changes
// between two runs. After a complete first run, legacy gains a row, changes one, hard-deletes one or soft-deletes one,
// and the CLI runs again, then a third time on the same rows. For each, this pins the receipt's counts and the exit code,
// the refs the private report names, that nothing already stored changes or disappears and that every other table is
// unchanged (whole tables, row for row), and that the third run changes nothing. It characterizes today's CLI and changes
// none of it.
//
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix rdlt_<run>_, where <run> is
// RDELTA_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and dropped
// afterwards; under the mutation harness each is also recorded in the run's ownership ledger (RDELTA_LEDGER). Its
// temporary directory is named rdlt-<run>-, so a harness can sweep what a killed run leaves. The data is
// synthetic only: no legacy copy is read, and nothing here is a rehearsal on staging. Receipts carry counts and codes only.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.RDELTA_RUN ?? "local";
// At most 19 characters, so rdlt_<run>_ stays within isolatedImportDatabase's 25-character prefix (a harness copy run by
// a copy has a token of 18).
assert.match(RUN, /^[a-z0-9]{1,19}$/, "RDELTA_RUN is a short lower-case token");
const PREFIX = `rdlt_${RUN}_`;
/**
 * The harness's ownership ledger for this run (RDELTA_LEDGER, set only by the mutation harness): before each CREATE the
 * suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly the
 * databases this run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.RDELTA_LEDGER;
if (LEDGER !== undefined && (process.env.RDELTA_RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("RDELTA_LEDGER is not this run's ledger");
/** A database of the journey's own, recorded in the harness's ledger when there is one. */
/**
 * RDELTA_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.RDELTA_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
function ownDatabase(t: TestContext, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX);
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${PREFIX}admin`);
}
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;
type Sources = Record<string, Row[]>;
type Mode = "recruit" | "staffwork";

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the recruit delta and deletion journeys");
});

// --- recruit world and fixtures (the shapes of postgres-import-recruit-cli-dry-run) -------------------------------
/** One company (legacy 7), an area (legacy 77), three people (legacy candidates 41 to 43) and a recruiter (legacy staff 9). */
async function recruitWorld(pool: IsolatedImportDatabase["pool"]) {
  const operator = `rdlt-ops-${randomUUID()}`, org = `rdlt-org-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, $2, $3)", [org, `Company ${org}`, operator]);
  const map = (table: string, id: string, entity: string, platform: string) => pool.query(
    "INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, id, entity, platform, "f".repeat(64)]);
  await map("company", "7", "organization", org);
  const people: string[] = [];
  for (const legacyId of ["41", "42", "43"]) {
    const id = `rdlt-person-${randomUUID()}`;
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, `${id}@example.invalid`]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [id, operator]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacyId, "e".repeat(64)]);
    people.push(id);
  }
  const recruiter = { id: `rdlt-staff-${randomUUID()}`, email: `recruiter-${randomUUID().slice(0, 8)}@Example.invalid` };
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [recruiter.id, operator]);
  const area = randomUUID(), ref = "c".repeat(64);
  await pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', $2, $2, NULL, 'active', $3, $3, now(), now())`, [area, `Import Test Area ${area.slice(0, 8)}`, ref]);
  await map("area", "77", "catalogue_item", area);
  return { operator, private: [org, area, recruiter.id, recruiter.email, ...people, "example.invalid"], recruiterEmail: recruiter.email };
}

// Fixed legacy uuids, so a journey can name the rows it changes and the report's refs can be pinned.
const R = { R1: "rq-0001", R2: "rq-0002", R3: "rq-0003", F1: "ft-0001", S1: "sg-0001", S2: "sg-0002", S3: "sg-0003", S4: "sg-0004", T1: "st-0001", T2: "st-0002", T3: "st-0003",
  V1: "iv-0001", V2: "iv-0002", A1: "ap-0001", A2: "ap-0002", I1: "in-0001", I2: "in-0002", J1: "jb-0001", J2: "jb-0002", K1: "ji-0001", K2: "ji-0002",
  C1: "rc-0001", C2: "rc-0002", N1: "nt-0001", N2: "nt-0002" } as const;
const request = (uuid: string, title: string): Row => ({
  request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: title, request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
});
const job = (uuid: string, requestUuid: string, status: number): Row => ({
  job_uuid: uuid, request_uuid: requestUuid, area_uuid: "77", position: "Import Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
  compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
  status, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null,
});
/** Two requests, each with children in every slice: the recruit chain the first run imports whole. */
function recruitLegacy(recruiterEmail: string): Sources {
  return {
    request: [request(R.R1, "Import Test Cashier"), request(R.R2, "Import Test Barista")],
    fulltimer: [{
      fulltimer_uuid: R.F1, fulltimer_name: "Import Test Fulltimer", fulltimer_phone: "+96550000041", fulltimer_email: null, nationality_id: 0, country_id: 0, university_id: 0,
      fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null, fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1,
      fulltimer_driving_license: 2, fulltimer_current_salary: null, fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf",
      fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: null,
    }],
    fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [],
    suggestion: [
      { suggestion_uuid: R.S1, request_uuid: R.R1, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" },
      { suggestion_uuid: R.S2, request_uuid: R.R1, candidate_id: null, fulltimer_uuid: R.F1, suggestion_status: 3, suggestion_datetime: "2024-03-02 11:00:00" },
      { suggestion_uuid: R.S3, request_uuid: R.R2, candidate_id: 42, fulltimer_uuid: null, suggestion_status: 2, suggestion_datetime: "2024-03-02 12:00:00" },
    ],
    story: [
      { story_uuid: R.T1, request_uuid: R.R1, suggestion_uuid: R.S1, staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 2, is_old: 0,
        story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" },
      { story_uuid: R.T2, request_uuid: R.R1, suggestion_uuid: R.S2, staff_id: null, story_status: 0, story_time_spent: null, number_of_employees: null, is_old: 1,
        story_created_at: "2024-03-02 11:30:00", story_last_updated_at: null },
      { story_uuid: R.T3, request_uuid: R.R2, suggestion_uuid: R.S3, staff_id: 9, story_status: 5, story_time_spent: 45, number_of_employees: 1, is_old: 0,
        story_created_at: "2024-03-02 12:30:00", story_last_updated_at: "2024-03-04 08:00:00" },
    ],
    invitation: ([[R.V1, R.R1, 42], [R.V2, R.R2, 41]] as const).map(([v, r, c]) => ({
      invitation_uuid: v, request_uuid: r, candidate_id: c, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00",
    })),
    request_application: [
      { application_uuid: R.A1, request_uuid: R.R1, candidate_id: 41, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { application_uuid: R.A2, request_uuid: R.R2, candidate_id: 42, fulltimer_uuid: null, status: 2, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_interview: [
      { request_interview_uuid: R.I1, request_uuid: R.R1, application_uuid: R.A1, candidate_id: 41, fulltimer_uuid: null, status: 1,
        interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
      { request_interview_uuid: R.I2, request_uuid: R.R2, application_uuid: R.A2, candidate_id: 42, fulltimer_uuid: null, status: 0,
        interview_at: "2024-03-05 14:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
    ],
    job: [job(R.J1, R.R1, 1), job(R.J2, R.R2, 2)],
    job_skills: [],
    job_interest: [
      { job_interest_uuid: R.K1, job_uuid: R.J1, candidate_id: 43, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { job_interest_uuid: R.K2, job_uuid: R.J2, candidate_id: 41, status: "SHORTLISTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_checklist: [
      { request_checklist_uuid: R.C1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" },
      { request_checklist_uuid: R.C2, is_require: 0, created_at: "2021-11-26 10:00:00", updated_at: null },
    ],
    note: [
      { note_uuid: R.N1, request_uuid: R.R1, request_checklist_uuid: R.C1 },
      { note_uuid: R.N2, request_uuid: R.R2, request_checklist_uuid: R.C2 },
    ],
    staff: [
      { staff_id: 9, staff_email: `  ${recruiterEmail.toUpperCase()} `, deleted: 0, hours_per_day: 8 },
      { staff_id: 10, staff_email: null, deleted: 0, hours_per_day: 8 },
    ],
  };
}

// --- staffwork world and fixtures (the shapes of postgres-import-m5-staff-dry-run) --------------------------------
const W = { S1: "5e551011-0000-4000-8000-000000000001", S2: "5e551011-0000-4000-8000-000000000002", S4: "5e551011-0000-4000-8000-000000000004",
  Q1: "9e551011-0000-4000-8000-000000000001", A1: "ae551011-0000-4000-8000-000000000001", A3: "ae551011-0000-4000-8000-000000000003" } as const;
const QUESTION = "What did you finish yesterday?", ANSWER = "Synthetic answer text";
/** Legacy staff 1 (Amna, staff) and 2 (Bader, admin) resolve: issuer-verified with a grant on the operator. */
async function staffWorld(pool: IsolatedImportDatabase["pool"]) {
  const operator = `rdlt-ops-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [operator]);
  const people: Record<"amna" | "bader", { id: string; email: string }> = {} as never;
  for (const [key, role] of [["amna", "staff"], ["bader", "admin"]] as const) {
    const id = `rdlt-${key}-${randomUUID()}`, email = `${key}-${randomUUID().slice(0, 8)}@Example.invalid`;
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, email]);
    await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [id, email]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, 'subtree')", [id, operator, role]);
    people[key] = { id, email };
  }
  return { operator, people, private: [...Object.values(people).flatMap((p) => [p.id, p.email, p.email.toLowerCase()]), "example.invalid", "Example.invalid"] };
}
/** Two closed sessions (Amna's, Bader's), one question, one answer by Amna, and both people's hours per day. */
function staffLegacy(emails: { amna: string; bader: string }): Sources {
  return {
    staff: [
      { staff_id: 1, staff_email: emails.amna, deleted: 0, hours_per_day: 6 },
      { staff_id: 2, staff_email: emails.bader, deleted: 0, hours_per_day: 8 },
    ],
    staff_work_session: [
      { work_session_uuid: W.S1, staff_id: 1, total_minutes: 90, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:30:00" },
      { work_session_uuid: W.S2, staff_id: 2, total_minutes: 60, created_at: "2026-11-02 08:00:00", updated_at: "2026-11-02 09:00:00" },
    ],
    daily_standup_question: [{ question_uuid: W.Q1, question: QUESTION, created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" }],
    daily_standup_answer: [{ answer_uuid: W.A1, staff_id: 1, question_uuid: W.Q1, question: QUESTION, answer: ANSWER, created_at: "2026-11-01 09:30:00" }],
  };
}

// --- the shared run harness --------------------------------------------------------------------------------------
/** A staging-marked target, a refresh report with mirror provenance, the CLI's deps over the current synthetic rows, and the files it wrote. */
async function harness(t: TestContext, db: IsolatedImportDatabase, operator: string, mode: Mode, sourcesOf: () => Sources) {
  const { pool } = db;
  const dir = mkdtempSync(path.join(tmpdir(), `rdlt-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-16T01:00:00.000Z", finishedAt: "2026-12-16T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 3 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const deps = (): CliDeps => ({
    env: { ...env, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
      if (table === "interview_evaluation") return [{ n: 0 }];
      const rows = sourcesOf()[table];
      assert.ok(rows, `the CLI reads only this mode's sources: ${table}`);
      return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
    } }),
    // Every CLI connection is to the journey's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date("2026-12-16T06:00:00.000Z"),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${mode}.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main([mode], d);
    return { exit, receipt: file(d, "receipt") as M4Receipt, report: () => file(d, "report") as Record<string, any> };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((name) => name.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, receipts };
}

/** Every public table (pg_tables), each as its rows' whole text, sorted. */
async function snapshot(pool: IsolatedImportDatabase["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The tables whose rows differ between two snapshots, and for each the rows added and removed. */
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = new Set(before[t] ?? []), b = new Set(after[t] ?? []);
    const added = [...b].filter((r) => !a.has(r)), removed = [...a].filter((r) => !b.has(r));
    if (added.length || removed.length) out[t] = { added, removed };
  }
  return out;
}

/** A fresh database of the journey's own, its world, a complete first run, the change, a second run and a third on the same rows. */
async function journey(t: TestContext, mode: Mode, change: (s: Sources) => Sources) {
  const db = await ownDatabase(t, mode === "recruit" ? "rc" : "sw");
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM recruit_requests) AS r, (SELECT count(*)::int FROM work_staff_sessions) AS s")).rows,
    [{ p: 0, r: 0, s: 0 }], "the journey's own database starts with no person, request or staff session");
  let sources: Sources, operator: string, privateValues: string[];
  if (mode === "recruit") {
    const w = await recruitWorld(db.pool);
    operator = w.operator; privateValues = w.private; sources = recruitLegacy(w.recruiterEmail);
  } else {
    const w = await staffWorld(db.pool);
    operator = w.operator; privateValues = w.private; sources = staffLegacy({ amna: w.people.amna.email, bader: w.people.bader.email });
  }
  const h = await harness(t, db, operator, mode, () => sources);
  const baseline = await h.run();
  assert.deepEqual([baseline.exit, baseline.receipt.status], [0, "ok"], "the baseline run completes");
  const section = (r: M4Receipt) => (mode === "recruit" ? r.recruit : r.staffWork) as any;
  assert.equal(section(baseline.receipt).complete, true, "the baseline run is complete");
  const stored = await snapshot(db.pool);
  sources = change(structuredClone(sources));
  const second = await h.run();
  const afterSecond = await snapshot(db.pool);
  const third = await h.run();
  const afterThird = await snapshot(db.pool);
  return { db, baseline, second, third, stored, afterSecond, afterThird, section, receipts: h.receipts, privateValues };
}
type Journey = Awaited<ReturnType<typeof journey>>;

// --- what a run publishes, compactly: every count that is not zero, every flag that is false ---------------------
const RECRUIT_COUNTS = ["planned", "inserted", "unchanged", "conflicts", "missing", "changed", "extra", "held", "edited"] as const;
const STAFF_COUNTS = ["legacy", "inserted", "unchanged", "updated", "conflicts", "imported", "covered", "verified", "missing", "skipped", "extra", "held", "unaccounted"] as const;
/** Per slice (recruit) or table (staffwork): its non-zero counts, its issues and refusals when any, and any flag that is false. */
function counts(section: any): Record<string, Record<string, unknown>> {
  const tables = section.slices ?? section.tables, keys: readonly string[] = section.slices ? RECRUIT_COUNTS : STAFF_COUNTS;
  return Object.fromEntries(Object.entries<any>(tables).map(([name, x]) => {
    const o: Record<string, unknown> = {};
    for (const k of keys) if (x[k]) o[k] = x[k];
    for (const k of ["issues", "refused"]) if (Object.keys(x[k]).length) o[k] = x[k];
    for (const k of ["receiptMatchesPlan", "liveMatchesPlan", "clean"]) if (x[k] === false) o[k] = false;
    return [name, o];
  }));
}
/** The private report's refs per slice or table, only those that name any. */
function refs(report: any): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, x] of Object.entries<any>(report.slices ?? report.tables)) {
    const o = Object.fromEntries(Object.entries<any>(x).filter(([, v]) => Array.isArray(v) ? v.length : Object.keys(v).length));
    if (Object.keys(o).length) out[name] = o;
  }
  return out;
}
/** What a later run on the same rows should publish: this run's inserts counted as unchanged. */
function settled(section: any): any {
  const copy = structuredClone(section);
  for (const x of Object.values<any>(copy.slices ?? copy.tables)) { x.unchanged += x.inserted; x.inserted = 0; }
  return copy;
}
/** Legacy refs and texts of the fixtures: no receipt may carry any of them (the operator organization is the run's own binding, which a receipt names). */
const LEGACY_VALUES = [...Object.values(R), ...Object.values(W), "Import Test", "Front till", "KWD an hour", "+96550000041", "cv/test.pdf", QUESTION, ANSWER, "2024-03", "2021-11", "2026-11", "staff:"];

interface Expected {
  readonly exit: number; readonly status: string; readonly done: readonly [boolean, boolean];
  readonly counts: Record<string, Record<string, unknown>>; readonly refs: Record<string, Record<string, unknown>>;
  /** recruit: the stories balance; staffwork: the staff resolution. */
  readonly extra: Record<string, unknown>;
  readonly staffReport: Record<string, unknown>;
  /** For a new row: the tables that gain exactly these legacy refs, one row each. Otherwise nothing changes. */
  readonly added?: Record<string, readonly string[]>;
}
const JOURNEYS: readonly { name: string; title: string; mode: Mode; change: (s: Sources) => Sources; expected: Expected }[] = [
  {
    name: "RDELTA_RC_NEW", title: "a new legacy request and suggestion are inserted, nothing already stored changes, and the run stays complete", mode: "recruit",
    change: (s) => ({ ...s, request: [...s.request!, request(R.R3, "Import Test Waiter")], suggestion: [...s.suggestion!, { suggestion_uuid: R.S4, request_uuid: R.R3, candidate_id: 43, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-07 10:00:00" }] }),
    expected: { exit: 0, status: "ok", done: [true, true],
      counts: {"requests": {"planned": 3, "inserted": 1, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 4, "inserted": 1, "unchanged": 3}, "stories": {"planned": 3, "unchanged": 3}, "invitations": {"planned": 2, "unchanged": 2}, "applications": {"planned": 2, "unchanged": 2}, "interviews": {"planned": 2, "unchanged": 2}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 2, "unchanged": 2}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}},
      refs: {},
      extra: {"stories": {"sourceRows": 3, "planned": 3, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}}, added: { "public.recruit_requests": [R.R3], "public.recruit_pipeline_cards": [R.S4] } },
  },
  {
    name: "RDELTA_RC_CHANGED_REQUEST", title: "a changed legacy request is held as a conflict, holds its children down the chain and overwrites nothing; the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, request: s.request!.map((x) => x.request_uuid === R.R2 ? { ...x, request_compensation: "4 KWD an hour" } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 2, "unchanged": 2, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "stories": {"planned": 2, "unchanged": 2, "held": 1, "issues": {"unresolved_card": 1}, "receiptMatchesPlan": false}, "invitations": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "applications": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "interviews": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_application": 1}, "receiptMatchesPlan": false}, "jobs": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "interests": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_job": 1}, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"unresolved_request": 1}, "receiptMatchesPlan": false}},
      refs: {"requests": {"conflicts": ["rq-0002"], "changed": ["rq-0002"]}, "suggestions": {"issues": {"no_request": ["sg:sg-0003"]}, "held": ["sg-0003"]}, "stories": {"issues": {"unresolved_card": ["st:st-0003"]}, "held": ["st-0003"]}, "invitations": {"issues": {"no_request": ["iv:iv-0002"]}, "held": ["iv-0002"]}, "applications": {"issues": {"no_request": ["ap:ap-0002"]}, "held": ["ap-0002"]}, "interviews": {"issues": {"no_application": ["in:in-0002"]}, "held": ["in-0002"]}, "jobs": {"issues": {"no_request": ["jb:jb-0002"]}, "held": ["jb-0002"]}, "interests": {"issues": {"no_job": ["ji:ji-0002"]}, "held": ["ji-0002"]}, "ticks": {"issues": {"unresolved_request": ["rt:nt-0002"]}, "held": ["nt-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 2, "heldRows": 1, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_CHANGED_INTEREST", title: "a changed legacy job interest is held as a conflict and overwrites nothing; the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, job_interest: s.job_interest!.map((x) => x.job_interest_uuid === R.K2 ? { ...x, status: "INTERESTED", updated_at: "2024-03-09 11:00:00" } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 3}, "stories": {"planned": 3, "unchanged": 3}, "invitations": {"planned": 2, "unchanged": 2}, "applications": {"planned": 2, "unchanged": 2}, "interviews": {"planned": 2, "unchanged": 2}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}},
      refs: {"interests": {"conflicts": ["ji-0002"], "changed": ["ji-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 3, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_DELETED_REQUEST", title: "a request hard-deleted from legacy with everything under it stays stored, unchanged, and every stored row of it is reported as extra; the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, request: s.request!.filter((x) => x.request_uuid !== R.R2), suggestion: s.suggestion!.filter((x) => x.request_uuid !== R.R2), story: s.story!.filter((x) => x.request_uuid !== R.R2),
    invitation: s.invitation!.filter((x) => x.request_uuid !== R.R2), request_application: s.request_application!.filter((x) => x.request_uuid !== R.R2),
    request_interview: s.request_interview!.filter((x) => x.request_uuid !== R.R2), job: s.job!.filter((x) => x.request_uuid !== R.R2), job_interest: s.job_interest!.filter((x) => x.job_uuid !== R.J2),
    note: s.note!.filter((x) => x.request_uuid !== R.R2) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 2, "unchanged": 2, "extra": 1, "receiptMatchesPlan": false}, "stories": {"planned": 2, "unchanged": 2, "extra": 1, "receiptMatchesPlan": false}, "invitations": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "applications": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "interviews": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "jobs": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "interests": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}},
      refs: {"requests": {"extra": ["rq-0002"]}, "suggestions": {"extra": ["sg-0003"]}, "stories": {"extra": ["st-0003"]}, "invitations": {"extra": ["iv-0002"]}, "applications": {"extra": ["ap-0002"]}, "interviews": {"extra": ["in-0002"]}, "jobs": {"extra": ["jb-0002"]}, "interests": {"extra": ["ji-0002"]}, "ticks": {"extra": ["nt-0002"]}},
      extra: {"stories": {"sourceRows": 2, "planned": 2, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_DELETED_REQUEST_ONLY", title: "a request hard-deleted from legacy while its children stay is reported as extra and its children are held; nothing stored changes and the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, request: s.request!.filter((x) => x.request_uuid !== R.R2) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 2, "unchanged": 2, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "stories": {"planned": 2, "unchanged": 2, "held": 1, "issues": {"unresolved_card": 1}, "receiptMatchesPlan": false}, "invitations": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "applications": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "interviews": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_application": 1}, "receiptMatchesPlan": false}, "jobs": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_request": 1}, "receiptMatchesPlan": false}, "interests": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_job": 1}, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"unresolved_request": 1}, "receiptMatchesPlan": false}},
      refs: {"requests": {"extra": ["rq-0002"]}, "suggestions": {"issues": {"no_request": ["sg:sg-0003"]}, "held": ["sg-0003"]}, "stories": {"issues": {"unresolved_card": ["st:st-0003"]}, "held": ["st-0003"]}, "invitations": {"issues": {"no_request": ["iv:iv-0002"]}, "held": ["iv-0002"]}, "applications": {"issues": {"no_request": ["ap:ap-0002"]}, "held": ["ap-0002"]}, "interviews": {"issues": {"no_application": ["in:in-0002"]}, "held": ["in-0002"]}, "jobs": {"issues": {"no_request": ["jb:jb-0002"]}, "held": ["jb-0002"]}, "interests": {"issues": {"no_job": ["ji:ji-0002"]}, "held": ["ji-0002"]}, "ticks": {"issues": {"unresolved_request": ["rt:nt-0002"]}, "held": ["nt-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 2, "heldRows": 1, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_DELETED_TICK", title: "a checklist tick hard-deleted from legacy stays stored, unchanged, and is reported as extra; the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, note: s.note!.filter((x) => x.note_uuid !== R.N2) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 3}, "stories": {"planned": 3, "unchanged": 3}, "invitations": {"planned": 2, "unchanged": 2}, "applications": {"planned": 2, "unchanged": 2}, "interviews": {"planned": 2, "unchanged": 2}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 2, "unchanged": 2}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}},
      refs: {"ticks": {"extra": ["nt-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 3, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_DELETED_INTEREST", title: "a job interest hard-deleted from legacy stays stored, unchanged, and is reported as extra; the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, job_interest: s.job_interest!.filter((x) => x.job_interest_uuid !== R.K2) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 3}, "stories": {"planned": 3, "unchanged": 3}, "invitations": {"planned": 2, "unchanged": 2}, "applications": {"planned": 2, "unchanged": 2}, "interviews": {"planned": 2, "unchanged": 2}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 1, "unchanged": 1, "extra": 1, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}},
      refs: {"interests": {"extra": ["ji-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 3, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_RC_SOFT_DELETED_JOB", title: "a job soft-deleted in legacy is held as deleted with its interest; the stored job and interest stay unchanged and the run exits 3", mode: "recruit",
    change: (s) => ({ ...s, job: s.job!.map((x) => x.job_uuid === R.J2 ? { ...x, deleted_at: "2024-03-10 10:00:00" } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 3}, "stories": {"planned": 3, "unchanged": 3}, "invitations": {"planned": 2, "unchanged": 2}, "applications": {"planned": 2, "unchanged": 2}, "interviews": {"planned": 2, "unchanged": 2}, "jobs": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"deleted": 1}, "receiptMatchesPlan": false}, "interests": {"planned": 1, "unchanged": 1, "held": 1, "issues": {"no_job": 1}, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}},
      refs: {"jobs": {"issues": {"deleted": ["jb:jb-0002"]}, "held": ["jb-0002"]}, "interests": {"issues": {"no_job": ["ji:ji-0002"]}, "held": ["ji-0002"]}},
      extra: {"stories": {"sourceRows": 3, "planned": 3, "heldRows": 0, "unaccounted": 0, "balanced": true}}, staffReport: {"unresolved": {"unresolved": ["10"]}} },
  },
  {
    name: "RDELTA_SW_NEW", title: "a new legacy staff session and answer are inserted, nothing already stored changes, and the run stays complete", mode: "staffwork",
    change: (s) => ({ ...s, staff_work_session: [...s.staff_work_session!, { work_session_uuid: W.S4, staff_id: 1, total_minutes: 30, created_at: "2026-11-03 09:00:00", updated_at: "2026-11-03 09:30:00" }],
    daily_standup_answer: [...s.daily_standup_answer!, { answer_uuid: W.A3, staff_id: 2, question_uuid: W.Q1, question: QUESTION, answer: ANSWER, created_at: "2026-11-03 09:30:00" }] }),
    expected: { exit: 0, status: "ok", done: [true, true],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 3, "inserted": 1, "unchanged": 2, "imported": 3, "covered": 3, "verified": 3}, "work_standup_answers": {"legacy": 2, "inserted": 1, "unchanged": 1, "imported": 2, "covered": 2, "verified": 2}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}},
      refs: {},
      extra: {"staff": {"rows": 2, "resolved": 2, "unresolved": {}}}, staffReport: {"unresolved": {}}, added: { "public.work_staff_sessions": [W.S4], "public.work_standup_answers": [W.A3] } },
  },
  {
    name: "RDELTA_SW_CHANGED_SESSION", title: "a changed closed legacy session is held as a conflict and not overwritten; the run exits 3", mode: "staffwork",
    change: (s) => ({ ...s, staff_work_session: s.staff_work_session!.map((x) => x.work_session_uuid === W.S1 ? { ...x, total_minutes: 120, updated_at: "2026-11-01 11:00:00" } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 2, "unchanged": 1, "conflicts": 1, "imported": 2, "covered": 2, "verified": 1, "held": 1, "clean": false}, "work_standup_answers": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}},
      refs: {"work_staff_sessions": {"conflicts": ["5e551011-0000-4000-8000-000000000001"], "held": ["5e551011-0000-4000-8000-000000000001"]}},
      extra: {"staff": {"rows": 2, "resolved": 2, "unresolved": {}}}, staffReport: {"unresolved": {}} },
  },
  {
    name: "RDELTA_SW_CHANGED_HOURS", title: "changed legacy hours per day are held as a conflict and not overwritten; the run exits 3", mode: "staffwork",
    change: (s) => ({ ...s, staff: s.staff!.map((x) => x.staff_id === 2 ? { ...x, hours_per_day: 7 } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}, "work_standup_answers": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 1, "conflicts": 1, "imported": 2, "covered": 2, "verified": 1, "held": 1, "clean": false}},
      refs: {"work_staff_hours_per_day": {"conflicts": ["staff:2"], "held": ["staff:2"]}},
      extra: {"staff": {"rows": 2, "resolved": 2, "unresolved": {}}}, staffReport: {"unresolved": {}} },
  },
  {
    name: "RDELTA_SW_DELETED_SESSION", title: "a staff session hard-deleted from legacy stays stored, unchanged, and is reported as extra; the run exits 3", mode: "staffwork",
    change: (s) => ({ ...s, staff_work_session: s.staff_work_session!.filter((x) => x.work_session_uuid !== W.S2) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 1, "unchanged": 1, "imported": 2, "covered": 1, "verified": 1, "extra": 1, "clean": false}, "work_standup_answers": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}},
      refs: {"work_staff_sessions": {"extra": ["5e551011-0000-4000-8000-000000000002"]}},
      extra: {"staff": {"rows": 2, "resolved": 2, "unresolved": {}}}, staffReport: {"unresolved": {}} },
  },
  {
    name: "RDELTA_SW_DELETED_ANSWER", title: "a stand-up answer hard-deleted from legacy stays stored, unchanged, and is reported as extra; the run exits 3", mode: "staffwork",
    change: (s) => ({ ...s, daily_standup_answer: [] }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}, "work_standup_answers": {"imported": 1, "extra": 1, "clean": false}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}},
      refs: {"work_standup_answers": {"extra": ["ae551011-0000-4000-8000-000000000001"]}},
      extra: {"staff": {"rows": 2, "resolved": 2, "unresolved": {}}}, staffReport: {"unresolved": {}} },
  },
  {
    name: "RDELTA_SW_SOFT_DELETED_STAFF", title: "a staff member soft-deleted in legacy no longer resolves: their session and hours are held, nothing stored changes and the run exits 3", mode: "staffwork",
    change: (s) => ({ ...s, staff: s.staff!.map((x) => x.staff_id === 2 ? { ...x, deleted: 1 } : x) }),
    expected: { exit: 3, status: "incomplete", done: [false, false],
      counts: {"work_standup_questions": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_sessions": {"legacy": 2, "unchanged": 1, "imported": 2, "covered": 2, "verified": 1, "held": 1, "issues": {"no_staff": 1}, "clean": false}, "work_standup_answers": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_staff_hours_per_day": {"legacy": 2, "unchanged": 1, "imported": 2, "covered": 2, "verified": 1, "held": 1, "issues": {"no_staff": 1}, "clean": false}},
      refs: {"work_staff_sessions": {"issues": {"no_staff": ["5e551011-0000-4000-8000-000000000002"]}, "held": ["5e551011-0000-4000-8000-000000000002"]}, "work_staff_hours_per_day": {"issues": {"no_staff": ["staff:2"]}, "held": ["staff:2"]}},
      extra: {"staff": {"rows": 2, "resolved": 1, "unresolved": {"deleted": 1}}}, staffReport: {"unresolved": {"deleted": ["2"]}} },
  },
];

for (const { name, title, mode, change, expected } of JOURNEYS) {
  test(`${name} ${title}`, async (t) => {
    const j = await journey(t, mode, change);
    const c = j.section(j.second.receipt), report = j.second.report();
    assert.deepEqual([j.second.exit, j.second.receipt.status, c.complete, c.clean], [expected.exit, expected.status, ...expected.done], `${name}: exit code, status, complete and clean`);
    assert.deepEqual(counts(c), expected.counts, `${name}: the receipt's counts per ${mode === "recruit" ? "slice" : "table"}`);
    assert.deepEqual(refs(report), expected.refs, `${name}: the refs the private report names`);
    if (mode === "recruit") {
      assert.deepEqual([c.stories, Object.values(c.unaccounted).every((n) => n === 0), c.evaluationsHeld], [expected.extra.stories, true, 0], `${name}: stories balance and nothing is unaccounted`);
    } else {
      assert.deepEqual(c.staff, expected.extra.staff, `${name}: staff resolution`);
    }
    assert.deepEqual(report.staff, expected.staffReport, `${name}: unresolved staff named by reason`);
    // Nothing already stored changes or disappears, and every other table is unchanged, row for row.
    const d = diff(j.stored, j.afterSecond);
    assert.deepEqual(Object.fromEntries(Object.entries(d).map(([table, x]) => [table, x.removed])), Object.fromEntries(Object.keys(expected.added ?? {}).map((table) => [table, []])),
      `${name}: no stored row changed or disappeared, and only ${Object.keys(expected.added ?? {}).join(", ") || "no table"} gained rows`);
    for (const [table, added] of Object.entries(expected.added ?? {})) {
      assert.equal(d[table]!.added.length, added.length, `${name}: ${table} gained one row per new legacy row`);
      for (const ref of added) assert.ok(d[table]!.added.some((row) => row.includes(ref)), `${name}: ${table} gained the row for ${ref}`);
    }
    // A third run on the same legacy rows changes nothing.
    assert.deepEqual([j.third.exit, j.third.receipt.status], [j.second.exit, j.second.receipt.status], `${name}: a third run on the same rows exits the same way`);
    assert.deepEqual(j.section(j.third.receipt), settled(c), `${name}: a third run inserts nothing and publishes the same counts otherwise`);
    assert.deepEqual(diff(j.afterSecond, j.afterThird), {}, `${name}: a third run changes no row in any table`);
    // Receipts carry counts and codes only.
    for (const f of j.receipts()) for (const v of [...j.privateValues, ...LEGACY_VALUES]) assert.ok(!f.text.includes(v), `${name}: ${f.name} carries no ${v}`);
  });
}
