import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitPipelineStore, runMigrations, type RecruitImportFulltimer, type RecruitImportSuggestion } from "@studenthub/db";
import {
  jobCandidateDecision, pipelineAssignDecision, pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, pipelineTransitionAllowed, requestAcceptsCards, requestStatusAfterPipeline,
} from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { planSuggestions, suggestionParents } from "../../../tools/legacy-import/src/recruit-suggestions.js";

// Recruit import R2 (0462, 0463): legacy suggestions become read-only cards that record what legacy recorded, bound
// to the exact request and full-timer the run accepted; the recruiter legacy recorded is written at insert when the
// person still holds an eligible grant. Synthetic rows only: every name and text below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rsug-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, pipeline: PostgresRecruitPipelineStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, operatorOrgIds: OPS });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rsug-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  pipeline = new PostgresRecruitPipelineStore({
    pool, assignDecision: (r) => pipelineAssignDecision(r, OPS), leadDecision: (r) => pipelineLeadDecision(r, OPS), recruiterEligible: (r) => pipelineRecruiterEligible(r, OPS), candidateDecision: jobCandidateDecision,
    authority: pipelineAuthority, transitionAllowed: pipelineTransitionAllowed, acceptsCards: requestAcceptsCards, requestStatusAfter: requestStatusAfterPipeline,
    placement: { placeFromRecruit: async () => ({ kind: "placed", assignmentId: randomUUID(), created: true }) }, operatorOrgIds: OPS,
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rsug-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const legacyRequest = (extra: Record<string, unknown> = {}) => ({
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null, ...extra,
});
const planRequest = (extra: Record<string, unknown> = {}, staff = new Map<string, string>()) => planRequests([legacyRequest(extra)], new Map([["7", ORG]]), { principals: staff }).requests[0]!;
const fulltimer = (): RecruitImportFulltimer => {
  const name = `Import Test Fulltimer ${randomUUID()}`;
  return { legacyUuid: `ft-${randomUUID()}`, digest: "f".repeat(64), nameKey: name.toLowerCase(), createdAt: null, updatedAt: null, fields: {
    name, phone: null, email: null, nationalityId: null, countryId: null, areaId: null, universityId: null, latitude: null, longitude: null, gender: null, birthDate: null,
    employed: null, drivingLicence: null, currentSalary: null, expectedSalary: null, currencyCode: "KWD", tags: [], skills: [], experience: [], cvReference: null } };
};
const sg = (requestUuid: string, extra: Record<string, unknown> = {}) => ({
  suggestion_uuid: `sg-${randomUUID()}`, request_uuid: requestUuid, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00", ...extra,
});
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

test("RECRUIT_IMPORT_SUGGESTIONS: each suggestion is one read-only card recording legacy's status and time, with no event, notice or status change", async () => {
  const request = planRequest(), ft = fulltimer(), candidate = await person();
  assert.equal((await store.importRequests([request])).inserted, 1);
  assert.equal((await store.importFulltimers([ft])).inserted, 1);
  const people = new Map([["41", candidate]]);
  const parents = suggestionParents([request], [ft]);
  const rows = [sg(request.legacyUuid, { suggestion_status: 3 }), sg(request.legacyUuid, { candidate_id: null, fulltimer_uuid: ft.legacyUuid, suggestion_status: 2 })];
  const plan = planSuggestions(rows, people, parents);
  assert.deepEqual(plan.issues, []);
  const outbox = await count("SELECT count(*)::int AS n FROM recruit_outbox");
  const r = await store.importSuggestions(plan.suggestions);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [2, 0, [], []]);
  const cards = (await pool.query(`SELECT c.id, c.stage, c.legacy_status, c.legacy_at, c.created_at, c.person_principal_id, c.fulltimer_id IS NOT NULL AS ft, c.assignment_id
    FROM recruit_pipeline_cards c JOIN recruit_requests q ON q.id = c.request_id WHERE q.legacy_request_uuid = $1 ORDER BY c.legacy_status`, [request.legacyUuid])).rows;
  assert.deepEqual(cards.map((c) => [c.stage, c.legacy_status, c.ft, c.assignment_id]), [["withdrawn", 2, true, null], ["offered", 3, false, null]]);
  assert.deepEqual(cards.map((c) => [new Date(c.legacy_at).toISOString(), new Date(c.created_at).toISOString()]), [["2024-03-02T07:00:00.000Z", "2024-03-02T07:00:00.000Z"], ["2024-03-02T07:00:00.000Z", "2024-03-02T07:00:00.000Z"]]);
  assert.equal(cards[1].person_principal_id, candidate);
  // History, not action: no pipeline event, no outbox row, and the request's status is legacy's own.
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_pipeline_events WHERE card_id = ANY($1::uuid[])", [cards.map((c) => c.id)]), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_outbox"), outbox);
  assert.equal((await pool.query("SELECT status FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0].status, "filling");
  // A re-run is unchanged; another digest for a stored uuid is held, never overwritten.
  assert.deepEqual([(await store.importSuggestions(plan.suggestions)).unchanged], [2]);
  const moved = { ...plan.suggestions[0]!, digest: "9".repeat(64) };
  assert.deepEqual((await store.importSuggestions([moved])).conflicts, [{ legacyUuid: moved.legacyUuid, existingDigest: plan.suggestions[0]!.digest, incomingDigest: "9".repeat(64) }]);
  // The card is read-only, and the staff pipeline shows it as imported with no move.
  await assert.rejects(pool.query("UPDATE recruit_pipeline_cards SET stage = 'withdrawn' WHERE id = $1", [cards[1].id]), /read-only/);
  const lead = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }]);
  const requestId = (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0].id;
  const view = (await pipeline.view(lead, requestId))!;
  assert.deepEqual(view.cards.map((c) => [c.stage, c.legacy_status]).sort(), [["offered", 3], ["withdrawn", 2]]);
  assert.equal(view.canMove, false);
  assert.deepEqual(await pipeline.move(lead, cards[1].id, "placed"), { kind: "refused", stage: "offered" });
});

