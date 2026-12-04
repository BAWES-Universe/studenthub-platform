import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import {
  PostgresAccessPausesStore, PostgresAuthzStore, PostgresOrganizationStoresStore, PostgresRecruitChecklistStore, PostgresRecruitInterviewsStore, PostgresRecruitInvitationsStore, PostgresRecruitJobsStore,
  PostgresRecruitPipelineStore, PostgresRecruitRequestApplicationsStore, PostgresRecruitRequestsStore, runMigrations,
} from "@studenthub/db";
import {
  acceptCardEffect, applicationOutbox, checklistAdminDecision, applicationTransitionAllowed, evaluationAllowed, interviewCompanyDecision, interviewOutbox, interviewStageAllowed, interviewTransitionAllowed,
  internalNoteDecision, invitationOutbox, invitationTransitionAllowed, jobAcceptsApplications, jobCandidateDecision, jobStaffDecision, pipelineAssignDecision, pipelineAuthority,
  pipelineLeadDecision, pipelineRecruiterEligible, pipelineTransitionAllowed, recruitNotesDecision, recruitStaffDecision, requestAcceptsCards, requestApplicationOutbox,
  requestApplicationTransitionAllowed, requestCreateDecision, requestReadDecision, requestStatusAfterPipeline, requestTakesApplications, requestTransitionAllowed, requestTransitionDecision,
} from "../../recruit/src/index.js";

