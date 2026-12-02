import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { PostgresAccessPausesStore, PostgresAccessStoreManagersStore } from "@studenthub/db";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAuthzStore, PostgresOrganizationStoresStore, PostgresRecruitInvitationsStore, PostgresRecruitPipelineStore, PostgresRecruitRequestsStore, runMigrations } from "@studenthub/db";
import {
  interviewCompanyDecision, jobCandidateDecision, acceptCardEffect, invitationOutbox, invitationTransitionAllowed, pipelineAssignDecision, pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, pipelineTransitionAllowed,
  recruitNotesDecision, recruitStaffDecision, requestAcceptsCards, requestCreateDecision, requestReadDecision, requestStatusAfterPipeline, requestTransitionAllowed, requestTransitionDecision,
} from "../../recruit/src/index.js";

const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rec5-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
let pool: pg.Pool, authz: PostgresAuthzStore, stores: PostgresOrganizationStoresStore, requests: PostgresRecruitRequestsStore, pipeline: PostgresRecruitPipelineStore, invitations: PostgresRecruitInvitationsStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed, managedStores: (id) => new PostgresAccessStoreManagersStore({ pool }).managedStores(id), paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids), pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
    companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS),
  });
  pipeline = new PostgresRecruitPipelineStore({
    pool, assignDecision: (r) => pipelineAssignDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision,
    authority: pipelineAuthority, transitionAllowed: pipelineTransitionAllowed, acceptsCards: requestAcceptsCards, requestStatusAfter: requestStatusAfterPipeline,
    placement: { placeFromRecruit: async () => ({ kind: "refused", code: "work_unavailable" }) }, operatorOrgIds: OPS,
  });
  invitations = new PostgresRecruitInvitationsStore({
    pool, leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), staffDecision: (r) => recruitNotesDecision(r, OPS), authority: pipelineAuthority, acceptsCards: requestAcceptsCards,
    transitionAllowed: invitationTransitionAllowed, acceptCardEffect, requestStatusAfter: requestStatusAfterPipeline, candidateDecision: jobCandidateDecision, outbox: invitationOutbox,
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [], displayName?: string) {
  const id = `rec5-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, ...(displayName ? { displayName } : {}) }));
  // A person with no other grant is a candidate (candidate:self): only candidates are suggested or invited.
  await authz.grantMany(id, grants.length ? grants : [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]);
  return id;
}
async function setup() {
  const orgId = `rec5-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: "Sultan Co", parentOrgId: OPS_ORG }));
  const owner = await person([{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(owner, orgId, { name: "Avenues", location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const requestId = ((await requests.create(owner, orgId, { storeId, positionTitle: "Cashier", description: "d", compensationText: "3 KWD an hour", positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false })) as { requestId: string }).requestId;
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }], "Rami Recruiter");
  const other = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  await pipeline.assign(staff, requestId, recruiter);
  return { orgId, owner, storeId, requestId, staff, recruiter, other };
}
const REF = "c".repeat(64);
async function catalogue(type: string, name: string) {
  const id = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, status, created_by_ref, updated_by_ref, created_at, updated_at) VALUES($1, $2, $3, $3, 'active', $4, $4, now(), now())", [id, type, name, REF]);
  return id;
}
async function profile(id: string) {
  const uni = await catalogue("university", `KU ${randomUUID().slice(0, 4)}`);
  await pool.query(`INSERT INTO person_profiles(principal_id, display_name, display_name_written_at, objective, objective_written_at, gender, gender_written_at, birth_date, birth_date_written_at, job_search_status, job_search_status_written_at)
    VALUES($1, 'Noor Sabah', now(), 'Retail work', now(), 'female', now(), '2000-01-01', now(), 'active', now())`, [id]);
  for (const [kind, fields] of [["education", { educationType: "standard", universityId: uni, currentlyStudying: true }], ["skill", { name: "Arabic" }], ["experience", { title: "Cashier", employer: "Co", startYear: 2020 }], ["link", { title: "Site", url: "https://x.invalid" }]] as const) {
    await pool.query("INSERT INTO candidate_profile_records(id, owner_principal_id, kind, status, fields, created_at, updated_at) VALUES($1, $2, $3, 'active', $4, now(), now())", [randomUUID(), id, kind, fields]);
  }
}