test("RECRUIT_IMPORT_SUGGESTION_PARENTS: a card binds only to the request and full-timer the run accepted, and never joins an existing card", async () => {
  const request = planRequest(), ft = fulltimer(), candidate = await person();
  await store.importRequests([request]);
  await store.importFulltimers([ft]);
  const base = planSuggestions([sg(request.legacyUuid)], new Map([["41", candidate]]), suggestionParents([request], [ft])).suggestions[0]!;
  const ftCard = planSuggestions([sg(request.legacyUuid, { candidate_id: null, fulltimer_uuid: ft.legacyUuid })], new Map(), suggestionParents([request], [ft])).suggestions[0]!;
  const fresh = (row: RecruitImportSuggestion, extra: Partial<RecruitImportSuggestion>): RecruitImportSuggestion => ({ ...row, legacyUuid: `sg-${randomUUID()}`, ...extra });
  const cases: [RecruitImportSuggestion, string][] = [
    [fresh(base, { requestUuid: `rq-${randomUUID()}` }), "no_request"],
    [fresh(base, { requestDigest: "0".repeat(64) }), "request_not_accepted"],
    [fresh(base, { subject: { kind: "person", principalId: `missing-${randomUUID()}` } }), "no_person"],
    [fresh(ftCard, { subject: { kind: "fulltimer", fulltimerUuid: `ft-${randomUUID()}`, fulltimerDigest: "f".repeat(64) } }), "no_fulltimer"],
    [fresh(ftCard, { subject: { kind: "fulltimer", fulltimerUuid: ft.legacyUuid, fulltimerDigest: "0".repeat(64) } }), "fulltimer_not_accepted"],
    [fresh(base, { digest: "x" }), "invalid"],
    [fresh(base, { legacyUuid: " bad" }), "invalid"],
  ];
  const r = await store.importSuggestions([base, ftCard, ...cases.map(([row]) => row)]);
  assert.equal(r.inserted, 2);
  const by = (a: { legacyUuid: string }, b: { legacyUuid: string }) => a.legacyUuid.localeCompare(b.legacyUuid);
  assert.deepEqual([...r.refused].sort(by), cases.map(([row, code]) => ({ legacyUuid: row.legacyUuid, code })).sort(by));
  // A second suggestion for a person or full-timer already on the request is refused, never merged.
  const again = await store.importSuggestions([fresh(base, {}), fresh(ftCard, {})]);
  assert.deepEqual([again.inserted, again.refused.map((x) => x.code)], [0, ["card_conflict", "card_conflict"]]);
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_pipeline_cards c JOIN recruit_requests q ON q.id = c.request_id WHERE q.legacy_request_uuid = $1", [request.legacyUuid]), 2);
});

test("RECRUIT_IMPORT_SUGGESTION_TABLE: an imported card always carries its digest and a legacy status that matches its stage", async () => {
  const request = planRequest(), candidate = await person();
  await store.importRequests([request]);
  const requestId = (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0].id;
  const insert = (stage: string, digest: string | null, status: number | null) => pool.query(
    "INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, $4, $5, $6, $7)",
    [randomUUID(), requestId, candidate, stage, `sg-${randomUUID()}`, digest, status]);
  const check = (e: unknown) => (e as { code?: string }).code === "23514";
  await assert.rejects(insert("suggested", null, 1), check);
  await assert.rejects(insert("suggested", "e".repeat(64), null), check);
  for (const [stage, status] of [["offered", 1], ["placed", 3], ["suggested", 3], ["contacted", 1], ["withdrawn", 0]] as const) await assert.rejects(insert(stage, "e".repeat(64), status), check, `${stage}/${status}`);
  await assert.rejects(pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, legacy_at) VALUES($1, $2, $3, 'suggested', clock_timestamp())", [randomUUID(), requestId, candidate]), check);
});

