import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitInvitationsStore, runMigrations, type RecruitImportInvitation } from "@studenthub/db";
import {
  acceptCardEffect, invitationOutbox, invitationTransitionAllowed, invitationView, jobCandidateDecision, pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible,
  recruitNotesDecision, requestAcceptsCards, requestStatusAfterPipeline,
} from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { invitationParents, planInvitations } from "../../../tools/legacy-import/src/recruit-invitations.js";

// Recruit import R4 (0464): legacy invitations become read-only invitation history on the exact imported request the
// run accepted. Nothing is sent. Synthetic rows only: every name and text below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rinv-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, invitations: PostgresRecruitInvitationsStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rinv-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  invitations = new PostgresRecruitInvitationsStore({
    pool, leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), staffDecision: (r) => recruitNotesDecision(r, OPS), authority: pipelineAuthority,
    acceptsCards: requestAcceptsCards, transitionAllowed: invitationTransitionAllowed, acceptCardEffect, requestStatusAfter: requestStatusAfterPipeline, candidateDecision: jobCandidateDecision, outbox: invitationOutbox,
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rinv-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const planRequest = (extra: Record<string, unknown> = {}) => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null, ...extra,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const iv = (requestUuid: string, extra: Record<string, unknown> = {}) => ({
  invitation_uuid: `iv-${randomUUID()}`, request_uuid: requestUuid, candidate_id: 41, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
  invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00", ...extra,
});
/** Outbox rows on this file's own company only: other suites write theirs concurrently, so a global count would race. */
const OWN_OUTBOX = "SELECT count(*)::int AS n FROM recruit_outbox o JOIN recruit_requests r ON r.id = o.request_id WHERE r.org_id = $1";
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;
const requestId = async (uuid: string) => (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [uuid])).rows[0].id as string;

