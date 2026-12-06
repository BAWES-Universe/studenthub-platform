import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresOrganizationStoresStore, PostgresRecruitPipelineStore, PostgresRecruitRequestsStore, runMigrations, type RecruitPlacementRequest } from "@studenthub/db";
import {
  interviewCompanyDecision, jobCandidateDecision, pipelineAssignDecision, pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, pipelineTransitionAllowed, recruitStaffDecision,
  requestAcceptsCards, requestCreateDecision, requestReadDecision, requestStatusAfterPipeline, requestTransitionAllowed, requestTransitionDecision,
} from "../../recruit/src/index.js";

// Migration 0460: an imported legacy request may name no store (legacy `request` names a company only). It is then
// company-level: the company's readers see it, store managers do not, and nothing that needs a store can run on it.
// Synthetic rows only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rimp-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
const managers = new Map<string, { orgId: string; storeId: string }[]>();
const placements: RecruitPlacementRequest[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, stores: PostgresOrganizationStoresStore, requests: PostgresRecruitRequestsStore, pipeline: PostgresRecruitPipelineStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  requests = new PostgresRecruitRequestsStore({
    pool,
    createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async (id) => managers.get(id) ?? [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
    companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS),
  });
  pipeline = new PostgresRecruitPipelineStore({
    pool, assignDecision: (r) => pipelineAssignDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision,
    authority: pipelineAuthority, transitionAllowed: pipelineTransitionAllowed, acceptsCards: requestAcceptsCards, requestStatusAfter: requestStatusAfterPipeline,
    placement: { placeFromRecruit: async (_actor, r) => { placements.push(r); return { kind: "placed", assignmentId: randomUUID(), created: true }; } }, operatorOrgIds: OPS,
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = []) {
  const id = `rimp-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants.length ? grants : [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]);
  return id;
}
async function company() {
  const orgId = `rimp-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: `Company ${orgId}`, parentOrgId: OPS_ORG }));
  const owner = await person([{ orgId, role: "org-owner", scope: "self" }]);
  const created = await stores.create(owner, orgId, { name: "Avenues", location: null, brandId: null, mallId: null });
  return { orgId, owner, storeId: (created as { storeId: string }).storeId };
}
/** An imported company-level request, written as the importer will: no store, a legacy uuid and its digest (0461). */
async function imported(orgId: string, status = "open") {
  const id = randomUUID(), legacy = `req-${randomUUID()}`;
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, close_reason, legacy_request_uuid, legacy_digest)
    VALUES($1, $2, NULL, 'Cashier', 'Front till', '3 KWD an hour', 'part_time', 2, $3, $4, $5, 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')`, [id, orgId, status, status === "closed" ? "fulfilled" : null, legacy]);
  return { id, legacy };
}
async function native(orgId: string, owner: string, storeId: string) {
  const r = await requests.create(owner, orgId, { storeId, positionTitle: "Cashier", description: "d", compensationText: "c", positionType: "part_time", headcount: 2, periodStart: null, periodEnd: null, payModel: null, gender: "any", location: null, priority: 0, draft: false });
  return (r as { requestId: string }).requestId;
}
/** A card as the importer writes it on an imported request (a legacy key, 0462), or a native one. */
const card = async (requestId: string, personId: string, stage = "suggested", legacy = false) => {
  const id = randomUUID();
  // An imported card carries its digest and legacy status (0463): 1 suggested, 3 offered.
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, $4, $5, $6, $7)",
    [id, requestId, personId, stage, legacy ? `sug-${randomUUID()}` : null, legacy ? "e".repeat(64) : null, legacy ? ({ suggested: 1, offered: 3 } as Record<string, number>)[stage] ?? null : null]);
  return id;
};

