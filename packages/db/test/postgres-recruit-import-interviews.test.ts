import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitInterviewsStore, runMigrations, type RecruitImportInterview } from "@studenthub/db";
import {
  evaluationAllowed, interviewCompanyDecision, interviewOutbox, interviewStageAllowed, interviewTransitionAllowed, internalNoteDecision, pipelineAuthority, pipelineLeadDecision,
  pipelineRecruiterEligible, recruitStaffDecision,
} from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { applicationParents, planApplications } from "../../../tools/legacy-import/src/recruit-applications.js";
import { interviewParents, planInterviews } from "../../../tools/legacy-import/src/recruit-interviews.js";

// Recruit import R6 (0466): legacy request interviews become read-only interview history hung on the exact imported
// application the run accepted. No card, duration, mode, outcome or completion is invented; nothing is sent and no
// native calendar shows them. Synthetic rows only: every name and text below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rint-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
const PAUSED = new Set<string>();
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, interviews: PostgresRecruitInterviewsStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rint-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  interviews = new PostgresRecruitInterviewsStore({
    pool, companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS),
    recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), authority: pipelineAuthority, internalDecision: (r) => internalNoteDecision(r, OPS), stageAllowed: interviewStageAllowed,
    transitionAllowed: interviewTransitionAllowed, evaluationAllowed, outbox: interviewOutbox, paused: async (ids) => new Set(ids.filter((id) => PAUSED.has(id))),
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rint-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const planRequest = () => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const ap = (requestUuid: string, candidate: number, status = 1) => ({
  application_uuid: `ap-${randomUUID()}`, request_uuid: requestUuid, candidate_id: candidate, fulltimer_uuid: null, status,
  created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00",
});
const iv = (requestUuid: string, applicationUuid: string, candidate: number, status: number) => ({
  request_interview_uuid: `in-${randomUUID()}`, request_uuid: requestUuid, application_uuid: applicationUuid, candidate_id: candidate, fulltimer_uuid: null, status,
  interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00",
});
/** Outbox rows on this file's own company only: other suites write theirs concurrently, so a global count would race. */
const OWN_OUTBOX = "SELECT count(*)::int AS n FROM recruit_outbox o JOIN recruit_requests r ON r.id = o.request_id WHERE r.org_id = $1";
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;
const requestId = async (uuid: string) => (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [uuid])).rows[0].id as string;

/** One imported request with two imported applications (people 41 and 42), ready for interviews. */
async function history() {
  const request = planRequest(), a = await person(), b = await person();
  assert.equal((await store.importRequests([request])).inserted, 1);
  const people = new Map([["41", a], ["42", b]]);
  const apps = planApplications([ap(request.legacyUuid, 41), ap(request.legacyUuid, 42, 2)], people, applicationParents([request]));
  assert.deepEqual(apps.issues, []);
  assert.equal((await store.importApplications(apps.applications)).inserted, 2);
  return { request, a, b, people, apps: apps.applications, parents: interviewParents(apps.applications) };
}

test("RECRUIT_IMPORT_INTERVIEWS: each interview is read-only history on its application, with legacy's status and times; nothing is sent and nothing is invented", async () => {
  const h = await history();
  const [appA, appB] = [h.apps.find((x) => x.principalId === h.a)!, h.apps.find((x) => x.principalId === h.b)!];
  const rows = [0, 1, 2, 3].map((s) => iv(h.request.legacyUuid, appA.legacyUuid, 41, s)).concat([iv(h.request.legacyUuid, appB.legacyUuid, 42, 1)]);
  const plan = planInterviews(rows, h.people, h.parents);
  assert.deepEqual(plan.issues, []);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  const r = await store.importInterviews(plan.interviews);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [5, 0, [], []]);
  const stored = (await pool.query(`SELECT a.person_principal_id AS who, i.status, i.legacy_status, i.created_at, i.scheduled_at, i.closed_at,
    i.card_id, i.duration_minutes, i.mode, i.location, i.scheduled_by_principal_id AS by
    FROM recruit_interviews i JOIN recruit_request_applications a ON a.id = i.application_id WHERE a.request_id = $1`, [await requestId(h.request.legacyUuid)])).rows;
  const iso = (t: Date | null) => t === null ? null : t.toISOString();
  const created = "2024-03-04T07:00:00.000Z", at = "2024-03-05T10:00:00.000Z", updated = "2024-03-06T06:00:00.000Z";
  assert.deepEqual(stored.map((s) => [s.who, s.status, s.legacy_status, iso(s.created_at), iso(s.scheduled_at), iso(s.closed_at), s.card_id, s.duration_minutes, s.mode, s.location, s.by]).sort(), [
    [h.a, "scheduled", 0, created, at, null, null, null, null, null, null], [h.a, "scheduled", 1, created, at, null, null, null, null, null, null],
    [h.a, "cancelled", 2, created, at, updated, null, null, null, null, null], [h.a, "cancelled", 3, created, at, updated, null, null, null, null, null],
    [h.b, "scheduled", 1, created, at, null, null, null, null, null, null],
  ].sort());
  // History, not action: no outbox row, no card, no evaluation.
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_pipeline_cards WHERE request_id = $1", [await requestId(h.request.legacyUuid)]), 0);
  // A re-run is unchanged; another digest for a stored uuid is held, never overwritten.
  assert.equal((await store.importInterviews(plan.interviews)).unchanged, 5);
  const moved = { ...plan.interviews[1]!, digest: "9".repeat(64), status: "cancelled" as const, legacyStatus: 3 as const, legacyUpdatedAt: updated };
  assert.deepEqual((await store.importInterviews([moved])).conflicts, [{ legacyUuid: moved.legacyUuid, existingDigest: plan.interviews[1]!.digest, incomingDigest: "9".repeat(64) }]);
  const rec = await store.reconcileInterviews(plan.interviews);
  assert.deepEqual([rec.legacy, rec.present, rec.missing, rec.changed, rec.held, rec.edited, rec.liveMatchesPlan], [5, 5, [], [], [], [], true]);
  assert.ok(rec.extra.every((u) => !plan.interviews.some((p) => p.legacyUuid === u)));
  const withReported = await store.reconcileInterviews(plan.interviews, rec.extra);
  assert.deepEqual([withReported.extra, withReported.receiptMatchesPlan], [[], rec.extra.length === 0]);
});

