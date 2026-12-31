import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import { before, test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_LOCK_KEY, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { M2_CANDIDATE_COUNT_SQL } from "../../../tools/legacy-import/src/m2-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { PostgresLegacyLinkStore } from "../src/postgres-legacy-link-store.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 account link churn: what each person-bound import mode does today when staff change the legacy account link that
// resolves its person. Every such mode finds the person through legacy_account_links: `promote` (contacts), `docpromote`,
// `candidatework`, `payhistory` and `recruit`. For each mode, legacy candidate C is linked to principal P, and:
//   - RELINK: after a complete first run, staff unlink C from P and link it to P2 (PostgresLegacyLinkStore, as the staff
//     screen does), and the mode runs again;
//   - UNLINK: after a complete first run, staff unlink C and link no one;
//   - MIDRUN: inside the first run, staff move C from P to P2 after the mode's own link read and before its write (the
//     target's `candidateLinks()`, `recruitMaps().people`, `promoter().pending` or `pendingDocPromotions` is wrapped).
// Each case pins the exits, the rerun's counts (compactly), the first run's counts (history modes, MIDRUN), the run
// after the rerun where its counts differ, the private report's refs (history modes), where every
// person-bound row sits before and after the rerun (by P, P2 and the bystanders), and the tables the rerun changed. One
// more run after the rerun must change no row in any table. No receipt carries a person, a legacy id or a legacy ref. It
// characterizes today's CLI and changes none of it: the cases marked EXPOSURE and GAP are findings for the importer
// (payhistory MIDRUN was one, until the store rechecked each line's link at write time).
// recruit MIDRUN starts the relink without waiting for it: the run holds the people map's links FOR SHARE until it
// ends, so the relink must still be waiting when the target closes.
//
// Each case runs in a database of its own (helpers/isolated-import-database, prefix lchn_<run>_, where <run> is
// LINK_CHURN_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and
// dropped afterwards; its temporary directory is named lchn-<run>-. Under the mutation harness, each database is also
// recorded in the run's ownership ledger, so the harness drops exactly what a killed run made.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging. Named postgres-* so test:db
// runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.LINK_CHURN_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,19}$/, "LINK_CHURN_RUN is a short lower-case token");
const PREFIX = `lchn_${RUN}_`;
/**
 * The mutation harness's ownership ledger for this run (LINK_CHURN_LEDGER, set only by the harness, with a run name):
 * before each CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the
 * harness drops exactly the databases this run made, and nothing it merely finds under the run's prefix.
 */
const LEDGER = process.env.LINK_CHURN_LEDGER;
if (LEDGER !== undefined && (process.env.LINK_CHURN_RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) {
  throw new Error("LINK_CHURN_LEDGER is not this run's ledger");
}
/** A database of the case's own, recorded in the harness's ledger when there is one. */
/**
 * LINK_CHURN_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between a CREATE's
 * commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.LINK_CHURN_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
function ownDatabase(t: TestContext, label: string): Promise<Db> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX);
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's tag (`<prefix>admin`), so an owner can tell when its CREATE has finished.
  return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${PREFIX}admin`);
}
const NOW = "2026-12-10T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;
type Sources = Record<string, Row[]>;
type Db = IsolatedImportDatabase;
type Mode = "candidatework" | "payhistory" | "recruit";
type Wrap = (target: WriteTarget) => WriteTarget;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the link churn journeys");
});

// --- candidatework fixtures ---------------------------------------------------------------------
const CAND = "1001", STORE = "501";
const H1 = "c0a17011-0000-4000-8000-000000000001", H2 = "c0a17011-0000-4000-8000-000000000002", H3 = "c0a17011-0000-4000-8000-000000000003", H4 = "c0a17011-0000-4000-8000-000000000004";
const F1 = "f0a17011-0000-4000-8000-000000000001", F3 = "f0a17011-0000-4000-8000-000000000003";
const W1 = "d0a17011-0000-4000-8000-000000000001", W2 = "d0a17011-0000-4000-8000-000000000002", W3 = "d0a17011-0000-4000-8000-000000000003", W4 = "d0a17011-0000-4000-8000-000000000004";
const hour = (uuid: string, day: string, status = 1, extra: Row = {}): Row => ({
  candidate_working_hour_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`,
  total_time: 3600, start_location_lat: "29.3712", start_location_long: "47.9781", end_location_lat: "29.3712", end_location_long: "47.9781", note: null, status, via: "App", ...extra,
});
const feedback = (uuid: string, hourUuid: string, day: string): Row => ({
  cwlf_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, candidate_working_hour_uuid: hourUuid, status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: `${day} 12:00:00`,
});
const dayRow = (uuid: string, day: string, total = 3600): Row => ({ cwd_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, total_time: total, total_approved: 1, total_pending: 0, total_rejected: 0 });
/** Linked candidate 1001 at mapped store 501: three approved one-hour days in November, two with their own feedback. */
const hours = (): Sources => ({
  candidate: [{ candidate_id: CAND, store_id: STORE, deleted: 0 }],
  candidate_working_hour: [hour(H1, "2026-11-01"), hour(H2, "2026-11-02"), hour(H3, "2026-11-03")],
  candidate_work_log_feedback: [feedback(F1, H1, "2026-11-01"), feedback(F3, H3, "2026-11-03")],
  candidate_working_date: [dayRow(W1, "2026-11-01"), dayRow(W2, "2026-11-02"), dayRow(W3, "2026-11-03")],
});

// --- payhistory fixtures ------------------------------------------------------------------------
const transfer = (id: number, extra: Row = {}): Row => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m at 2.000 an hour, bonus 5.000 less 0.500 commission: 21.500.
const line = (id: number, transferId: number, extra: Row = {}): Row => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
/** Complete transfers 100 (October), 200 (November, two lines) and 300 (September), all company 7, linked person 1, mapped store 10. */
const pay = (): Sources => ({
  transfer: [transfer(100), transfer(200, { total: "43.000", company_total: "60.000", start_date: "2026-11-01", end_date: "2026-11-30 23:59:59" }),
    transfer(300, { start_date: "2026-09-01", end_date: "2026-09-30 23:59:59" })],
  transfer_candidate: [line(1000, 100), line(2000, 200), line(2001, 200), line(3000, 300)],
  contract: [{ contract_uuid: "c-hour", type: "HOURLY" }],
});

// --- recruit world and fixtures (the shapes of postgres-import-recruit-cli-dry-run) -------------------------------
/** One company (legacy 7), an area (legacy 77), three people (legacy candidates 41 to 43) and a recruiter (legacy staff 9). */
async function recruitWorld(pool: IsolatedImportDatabase["pool"]) {
  const operator = `lchn-ops-${randomUUID()}`, org = `lchn-org-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, $2, $3)", [org, `Company ${org}`, operator]);
  const map = (table: string, id: string, entity: string, platform: string) => pool.query(
    "INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, id, entity, platform, "f".repeat(64)]);
  await map("company", "7", "organization", org);
  const people: string[] = [];
  for (const legacyId of ["41", "42", "43"]) {
    const id = `lchn-person-${randomUUID()}`;
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, `${id}@example.invalid`]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [id, operator]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacyId, "e".repeat(64)]);
    people.push(id);
  }
  const recruiter = { id: `lchn-staff-${randomUUID()}`, email: `recruiter-${randomUUID().slice(0, 8)}@Example.invalid` };
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [recruiter.id, operator]);
  const area = randomUUID(), ref = "c".repeat(64);
  await pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', $2, $2, NULL, 'active', $3, $3, now(), now())`, [area, `Import Test Area ${area.slice(0, 8)}`, ref]);
  await map("area", "77", "catalogue_item", area);
  return { operator, people, recruiter: recruiter.id, private: [org, area, recruiter.id, recruiter.email, ...people, "example.invalid"], recruiterEmail: recruiter.email };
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


/** A link store as staff use it (unlink, link), with no snapshot behind it: the CLI never reads one. */
const links = (db: Db) => new PostgresLegacyLinkStore(db.pool, { readCandidate: async () => undefined });
const STAFF = "lchn-staff-principal";
async function newPrincipal(db: Db, label: string) {
  const id = `lchn-${label}-${randomUUID()}`;
  await db.pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, `${id}@example.invalid`]);
  return id;
}
/** Staff move legacy candidate `legacy` from `from` to `to` (unlink, then link). */
async function relink(db: Db, from: string, to: string, legacy: string) {
  const store = links(db);
  await store.unlink({ principalId: from, actor: STAFF });
  await store.link({ principalId: to, legacyCandidateId: legacy, actor: STAFF, method: "staff" });
}
async function unlink(db: Db, from: string) { await links(db).unlink({ principalId: from, actor: STAFF }); }