test("RECRUIT_IMPORT_REQUEST_SCOPE: a storeless imported request is read by its company and staff, never by another company or a store manager", async () => {
  const a = await company(), b = await company();
  const req = await imported(a.orgId), stored = await native(a.orgId, a.owner, a.storeId);
  const recruiterA = await person([{ orgId: a.orgId, role: "recruiter", scope: "self" }]);
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  // A store manager of company A's only store, holding no company grant (store-only role).
  const manager = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }]);
  managers.set(manager, [{ orgId: a.orgId, storeId: a.storeId }]);
  const candidate = await person();
  await card(req.id, candidate, "suggested", true);
  await card(stored, candidate);

  // List: same company (owner, recruiter) sees it, with no store; another company's list never holds it; staff see it.
  for (const reader of [a.owner, recruiterA]) {
    const rows = await requests.listCompany(reader, a.orgId, { limit: 100 });
    const row = rows?.find((r) => r.id === req.id);
    assert.deepEqual([row?.store_id, row?.store_name, row?.org_id], [null, null, a.orgId]);
  }
  assert.equal(await requests.listCompany(b.owner, a.orgId, { limit: 100 }), null, "another company cannot list company A");
  assert.ok(!(await requests.listCompany(b.owner, b.orgId, { limit: 100 }))!.some((r) => r.id === req.id));
  assert.equal(await requests.listCompany(manager, a.orgId, { limit: 100 }), null, "a store manager has no company list");
  assert.ok((await requests.listStaff(staff, { limit: 500 }))!.some((r) => r.id === req.id && r.store_name === null));

  // Direct detail.
  const detail = await requests.get(a.owner, req.id);
  assert.deepEqual([detail?.request.store_id, detail?.request.store_name, detail?.people.length], [null, null, 1]);
  assert.equal(await requests.get(b.owner, req.id), null);
  assert.equal(await requests.get(manager, req.id), null);
  assert.equal((await requests.get(staff, req.id))?.request.id, req.id);

  // Linked people: the company and staff see the person; another company and the store manager do not.
  assert.equal((await requests.person(a.owner, req.id, candidate))?.person.principal_id, candidate);
  assert.equal((await requests.person(staff, req.id, candidate))?.person.principal_id, candidate);
  assert.equal(await requests.person(b.owner, req.id, candidate), null);
  assert.equal(await requests.person(manager, req.id, candidate), null, "a company-level request belongs to no store");
  // Control: the same manager does see the person on a request for the store they manage.
  assert.equal((await requests.person(manager, stored, candidate))?.person.principal_id, candidate);

  // Matches: the company's own readers only.
  assert.equal((await requests.matches(a.owner, req.id))?.request.store_name, null);
  assert.equal((await requests.matches(a.owner, req.id))?.rows.length, 1);
  assert.equal(await requests.matches(b.owner, req.id), null);
  assert.equal(await requests.matches(manager, req.id), null);

  // The staff pipeline page reads it too, with no store.
  const view = await pipeline.view(staff, req.id);
  assert.deepEqual([view?.request.store_name, view?.canPlacePeople, "has_store" in (view?.request ?? {})], [null, false, false]);
  assert.equal((await pipeline.view(staff, stored))?.canPlacePeople, true, "a request with a store still offers placement");
});

test("RECRUIT_IMPORT_REQUEST_PLACEMENT: placing a person on a storeless imported request fails closed before the work lane is asked", async () => {
  const a = await company(), staff = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }]);
  const req = await imported(a.orgId, "filling");
  const cardId = await card(req.id, await person(), "offered", true);
  const before = placements.length;
  // An imported request is legacy history (0462): no move at all, so placement is refused before the store check.
  assert.deepEqual(await pipeline.move(staff, cardId, "placed"), { kind: "refused", stage: "offered" });
  assert.equal(placements.length, before, "the work lane was never asked");
  assert.equal((await pool.query("SELECT stage FROM recruit_pipeline_cards WHERE id = $1", [cardId])).rows[0].stage, "offered");
  assert.deepEqual(await pipeline.move(staff, cardId, "withdrawn"), { kind: "refused", stage: "offered" });
  assert.deepEqual(await requests.transition(a.owner, req.id, "closed", "cancelled"), { kind: "refused", status: "filling" });
});