test("RECRUIT_IMPORT_INTERVIEW_PARENTS: bound to the exact application the run accepted, its request and its person; never on a native application", async () => {
  const h = await history();
  const appA = h.apps.find((x) => x.principalId === h.a)!;
  const base = planInterviews([iv(h.request.legacyUuid, appA.legacyUuid, 41, 1)], h.people, h.parents).interviews[0]!;
  const fresh = (extra: Partial<RecruitImportInterview> = {}): RecruitImportInterview => ({ ...base, legacyUuid: `in-${randomUUID()}`, ...extra });
  const refusal = async (row: RecruitImportInterview) => (await store.importInterviews([row])).refused.map((x) => x.code);
  assert.deepEqual(await refusal(fresh({ applicationUuid: `ap-${randomUUID()}` })), ["no_application"]);
  assert.deepEqual(await refusal(fresh({ applicationDigest: "8".repeat(64) })), ["application_not_accepted"]);
  assert.deepEqual(await refusal(fresh({ requestUuid: `rq-${randomUUID()}` })), ["application_mismatch"]);
  assert.deepEqual(await refusal(fresh({ principalId: h.b })), ["application_mismatch"]);
  assert.deepEqual(await refusal(fresh({ digest: "not a digest" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ interviewAt: "garbage" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ status: "cancelled", legacyStatus: 3, legacyUpdatedAt: null })), ["invalid"]);
  // A status legacy never had with this legacy value is refused by the table, and the batch goes on.
  const mixed = await store.importInterviews([fresh({ status: "cancelled", legacyStatus: 1, legacyUpdatedAt: "2024-03-06T06:00:00.000Z" }), base]);
  assert.deepEqual([mixed.inserted, mixed.refused.map((x) => x.code)], [1, ["invalid"]]);
  // Several legacy interviews on one application are kept: each is its own row.
  assert.equal((await store.importInterviews([fresh()])).inserted, 1);
  // An imported interview never hangs on a native application, and a native one keeps its card, duration and mode.
  const native = randomUUID(), storeId = randomUUID(), nativeApp = randomUUID(), applicant = await person();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  await pool.query(`INSERT INTO recruit_request_applications(id, request_id, person_principal_id) VALUES($1, $2, $3)`, [nativeApp, native, applicant]);
  await assert.rejects(pool.query(`INSERT INTO recruit_interviews(id, application_id, scheduled_at, legacy_interview_uuid, legacy_digest, legacy_status) VALUES($1, $2, now(), $3, $4, 1)`,
    [randomUUID(), nativeApp, `in-${randomUUID()}`, "7".repeat(64)]), /hangs only on an imported application/);
  await assert.rejects(pool.query(`INSERT INTO recruit_interviews(id, application_id, scheduled_at) VALUES($1, $2, now())`, [randomUUID(), nativeApp]),
    (e) => (e as { constraint?: string }).constraint === "recruit_interviews_provenance_shape");
  // An imported interview carries no native fields.
  const appId = (await pool.query("SELECT id FROM recruit_request_applications WHERE legacy_application_uuid = $1", [appA.legacyUuid])).rows[0].id;
  await assert.rejects(pool.query(`INSERT INTO recruit_interviews(id, application_id, scheduled_at, duration_minutes, legacy_interview_uuid, legacy_digest, legacy_status) VALUES($1, $2, now(), 30, $3, $4, 1)`,
    [randomUUID(), appId, `in-${randomUUID()}`, "7".repeat(64)]), (e) => (e as { constraint?: string }).constraint === "recruit_interviews_provenance_shape");
});