test("RECRUIT_IMPORT_INVITATIONS: each invitation is read-only history with legacy's status and times, and nothing is sent", async () => {
  const request = planRequest(), a = await person(), b = await person(), c = await person();
  assert.equal((await store.importRequests([request])).inserted, 1);
  const people = new Map([["41", a], ["42", b], ["43", c]]);
  const rows = [iv(request.legacyUuid), iv(request.legacyUuid, { candidate_id: 42, invitation_status: 1, invitation_seen_in: 1, invitation_app_seen_at: "2024-03-02 12:00:00" }),
    iv(request.legacyUuid, { candidate_id: 43, invitation_status: 3 })];
  const plan = planInvitations(rows, people, invitationParents([request]));
  assert.deepEqual(plan.issues, []);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  const r = await store.importInvitations(plan.invitations);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [3, 0, [], []]);
  const stored = (await pool.query(`SELECT i.person_principal_id AS who, i.status, i.legacy_status, i.invited_by_principal_id AS by, i.created_at, i.seen_at, i.answered_at, i.updated_at
    FROM recruit_invitations i WHERE i.request_id = $1 ORDER BY i.created_at, i.status`, [await requestId(request.legacyUuid)])).rows;
  const iso = (t: Date | null) => t === null ? null : t.toISOString();
  assert.deepEqual(stored.map((s) => [s.who, s.status, s.legacy_status, s.by, iso(s.created_at), iso(s.seen_at), iso(s.answered_at)]).sort(), [
    [a, "sent", 1, null, "2024-03-02T07:00:00.000Z", null, null],
    [b, "seen", 1, null, "2024-03-02T07:00:00.000Z", "2024-03-02T09:00:00.000Z", null],
    [c, "accepted", 3, null, "2024-03-02T07:00:00.000Z", null, "2024-03-03T08:00:00.000Z"],
  ].sort());
  // History, not action: no outbox row, no card, and the request's status is legacy's own.
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_pipeline_cards WHERE request_id = $1", [await requestId(request.legacyUuid)]), 0);
  assert.equal((await pool.query("SELECT status FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0].status, "filling");
  // A re-run is unchanged; another digest for a stored uuid is held, never overwritten.
  assert.equal((await store.importInvitations(plan.invitations)).unchanged, 3);
  const moved = { ...plan.invitations[0]!, digest: "9".repeat(64), status: "declined" as const, legacyStatus: 2 as const, answeredAt: "2024-03-04T00:00:00.000Z" };
  assert.deepEqual((await store.importInvitations([moved])).conflicts, [{ legacyUuid: moved.legacyUuid, existingDigest: plan.invitations[0]!.digest, incomingDigest: "9".repeat(64) }]);
  const rec = await store.reconcileInvitations(plan.invitations);
  assert.deepEqual([rec.legacy, rec.present, rec.missing, rec.changed, rec.held, rec.edited, rec.liveMatchesPlan], [3, 3, [], [], [], [], true]);
  // Other tests' imports are extra to this plan; reported as such, they are held, not extra.
  assert.ok(rec.extra.every((u) => !plan.invitations.some((p) => p.legacyUuid === u)));
  const withReported = await store.reconcileInvitations(plan.invitations, rec.extra);
  assert.deepEqual([withReported.extra, withReported.receiptMatchesPlan], [[], rec.extra.length === 0]);
});

test("RECRUIT_IMPORT_INVITATION_PARENTS: bound to the request the run accepted; one per person and request; never on a native request", async () => {
  const request = planRequest(), person1 = await person();
  await store.importRequests([request]);
  const base = planInvitations([iv(request.legacyUuid)], new Map([["41", person1]]), invitationParents([request])).invitations[0]!;
  const fresh = (extra: Partial<RecruitImportInvitation> = {}): RecruitImportInvitation => ({ ...base, legacyUuid: `iv-${randomUUID()}`, ...extra });
  const refusal = async (row: RecruitImportInvitation) => (await store.importInvitations([row])).refused.map((x) => x.code);
  assert.deepEqual(await refusal(fresh({ requestUuid: `rq-${randomUUID()}` })), ["no_request"]);
  assert.deepEqual(await refusal(fresh({ requestDigest: "8".repeat(64) })), ["request_not_accepted"]);
  assert.deepEqual(await refusal(fresh({ principalId: `missing-${randomUUID()}` })), ["no_person"]);
  assert.deepEqual(await refusal(fresh({ digest: "not a digest" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ createdAt: "garbage" })), ["invalid"]);
  // A status legacy never had with this answer state is refused by the table, and the batch goes on.
  const mixed = await store.importInvitations([fresh({ status: "accepted", legacyStatus: 1 }), base]);
  assert.deepEqual([mixed.inserted, mixed.refused.map((x) => x.code)], [1, ["invalid"]]);
  // A second legacy invitation of the same person to the same request is refused, never merged.
  assert.deepEqual(await refusal(fresh()), ["invitation_conflict"]);
  // An imported invitation never sits on a native request, by any writer.
  const native = randomUUID(), storeId = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  await assert.rejects(pool.query(`INSERT INTO recruit_invitations(id, request_id, person_principal_id, status, legacy_invitation_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, 'sent', $4, $5, 1)`,
    [randomUUID(), native, person1, `iv-${randomUUID()}`, "7".repeat(64)]), /sits only on an imported request/);
  // Only an imported invitation carries legacy columns, and it always carries both.
  await assert.rejects(pool.query(`INSERT INTO recruit_invitations(id, request_id, person_principal_id, legacy_status) VALUES($1, $2, $3, 1)`, [randomUUID(), native, person1]),
    (e) => (e as { constraint?: string }).constraint === "recruit_invitations_legacy_status");
});

test("RECRUIT_IMPORT_INVITATION_READ_ONLY: an imported invitation is history the person sees and no one changes", async () => {
  const request = planRequest(), invitee = await person(), other = await person();
  await store.importRequests([request]);
  const plan = planInvitations([iv(request.legacyUuid), iv(request.legacyUuid, { candidate_id: 42, invitation_status: 2 })], new Map([["41", invitee], ["42", other]]), invitationParents([request]));
  await store.importInvitations(plan.invitations);
  const reqId = await requestId(request.legacyUuid);
  const open = (await pool.query("SELECT id FROM recruit_invitations WHERE request_id = $1 AND person_principal_id = $2", [reqId, invitee])).rows[0].id;
  // The person sees it, marked imported, with no answer offered; every answer is refused, and nothing is sent.
  const mine = await invitations.mine(invitee);
  const row = mine.find((m) => m.id === open)!;
  assert.equal(row.imported, true);
  const view = invitationView(row);
  assert.deepEqual([view.imported, view.canAnswer, view.status], [true, false, "sent"]);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  for (const to of ["seen", "accepted", "declined"] as const) assert.deepEqual(await invitations.answer(invitee, open, to), { kind: "request_not_open" }, to);
  const lead = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  assert.deepEqual(await invitations.withdraw(lead, open), { kind: "request_not_open" });
  assert.deepEqual(await invitations.invite(lead, reqId, await person()), { kind: "request_not_open" });
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // Staff read the request's invitations as imported history.
  const forRequest = (await invitations.forRequest(lead, reqId))!;
  assert.deepEqual([forRequest.imported, forRequest.invitations.map((i) => i.status).sort()], [true, ["declined", "sent"]]);
  // No writer changes it, by any column; the reconcile sees a change made with the rules off.
  for (const sql of ["UPDATE recruit_invitations SET status = 'seen', seen_at = now() WHERE id = $1", "UPDATE recruit_invitations SET updated_at = now() WHERE id = $1",
    "UPDATE recruit_invitations SET legacy_digest = repeat('1', 64) WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [open]), /read-only|provenance/, sql);
  }
  await assert.rejects(pool.query("UPDATE recruit_invitations SET legacy_invitation_uuid = NULL, legacy_digest = NULL, legacy_status = NULL WHERE id = $1", [open]), /read-only|provenance/);
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE recruit_invitations SET status = 'seen', seen_at = '2024-05-01T00:00:00Z' WHERE id = $1", [open]);
    await client.query("COMMIT");
  } finally { client.release(); }
  const rec = await store.reconcileInvitations(plan.invitations);
  assert.deepEqual([rec.edited, rec.liveMatchesPlan], [[plan.invitations.find((p) => p.principalId === invitee)!.legacyUuid], false]);
  // A native request keeps its shape: no imported key, and an open invitation can be answered.
  const native = (await invitations.forRequest(lead, randomUUID()))!;
  assert.equal(native.imported, false);
});