test("REC5_SIGHT a company reads people on its own requests only; links decide; staff read any; records come with names", async () => {
  const s = await setup(), noor = await person(), stranger = await person();
  await profile(noor);
  assert.equal(await requests.person(s.owner, s.requestId, noor), null, "no card and no invitation: nothing");
  const cardId = ((await pipeline.addCard(s.recruiter, s.requestId, noor)) as { cardId: string }).cardId;
  const seen = (await requests.person(s.owner, s.requestId, noor))!;
  assert.equal(seen.person.name, "Noor Sabah");
  assert.equal(seen.person.birth_date, "2000-01-01");
  assert.deepEqual(seen.link, { stage: "suggested", invitation_status: null });
  assert.deepEqual(seen.records.map((r) => r.kind).sort(), ["education", "experience", "skill"], "links are not part of the employer view");
  assert.equal(seen.records.find((r) => r.kind === "education")!.university?.startsWith("KU"), true);
  assert.equal(seen.staff, false);
  const other = await setup();
  assert.equal(await requests.person(other.owner, s.requestId, noor), null, "another company's owner sees nothing");
  assert.equal(await requests.person(s.owner, s.requestId, stranger), null);
  assert.equal((await requests.person(s.staff, s.requestId, noor))!.staff, true);
  await pipeline.move(s.recruiter, cardId, "withdrawn");
  assert.deepEqual((await requests.person(s.owner, s.requestId, noor))!.link, { stage: "withdrawn", invitation_status: null }, "the page decides that a withdrawn card gives no sight");
});

test("REC5_STORE_MANAGER a store manager sees the people of their own store's requests only, through the access lane's store grants", async () => {
  const s = await setup(), noor = await person();
  const manager = await person();
  const sibling = ((await stores.create(s.owner, s.orgId, { name: "Marina", location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const siblingRequest = ((await requests.create(s.owner, s.orgId, { storeId: sibling, positionTitle: "Packer", description: "d", compensationText: "3 KWD an hour", positionType: "part_time", headcount: 1, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false })) as { requestId: string }).requestId;
  await pipeline.assign(s.staff, siblingRequest, s.recruiter);
  await pipeline.addCard(s.recruiter, s.requestId, noor);
  await pipeline.addCard(s.recruiter, siblingRequest, noor);
  assert.equal(await requests.person(manager, s.requestId, noor), null, "no store grant: nothing");
  const grant = randomUUID();
  await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, $5)", [grant, s.orgId, s.storeId, manager, s.owner]);
  const seen = (await requests.person(manager, s.requestId, noor))!;
  assert.deepEqual(seen.link, { stage: "suggested", invitation_status: null });
  assert.equal(seen.staff, false);
  assert.equal(await requests.person(manager, siblingRequest, noor), null, "a sibling store's request stays hidden");
  const other = await setup();
  await pipeline.addCard(other.recruiter, other.requestId, noor);
  assert.equal(await requests.person(manager, other.requestId, noor), null, "another company's store stays hidden");
  await pool.query("UPDATE store_manager_access SET revoked_at = clock_timestamp(), revoked_by = $2 WHERE id = $1", [grant, s.owner]);
  assert.equal(await requests.person(manager, s.requestId, noor), null, "a revoked store grant gives no sight");
});

test("REC5_PAUSED a paused person is hidden from the company and store managers, not from operator staff; resuming shows them again", async () => {
  const s = await setup(), noor = await person(), sara = await person();
  await profile(noor);
  await pipeline.addCard(s.recruiter, s.requestId, noor);
  await pipeline.addCard(s.recruiter, s.requestId, sara);
  const manager = await person();
  await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), s.orgId, s.storeId, manager, s.owner]);
  const pauses = new PostgresAccessPausesStore({ pool });
  const change = (action: "pause" | "resume") => pauses.apply({ callerId: s.staff, request: { targetPrincipalId: noor, action, reason: "test pause" }, decide: () => ({ kind: "apply" }) });
  assert.equal((await change("pause")).kind, "paused");
  assert.equal(await requests.person(s.owner, s.requestId, noor), null, "the company does not see a paused person's profile");
  assert.equal(await requests.person(manager, s.requestId, noor), null, "nor does the store manager");
  assert.equal((await requests.person(s.staff, s.requestId, noor))!.staff, true, "operator staff still do");
  assert.deepEqual((await requests.get(s.owner, s.requestId))!.people.map((p) => p.person_principal_id), [sara], "the company's request page lists only people who are not paused");
  assert.deepEqual(new Set((await requests.get(s.staff, s.requestId))!.people.map((p) => p.person_principal_id)), new Set([noor, sara]));
  assert.deepEqual(new Set((await requests.get(s.recruiter, s.requestId))!.people.map((p) => p.person_principal_id)), new Set([noor, sara]), "the assigned recruiter (pipeline authority, no staff grant) still lists them");
  assert.equal((await requests.person(s.recruiter, s.requestId, noor))!.person.name, "Noor Sabah", "and still opens their profile");
  const other = await requests.get(s.other, s.requestId);
  if (other) assert.deepEqual(other.people.map((p) => p.person_principal_id), [sara], "an operator recruiter who is not assigned is not the pipeline authority");
  assert.equal(await requests.person(s.other, s.requestId, noor), null);
  assert.equal((await change("resume")).kind, "resumed");
  assert.equal((await requests.person(s.owner, s.requestId, noor))!.person.name, "Noor Sabah");
});