/** Every person-bound column of the import's tables: (table.column, principal) and its row count. */
async function personRows(db: Db, names: Record<string, string>): Promise<Record<string, Record<string, number>>> {
  const { rows: cols } = await db.pool.query<{ t: string; c: string }>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name ~ '^(work_|recruit_|legacy_pay_history_)' AND column_name ~ '(person|principal)(_id)?$'
      AND column_name NOT LIKE '%actor%' ORDER BY 1, 2`);
  const out: Record<string, Record<string, number>> = {};
  for (const { t, c } of cols) {
    const { rows } = await db.pool.query<{ p: string | null; n: number }>(`SELECT ${c}::text AS p, count(*)::int AS n FROM ${t} GROUP BY 1 ORDER BY 1`);
    for (const r of rows) if (r.p !== null) (out[`${t}.${c}`] ??= {})[names[r.p] ?? "other"] = r.n;
  }
  return out;
}
/** Every public table (pg_tables), each as its rows' whole text, sorted. */
async function snapshot(pool: Db["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
const changed = (a: Record<string, string[]>, b: Record<string, string[]>) => Object.keys(b).filter((n) => JSON.stringify(a[n]) !== JSON.stringify(b[n])).sort();

/** A fresh database with a world for `mode`: the linked person P for the churned legacy candidate, and the CLI over it. */
async function world(t: TestContext, mode: Mode) {
  const db = await ownDatabase(t, mode === "candidatework" ? "cw" : mode === "payhistory" ? "pay" : "rc");
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM legacy_account_links) AS l, (SELECT count(*)::int FROM legacy_import_target) AS t")).rows,
    [{ p: 0, l: 0, t: 0 }], "the case's own database starts with no person, link or import target");
  const { pool } = db;
  let operator: string, sources: Sources, P: string, legacy: string, others: Record<string, string> = {};
  if (mode === "recruit") {
    const w = await recruitWorld(pool);
    operator = w.operator; sources = recruitLegacy(w.recruiterEmail); P = w.people[0]!; legacy = "41";
    others = { [w.people[1]!]: "p42", [w.people[2]!]: "p43", [w.recruiter]: "recruiter" };
  } else {
    operator = `import-operator-${randomUUID()}`;
    const org = `lchn-org-${randomUUID()}`, store = randomUUID();
    P = `lchn-P-${randomUUID()}`;
    for (const x of [operator, org]) await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [x]);
    await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [store, org, "a".repeat(64)]);
    const maps = mode === "candidatework" ? [["store", "store", STORE, store]] : [["company", "organization", "7", org], ["store", "store", "10", store]];
    for (const [table, entity, legacyId, platformId] of maps) {
      await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, legacyId, entity, platformId, "b".repeat(64)]);
    }
    await pool.query("INSERT INTO principals (id) VALUES ($1)", [P]);
    legacy = mode === "candidatework" ? CAND : "1";
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [P, legacy, "c".repeat(64)]);
    sources = mode === "candidatework" ? hours() : pay();
  }
  const P2 = await newPrincipal(db, "P2");
  const dir = mkdtempSync(path.join(tmpdir(), `lchn-${RUN}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-10T01:00:00.000Z", finishedAt: "2026-12-10T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 4 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const run = async (wrap?: Wrap) => {
    const d: CliDeps = {
      env: { ...env, M4_INVOCATION: randomUUID() },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
        if (table === "interview_evaluation") return [{ n: 0 }];
        const rows = sources[table];
        assert.ok(rows, `the CLI reads only this mode's sources: ${table}`);
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      target: (e) => (wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, WRITER_SESSION_LIMITS_SQL)),
      provenance: () => ({ head: revision, clean: true, artifact }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const file = (what: string) => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${mode}.${what}.json`), "utf8"));
    return { exit, receipt: file("receipt") as M4Receipt, report: () => file("report") as Record<string, any> };
  };
  const section = (r: M4Receipt) => (mode === "candidatework" ? r.candidateWork : mode === "payhistory" ? r.payHistory : r.recruit) as any;
  const receipts = () => readdirSync(path.join(dir, "out")).filter((n) => n.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  const people = () => personRows(db, { [P]: "P", [P2]: "P2", ...others });
  return { db, run, section, receipts, people, P, P2, legacy };
}

/** The wrapped target: the mode's own link read runs, then `between` (staff relinking), then the run carries on to its write. */
function afterLinkRead(mode: Mode, between: () => Promise<void>): Wrap {
  return (target) => {
    if (mode === "recruit") {
      const maps = target.recruitMaps.bind(target);
      target.recruitMaps = () => { const m = maps(); const people = m.people; return { ...m, people: async (ids) => { const r = await people(ids); await between(); return r; } }; };
    } else {
      const read = target.candidateLinks.bind(target);
      target.candidateLinks = () => { const lookup = read(); return async (ids) => { const r = await lookup(ids); await between(); return r; }; };
    }
    return target;
  };
}

// --- promote (contacts) and docpromote: one world, the M-4 write, the M-2 document cycle --------------------------
const KEYS = { digest: createHash("sha256").update("link-churn:digest").digest(), civilId: createHash("sha256").update("link-churn:civil").digest() };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };
const PC = 970_000_000_000, PR = "lchurn01";
const pid = (n: number) => String(PC + n);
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
const PHOTO = png(17);
/** A bucket in memory: create-only puts, never a delete. */
function memoryBucket() {
  const objects = new Map<string, Buffer>();
  const staging: StagingObjects = {
    async read(key, max) { const o = objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
    async put(key, bytes) { if (objects.has(key)) return "exists"; objects.set(key, Buffer.from(bytes)); return "written"; },
    async list(prefix, page) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (page.after === undefined || k > page.after)).sort();
      return keys.length > page.limit ? { keys: keys.slice(0, page.limit), next: keys[page.limit - 1]! } : { keys };
    },
  };
  const live = {
    read: async (k: string, n: number) => { const b = objects.get(k); if (!b || b.length > n) throw new Error("unavailable"); return Buffer.from(b); },
    writeImmutable: async (k: string, b: Buffer) => { const old = objects.get(k); if (old) { if (!old.equals(b)) throw new Error("unavailable"); return; } objects.set(k, Buffer.from(b)); },
  };
  return { objects, staging, live };
}
/** Legacy candidates 0 (the churned one) and 1 (a bystander), each with contacts and a photo, and their lookups. */
function personLegacy(): Record<string, Row[]> {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Row[]>;
  const person = (n: number): Row => ({
    candidate_id: PC + n, deleted: 0, candidate_name: "Churn Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: PC, university_id: PC, candidate_area_uuid: `${PR}-a1`,
    candidate_phone: `+9655${String(PC + n).slice(-7)}`, profile_url: `lch-${PR}-${n}`, candidate_civil_id: `2${String(PC + n).slice(-11)}`, candidate_civil_need_verification: 0,
    candidate_email: `lch-${PR}-${n}@example.invalid`, candidate_email_verification: 1,
    candidate_personal_photo: `Named-Person-${PR}-${n}.png`, candidate_resume: null, candidate_civil_photo_front: null, candidate_civil_photo_back: null,
  });
  return {
    ...empty,
    country: [{ country_id: PC, country_name_en: `Country ${PR}`, country_nationality_name_en: `National ${PR}` }],
    university: [{ university_id: PC, university_name_en: `University ${PR}`, deleted: 0 }],
    area: [{ area_uuid: `${PR}-a1`, area_name_en: `Area ${PR}` }],
    candidate: [person(0), person(1)],
  };
}
type PersonMode = "promote" | "docpromote";
/**
 * A fresh database: plan, keycheck and write of the two legacy candidates, P linked to candidate 0 and B to candidate 1,
 * and the document cycle's buckets. `promote` and `docpromote` run with their accepted inputs, through an optional wrap.
 */
async function personWorld(t: TestContext) {
  const db = await ownDatabase(t, "person");
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM legacy_account_links) AS l, (SELECT count(*)::int FROM legacy_import_target) AS t")).rows,
    [{ p: 0, l: 0, t: 0 }], "the case's own database starts with no person, link or import target");
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  const { rows: [marker] } = await db.pool.query<{ target_id: string }>(`INSERT INTO legacy_import_target (environment, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5) RETURNING target_id::text`, [STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  const dir = mkdtempSync(path.join(tmpdir(), `lchn-${RUN}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sources = personLegacy(), generation = randomUUID(), lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-10T01:00:00.000Z", finishedAt: "2026-12-10T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: sources.candidate!.length } }));
  const legacyObjects = new Map<string, Buffer>([0, 1].map((n) => [`candidate-profile-photos/Named-Person-${PR}-${n}.png`, n === 0 ? PHOTO : png(18)]));
  const legacyBucket: LegacyObjectReader = { read: async (key, max) => { const o = legacyObjects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; } };
  const staging = memoryBucket(), live = memoryBucket();
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const run = async (mode: string, extra: Record<string, string> = {}, wrap?: Wrap) => {
    const invocation = randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_IMPORT_ACTOR: "c".repeat(64), M4_DATABASE_URL: db.url,
        M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
        M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org,
        ...KEY_ENV, ...extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        if (q === M2_CANDIDATE_COUNT_SQL) return [{ n: sources.candidate!.length }];
        return sources[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
      } }),
      target: (e) => (wrap ?? ((x) => x))(postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, { digest: KEYS.digest, civilId: KEYS.civilId })),
      bucket: () => legacyBucket,
      staging: () => staging.staging,
      promoter: (e) => {
        const partitions = new PostgresDocumentPartitions(db.own(e.M4_DATABASE_URL));
        const promotion = new LegacyDocumentPromotion({ partitions, objects: live.live, orgId: LIVE.org, now: () => Date.parse(NOW) });
        return { promote: (p, s, b, binding) => promotion.promote(p, s, b, binding), close: async () => { await partitions.close(); } };
      },
      provenance: () => ({ head: revision, clean: true, artifact }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const file = (what: string) => path.join(dir, "out", `${invocation}.${mode}.${what}.json`);
    return { exit, invocation, receipt: JSON.parse(readFileSync(file("receipt"), "utf8")) as M4Receipt,
      report: () => (existsSync(file("report")) ? JSON.parse(readFileSync(file("report"), "utf8")) : undefined) as Record<string, any> | undefined };
  };
  const plan = await run("plan");
  assert.equal(plan.exit, 0, "the plan completes");
  assert.equal((await run("keycheck")).exit, 0, "the keycheck completes");
  const write = await run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
  assert.deepEqual([write.exit, write.receipt.status], [0, "ok"], "the write completes");
  const accepted = { M4_ACCEPTED_WRITE: write.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! };
  const check = await run("doccheck");
  assert.equal(check.exit, 0, "the document check completes");
  const copy = await run("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation });
  assert.equal(copy.exit, 0, "the document copy completes");
  const docAccepted = { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set! };
  const P = await newPrincipal(db, "P"), P2 = await newPrincipal(db, "P2"), B = await newPrincipal(db, "B");
  await links(db).link({ principalId: P, legacyCandidateId: pid(0), actor: STAFF, method: "staff" });
  await links(db).link({ principalId: B, legacyCandidateId: pid(1), actor: STAFF, method: "staff" });
  const step = (mode: PersonMode, wrap?: Wrap) => run(mode, mode === "promote" ? accepted : docAccepted, wrap);
  const names = { [P]: "P", [P2]: "P2", [B]: "B" } as Record<string, string>;
  /** Where each person-bound row of the two modes sits: contact values, civil ids, promotions and document slots, by person. */
  const people = async () => {
    const q = async (sql: string) => (await db.pool.query<{ r: string }>(sql)).rows.map((x) => x.r.replace(/lchn-(P2|P|B)-[0-9a-f-]+/g, (m) => names[m] ?? m)).sort();
    return {
      profiles: await q("SELECT principal_id || '|' || coalesce(phone, '-') || '|' || coalesce(profile_handle, '-') AS r FROM person_profiles"),
      civil: await q("SELECT p.principal_id || '|' || coalesce(c.legacy_candidate_id, '?') AS r FROM person_civil_ids p LEFT JOIN legacy_candidate_contacts c ON c.civil_number_hash = p.number_hash"),
      contactPromotions: await q("SELECT principal_id || '|' || legacy_candidate_id AS r FROM legacy_contact_promotions"),
      docPromotions: await q("SELECT principal_id || '|' || kind || '|' || legacy_candidate_id || '|' || outcome AS r FROM legacy_document_promotions"),
      slots: await q("SELECT person_id || '|' || type || '|' || state AS r FROM candidate_document_slots"),
    };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((n) => n.endsWith(".receipt.json")).map((n) => readFileSync(path.join(dir, "out", n), "utf8"));
  return { db, step, people, receipts, P, P2, B, legacy: pid(0), live };
}
/** The wrapped target: the mode's pending read runs, then `between`, then the promotions. */
function afterPendingRead(mode: PersonMode, between: () => Promise<void>): Wrap {
  return (target) => {
    if (mode === "promote") {
      const promoter = target.promoter.bind(target);
      return { ...target, promoter: (exclude) => { const p = promoter(exclude); let done = false;
        return { pending: async (limit, after) => { const r = await p.pending(limit, after); if (!done) { done = true; await between(); } return r; }, promote: (id) => p.promote(id) }; } };
    }
    const pending = target.pendingDocPromotions.bind(target);
    let done = false;
    return { ...target, pendingDocPromotions: async (g, limit, after) => { const r = await pending(g, limit, after); if (!done) { done = true; await between(); } return r; } };
  };
}

// --- the journeys ---------------------------------------------------------------------------------------------------
type Case = "RELINK" | "UNLINK" | "MIDRUN";
type AnyMode = Mode | PersonMode;
/** A section compactly: numbers that are not zero, flags that are false, and objects and lists that are not empty, all the way down. */
function compact(x: unknown): unknown {
  if (Array.isArray(x)) return x.length ? x.map(compact) : undefined;
  if (x && typeof x === "object") {
    const o = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, compact(v)] as const).filter(([, v]) => v !== undefined));
    return Object.keys(o).length ? o : undefined;
  }
  return x === 0 || x === true ? undefined : x;
}
interface Pinned {
  /** [exit, status] of the first run (wrapped for MIDRUN), the rerun after the churn and the run after that. */
  readonly exits: readonly (readonly [number, string])[];
  /**
   * The rerun's section, compactly, and (promote, docpromote) the run after it. A history mode's next run publishes the
   * rerun's counts again, and is pinned only where it does not (the rerun was the first run to write).
   */
  readonly second: unknown; readonly third?: unknown;
  /** History modes, MIDRUN: the first run's section, compactly, as the link moved under it. */
  readonly first?: unknown;
  /** History modes: the rerun's private report refs, compactly. */
  readonly refs?: unknown;
  /** Where the person-bound rows sit after the first run and after the rerun. */
  readonly before: unknown; readonly after: unknown;
  /** The tables the rerun changed. */
  readonly changed: readonly string[];
}
/** The report's refs per slice or table (history modes), compactly. */
function reportRefs(mode: Mode, report: Record<string, any>): unknown {
  if (mode === "payhistory") return compact({ held: report.held, write: report.write.conflicts.map((x: { legacyRef: string }) => x.legacyRef), reconciliation: report.reconciliation });
  return compact(Object.fromEntries(Object.entries<any>(report.slices ?? report.tables).map(([k, v]) => [k, Object.fromEntries(Object.entries<any>(v).filter(([f]) => f !== "imported"))])));
}
/** Runs one case: the first run (with the link read wrapped for MIDRUN), the churn, the rerun and one more run; returns what it pins. */
async function churn(t: TestContext, mode: AnyMode, kase: Case): Promise<{ pinned: Pinned; receipts: string[]; private: string[] }> {
  if (mode === "promote" || mode === "docpromote") {
    const w = await personWorld(t);
    // promote: its counts and (once its walk ended) the earlier promotions it reports as moved or unlinked.
    const sec = (r: M4Receipt) => compact(mode === "promote" ? { ...r.promotion, sincePromoted: r.contactsSincePromoted } : r.docPromotion) ?? {};
    const first = kase === "MIDRUN" ? await w.step(mode, afterPendingRead(mode, () => relink(w.db, w.P, w.P2, w.legacy))) : await w.step(mode);
    const before = await w.people();
    if (kase === "RELINK") await relink(w.db, w.P, w.P2, w.legacy);
    if (kase === "UNLINK") await unlink(w.db, w.P);
    const s1 = await snapshot(w.db.pool);
    const second = await w.step(mode);
    const s2 = await snapshot(w.db.pool);
    const third = await w.step(mode);
    assert.deepEqual(changed(s2, await snapshot(w.db.pool)), [], `${mode} ${kase}: the run after the rerun changes no row in any table`);
    return { pinned: { exits: [first, second, third].map((r) => [r.exit, r.receipt.status] as const), second: sec(second.receipt), third: sec(third.receipt),
      before, after: await w.people(), changed: changed(s1, s2) }, receipts: w.receipts(), private: [w.P, w.P2, w.B, w.legacy, pid(1)] };
  }
  const w = await world(t, mode);
  let first;
  if (kase === "MIDRUN" && mode === "recruit") {
    // The people map is read FOR SHARE and held until the run ends: the relink starts after the read
    // and must wait for the run, so every row is written to the person the link named when read.
    // Checked as the target closes, just before its close ends the hold: once it does, the relink may finish at once.
    let moved: Promise<void> | undefined, settled = false, atClose: boolean | undefined;
    const read = afterLinkRead(mode, async () => { moved = relink(w.db, w.P, w.P2, w.legacy).finally(() => { settled = true; }); await sleep(300); });
    first = await w.run((target) => {
      const wrapped = read(target), close = wrapped.close.bind(wrapped);
      wrapped.close = async () => { atClose ??= settled; return close(); };
      return wrapped;
    });
    assert.ok(moved, "recruit MIDRUN: the relink started after the people read");
    assert.equal(atClose, false, "recruit MIDRUN: the relink waited for the run that read the link");
    await moved;
  } else first = kase === "MIDRUN" ? await w.run(afterLinkRead(mode, () => relink(w.db, w.P, w.P2, w.legacy))) : await w.run();
  const before = await w.people();
  if (kase === "RELINK") await relink(w.db, w.P, w.P2, w.legacy);
  if (kase === "UNLINK") await unlink(w.db, w.P);
  const s1 = await snapshot(w.db.pool);
  const second = await w.run();
  const s2 = await snapshot(w.db.pool);
  const third = await w.run();
  assert.deepEqual(changed(s2, await snapshot(w.db.pool)), [], `${mode} ${kase}: the run after the rerun changes no row in any table`);
  // The run after the rerun publishes the rerun's counts again; where it does not (the rerun was the first to write), it is pinned too.
  const again = JSON.stringify(w.section(third.receipt)) === JSON.stringify(w.section(second.receipt));
  return { pinned: { exits: [first, second, third].map((r) => [r.exit, r.receipt.status] as const), second: compact(w.section(second.receipt)),
    ...(again ? {} : { third: compact(w.section(third.receipt)) }), ...(kase === "MIDRUN" ? { first: compact(w.section(first.receipt)) } : {}),
    refs: reportRefs(mode, second.report()), before, after: await w.people(), changed: changed(s1, s2) }, receipts: w.receipts().map((f) => f.text), private: [w.P, w.P2] };
}