test("RECRUIT_IMPORT_INTERVIEW_READ_ONLY: history on the request's page, out of every calendar, and no one changes or evaluates it", async () => {
  const h = await history();
  const appA = h.apps.find((x) => x.principalId === h.a)!, appB = h.apps.find((x) => x.principalId === h.b)!;
  const plan = planInterviews([iv(h.request.legacyUuid, appA.legacyUuid, 41, 0), iv(h.request.legacyUuid, appB.legacyUuid, 42, 3)], h.people, h.parents);
  await store.importInterviews(plan.interviews);
  const reqId = await requestId(h.request.legacyUuid);
  const ids = (await pool.query<{ id: string; legacy_status: number }>(`SELECT i.id, i.legacy_status FROM recruit_interviews i JOIN recruit_request_applications a ON a.id = i.application_id WHERE a.request_id = $1`, [reqId])).rows;
  const open = ids.find((x) => x.legacy_status === 0)!.id;
  // Staff read it as imported history: legacy statuses, no write, no native interview.
  const lead = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const page = (await interviews.forRequest(lead, reqId))!;
  assert.deepEqual([page.canWrite, page.interviews.length, page.imported!.map((x) => `${x.status}:${x.legacy_status}:${x.legacy_updated_at === null}`).sort()],
    [false, 0, ["cancelled:3:false", "scheduled:0:true"]]);
  assert.ok(page.imported!.every((x) => !("card_id" in x) && !("person_principal_id" in x) && !("duration_minutes" in x)));
  // The company reads it too, without paused people.
  const company = await person([{ orgId: ORG, role: "org-owner", scope: "self" }]);
  PAUSED.add(h.b);
  try {
    assert.deepEqual((await interviews.forRequest(company, reqId))!.imported!.map((x) => x.legacy_status), [0]);
    assert.equal((await interviews.forRequest(lead, reqId))!.imported!.length, 2);
  } finally { PAUSED.delete(h.b); }
  // No calendar, company list or staff list shows it, and no one cancels or evaluates it.
  assert.equal((await interviews.forStaff(lead, 1))!.interviews.some((x) => ids.some((i) => i.id === x.id)), false);
  assert.equal((await interviews.forOrganization(lead, ORG, 1))!.interviews.some((x) => ids.some((i) => i.id === x.id)), false);
  assert.equal((await interviews.mine(h.a)).some((x) => ids.some((i) => i.id === x.id)), false);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  assert.deepEqual(await interviews.cancel(lead, open), { kind: "not_found" });
  assert.deepEqual(await interviews.evaluate(lead, open, { outcome: "passed", rating: null, sharedNote: null, internalNote: null }), { kind: "not_found" });
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // A native request's page has no imported key at all.
  const native = randomUUID(), storeId = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Souq', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  assert.equal(Object.hasOwn((await interviews.forRequest(lead, native))!, "imported"), false);
  // No writer changes it, by any column, and no evaluation is written on it.
  for (const sql of ["UPDATE recruit_interviews SET status = 'cancelled', closed_at = now() WHERE id = $1",
    "UPDATE recruit_interviews SET legacy_digest = repeat('1', 64) WHERE id = $1",
    "UPDATE recruit_interviews SET legacy_interview_uuid = NULL WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [open]), /read-only|provenance|not rewritten/, sql);
  }
  await assert.rejects(pool.query("INSERT INTO recruit_interview_evaluations(id, interview_id, version, outcome) VALUES($1, $2, 1, 'passed')", [randomUUID(), open]), /takes no evaluation/);
  // The reconcile sees a change made with the rules off.
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE recruit_interviews SET scheduled_at = '2024-05-01T00:00:00Z' WHERE id = $1", [open]);
    await client.query("COMMIT");
  } finally { client.release(); }
  const rec = await store.reconcileInterviews(plan.interviews);
  assert.deepEqual([rec.edited, rec.liveMatchesPlan], [[plan.interviews.find((x) => x.legacyStatus === 0)!.legacyUuid], false]);
  // The parent application is compared by its digest too: an application rewritten with the rules off shows its interview as edited.
  const cancelled = plan.interviews.find((x) => x.legacyStatus === 3)!;
  const parent = await pool.connect();
  try {
    await parent.query("BEGIN"); await parent.query("SET LOCAL session_replication_role = replica");
    await parent.query("UPDATE recruit_request_applications SET legacy_digest = repeat('5', 64) WHERE legacy_application_uuid = $1", [cancelled.applicationUuid]);
    await parent.query("COMMIT");
  } finally { parent.release(); }
  assert.deepEqual((await store.reconcileInterviews(plan.interviews)).edited, [plan.interviews.find((x) => x.legacyStatus === 0)!.legacyUuid, cancelled.legacyUuid].sort());
});
