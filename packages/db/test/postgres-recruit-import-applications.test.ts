import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitRequestApplicationsStore, runMigrations, type RecruitImportApplication } from "@studenthub/db";
import {
  acceptCardEffect, interviewCompanyDecision, jobCandidateDecision, openRequestView, pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision,
  requestApplicationOutbox, requestApplicationTransitionAllowed, requestStatusAfterPipeline, requestTakesApplications,
} from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { applicationParents, planApplications } from "../../../tools/legacy-import/src/recruit-applications.js";

// Recruit import R7b (0465): legacy request applications become read-only application history on the exact imported
// request the run accepted. Nothing is sent and no pipeline card is made. Synthetic rows only: every name and text below
// is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rapp-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, applications: PostgresRecruitRequestApplicationsStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rapp-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  applications = new PostgresRecruitRequestApplicationsStore({
    pool, companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS),
    recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision,
    authority: pipelineAuthority, takesApplications: requestTakesApplications, transitionAllowed: requestApplicationTransitionAllowed, acceptCardEffect,
    requestStatusAfter: requestStatusAfterPipeline, outbox: requestApplicationOutbox, pageSize: 25, paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rapp-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const planRequest = (extra: Record<string, unknown> = {}) => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null, ...extra,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const ap = (requestUuid: string, extra: Record<string, unknown> = {}) => ({
  application_uuid: `ap-${randomUUID()}`, request_uuid: requestUuid, candidate_id: 41, fulltimer_uuid: null, status: 0,
  created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", ...extra,
});
/** Outbox rows on this file's own company only: other suites write theirs concurrently, so a global count would race. */
const OWN_OUTBOX = "SELECT count(*)::int AS n FROM recruit_outbox o JOIN recruit_requests r ON r.id = o.request_id WHERE r.org_id = $1";
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;
const requestId = async (uuid: string) => (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [uuid])).rows[0].id as string;

test("RECRUIT_IMPORT_APPLICATIONS: each application is read-only history with legacy's status and times; nothing is sent and no card is made", async () => {
  const request = planRequest(), a = await person(), b = await person(), c = await person(), d = await person();
  assert.equal((await store.importRequests([request])).inserted, 1);
  const people = new Map([["41", a], ["42", b], ["43", c], ["44", d]]);
  const rows = [ap(request.legacyUuid), ap(request.legacyUuid, { candidate_id: 42, status: 1 }), ap(request.legacyUuid, { candidate_id: 43, status: 2 }), ap(request.legacyUuid, { candidate_id: 44, status: 3 })];
  const plan = planApplications(rows, people, applicationParents([request]));
  assert.deepEqual(plan.issues, []);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  const r = await store.importApplications(plan.applications);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [4, 0, [], []]);
  const stored = (await pool.query(`SELECT person_principal_id AS who, status, legacy_status, decided_by_principal_id AS by, created_at, decided_at
    FROM recruit_request_applications WHERE request_id = $1`, [await requestId(request.legacyUuid)])).rows;
  const iso = (t: Date | null) => t === null ? null : t.toISOString();
  const decided = "2024-03-03T08:00:00.000Z", created = "2024-03-02T07:00:00.000Z";
  assert.deepEqual(stored.map((s) => [s.who, s.status, s.legacy_status, s.by, iso(s.created_at), iso(s.decided_at)]).sort(), [
    [a, "applied", 0, null, created, null], [b, "accepted", 1, null, created, decided], [c, "accepted", 2, null, created, decided], [d, "rejected", 3, null, created, decided],
  ].sort());
  // History, not action: no outbox row and no pipeline card, even for an accepted application.
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_pipeline_cards WHERE request_id = $1", [await requestId(request.legacyUuid)]), 0);
  // A re-run is unchanged; another digest for a stored uuid is held, never overwritten.
  assert.equal((await store.importApplications(plan.applications)).unchanged, 4);
  const moved = { ...plan.applications[0]!, digest: "9".repeat(64), status: "rejected" as const, legacyStatus: 3 as const, decidedAt: "2024-03-04T00:00:00.000Z" };
  assert.deepEqual((await store.importApplications([moved])).conflicts, [{ legacyUuid: moved.legacyUuid, existingDigest: plan.applications[0]!.digest, incomingDigest: "9".repeat(64) }]);
  const rec = await store.reconcileApplications(plan.applications);
  assert.deepEqual([rec.legacy, rec.present, rec.missing, rec.changed, rec.held, rec.edited, rec.liveMatchesPlan], [4, 4, [], [], [], [], true]);
  // Other tests' imports are extra to this plan; reported as such, they are held, not extra.
  assert.ok(rec.extra.every((u) => !plan.applications.some((p) => p.legacyUuid === u)));
  const withReported = await store.reconcileApplications(plan.applications, rec.extra);
  assert.deepEqual([withReported.extra, withReported.receiptMatchesPlan], [[], rec.extra.length === 0]);
});