/** What each case shows, as the journey's title. */
const TITLES: Record<string, string> = {
  LINK_CHURN_CANDIDATEWORK_RELINK: "History stays on P; nothing is imported for P2. The placement is a conflict, its sessions and decisions are held, exit 3 on every run.",
  LINK_CHURN_CANDIDATEWORK_UNLINK: "History stays on P. The placement is extra, sessions and decisions are held as no_person, exit 3 on every run.",
  LINK_CHURN_CANDIDATEWORK_MIDRUN: "Safe: the store rechecks the person's link FOR SHARE in each write, so the first run refuses C's placement linkChanged, writes nothing of C's to P and exits 3; the rerun imports C's history to P2 and ends ok.",
  LINK_CHURN_PAYHISTORY_RELINK: "History stays on P; nothing is imported for P2. Every transfer is a conflict and every line changed, exit 3 on every run.",
  LINK_CHURN_PAYHISTORY_UNLINK: "History stays on P. Every transfer and line is extra and every line is held as no_person, exit 3 on every run.",
  LINK_CHURN_PAYHISTORY_MIDRUN: "Safe: the store rechecks each line's link FOR SHARE as it writes, so the first run refuses every transfer as linkChanged (exit 3) and writes nothing; the rerun imports C's history to P2.",
  LINK_CHURN_RECRUIT_RELINK: "History stays on P; nothing is imported for P2. The moved person's suggestion, invitation, application and interest are conflicts, exit 3 on every run.",
  LINK_CHURN_RECRUIT_UNLINK: "History stays on P. The moved person's rows are held as no_person, exit 3 on every run.",
  LINK_CHURN_RECRUIT_MIDRUN: "Safe: the people map is read FOR SHARE and held until the run ends, so the relink waits; the first run writes C's rows to P under the link it read and ends ok; the rerun reports them, as after a relink.",
  LINK_CHURN_PROMOTE_RELINK: "P keeps C's phone, handle and civil ID, now reported as moved; P2 gets a promotion record with every value taken by P, so nothing; exit 3 on every rerun.",
  LINK_CHURN_PROMOTE_UNLINK: "P keeps C's phone, handle and civil ID, now reported as unlinked (the candidate is linked to nobody); exit 3 on every rerun.",
  LINK_CHURN_PROMOTE_MIDRUN: "Safe: the promotion rechecks the link under FOR SHARE and skips P as notLinked; P2, linked meanwhile, is promoted later in the same walk.",
  LINK_CHURN_DOCPROMOTE_RELINK: "P keeps its promoted copy of C's photo, now reported as moved; P2's pair is held as promotedElsewhere, so no second person gets the file; exit 3 on every rerun.",
  LINK_CHURN_DOCPROMOTE_UNLINK: "P keeps its promoted copy of C's photo, now reported as unlinked (the candidate is linked to nobody); exit 3 on every rerun.",
  LINK_CHURN_DOCPROMOTE_MIDRUN: "Safe: the promotion rechecks the link and holds P as notLinked (exit 3); P2 is promoted later in the same walk and the rerun ends ok.",
};
/** What each case does today, pinned whole. */
/** Legacy ref shapes the private reports name: no receipt may carry one. */
const LEGACY_REFS = ["cwh:", "cwlf:", "lht:", "lhl:", "sg-0", "iv-0", "ap-0", "ji-0", "st-0", "in-0"];
const PINS: Record<string, Pinned> = {
  LINK_CHURN_CANDIDATEWORK_RELINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "conflicts": 1, "imported": 1, "covered": 1, "held": 1, "clean": false}, "work_sessions": {"legacy": 3, "issues": {"placement_not_accepted": 3}, "imported": 3, "covered": 3, "held": 3, "clean": false}, "work_decisions": {"legacy": 2, "issues": {"session_not_accepted": 2}, "imported": 2, "covered": 2, "held": 2, "clean": false}}, "days": {"compared": 3, "drift": {"missing_here": 3}, "clean": false}, "legacyTotals": {"keys": 2, "matching": 1, "gaps": {"held:placement_not_accepted": 3}, "unexplained": 1, "clean": false}, "clean": false, "complete": false},
    refs: {"work_assignments": {"conflicts": ["place:1001:501:2026-11-01"], "held": ["place:1001:501:2026-11-01"]}, "work_sessions": {"issues": {"placement_not_accepted": ["cwh:c0a17011-0000-4000-8000-000000000001", "cwh:c0a17011-0000-4000-8000-000000000002", "cwh:c0a17011-0000-4000-8000-000000000003"]}, "held": ["cwh:c0a17011-0000-4000-8000-000000000001", "cwh:c0a17011-0000-4000-8000-000000000002", "cwh:c0a17011-0000-4000-8000-000000000003"]}, "work_decisions": {"issues": {"session_not_accepted": ["cwlf:f0a17011-0000-4000-8000-000000000001", "cwlf:f0a17011-0000-4000-8000-000000000003"]}, "held": ["cwlf:f0a17011-0000-4000-8000-000000000001", "cwlf:f0a17011-0000-4000-8000-000000000003"]}},
    before: {"work_assignments.person_principal_id": {"P": 1}, "work_day_totals.person_principal_id": {"P": 3}, "work_decisions.person_principal_id": {"P": 2}, "work_sessions.person_principal_id": {"P": 3}},
    after: {"work_assignments.person_principal_id": {"P": 1}, "work_day_totals.person_principal_id": {"P": 3}, "work_decisions.person_principal_id": {"P": 2}, "work_sessions.person_principal_id": {"P": 3}},
    changed: [],
  },
  LINK_CHURN_CANDIDATEWORK_UNLINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"candidates": {"looked": 1, "unplacedUnlinked": 1}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"imported": 1, "extra": 1, "clean": false}, "work_sessions": {"legacy": 3, "issues": {"no_person": 3}, "imported": 3, "covered": 3, "held": 3, "clean": false}, "work_decisions": {"legacy": 2, "issues": {"no_person": 2}, "imported": 2, "covered": 2, "held": 2, "clean": false}}, "days": {"notCompared": 3}, "legacyTotals": {"keys": 2, "matching": 1, "gaps": {"no_person": 3}, "unexplained": 1, "clean": false}, "clean": false, "complete": false},
    refs: {"work_assignments": {"extra": ["place:1001:501:2026-11-01"]}, "work_sessions": {"issues": {"no_person": ["cwh:c0a17011-0000-4000-8000-000000000001", "cwh:c0a17011-0000-4000-8000-000000000002", "cwh:c0a17011-0000-4000-8000-000000000003"]}, "held": ["cwh:c0a17011-0000-4000-8000-000000000001", "cwh:c0a17011-0000-4000-8000-000000000002", "cwh:c0a17011-0000-4000-8000-000000000003"]}, "work_decisions": {"issues": {"no_person": ["cwlf:f0a17011-0000-4000-8000-000000000001", "cwlf:f0a17011-0000-4000-8000-000000000003"]}, "held": ["cwlf:f0a17011-0000-4000-8000-000000000001", "cwlf:f0a17011-0000-4000-8000-000000000003"]}},
    before: {"work_assignments.person_principal_id": {"P": 1}, "work_day_totals.person_principal_id": {"P": 3}, "work_decisions.person_principal_id": {"P": 2}, "work_sessions.person_principal_id": {"P": 3}},
    after: {"work_assignments.person_principal_id": {"P": 1}, "work_day_totals.person_principal_id": {"P": 3}, "work_decisions.person_principal_id": {"P": 2}, "work_sessions.person_principal_id": {"P": 3}},
    changed: [],
  },
  LINK_CHURN_CANDIDATEWORK_MIDRUN: {
    exits: [[3, "incomplete"], [0, "ok"], [0, "ok"]],
    first: {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "refused": {"linkChanged": 1}, "skipped": 1, "clean": false}, "work_sessions": {"legacy": 3, "issues": {"placement_not_accepted": 3}, "skipped": 3, "clean": false}, "work_decisions": {"legacy": 2, "issues": {"session_not_accepted": 2}, "skipped": 2, "clean": false}}, "days": {"compared": 3, "drift": {"missing_here": 3}, "clean": false}, "legacyTotals": {"keys": 1, "matching": 1, "gaps": {"held:placement_not_accepted": 3}}, "clean": false, "complete": false},
    second: {"candidates": {"looked": 1, "linked": 1, "people": 1}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "inserted": 1, "imported": 1, "covered": 1, "verified": 1}, "work_sessions": {"legacy": 3, "inserted": 3, "imported": 3, "covered": 3, "verified": 3}, "work_decisions": {"legacy": 2, "inserted": 2, "imported": 2, "covered": 2, "verified": 2}}, "days": {"compared": 3}, "legacyTotals": {"keys": 1, "matching": 1}},
    third: {"candidates": {"looked": 1, "linked": 1, "people": 1}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "unchanged": 1, "imported": 1, "covered": 1, "verified": 1}, "work_sessions": {"legacy": 3, "unchanged": 3, "imported": 3, "covered": 3, "verified": 3}, "work_decisions": {"legacy": 2, "unchanged": 2, "imported": 2, "covered": 2, "verified": 2}}, "days": {"compared": 3}, "legacyTotals": {"keys": 1, "matching": 1}},
    refs: undefined,
    before: {},
    after: {"work_assignments.person_principal_id": {"P2": 1}, "work_day_totals.person_principal_id": {"P2": 3}, "work_decisions.person_principal_id": {"P2": 2}, "work_sessions.person_principal_id": {"P2": 3}},
    changed: ["public.work_assignments", "public.work_decisions", "public.work_sessions"],
  },
  LINK_CHURN_PAYHISTORY_RELINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 3, "lines": 4, "settledLines": 4}, "write": {"conflicts": 3}, "reconciliation": {"transfers": {"changed": 3}, "lines": {"changed": 4}, "storeMatchesPlan": false}, "legacyTotals": {"keys": 3, "matching": 3}, "complete": false, "clean": false},
    refs: {"write": ["lht:100", "lht:200", "lht:300"], "reconciliation": {"transfers": {"changed": ["lht:100", "lht:200", "lht:300"]}, "lines": {"changed": ["lhl:1000", "lhl:2000", "lhl:2001", "lhl:3000"]}, "totals": {"planned": {"candidate": "86.000", "company": "120.000", "settledCandidate": "86.000"}, "stored": {"candidate": "86.000", "company": "120.000", "settledCandidate": "86.000"}}, "storeMatchesPlan": false}},
    before: {"legacy_pay_history_lines.person_id": {"P": 4}},
    after: {"legacy_pay_history_lines.person_id": {"P": 4}},
    changed: [],
  },
  LINK_CHURN_PAYHISTORY_UNLINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"lookups": {"candidates": {"looked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"held": {"transfers": {"lines_held": 3}, "lines": {"no_person": 4}}}, "reconciliation": {"transfers": {"extra": 3}, "lines": {"extra": 4}, "totalsAgree": false, "storeMatchesPlan": false, "sourceComplete": false}, "legacyTotals": {"keys": 3, "gaps": {"held:lines_held": 3}, "unexplained": 3, "clean": false}, "complete": false, "clean": false},
    refs: {"held": {"transfers": [{"legacyRef": "lht:100", "code": "lines_held"}, {"legacyRef": "lht:200", "code": "lines_held"}, {"legacyRef": "lht:300", "code": "lines_held"}], "lines": [{"legacyRef": "lhl:1000", "code": "no_person"}, {"legacyRef": "lhl:2000", "code": "no_person"}, {"legacyRef": "lhl:2001", "code": "no_person"}, {"legacyRef": "lhl:3000", "code": "no_person"}]}, "reconciliation": {"transfers": {"extra": ["lht:100", "lht:200", "lht:300"]}, "lines": {"extra": ["lhl:1000", "lhl:2000", "lhl:2001", "lhl:3000"]}, "totals": {"planned": {"candidate": "0.000", "company": "0.000", "settledCandidate": "0.000"}, "stored": {"candidate": "86.000", "company": "120.000", "settledCandidate": "86.000"}}, "storeMatchesPlan": false, "sourceComplete": false}},
    before: {"legacy_pay_history_lines.person_id": {"P": 4}},
    after: {"legacy_pay_history_lines.person_id": {"P": 4}},
    changed: [],
  },
  LINK_CHURN_PAYHISTORY_MIDRUN: {
    exits: [[3, "incomplete"], [0, "ok"], [0, "ok"]],
    first: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 3, "lines": 4, "settledLines": 4}, "write": {"refused": {"linkChanged": 3}}, "reconciliation": {"transfers": {"missing": 3}, "lines": {"missing": 4}, "totalsAgree": false, "storeMatchesPlan": false}, "legacyTotals": {"keys": 3, "unexplained": 3, "clean": false}, "complete": false, "clean": false},
    second: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 3, "lines": 4, "settledLines": 4}, "write": {"inserted": 3}, "legacyTotals": {"keys": 3, "matching": 3}},
    third: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 3, "lines": 4, "settledLines": 4}, "write": {"unchanged": 3}, "legacyTotals": {"keys": 3, "matching": 3}},
    refs: {"reconciliation": {"totals": {"planned": {"candidate": "86.000", "company": "120.000", "settledCandidate": "86.000"}, "stored": {"candidate": "86.000", "company": "120.000", "settledCandidate": "86.000"}}}},
    before: {},
    after: {"legacy_pay_history_lines.person_id": {"P2": 4}},
    changed: ["public.legacy_pay_history_lines", "public.legacy_pay_history_transfers"],
  },
  LINK_CHURN_RECRUIT_RELINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 3, "mapped": 3}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 2, "resolved": 1, "unresolved": {"unresolved": 1}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 2, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "stories": {"planned": 2, "issues": {"unresolved_card": 1}, "unchanged": 2, "held": 1, "receiptMatchesPlan": false}, "invitations": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "applications": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "interviews": {"planned": 1, "issues": {"no_application": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}}, "stories": {"sourceRows": 3, "planned": 2, "heldRows": 1}, "complete": false, "clean": false},
    refs: {"suggestions": {"conflicts": ["sg-0001"], "changed": ["sg-0001"]}, "stories": {"issues": {"unresolved_card": ["st:st-0001"]}, "held": ["st-0001"]}, "invitations": {"conflicts": ["iv-0002"], "changed": ["iv-0002"]}, "applications": {"conflicts": ["ap-0001"], "changed": ["ap-0001"]}, "interviews": {"issues": {"no_application": ["in:in-0001"]}, "held": ["in-0001"]}, "interests": {"conflicts": ["ji-0002"], "changed": ["ji-0002"]}},
    before: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"P": 1, "p43": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    after: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"P": 1, "p43": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    changed: [],
  },
  LINK_CHURN_RECRUIT_UNLINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 3, "mapped": 2}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 2, "resolved": 1, "unresolved": {"unresolved": 1}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 2, "issues": {"no_person": 1}, "unchanged": 2, "held": 1, "receiptMatchesPlan": false}, "stories": {"planned": 2, "issues": {"unresolved_card": 1}, "unchanged": 2, "held": 1, "receiptMatchesPlan": false}, "invitations": {"planned": 1, "issues": {"no_person": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "applications": {"planned": 1, "issues": {"no_person": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "interviews": {"planned": 1, "issues": {"no_person": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 1, "issues": {"no_person": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}}, "stories": {"sourceRows": 3, "planned": 2, "heldRows": 1}, "complete": false, "clean": false},
    refs: {"suggestions": {"issues": {"no_person": ["sg:sg-0001"]}, "held": ["sg-0001"]}, "stories": {"issues": {"unresolved_card": ["st:st-0001"]}, "held": ["st-0001"]}, "invitations": {"issues": {"no_person": ["iv:iv-0002"]}, "held": ["iv-0002"]}, "applications": {"issues": {"no_person": ["ap:ap-0001"]}, "held": ["ap-0001"]}, "interviews": {"issues": {"no_person": ["in:in-0001"]}, "held": ["in-0001"]}, "interests": {"issues": {"no_person": ["ji:ji-0002"]}, "held": ["ji-0002"]}},
    before: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"p43": 1, "P": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    after: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"p43": 1, "P": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    changed: [],
  },
  LINK_CHURN_RECRUIT_MIDRUN: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    first: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 3, "mapped": 3}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 2, "resolved": 1, "unresolved": {"unresolved": 1}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 2, "inserted": 2}, "fulltimers": {"planned": 1, "inserted": 1}, "suggestions": {"planned": 3, "inserted": 3}, "stories": {"planned": 3, "inserted": 3}, "invitations": {"planned": 2, "inserted": 2}, "applications": {"planned": 2, "inserted": 2}, "interviews": {"planned": 2, "inserted": 2}, "jobs": {"planned": 2, "inserted": 2}, "interests": {"planned": 2, "inserted": 2}, "steps": {"planned": 2, "inserted": 2}, "ticks": {"planned": 2, "inserted": 2}}, "stories": {"sourceRows": 3, "planned": 3}},
    second: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 3, "mapped": 3}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 2, "resolved": 1, "unresolved": {"unresolved": 1}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 2, "unchanged": 2}, "fulltimers": {"planned": 1, "unchanged": 1}, "suggestions": {"planned": 3, "unchanged": 2, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "stories": {"planned": 2, "issues": {"unresolved_card": 1}, "unchanged": 2, "held": 1, "receiptMatchesPlan": false}, "invitations": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "applications": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "interviews": {"planned": 1, "issues": {"no_application": 1}, "unchanged": 1, "held": 1, "receiptMatchesPlan": false}, "jobs": {"planned": 2, "unchanged": 2}, "interests": {"planned": 2, "unchanged": 1, "conflicts": 1, "changed": 1, "receiptMatchesPlan": false, "liveMatchesPlan": false}, "steps": {"planned": 2, "unchanged": 2}, "ticks": {"planned": 2, "unchanged": 2}}, "stories": {"sourceRows": 3, "planned": 2, "heldRows": 1}, "complete": false, "clean": false},
    refs: {"suggestions": {"conflicts": ["sg-0001"], "changed": ["sg-0001"]}, "stories": {"issues": {"unresolved_card": ["st:st-0001"]}, "held": ["st-0001"]}, "invitations": {"conflicts": ["iv-0002"], "changed": ["iv-0002"]}, "applications": {"conflicts": ["ap-0001"], "changed": ["ap-0001"]}, "interviews": {"issues": {"no_application": ["in:in-0001"]}, "held": ["in-0001"]}, "interests": {"conflicts": ["ji-0002"], "changed": ["ji-0002"]}},
    before: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"P": 1, "p43": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    after: {"recruit_invitations.person_principal_id": {"p42": 1, "P": 1}, "recruit_job_applications.person_principal_id": {"P": 1, "p43": 1}, "recruit_legacy_stories.legacy_recruiter_principal_id": {"recruiter": 2}, "recruit_pipeline_cards.person_principal_id": {"p42": 1, "P": 1}, "recruit_request_applications.person_principal_id": {"p42": 1, "P": 1}},
    changed: [],
  },
  LINK_CHURN_PROMOTE_RELINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"promoted": 1, "phone": {"taken": 1}, "handle": {"taken": 1}, "civilId": {"taken": 1}, "email": {"mismatch": 1}, "sincePromoted": {"moved": 1}},
    third: {"sincePromoted": {"moved": 1}},
    before: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P|970000000000"], "contactPromotions": ["B|970000000001", "P|970000000000"], "docPromotions": [], "slots": []},
    after: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P|970000000000"], "contactPromotions": ["B|970000000001", "P2|970000000000", "P|970000000000"], "docPromotions": [], "slots": []},
    changed: ["public.legacy_contact_promotions"],
  },
  LINK_CHURN_PROMOTE_UNLINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"sincePromoted": {"unlinked": 1}},
    third: {"sincePromoted": {"unlinked": 1}},
    before: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P|970000000000"], "contactPromotions": ["B|970000000001", "P|970000000000"], "docPromotions": [], "slots": []},
    after: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P|970000000000"], "contactPromotions": ["B|970000000001", "P|970000000000"], "docPromotions": [], "slots": []},
    changed: [],
  },
  LINK_CHURN_PROMOTE_MIDRUN: {
    exits: [[0, "ok"], [0, "ok"], [0, "ok"]],
    second: {},
    third: {},
    before: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P2|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P2|970000000000"], "contactPromotions": ["B|970000000001", "P2|970000000000"], "docPromotions": [], "slots": []},
    after: {"profiles": ["B|+96550000001|lch-lchurn01-1", "P2|+96550000000|lch-lchurn01-0"], "civil": ["B|970000000001", "P2|970000000000"], "contactPromotions": ["B|970000000001", "P2|970000000000"], "docPromotions": [], "slots": []},
    changed: [],
  },
  LINK_CHURN_DOCPROMOTE_RELINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"selected": 2, "handled": 1, "rules": {"promotedElsewhere": 1}, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "complete": false, "bounded": false, "sincePromoted": {"moved": 1}},
    third: {"selected": 2, "handled": 1, "rules": {"promotedElsewhere": 1}, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "complete": false, "bounded": false, "sincePromoted": {"moved": 1}},
    before: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P|personal-photo|active"]},
    after: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P|personal-photo|active"]},
    changed: [],
  },
  LINK_CHURN_DOCPROMOTE_UNLINK: {
    exits: [[0, "ok"], [3, "incomplete"], [3, "incomplete"]],
    second: {"selected": 2, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "bounded": false, "sincePromoted": {"unlinked": 1}},
    third: {"selected": 2, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "bounded": false, "sincePromoted": {"unlinked": 1}},
    before: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P|personal-photo|active"]},
    after: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P|personal-photo|active"]},
    changed: [],
  },
  LINK_CHURN_DOCPROMOTE_MIDRUN: {
    exits: [[3, "incomplete"], [0, "ok"], [0, "ok"]],
    second: {"selected": 2, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "bounded": false},
    third: {"selected": 2, "staged": "5840ecda2d0ce1562a049022cb6e61c9da9e46d87c99e80836da9509f9c79d3e", "bounded": false},
    before: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P2|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P2|personal-photo|active"]},
    after: {"profiles": [], "civil": [], "contactPromotions": [], "docPromotions": ["B|personal-photo|970000000001|promoted", "P2|personal-photo|970000000000|promoted"], "slots": ["B|personal-photo|active", "P2|personal-photo|active"]},
    changed: [],
  },
};
for (const mode of ["candidatework", "payhistory", "recruit", "promote", "docpromote"] as const) {
  for (const kase of ["RELINK", "UNLINK", "MIDRUN"] as const) {
    const name = `LINK_CHURN_${mode.toUpperCase()}_${kase}`;
    test(`${name}: ${TITLES[name]}`, async (t) => {
      const got = await churn(t, mode, kase);
      const pin = PINS[name]!;
      assert.deepEqual(got.pinned.before, pin.before, "where the person-bound rows sit after the first run");
      assert.deepEqual(got.pinned.after, pin.after, "where the person-bound rows sit after the rerun");
      assert.deepEqual(got.pinned.changed, pin.changed, "the tables the rerun changed");
      assert.deepEqual(got.pinned.refs, pin.refs, "the refs the rerun's private report names");
      assert.deepEqual(got.pinned.second, pin.second, "the rerun's counts");
      assert.deepEqual(got.pinned.third, pin.third, "the counts of the run after the rerun");
      assert.deepEqual(got.pinned.exits, pin.exits, "the exits of the first run, the rerun and the run after it");
      assert.deepEqual(got.pinned.first, pin.first, "the counts of the first run, as the link moved under it");
      assert.deepEqual(Object.keys(got.pinned).sort(), Object.keys(pin).sort(), "and nothing else is pinned");
      assert.ok(got.receipts.length >= 3, "the runs wrote their receipts");
      for (const text of got.receipts) for (const v of [...got.private, ...LEGACY_REFS]) assert.ok(!text.includes(v), "no receipt carries a person, a legacy id or a legacy ref");
    });
  }
}