test("RECRUIT_IMPORT_REQUEST_RULES: only an imported request may lack a store; the store and the legacy key never move; text keys are unique", async () => {
  const a = await company(), b = await company();
  const code = (e: unknown) => (e as { code?: string }).code;
  // Native creation names a store: a storeless row without a legacy key is refused by the table.
  await assert.rejects(pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status)
    VALUES($1, $2, NULL, 'x', 'x', 'x', 'part_time', 1, 'open')`, [randomUUID(), a.orgId]), (e) => code(e) === "23514");
  assert.deepEqual(await requests.create(a.owner, a.orgId, { storeId: null as unknown as string, positionTitle: "x", description: "x", compensationText: "x", positionType: "part_time", headcount: 1, periodStart: null, periodEnd: null, payModel: null, gender: "any", location: null, priority: 0, draft: false }), { kind: "not_found" });
  const req = await imported(a.orgId);
  // Null-safe: a storeless request never gains a store, a stored one never loses it, and the legacy key is fixed.
  await assert.rejects(pool.query("UPDATE recruit_requests SET store_id = $2 WHERE id = $1", [req.id, a.storeId]), /cannot move/);
  const stored = await native(a.orgId, a.owner, a.storeId);
  await assert.rejects(pool.query("UPDATE recruit_requests SET store_id = NULL WHERE id = $1", [stored]), (e) => code(e) === "23514");
  await assert.rejects(pool.query("UPDATE recruit_requests SET legacy_request_uuid = NULL WHERE id = $1", [req.id]), (e) => code(e) === "23514");
  await assert.rejects(pool.query("UPDATE recruit_requests SET legacy_request_uuid = 'other-key' WHERE id = $1", [req.id]), /cannot move/);
  // An imported request with a store still needs the store to be its company's.
  await assert.rejects(pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, legacy_request_uuid, legacy_digest)
    VALUES($1, $2, $3, 'x', 'x', 'x', 'part_time', 1, 'open', $4, 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')`, [randomUUID(), a.orgId, b.storeId, `req-${randomUUID()}`]), /must belong/);
  // Each text key is unique in its table and holds only a usable legacy uuid.
  await assert.rejects(pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, legacy_request_uuid, legacy_digest)
    VALUES($1, $2, NULL, 'x', 'x', 'x', 'part_time', 1, 'open', $3, 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')`, [randomUUID(), a.orgId, req.legacy]), (e) => code(e) === "23505");
  await assert.rejects(pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, legacy_request_uuid)
    VALUES($1, $2, NULL, 'x', 'x', 'x', 'part_time', 1, 'open', ' bad')`, [randomUUID(), a.orgId]), (e) => code(e) === "23514");
  const key = `sug-${randomUUID()}`, candidate = await person(), other = await person();
  const first = randomUUID();
  const imp = "INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, 'suggested', $4, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 1)";
  await pool.query(imp, [first, req.id, candidate, key]);
  await assert.rejects(pool.query(imp, [randomUUID(), req.id, other, key]), (e) => code(e) === "23505");
  const cols = (await pool.query<{ table_name: string; column_name: string }>(`SELECT table_name, column_name FROM information_schema.columns
    WHERE column_name IN ('legacy_request_uuid','legacy_suggestion_uuid','legacy_invitation_uuid','legacy_interview_uuid','legacy_evaluation_uuid') ORDER BY 1`)).rows;
  assert.deepEqual(cols.map((c) => `${c.table_name}.${c.column_name}`), [
    "recruit_interview_evaluations.legacy_evaluation_uuid", "recruit_interviews.legacy_interview_uuid", "recruit_invitations.legacy_invitation_uuid",
    "recruit_pipeline_cards.legacy_suggestion_uuid", "recruit_requests.legacy_request_uuid",
  ]);
});