test("RECRUIT_IMPORT_APPLICATION_PARENTS: bound to the request the run accepted; one per person and request; never on a native request", async () => {
  const request = planRequest(), person1 = await person();
  await store.importRequests([request]);
  const base = planApplications([ap(request.legacyUuid)], new Map([["41", person1]]), applicationParents([request])).applications[0]!;
  const fresh = (extra: Partial<RecruitImportApplication> = {}): RecruitImportApplication => ({ ...base, legacyUuid: `ap-${randomUUID()}`, ...extra });
  const refusal = async (row: RecruitImportApplication) => (await store.importApplications([row])).refused.map((x) => x.code);
  assert.deepEqual(await refusal(fresh({ requestUuid: `rq-${randomUUID()}` })), ["no_request"]);
  assert.deepEqual(await refusal(fresh({ requestDigest: "8".repeat(64) })), ["request_not_accepted"]);
  assert.deepEqual(await refusal(fresh({ principalId: `missing-${randomUUID()}` })), ["no_person"]);
  assert.deepEqual(await refusal(fresh({ digest: "not a digest" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ createdAt: "garbage" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ status: "accepted", legacyStatus: 2, decidedAt: null })), ["invalid"]);
  // A status legacy never had with this legacy value is refused by the table, and the batch goes on.
  const mixed = await store.importApplications([fresh({ status: "rejected", legacyStatus: 1, decidedAt: "2024-03-03T08:00:00.000Z" }), base]);
  assert.deepEqual([mixed.inserted, mixed.refused.map((x) => x.code)], [1, ["invalid"]]);
  // A second legacy application of the same person to the same request is refused, never merged.
  assert.deepEqual(await refusal(fresh()), ["application_conflict"]);
  // An imported application never sits on a native request, by any writer.
  const native = randomUUID(), storeId = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  await assert.rejects(pool.query(`INSERT INTO recruit_request_applications(id, request_id, person_principal_id, status, legacy_application_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, 'applied', $4, $5, 0)`,
    [randomUUID(), native, person1, `ap-${randomUUID()}`, "7".repeat(64)]), /sits only on an imported request/);
  // Only an imported application carries legacy columns, and it always carries both.
  await assert.rejects(pool.query(`INSERT INTO recruit_request_applications(id, request_id, person_principal_id, legacy_status) VALUES($1, $2, $3, 0)`, [randomUUID(), native, person1]),
    (e) => (e as { constraint?: string }).constraint === "recruit_request_applications_legacy_status");
});

test("RECRUIT_IMPORT_APPLICATION_READ_ONLY: an imported application is history the person sees and no one decides or changes", async () => {
  const request = planRequest(), applicant = await person(), other = await person();
  await store.importRequests([request]);
  const plan = planApplications([ap(request.legacyUuid), ap(request.legacyUuid, { candidate_id: 42, status: 2 })], new Map([["41", applicant], ["42", other]]), applicationParents([request]));
  await store.importApplications(plan.applications);
  const reqId = await requestId(request.legacyUuid);
  const open = (await pool.query("SELECT id FROM recruit_request_applications WHERE request_id = $1 AND person_principal_id = $2", [reqId, applicant])).rows[0].id;
  // The person sees it among their applications, marked imported, and cannot apply again; nothing is sent.
  const mine = (await applications.board(applicant, { q: null, positionType: null, applied: true, page: 1 }))!;
  const row = mine.requests.find((r) => r.id === reqId)!;
  assert.deepEqual([row.application_id, row.application_imported, row.application_legacy_status], [open, true, 0]);
  const view = openRequestView(row);
  assert.deepEqual([view.application, view.canApply], [{ applicationId: open, status: "applied", imported: true, legacyStatus: 0 }, false]);
  assert.equal((await applications.openRequest(applicant, reqId))!.application_imported, true);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  assert.deepEqual(await applications.apply(applicant, reqId), { kind: "duplicate", applicationId: open });
  // Staff read the request's applications as imported history, and no one decides one.
  const lead = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const forRequest = (await applications.forRequest(lead, reqId))!;
  assert.deepEqual([forRequest.imported, forRequest.canDecide, forRequest.applications.map((x) => `${x.status}:${x.legacy_status}`).sort()], [true, false, ["accepted:2", "applied:0"]]);
  for (const to of ["accepted", "rejected"] as const) assert.deepEqual(await applications.decide(lead, open, to), { kind: "request_not_open" }, to);
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // No writer changes it, by any column; the reconcile sees a change made with the rules off.
  for (const sql of ["UPDATE recruit_request_applications SET status = 'accepted', decided_at = now() WHERE id = $1",
    "UPDATE recruit_request_applications SET legacy_digest = repeat('1', 64) WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [open]), /read-only|provenance/, sql);
  }
  await assert.rejects(pool.query("UPDATE recruit_request_applications SET legacy_application_uuid = NULL, legacy_digest = NULL, legacy_status = NULL WHERE id = $1", [open]), /read-only|provenance/);
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE recruit_request_applications SET created_at = '2024-05-01T00:00:00Z' WHERE id = $1", [open]);
    await client.query("COMMIT");
  } finally { client.release(); }
  const rec = await store.reconcileApplications(plan.applications);
  assert.deepEqual([rec.edited, rec.liveMatchesPlan], [[plan.applications.find((p) => p.principalId === applicant)!.legacyUuid], false]);
});