test("LINK_CHURN_CANDIDATEWORK_REPLAY: after a complete import, a replay whose link moves between its read and its write refuses the placement linkChanged (exit 3), counts nothing unchanged, and the stored rows stay identical", async (t) => {
  const w = await world(t, "candidatework");
  const first = await w.run();
  assert.deepEqual([first.exit, first.receipt.status, w.section(first.receipt).tables.work_assignments.inserted], [0, "ok", 1], "the first run imports C's hours to P");
  const before = await snapshot(w.db.pool);
  // The replay plans with P (the same digests as stored), then staff move C to P2 before its write.
  const replay = await w.run(afterLinkRead("candidatework", () => relink(w.db, w.P, w.P2, w.legacy)));
  const tables = w.section(replay.receipt).tables;
  assert.deepEqual([replay.exit, replay.receipt.status, tables.work_assignments.inserted, tables.work_assignments.unchanged, tables.work_assignments.refused],
    [3, "incomplete", 0, 0, { linkChanged: 1 }], "the exact replay of C's placement is refused linkChanged, never counted unchanged");
  assert.deepEqual([tables.work_sessions.unchanged, tables.work_decisions.unchanged], [0, 0], "and nothing under it is counted unchanged");
  assert.deepEqual(changed(before, await snapshot(w.db.pool)).filter((n) => n.startsWith("public.work_")), [], "the stored history is identical");
  assert.deepEqual(await w.people(), { "work_assignments.person_principal_id": { P: 1 }, "work_day_totals.person_principal_id": { P: 3 },
    "work_decisions.person_principal_id": { P: 2 }, "work_sessions.person_principal_id": { P: 3 } }, "and still sits on P");
  for (const f of w.receipts()) for (const v of [w.P, w.P2, ...LEGACY_REFS]) assert.ok(!f.text.includes(v), "no receipt carries a person, a legacy id or a legacy ref");
});
// Each candidate write rechecks its own person's link, not only the first: staff move C to P2 just before the session
// write (the placement is already on P) or just before the decision write (placement and sessions on P). The moved
// rows are refused linkChanged and nothing of C's is committed after the move; what committed before stays on P.
for (const before of ["SESSIONS", "DECISIONS"] as const) {
  const write = before === "SESSIONS" ? "importSessions" : "importDecisions";
  test(`LINK_CHURN_CANDIDATEWORK_BEFORE_${before}: a link moved just before the ${before.toLowerCase()} write is refused there linkChanged, and nothing of C's is committed after the move`, async (t) => {
    const w = await world(t, "candidatework");
    let atMove: Record<string, Record<string, number>> | undefined;
    const run = await w.run((target) => ({ ...target, workImport: (links) => {
      const store = target.workImport(links);
      return new Proxy(store, { get: (s, key) => {
        const value = Reflect.get(s, key, s) as unknown;
        if (key !== write) return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(s) : value;
        return async (...args: unknown[]) => { if (!atMove) { await relink(w.db, w.P, w.P2, w.legacy); atMove = await w.people(); }
          return (value as (...a: unknown[]) => unknown).apply(s, args); };
      } });
    } }));
    assert.ok(atMove, `candidatework BEFORE_${before}: the link moved before the ${before.toLowerCase()} write`);
    assert.deepEqual(await w.people(), atMove, `candidatework BEFORE_${before}: nothing of C's is committed after the move`);
    const tables = w.section(run.receipt).tables;
    assert.deepEqual([tables.work_sessions.refused, tables.work_decisions.refused], before === "SESSIONS" ? [{ linkChanged: 3 }, {}] : [{}, { linkChanged: 2 }],
      `candidatework BEFORE_${before}: the moved rows are refused linkChanged in their own write`);
    assert.deepEqual([run.exit, run.receipt.status], [3, "incomplete"], `candidatework BEFORE_${before}: the run ends incomplete`);
  });
}
// A lost hold cannot leave stale rows. Each recruit write rereads its person's link FOR SHARE inside the transaction
// that commits the row (before a held row counts as unchanged), so when the people read's transaction is ended under
// the run (its backend terminated right after the read) and staff then move C from P to P2, no row of C's is committed
// to P: the store refuses it linkChanged, and the run ends failed recruit.linksLost. HOLDLOST is a first run (nothing
// of C's anywhere yet); HOLDLOST_REPLAY follows a complete run, so C's rows already sit on P with the planned digests.
const endPeopleHold = async (db: Db) => {
  const { rows } = await db.pool.query<{ ended: boolean }>(`SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity
    WHERE datname = current_database() AND state = 'idle in transaction' AND query = 'SELECT pg_current_xact_id_if_assigned()::text AS xact'`);
  assert.deepEqual(rows, [{ ended: true }], "recruit HOLDLOST: exactly the people read's transaction is ended");
};
/** The person-bound columns that hold C's rows (P or P2), with every bystander row left out. */
const moved = (rows: Record<string, Record<string, number>>) => Object.fromEntries(Object.entries(rows)
  .map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([n]) => n === "P" || n === "P2"))] as const).filter(([, v]) => Object.keys(v).length));