test("REC5_MATCHES a request's matches page: its own company only, suggestions and live invitations newest first, paused people and withdrawn invitations left out", async () => {
  const s = await setup(), noor = await person([], "Noor"), sara = await person([], "Sara"), huda = await person([], "Huda"), moved = await person([], "Moved");
  const empty = (await requests.matches(s.owner, s.requestId))!;
  assert.deepEqual(empty.request, { id: s.requestId, position_title: "Cashier", org_id: s.orgId, org_name: "Sultan Co", store_name: "Avenues", status: "open" });
  assert.deepEqual(empty.rows, []); assert.equal(empty.more, false);
  await pipeline.addCard(s.recruiter, s.requestId, noor);
  const movedCard = ((await pipeline.addCard(s.recruiter, s.requestId, moved)) as { cardId: string }).cardId;
  await pipeline.move(s.recruiter, movedCard, "contacted");
  const saraInvite = (await invitations.invite(s.recruiter, s.requestId, sara)) as { invitationId: string };
  const hudaInvite = (await invitations.invite(s.recruiter, s.requestId, huda)) as { invitationId: string };
  await invitations.withdraw(s.recruiter, hudaInvite.invitationId);
  await pool.query("UPDATE recruit_pipeline_cards SET created_at = now() - interval '2 hours' WHERE request_id = $1 AND person_principal_id = $2", [s.requestId, noor]);
  const seen = (await requests.matches(s.owner, s.requestId))!;
  assert.deepEqual(seen.rows.map((r) => [r.kind, r.person_principal_id, r.person_name, r.status]), [["invited", sara, "Sara", "sent"], ["suggested", noor, "Noor", "suggested"]], "REC5_MATCHES rows");
  assert.ok(saraInvite.invitationId);
  // A suggested person who is then invited shows once, as invited.
  const both = await person([], "Both");
  await pipeline.addCard(s.recruiter, s.requestId, both);
  await invitations.invite(s.recruiter, s.requestId, both);
  assert.deepEqual((await requests.matches(s.owner, s.requestId))!.rows.filter((r) => r.person_principal_id === both).map((r) => r.kind), ["invited"], "REC5_MATCHES one row per person");
  // A staff-entered full-timer suggestion (no account) shows by name only, as on the request's People panel.
  const fulltimerId = randomUUID(), fulltimerName = `Fahad Full-timer ${fulltimerId.slice(0, 8)}`;
  await pool.query("INSERT INTO recruit_fulltimers(id, name, name_key) VALUES($1::uuid, $2::text, $3::text)", [fulltimerId, fulltimerName, fulltimerName.toLowerCase()]);
  assert.equal((await pipeline.addFulltimerCard(s.recruiter, s.requestId, fulltimerId)).kind, "added");
  await pool.query("UPDATE recruit_pipeline_cards SET created_at = now() - interval '3 hours' WHERE request_id = $1 AND fulltimer_id = $2", [s.requestId, fulltimerId]);
  const last = (await requests.matches(s.owner, s.requestId))!.rows.at(-1)!;
  assert.deepEqual([last.kind, last.person_principal_id, last.person_name, last.status], ["suggested", null, fulltimerName, "suggested"], "REC5_MATCHES full-timer by name");
  assert.ok((await requests.get(s.owner, s.requestId))!.people.some((p) => p.person_principal_id === null && p.person_name === fulltimerName), "the People panel shows the same full-timer");
  // The request page offers the matches link to the company only; operator staff read the request without it.
  assert.equal((await requests.get(s.owner, s.requestId))!.canSeeMatches, true, "REC5_MATCHES the company gets the link");
  assert.equal((await requests.get(s.staff, s.requestId))!.canSeeMatches, false, "REC5_MATCHES staff read the request without the link");
  assert.notEqual((await requests.get(s.recruiter, s.requestId))?.canSeeMatches, true, "REC5_MATCHES the recruiter gets no link");
  // Anyone outside the company: another company's owner, operator staff, the assigned recruiter, the person themself.
  const other = await setup();
  for (const who of [other.owner, s.staff, s.recruiter, noor]) assert.equal(await requests.matches(who, s.requestId), null, "REC5_MATCHES outsiders refused");
  assert.equal(await requests.matches(s.owner, randomUUID()), null);
  const pauses = new PostgresAccessPausesStore({ pool });
  assert.equal((await pauses.apply({ callerId: s.staff, request: { targetPrincipalId: noor, action: "pause", reason: "test pause" }, decide: () => ({ kind: "apply" }) })).kind, "paused");
  assert.deepEqual((await requests.matches(s.owner, s.requestId))!.rows.map((r) => r.person_principal_id), [both, sara, null], "REC5_MATCHES paused hidden");
  const unwired = new PostgresRecruitRequestsStore({ ...requests.options, companyDecision: undefined });
  assert.equal(await unwired.matches(s.owner, s.requestId), null, "without the company rule nobody is let in");
  assert.equal((await unwired.get(s.owner, s.requestId))!.canSeeMatches, false, "without the company rule nobody gets the link");
});