// Migration 0462: a request or pipeline card the importer wrote is legacy history. It takes no new card, move,
// assignment, application, invitation, interview or job, and nothing on it changes; the stores refuse with their
// usual answers and the table triggers hold the rule for any other writer. Native requests are the control.
// Synthetic rows only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rhist-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
const paused = (pool: pg.Pool) => (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids);
let pool: pg.Pool, authz: PostgresAuthzStore, stores: PostgresOrganizationStoresStore, requests: PostgresRecruitRequestsStore, pipeline: PostgresRecruitPipelineStore;
let checklist: PostgresRecruitChecklistStore;
let applications: PostgresRecruitRequestApplicationsStore, invitations: PostgresRecruitInvitationsStore, interviews: PostgresRecruitInterviewsStore, jobs: PostgresRecruitJobsStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  const authority = (p: string, a: string | null, r: Parameters<typeof pipelineLeadDecision>[0]) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS));
  requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: paused(pool), pipelineAuthority: authority, companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS),
  });
  pipeline = new PostgresRecruitPipelineStore({
    pool, assignDecision: (r) => pipelineAssignDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision,
    authority: pipelineAuthority, transitionAllowed: pipelineTransitionAllowed, acceptsCards: requestAcceptsCards, requestStatusAfter: requestStatusAfterPipeline,
    placement: { placeFromRecruit: async () => ({ kind: "placed", assignmentId: randomUUID(), created: true }) }, operatorOrgIds: OPS,
  });
  applications = new PostgresRecruitRequestApplicationsStore({
    pool, companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS),
    recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision, authority: pipelineAuthority, takesApplications: requestTakesApplications,
    transitionAllowed: requestApplicationTransitionAllowed, acceptCardEffect, requestStatusAfter: requestStatusAfterPipeline, outbox: requestApplicationOutbox, pageSize: 50, paused: paused(pool),
  });
  invitations = new PostgresRecruitInvitationsStore({
    pool, leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), staffDecision: (r) => recruitNotesDecision(r, OPS), authority: pipelineAuthority,
    acceptsCards: requestAcceptsCards, transitionAllowed: invitationTransitionAllowed, acceptCardEffect, requestStatusAfter: requestStatusAfterPipeline, candidateDecision: jobCandidateDecision, outbox: invitationOutbox,
  });
  interviews = new PostgresRecruitInterviewsStore({
    pool, companyDecision: (r, o, a) => interviewCompanyDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS),
    recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), authority: pipelineAuthority, internalDecision: (r) => internalNoteDecision(r, OPS), stageAllowed: interviewStageAllowed,
    transitionAllowed: interviewTransitionAllowed, evaluationAllowed, outbox: interviewOutbox, paused: paused(pool),
  });
  checklist = new PostgresRecruitChecklistStore({ pool, adminDecision: (r) => checklistAdminDecision(r, OPS), notesDecision: (r) => recruitNotesDecision(r, OPS) });
  jobs = new PostgresRecruitJobsStore({ pool, staffDecision: (r) => jobStaffDecision(r, OPS), candidateDecision: jobCandidateDecision, acceptsApplications: jobAcceptsApplications, transitionAllowed: applicationTransitionAllowed, outbox: applicationOutbox, pageSize: 50 });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = []) {
  const id = `rhist-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants.length ? grants : [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]);
  return id;
}
async function setup() {
  const orgId = `rhist-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: `Company ${orgId}`, parentOrgId: OPS_ORG }));
  const owner = await person([{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(owner, orgId, { name: "Avenues", location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const lead = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  return { orgId, owner, storeId, lead, recruiter };
}
const DIGEST = "d".repeat(64);
/** An imported company-level request as the importer writes it (0460, 0461), optionally with the recruiter legacy recorded. */
async function imported(orgId: string, status = "filling", recruiter: string | null = null) {
  const id = randomUUID();
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, close_reason,
      legacy_recruiter_principal_id, legacy_recruiter_at, legacy_request_uuid, legacy_digest)
    VALUES($1, $2, NULL, 'Cashier', 'Front till', '3 KWD an hour', 'part_time', 2, $3, $4, $5, $6, $7, $8)`,
  [id, orgId, status, status === "closed" ? "fulfilled" : null, recruiter, recruiter ? "2024-03-01T07:00:00Z" : null, `rq-${randomUUID()}`, DIGEST]);
  return id;
}
/** An imported card as the importer writes it (0463: legacy status beside its stage, and a digest). */
const LEGACY_STATUS = { suggested: 1, withdrawn: 2, offered: 3 } as const;
async function importedCard(requestId: string, personId: string, stage: keyof typeof LEGACY_STATUS = "offered") {
  const id = randomUUID();
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, $4, $5, $6, $7)",
    [id, requestId, personId, stage, `sg-${randomUUID()}`, DIGEST, LEGACY_STATUS[stage]]);
  return id;
}
async function native(s: Awaited<ReturnType<typeof setup>>) {
  const r = await requests.create(s.owner, s.orgId, { storeId: s.storeId, positionTitle: "Cashier", description: "d", compensationText: "c", positionType: "part_time", headcount: 2,
    periodStart: null, periodEnd: null, payModel: null, gender: "any", location: null, priority: 0, draft: false });
  return (r as { requestId: string }).requestId;
}
const code = (want: string, message?: RegExp) => (e: unknown) => (e as { code?: string }).code === want && (!message || message.test((e as Error).message));
const job = (requestId: string) => ({
  requestId, areaId: null, position: "Cashier", positionAr: null, description: null, descriptionAr: null, hoursPerDay: 6, daysPerWeek: 5, compensationType: "hourly" as const, compensationAmount: "3 KWD",
  compensationDescription: null, compensationDescriptionAr: null, minAge: 18, maxAge: 30, gender: "female" as const, availableFrom: null, availableTo: null, status: "active" as const, skills: [],
});

test("RECRUIT_HISTORY_PIPELINE: an imported request takes no card, move or assignment, and its page says it is history", async () => {
  const s = await setup();
  const req = await imported(s.orgId, "filling", s.recruiter), candidate = await person();
  const cardId = await importedCard(req, candidate);
  assert.deepEqual(await pipeline.addCard(s.lead, req, await person()), { kind: "request_not_open" });
  for (const to of ["placed", "withdrawn"] as const) assert.deepEqual(await pipeline.move(s.lead, cardId, to), { kind: "refused", stage: "offered" });
  // The recruiter legacy recorded is history, not the assignee (0463): they get no further than a stranger.
  assert.deepEqual(await pipeline.addCard(s.recruiter, req, await person()), { kind: "not_found" });
  assert.deepEqual(await pipeline.move(s.recruiter, cardId, "withdrawn"), { kind: "not_found" });
  const fulltimer = randomUUID();
  await pool.query("INSERT INTO recruit_fulltimers(id, name, name_key) VALUES($1, $2, $2)", [fulltimer, `ft-${fulltimer}`]);
  assert.deepEqual(await pipeline.addFulltimerCard(s.lead, req, fulltimer), { kind: "request_not_open" });
  assert.deepEqual(await pipeline.assign(s.lead, req, s.recruiter), { kind: "request_closed" });
  // Someone without authority still learns nothing.
  assert.deepEqual(await pipeline.move(await person(), cardId, "withdrawn"), { kind: "not_found" });
  const view = (await pipeline.view(s.lead, req))!;
  assert.deepEqual([view.request.imported, view.canMove, view.canAssign, view.cards.length], [true, false, false, 1]);
  // The recruiter legacy recorded is read as history, with its legacy time, and is not the live assignee (0463).
  assert.deepEqual([view.request.assigned_recruiter_principal_id, new Date(view.request.legacy_recruiter_at!).toISOString()], [null, "2024-03-01T07:00:00.000Z"]);
  assert.equal(await pipeline.view(s.recruiter, req), null);
  const rows = (await pool.query("SELECT stage FROM recruit_pipeline_cards WHERE request_id = $1", [req])).rows;
  assert.deepEqual(rows.map((r) => r.stage), ["offered"]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM recruit_pipeline_events e JOIN recruit_pipeline_cards c ON c.id = e.card_id WHERE c.request_id = $1", [req])).rows[0].n, 0);
  // A request's status does not move, closing included, so no cancel cascade runs.
  assert.deepEqual(await requests.transition(s.owner, req, "closed", "cancelled"), { kind: "refused", status: "filling" });
  // Control: a native request of the same company still takes cards and moves.
  const own = await native(s);
  const added = await pipeline.addCard(s.lead, own, candidate);
  assert.equal(added.kind, "added");
  assert.equal((await pipeline.move(s.lead, (added as { cardId: string }).cardId, "contacted")).kind, "moved");
  assert.equal((await pipeline.view(s.lead, own))?.request.imported, false);
});

test("RECRUIT_HISTORY_PEOPLE: an imported request is never advertised and takes no application, invitation, interview or job", async () => {
  const s = await setup(), candidate = await person();
  for (const status of ["open", "filling"]) {
    const req = await imported(s.orgId, status);
    const board = (await applications.board(candidate, { q: null, positionType: null, applied: false, page: 1 }))!;
    assert.ok(!board.requests.some((r) => r.id === req), "not on the board");
    assert.equal(await applications.openRequest(candidate, req), null);
    assert.deepEqual(await applications.apply(candidate, req), { kind: "request_not_open" });
    assert.deepEqual(await invitations.invite(s.lead, req, candidate), { kind: "request_not_open" });
    const cardId = await importedCard(req, await person(), "offered");
    // A suggested card is what the open-matches queue would list: it must still not appear for an imported request.
    await importedCard(req, await person(), "suggested");
    assert.deepEqual(await interviews.schedule(s.lead, req, { cardId, scheduledAt: "2030-01-01T09:00:00.000Z", durationMinutes: 30, mode: "in_person", location: "Gate 3" }), { kind: "stage_refused", stage: "offered" });
    assert.deepEqual(await jobs.create(s.lead, job(req)), { kind: "request_locked" });
    const matches = (await invitations.openMatches(s.lead))!;
    assert.ok(!matches.rows.some((m) => m.request_id === req), "not in the staff open-matches queue");
    // The pages read it as history: no status change and no schedule form offered.
    const detail = (await requests.get(s.lead, req))!;
    assert.deepEqual([detail.imported, detail.canTransition], [true, false]);
    assert.equal((await interviews.forRequest(s.lead, req))?.canWrite, false);
    // The company reads its applicants as history: no Accept or Reject is offered.
    assert.equal((await applications.forRequest(s.owner, req))?.canDecide, false);
  }
  // Control: a native open request is advertised and takes an application and a job, its suggested card is in the
  // open-matches queue, and its pages offer status changes and scheduling.
  const own = await native(s);
  assert.equal((await pipeline.addCard(s.lead, own, await person())).kind, "added");
  assert.ok((await invitations.openMatches(s.lead))!.rows.some((m) => m.request_id === own), "native suggested card listed");
  const ownDetail = (await requests.get(s.lead, own))!;
  assert.deepEqual([ownDetail.imported, ownDetail.canTransition], [false, true]);
  assert.equal((await interviews.forRequest(s.lead, own))?.canWrite, true);
  assert.notEqual(await applications.openRequest(candidate, own), null);
  assert.equal((await applications.apply(candidate, own)).kind, "applied");
  assert.equal((await applications.forRequest(s.owner, own))?.canDecide, true);
  assert.equal((await jobs.create(s.lead, job(own))).kind, "saved");
});

test("RECRUIT_HISTORY_TABLES: the triggers refuse any other writer, and native rows are untouched", async () => {
  const s = await setup(), candidate = await person();
  const req = await imported(s.orgId, "filling", s.recruiter), own = await native(s);
  const cardId = await importedCard(req, candidate, "offered");
  // The request itself: no status, field or assignment change.
  for (const sql of ["UPDATE recruit_requests SET status = 'closed', close_reason = 'cancelled' WHERE id = $1", "UPDATE recruit_requests SET priority = 9 WHERE id = $1",
    "UPDATE recruit_requests SET assigned_at = clock_timestamp() WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [req]), code("23514", /imported recruit request is read-only/));
  }
  await assert.rejects(pool.query("UPDATE recruit_requests SET assigned_recruiter_principal_id = $2 WHERE id = $1", [req, s.lead]), code("23514", /read-only/));
  // The legacy recruiter is cleared only by that person's deletion (0463), never by a writer while they exist.
  await assert.rejects(pool.query("UPDATE recruit_requests SET legacy_recruiter_principal_id = NULL WHERE id = $1", [req]), code("23514", /forgotten only when that person is deleted/));
  // A native row never joins an imported request.
  await assert.rejects(pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'suggested')", [randomUUID(), req, await person()]),
    code("23514", /takes no new recruit_pipeline_cards row/));
  await assert.rejects(pool.query("INSERT INTO recruit_request_applications(id, request_id, person_principal_id) VALUES($1, $2, $3)", [randomUUID(), req, candidate]),
    code("23514", /takes no new recruit_request_applications row/));
  await assert.rejects(pool.query("INSERT INTO recruit_invitations(id, request_id, person_principal_id, invited_by_principal_id) VALUES($1, $2, $3, $4)", [randomUUID(), req, candidate, s.lead]),
    code("23514", /takes no new recruit_invitations row/));
  await assert.rejects(pool.query(`INSERT INTO recruit_interviews(id, card_id, scheduled_at, duration_minutes, mode, location, scheduled_by_principal_id)
    VALUES($1, $2, '2030-01-01T09:00:00Z', 30, 'in_person', 'Gate 3', $3)`, [randomUUID(), cardId, s.lead]), code("23514", /takes no new interview/));
  const jobId = ((await jobs.create(s.lead, job(own))) as { jobId: string }).jobId;
  await assert.rejects(pool.query("UPDATE recruit_jobs SET request_id = $2 WHERE id = $1", [jobId, req]), code("23514", /takes no new recruit_jobs row/));
  // An imported card is read-only and sits only on an imported request.
  for (const sql of ["UPDATE recruit_pipeline_cards SET stage = 'withdrawn' WHERE id = $1", "UPDATE recruit_pipeline_cards SET updated_at = clock_timestamp() WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [cardId]), code("23514", /imported pipeline card is read-only/));
  }
  await assert.rejects(pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, 'suggested', $4, $5, 1)",
    [randomUUID(), own, await person(), `sg-${randomUUID()}`, DIGEST]), code("23514", /belongs to an imported request/));
  // Native rows on a native request are untouched by the rule.
  const nativeCard = randomUUID();
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'suggested')", [nativeCard, own, candidate]);
  await pool.query("UPDATE recruit_pipeline_cards SET stage = 'contacted' WHERE id = $1", [nativeCard]);
  await pool.query("UPDATE recruit_requests SET priority = 3 WHERE id = $1", [own]);
});

test("RECRUIT_HISTORY_PROVENANCE: provenance is fixed at insert, and notes on an imported request are read-only", async () => {
  const s = await setup(), candidate = await person();
  const req = await imported(s.orgId, "filling"), own = await native(s);
  const nativeCard = randomUUID();
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'suggested')", [nativeCard, own, candidate]);
  // A native card never becomes an imported one, in place or by moving onto an imported request.
  await assert.rejects(pool.query("UPDATE recruit_pipeline_cards SET legacy_suggestion_uuid = $2 WHERE id = $1", [nativeCard, `sg-${randomUUID()}`]),
    code("23514", /provenance cannot change on recruit_pipeline_cards/));
  await assert.rejects(pool.query("UPDATE recruit_pipeline_cards SET request_id = $2 WHERE id = $1", [nativeCard, req]), code("23514", /takes no new recruit_pipeline_cards row/));
  // An imported card never loses its key.
  const cardId = await importedCard(req, await person(), "suggested");
  await assert.rejects(pool.query("UPDATE recruit_pipeline_cards SET legacy_suggestion_uuid = NULL WHERE id = $1", [cardId]), code("23514"));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM recruit_pipeline_cards WHERE id = ANY($1) AND legacy_suggestion_uuid IS NOT NULL", [[nativeCard, cardId]])).rows[0].n, 1);
  // The same holds for invitations, interviews and notes.
  const invitation = randomUUID();
  await pool.query("INSERT INTO recruit_invitations(id, request_id, person_principal_id, invited_by_principal_id) VALUES($1, $2, $3, $4)", [invitation, own, candidate, s.lead]);
  await assert.rejects(pool.query("UPDATE recruit_invitations SET legacy_invitation_uuid = $2 WHERE id = $1", [invitation, `iv-${randomUUID()}`]), code("23514", /provenance cannot change on recruit_invitations/));
  const interview = randomUUID();
  await pool.query(`INSERT INTO recruit_interviews(id, card_id, scheduled_at, duration_minutes, mode, location, scheduled_by_principal_id)
    VALUES($1, $2, '2030-01-01T09:00:00Z', 30, 'in_person', 'Gate 3', $3)`, [interview, nativeCard, s.lead]);
  await assert.rejects(pool.query("UPDATE recruit_interviews SET legacy_interview_uuid = $2 WHERE id = $1", [interview, `in-${randomUUID()}`]), code("23514", /provenance cannot change on recruit_interviews/));
  const ownNote = ((await checklist.addNote(s.lead, own, { type: "internal_note", text: "Called", checklistItemId: null, cardId: null })) as { noteId: string }).noteId;
  await assert.rejects(pool.query("UPDATE recruit_request_notes SET legacy_note_uuid = $2 WHERE id = $1", [ownNote, `nt-${randomUUID()}`]), code("23514", /provenance cannot change on recruit_request_notes/));
  const application = ((await applications.apply(candidate, own)) as { applicationId: string }).applicationId;
  await assert.rejects(pool.query("UPDATE recruit_request_applications SET legacy_application_uuid = $2 WHERE id = $1", [application, `ap-${randomUUID()}`]), code("23514", /provenance cannot change on recruit_request_applications/));
  const jobId = ((await jobs.create(s.lead, job(own))) as { jobId: string }).jobId;
  await assert.rejects(pool.query("UPDATE recruit_jobs SET legacy_job_uuid = $2 WHERE id = $1", [jobId, `jb-${randomUUID()}`]), code("23514", /provenance cannot change on recruit_jobs/));
  // Notes on an imported request: none is added, and one the importer wrote is not edited or removed.
  assert.deepEqual(await checklist.addNote(s.lead, req, { type: "internal_note", text: "Called", checklistItemId: null, cardId: null }), { kind: "not_found" });
  await assert.rejects(pool.query("INSERT INTO recruit_request_notes(id, request_id, note_type, note_text, author_principal_id) VALUES($1, $2, 'internal_note', 'x', $3)", [randomUUID(), req, s.lead]),
    code("23514", /takes no new recruit_request_notes row/));
  const note = randomUUID();
  await pool.query("INSERT INTO recruit_request_notes(id, request_id, note_type, note_text, author_principal_id, legacy_note_uuid) VALUES($1, $2, 'phone_call', 'Legacy call', $3, $4)",
    [note, req, s.lead, `nt-${randomUUID()}`]);
  assert.deepEqual(await checklist.editNote(s.lead, note, "email", "Changed"), { kind: "not_found" });
  // The notes page reads the request as imported, so it offers no way to change them.
  assert.deepEqual([(await checklist.requestNotes(s.lead, req))?.imported, (await checklist.requestNotes(s.lead, own))?.imported], [true, false]);
  assert.deepEqual(await checklist.removeNote(s.lead, note), { kind: "not_found" });
  for (const sql of ["UPDATE recruit_request_notes SET note_text = 'Changed' WHERE id = $1", "UPDATE recruit_request_notes SET removed_at = clock_timestamp() WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [note]), code("23514", /imported recruit request is read-only/));
  }
  // A deleted author is still forgotten (ON DELETE SET NULL).
  await pool.query("UPDATE recruit_request_notes SET author_principal_id = NULL WHERE id = $1", [note]);
  assert.deepEqual((await pool.query("SELECT note_type, note_text, removed_at FROM recruit_request_notes WHERE id = $1", [note])).rows, [{ note_type: "phone_call", note_text: "Legacy call", removed_at: null }]);
  // Control: a note on a native request is still edited and removed.
  assert.deepEqual(await checklist.editNote(s.lead, ownNote, "email", "Changed"), { kind: "updated" });
  assert.deepEqual(await checklist.removeNote(s.lead, ownNote), { kind: "removed" });
});