/** linkChanged refusals per slice in the private report, compactly. */
const linkRefusals = (report: Record<string, any>) => Object.fromEntries(Object.entries<any>(report.slices)
  .map(([k, v]) => [k, (v.refused?.linkChanged ?? []) as string[]] as const).filter(([, v]) => v.length));
/** The target with the people hold ended and C moved to P2 right before one store write (`write`). */
const beforeWrite = (write: "importStories" | "importInterviews", db: Db, w: { P: string; P2: string; legacy: string }, seen: { rows?: Record<string, Record<string, number>> }, rows: () => Promise<Record<string, Record<string, number>>>): Wrap =>
  (target) => ({ ...target, recruitImport: (links) => {
    const store = target.recruitImport(links);
    return new Proxy(store, { get: (s, key) => {
      const value = Reflect.get(s, key, s) as unknown;
      if (key !== write) return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(s) : value;
      return async (...args: unknown[]) => { await endPeopleHold(db); await relink(db, w.P, w.P2, w.legacy); seen.rows = moved(await rows());
        return (value as (...a: unknown[]) => unknown).apply(s, args); };
    } });
  } });
for (const at of ["READ", "REPLAY", "STORIES", "INTERVIEWS"] as const) {
  const name = `LINK_CHURN_RECRUIT_HOLDLOST_${at}`;
  test(`${name}: a recruit run whose link lock was lost commits nothing of C's to P after staff move C to P2, and ends failed`, async (t) => {
    const w = await world(t, "recruit");
    if (at === "REPLAY") assert.deepEqual((await w.run()).exit, 0, "recruit HOLDLOST: the complete run before it ends ok");
    const seen: { rows?: Record<string, Record<string, number>> } = { rows: moved(await w.people()) };
    const first = await w.run(at === "INTERVIEWS" || at === "STORIES" ? beforeWrite(at === "STORIES" ? "importStories" : "importInterviews", w.db, w, seen, w.people)
      : afterLinkRead("recruit", async () => { await endPeopleHold(w.db); await relink(w.db, w.P, w.P2, w.legacy); }));
    assert.deepEqual(moved(await w.people()), seen.rows, "recruit HOLDLOST: no row of C's is committed to P (or P2) after the link moved");
    assert.deepEqual(linkRefusals(first.report()), at === "INTERVIEWS" ? { interviews: ["in-0001"], interests: ["ji-0002"] }
      : at === "STORIES" ? { stories: ["st-0001"], invitations: ["iv-0002"], applications: ["ap-0001"], interests: ["ji-0002"] }
      : { suggestions: ["sg-0001"], invitations: ["iv-0002"], applications: ["ap-0001"], interests: ["ji-0002"] },
      "recruit HOLDLOST: each of C's rows written after the move is refused linkChanged in its write");
    assert.deepEqual([first.exit, first.receipt.status, (first.receipt as { code?: string }).code], [1, "failed", "recruit.linksLost"], "recruit HOLDLOST: the run ends failed with linksLost");
    const again = await w.run();
    assert.deepEqual(again.exit, at === "READ" ? 0 : 3, "recruit HOLDLOST: the rerun under the new link");
    // Card, invitation, request application, job interest: what committed before the move stays on P, the rest goes to P2.
    const on = (card: string, invitation: string, application: string, interest: string) => ({ "recruit_invitations.person_principal_id": { [invitation]: 1 },
      "recruit_job_applications.person_principal_id": { [interest]: 1 }, "recruit_pipeline_cards.person_principal_id": { [card]: 1 },
      "recruit_request_applications.person_principal_id": { [application]: 1 } });
    assert.deepEqual(moved(await w.people()), { READ: on("P2", "P2", "P2", "P2"), REPLAY: on("P", "P", "P", "P"), STORIES: on("P", "P2", "P2", "P2"),
      INTERVIEWS: on("P", "P", "P", "P2") }[at], "recruit HOLDLOST: where C's rows sit after the rerun");
  });
}

