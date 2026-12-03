import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresOrganizationStoresStore, PostgresRecruitRequestsStore, runMigrations, type RecruitRequestsStoreOptions } from "@studenthub/db";
import { pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision, requestCreateDecision, requestReadDecision, requestTransitionAllowed, requestTransitionDecision } from "../../recruit/src/index.js";

// A-08: a recruiter's assigned requests (legacy staff story/active-story and story/all-old-stories). Synthetic data only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `myreq-ops-${randomUUID()}`, OPS = [OPS_ORG];
let pool: pg.Pool, authz: PostgresAuthzStore, stores: PostgresOrganizationStoresStore, requests: PostgresRecruitRequestsStore, bare: PostgresRecruitRequestsStore;
before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "StudentHub operator" }));
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  const options: RecruitRequestsStoreOptions = {
    pool,
    createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS),
    readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS),
    staffDecision: (r) => recruitStaffDecision(r, OPS),
    transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  };
  bare = new PostgresRecruitRequestsStore(options);
  requests = new PostgresRecruitRequestsStore({ ...options, leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS) });
});
after(async () => pool.end());

async function organization() {
  const id = `myreq-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Company ${id}`, parentOrgId: "root" }));
  return id;
}
async function principal(orgId: string, role: string, scope: "self" | "subtree" = "self", displayName?: string) {
  const id = `myreq-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, ...(displayName ? { displayName } : {}) }));
  await authz.grantMany(id, [{ orgId, role, scope }]);
  return id;
}
async function company() {
  const orgId = await organization(), owner = await principal(orgId, "org-owner");
  const created = await stores.create(owner, orgId, { name: `Store ${randomUUID().slice(0, 8)}`, location: null, brandId: null, mallId: null });
  assert.equal(created.kind, "created");
  return { orgId, owner, storeId: (created as { storeId: string }).storeId };
}
async function request(c: { orgId: string; owner: string; storeId: string }, recruiter: string | null, title = "Cashier") {
  const r = await requests.create(c.owner, c.orgId, { storeId: c.storeId, positionTitle: title, description: "d", compensationText: "c", positionType: "part_time", headcount: 3,
    periodStart: null, periodEnd: null, payModel: null, gender: "any", location: null, priority: 0, draft: false });
  assert.equal(r.kind, "created");
  const id = (r as { requestId: string }).requestId;
  if (recruiter) await pool.query("UPDATE recruit_requests SET assigned_recruiter_principal_id = $2, assigned_at = clock_timestamp() WHERE id = $1", [id, recruiter]);
  return id;
}
async function move(c: { owner: string }, id: string, ...steps: ([string] | ["closed", "fulfilled" | "cancelled"])[]) {
  for (const [to, reason] of steps) assert.equal((await requests.transition(c.owner, id, to as never, (reason ?? null) as never)).kind, "transitioned", `${id} to ${to}`);
}
async function card(requestId: string, stage: string) {
  const person = await principal(OPS_ORG, "candidate");
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, $4)", [randomUUID(), requestId, person, stage]);
}
const ids = (page: Awaited<ReturnType<PostgresRecruitRequestsStore["listAssigned"]>>) => page?.rows.map((r) => r.id);

test("MYREQ_PG_OWN a recruiter reads their own assigned requests: open and filling while working, filled and closed once finished, newest first", async () => {
  const c = await company(), recruiter = await principal(OPS_ORG, "recruiter", "subtree", "Rana <R>"), other = await principal(OPS_ORG, "recruiter", "subtree");
  const open = await request(c, recruiter, "Open"), filling = await request(c, recruiter, "Filling"), filled = await request(c, recruiter, "Filled");
  const closed = await request(c, recruiter, "Closed"), cancelled = await request(c, recruiter, "Cancelled"), notMine = await request(c, other), unassigned = await request(c, null);
  await move(c, filling, ["filling"]); await move(c, filled, ["filling"], ["filled"]); await move(c, closed, ["filling"], ["closed", "fulfilled"]);
  await move(c, cancelled, ["closed", "cancelled"]);
  const active = await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 50 });
  assert.deepEqual(active?.recruiter, { id: recruiter, name: "Rana <R>" });
  assert.deepEqual(ids(active), [filling, open], "open and filling, newest first; another recruiter's and unassigned requests never");
  const past = await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "past", limit: 50 });
  assert.deepEqual(ids(past), [closed, filled], "filled and closed (fulfilled); a cancelled request has lost its recruiter");
  assert.ok(!ids(active)!.includes(notMine) && !ids(past)!.includes(unassigned));
  assert.equal(active!.rows[0]!.org_id, c.orgId);
  assert.ok(active!.rows[0]!.assigned_at, "the assignment time is read");
});

test("MYREQ_PG_CARDS each request carries its pipeline counts per stage; withdrawn cards are not counted", async () => {
  const c = await company(), recruiter = await principal(OPS_ORG, "staff", "subtree");
  const id = await request(c, recruiter), empty = await request(c, recruiter);
  for (const stage of ["suggested", "suggested", "contacted", "interviewing", "offered", "placed", "withdrawn"]) await card(id, stage);
  const page = await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 50 });
  assert.deepEqual(page?.rows.find((r) => r.id === id)?.cards, { suggested: 2, contacted: 1, interviewing: 1, offered: 1, placed: 1 });
  assert.deepEqual(page?.rows.find((r) => r.id === empty)?.cards, { suggested: 0, contacted: 0, interviewing: 0, offered: 0, placed: 0 });
});

test("MYREQ_PG_ACCESS a lead reads any recruiter's list; a recruiter reads only their own; anyone else, a revoked recruiter and an unknown recruiter get null", async () => {
  const c = await company(), recruiter = await principal(OPS_ORG, "recruiter", "subtree"), peer = await principal(OPS_ORG, "recruiter", "subtree");
  const lead = await principal(OPS_ORG, "admin", "subtree"), owner = c.owner, companyRecruiter = await principal(c.orgId, "recruiter");
  const id = await request(c, recruiter);
  assert.deepEqual(ids(await requests.listAssigned(lead, { recruiterId: recruiter, state: "active", limit: 50 })), [id], "a lead reads another recruiter's list");
  assert.equal(await requests.listAssigned(peer, { recruiterId: recruiter, state: "active", limit: 50 }), null, "a recruiter cannot read a peer's list");
  assert.equal(await requests.listAssigned(owner, { recruiterId: owner, state: "active", limit: 50 }), null, "a company owner is no recruiter");
  assert.equal(await requests.listAssigned(companyRecruiter, { recruiterId: companyRecruiter, state: "active", limit: 50 }), null, "a company's own recruiter grant is not an operator recruiter grant");
  assert.equal(await requests.listAssigned(lead, { recruiterId: `myreq-person-${randomUUID()}`, state: "active", limit: 50 }), null, "an unknown recruiter");
  await authz.revokeMany(recruiter, [{ orgId: OPS_ORG, role: "recruiter" }]);
  assert.equal(await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 50 }), null, "a revoked recruiter no longer reads the list");
  assert.deepEqual(ids(await requests.listAssigned(lead, { recruiterId: recruiter, state: "active", limit: 50 })), [id], "the lead still sees what stays assigned to them");
  assert.equal(await bare.listAssigned(lead, { recruiterId: recruiter, state: "active", limit: 50 }), null, "without the lead and recruiter rules the list refuses everyone");
});

test("MYREQ_PG_PAGES the cursor pages newest first without repeats", async () => {
  const c = await company(), recruiter = await principal(OPS_ORG, "recruiter", "subtree");
  const made = [];
  for (let i = 0; i < 5; i++) made.push(await request(c, recruiter, `Role ${i}`));
  const first = await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 3 });
  assert.deepEqual(ids(first), [made[4], made[3], made[2]]);
  const last = first!.rows[2]!;
  const second = await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 3, cursor: { createdAt: last.cursor_at, id: last.id } });
  assert.deepEqual(ids(second), [made[1], made[0]]);
});

test("MYREQ_PG_TARGET a lead names only a recruiter or a former one who still holds assignments; any other principal is not found on every tab", async () => {
  const c = await company(), lead = await principal(OPS_ORG, "admin", "subtree"), recruiter = await principal(OPS_ORG, "recruiter", "subtree");
  const companyRecruiter = await principal(c.orgId, "recruiter"), former = await principal(OPS_ORG, "recruiter", "subtree");
  const finished = await request(c, former);
  await move(c, finished, ["filling"], ["filled"]);
  await authz.revokeMany(former, [{ orgId: OPS_ORG, role: "recruiter" }]);
  for (const state of ["active", "past"] as const) {
    assert.equal(await requests.listAssigned(lead, { recruiterId: c.owner, state, limit: 50 }), null, `${state}: a company owner has no list`);
    assert.equal(await requests.listAssigned(lead, { recruiterId: companyRecruiter, state, limit: 50 }), null, `${state}: a company's own recruiter has no list`);
    assert.deepEqual(ids(await requests.listAssigned(lead, { recruiterId: recruiter, state, limit: 50 })), [], `${state}: a current recruiter with nothing assigned has an empty list`);
    assert.ok(await requests.listAssigned(lead, { recruiterId: former, state, limit: 50 }), `${state}: a former recruiter with an assignment still has a list`);
    assert.ok(await requests.listAssigned(lead, { recruiterId: lead, state, limit: 50 }), `${state}: a lead opens their own list`);
  }
  assert.deepEqual(ids(await requests.listAssigned(lead, { recruiterId: former, state: "past", limit: 50 })), [finished]);
  assert.equal((await requests.listAssigned(lead, { recruiterId: recruiter, state: "active", limit: 50 }))?.seesAllRequests, true, "a lead also sees the all-staff queue");
  assert.equal((await requests.listAssigned(recruiter, { recruiterId: recruiter, state: "active", limit: 50 }))?.seesAllRequests, false, "a recruiter-only operator does not");
});