test("RECRUIT_IMPORT_SUGGESTIONS_RECONCILE: receipt and live parity, as for requests", async () => {
  const request = planRequest(), candidate = await person(), other = await person();
  await store.importRequests([request]);
  const plan = planSuggestions([sg(request.legacyUuid), sg(request.legacyUuid, { candidate_id: 42, suggestion_status: 3 })], new Map([["41", candidate], ["42", other]]), suggestionParents([request], [])).suggestions;
  await store.importSuggestions(plan);
  const ok = await store.reconcileSuggestions(plan);
  // Cards other tests imported are `extra` to this run; this run's own cards are not.
  assert.deepEqual([ok.missing, ok.changed, ok.held, ok.edited, ok.present, ok.liveMatchesPlan], [[], [], [], [], 2, true]);
  assert.ok(!ok.extra.includes(plan[0]!.legacyUuid));
  // A write that goes around the read-only rule still shows in live parity.
  const raw = await pool.connect();
  try {
    await raw.query("SET session_replication_role = replica");
    await raw.query("UPDATE recruit_pipeline_cards SET stage = 'withdrawn', legacy_status = 2 WHERE legacy_suggestion_uuid = $1", [plan[1]!.legacyUuid]);
  } finally { await raw.query("RESET session_replication_role"); raw.release(); }
  const missing = planSuggestions([sg(request.legacyUuid, { candidate_id: 41, request_uuid: request.legacyUuid })], new Map([["41", other]]), suggestionParents([request], [])).suggestions;
  const live = await store.reconcileSuggestions([...plan, ...missing], [`sg-${randomUUID()}`]);
  assert.deepEqual([live.missing, live.edited, live.liveMatchesPlan], [[missing[0]!.legacyUuid], [plan[1]!.legacyUuid], false]);
  const held = await store.reconcileSuggestions([plan[1]!], [plan[0]!.legacyUuid]);
  assert.deepEqual(held.held, [plan[0]!.legacyUuid]);
  const refused = (want: string) => (e: unknown) => (e as { code?: string }).code === want;
  await assert.rejects(store.reconcileSuggestions([plan[0]!, plan[0]!]), refused("planned_ref_repeated"));
  await assert.rejects(store.reconcileSuggestions([plan[0]!], [plan[0]!.legacyUuid]), refused("planned_ref_reported"));
});

test("RECRUIT_IMPORT_REQUEST_RECRUITER: the recruiter legacy recorded is written at insert with legacy's time when still eligible; otherwise the request is imported unassigned", async () => {
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const adminOnly = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }]);
  const selfScoped = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "self" }]);
  const elsewhere = await person([{ orgId: ORG, role: "recruiter", scope: "subtree" }]);
  const staffMap = new Map([["1", recruiter], ["2", staff], ["3", adminOnly], ["4", selfScoped], ["5", elsewhere], ["6", `missing-${randomUUID()}`]]);
  const at = "2024-03-01 09:30:00";
  const rows = ["1", "2", "3", "4", "5", "6"].map((id) => planRequest({ staff_id: id, request_assigned_at: at }, staffMap));
  const closed = planRequest({ staff_id: "1", request_assigned_at: at, request_status: "finished_by_recruitment" }, staffMap);
  const r = await store.importRequests([...rows, closed]);
  assert.equal(r.inserted, 7);
  assert.deepEqual(r.unassigned.map((u) => u.legacyUuid).sort(), rows.slice(2).map((x) => x.legacyUuid).sort());
  assert.ok(r.unassigned.every((u) => u.code === "recruiter_ineligible"));
  const stored = async (uuid: string) => (await pool.query("SELECT assigned_recruiter_principal_id AS who, assigned_at FROM recruit_requests WHERE legacy_request_uuid = $1", [uuid])).rows[0];
  for (const [row, who] of [[rows[0]!, recruiter], [rows[1]!, staff], [closed, recruiter]] as const) {
    const s = await stored(row.legacyUuid);
    assert.deepEqual([s.who, new Date(s.assigned_at).toISOString()], [who, "2024-03-01T06:30:00.000Z"]);
  }
  for (const row of rows.slice(2)) assert.deepEqual(await stored(row.legacyUuid), { who: null, assigned_at: null });
  // Reconcile: the ineligible ones are unassigned, not edited; the receipt holds.
  const rec = await store.reconcileRequests([...rows, closed]);
  assert.deepEqual([rec.unassigned, rec.edited, rec.missing, rec.changed], [rows.slice(2).map((x) => x.legacyUuid).sort(), [], [], []]);
  assert.equal(rec.liveMatchesPlan, false);
  // The recorded assignee is history: the recruiter can read the request but not act on it.
  const id = (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [rows[0]!.legacyUuid])).rows[0].id;
  const view = (await pipeline.view(recruiter, id))!;
  assert.deepEqual([view.request.assigned_recruiter_principal_id, view.request.imported, view.canMove], [recruiter, true, false]);
  assert.deepEqual(await pipeline.addCard(recruiter, id, await person()), { kind: "request_not_open" });
  // Without operator organizations, no recruiter is written at all.
  const bare = new PostgresRecruitImportStore({ pool });
  const another = planRequest({ staff_id: "1", request_assigned_at: at }, staffMap);
  assert.deepEqual((await bare.importRequests([another])).unassigned, [{ legacyUuid: another.legacyUuid, code: "recruiter_ineligible" }]);
});