// The final people probe runs on the link session, after the run's last writer check: a writer lost while that probe
// waits must still fail the run m4.writerLost at the receipt boundary, never publish an ok receipt.
test("LINK_CHURN_RECRUIT_WRITERLOST_PROBE: a recruit run whose writer is lost during the final people probe ends failed m4.writerLost", async (t) => {
  const w = await world(t, "recruit");
  let ended: boolean | undefined;
  const first = await w.run((target) => {
    const maps = target.recruitMaps.bind(target);
    target.recruitMaps = () => { const m = maps(); const held = m.peopleHeld; return { ...m, peopleHeld: async () => {
      const { rows } = await w.db.pool.query<{ ended: boolean }>(`SELECT pg_terminate_backend(l.pid) AS ended FROM pg_locks l WHERE l.locktype = 'advisory'
        AND l.granted AND l.objsubid = 1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`);
      ended = rows.length === 1 && rows[0]!.ended;
      for (let j = 0; j < 200 && (await w.db.pool.query(`SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted
        AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`)).rowCount !== 0; j++) await sleep(10);
      return held();
    } }; };
    return target;
  });
  assert.equal(ended, true, "recruit WRITERLOST_PROBE: exactly the writer's session is ended during the people probe");
  assert.deepEqual([first.exit, first.receipt.status, (first.receipt as { code?: string }).code], [1, "failed", "m4.writerLost"],
    "recruit WRITERLOST_PROBE: the run ends failed with writerLost, not an ok receipt");
});

test("LINK_CHURN_PAYHISTORY_REPLAY: after a complete import, a replay whose link moves between its read and its write is refused linkChanged (exit 3), never counted unchanged, and the stored rows stay identical", async (t) => {
  const w = await world(t, "payhistory");
  const first = await w.run();
  assert.deepEqual([first.exit, first.receipt.status, w.section(first.receipt).write.inserted], [0, "ok", 3], "the first run imports C's history to P");
  const before = await snapshot(w.db.pool);
  // The replay plans with P (the same digests as stored), then staff move C to P2 before its write.
  const replay = await w.run(afterLinkRead("payhistory", () => relink(w.db, w.P, w.P2, w.legacy)));
  const write = w.section(replay.receipt).write;
  assert.deepEqual([replay.exit, replay.receipt.status, write.inserted, write.unchanged, write.conflicts, write.refused], [3, "incomplete", 0, 0, 0, { linkChanged: 3 }],
    "every exact replay is refused linkChanged, none counted unchanged");
  assert.deepEqual(changed(before, await snapshot(w.db.pool)).filter((n) => n.startsWith("public.legacy_pay_history")), [], "the stored history is identical");
  assert.deepEqual(await w.people(), { "legacy_pay_history_lines.person_id": { P: 4 } }, "and still sits on P");
  for (const f of w.receipts()) for (const v of [w.P, w.P2, ...LEGACY_REFS]) assert.ok(!f.text.includes(v), "no receipt carries a person, a legacy id or a legacy ref");
});
