import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitChecklistStore, PostgresRecruitImportStore, runMigrations, type RecruitImportChecklistTick } from "@studenthub/db";
import { checklistAdminDecision, recruitNotesDecision } from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { checklistParents, planChecklist } from "../../../tools/legacy-import/src/recruit-checklist.js";
import { planChecklistTicks } from "../../../tools/legacy-import/src/recruit-checklist-ticks.js";

// Recruit import C2 (0710): a legacy note that names a checklist step becomes a read-only tick on the exact imported
// request and history step the run accepted. It carries no text, time or author, is never a native note, and native
// progress never counts it. Synthetic rows only: every id and text below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rtick-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, checklist: PostgresRecruitChecklistStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rtick-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  checklist = new PostgresRecruitChecklistStore({ pool, adminDecision: (r) => checklistAdminDecision(r, OPS), notesDecision: (r) => recruitNotesDecision(r, OPS) });
});
after(async () => pool.end());

async function admin() {
  const id = `rtick-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, [{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  return id;
}
const planRequest = () => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const planStep = () => planChecklist([{ request_checklist_uuid: `rc-${randomUUID()}`, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: null }]).steps[0]!;
const note = (requestUuid: string | null, stepUuid: string, extra: Record<string, unknown> = {}) => ({
  note_uuid: `nt-${randomUUID()}`, request_uuid: requestUuid, request_checklist_uuid: stepUuid, ...extra,
});
/** An imported request and step, stored, with the parents a run would hand the tick planner. */
async function staged() {
  const request = planRequest(), step = planStep();
  assert.equal((await store.importRequests([request])).inserted, 1);
  assert.equal((await store.importChecklist([step])).inserted, 1);
  const requestId = (await pool.query<{ id: string }>("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0]!.id;
  return { request, step, requestId, requests: new Map([[request.legacyUuid, request.digest]]), steps: checklistParents([step]) };
}
const ticksOn = async (requestId: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_legacy_checklist_ticks WHERE request_id = $1", [requestId])).rows[0]!.n;

test("RECRUIT_IMPORT_CHECKLIST_TICKS: a legacy tick lands on the exact imported request and history step; nothing else is written", async () => {
  const { request, step, requestId, requests, steps } = await staged();
  // Two notes ticking the same step on one request stay two ticks; text, type and times never reach the plan.
  const plan = planChecklistTicks([note(request.legacyUuid, step.legacyUuid, { note_text: "Secret text", note_type: "call", note_created_datetime: "2024-03-02 10:00:00" }),
    note(request.legacyUuid, step.legacyUuid)], requests, steps);
  assert.deepEqual(plan.issues, []);
  assert.equal(JSON.stringify(plan).includes("Secret text"), false, "note text never reaches the plan");
  const notesBefore = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_request_notes WHERE request_id = $1", [requestId])).rows[0]!.n;
  const r = await store.importChecklistTicks(plan.ticks);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [2, 0, [], []]);
  assert.equal(await ticksOn(requestId), 2);
  // No native note, and so no native progress, and no outbox row names the request.
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_request_notes WHERE request_id = $1", [requestId])).rows[0]!.n, notesBefore, "a tick is never a native note");
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_outbox WHERE subject_id = $1", [requestId])).rows[0]!.n, 0, "nothing is sent");
  // Re-runs are unchanged; another digest for a stored note is held, never overwritten.
  assert.equal((await store.importChecklistTicks(plan.ticks)).unchanged, 2);
  const a: RecruitImportChecklistTick = plan.ticks[0]!;
  assert.deepEqual((await store.importChecklistTicks([{ ...a, digest: "9".repeat(64) }])).conflicts, [{ legacyUuid: a.legacyUuid, existingDigest: a.digest, incomingDigest: "9".repeat(64) }]);
  // The imported request's notes page shows the ticked step by its placeholder, with both ticks counted, and never as progress.
  const lead = await admin();
  const notesPage = (await checklist.requestNotes(lead, requestId))!;
  const stepId = (await pool.query<{ id: string }>("SELECT id FROM recruit_checklist_items WHERE legacy_uuid = $1", [step.legacyUuid])).rows[0]!.id;
  assert.deepEqual(notesPage.legacySteps, [{ id: stepId, name_en: step.nameEn, name_ar: step.nameAr, ticks: 2 }]);
  assert.equal(notesPage.doneItemIds.includes(stepId), false, "a legacy tick is never native progress");
  const rec = await store.reconcileChecklistTicks(plan.ticks);
  assert.deepEqual([rec.missing, rec.changed, rec.held, rec.edited], [[], [], [], []]);
  assert.equal(rec.present, 2);
});

test("RECRUIT_IMPORT_CHECKLIST_TICKS_UNRESOLVED: a request or step the run did not accept is held, in the plan and at the store", async () => {
  const { request, step, requestId, requests, steps } = await staged();
  const plan = planChecklistTicks([note(request.legacyUuid, "rc-unknown"), note(null, step.legacyUuid), note("rq-unknown", step.legacyUuid)], requests, steps);
  assert.deepEqual(plan.issues.map((i) => i.code), ["unresolved_step", "no_request_ref", "unresolved_request"]);
  assert.equal(plan.ticks.length, 0);
  // The store refuses what the planner would hold, by its own reading of the stored rows.
  const tick = (over: Partial<RecruitImportChecklistTick>): RecruitImportChecklistTick => ({ legacyUuid: `nt-${randomUUID()}`, digest: "1".repeat(64), requestUuid: request.legacyUuid,
    requestDigest: request.digest, stepUuid: step.legacyUuid, stepDigest: step.digest, ...over });
  const refused = await store.importChecklistTicks([tick({ requestUuid: `rq-${randomUUID()}` }), tick({ requestDigest: "2".repeat(64) }), tick({ stepUuid: `rc-${randomUUID()}` }),
    tick({ stepDigest: "3".repeat(64) }), tick({ stepUuid: "" })]);
  assert.deepEqual(refused.refused.map((x) => x.code).sort(), ["invalid", "no_request", "no_step", "request_not_accepted", "step_not_accepted"]);
  assert.equal(await ticksOn(requestId), 0, "nothing refused is stored");
});

test("RECRUIT_IMPORT_CHECKLIST_TICKS_READ_ONLY: a tick names only imported rows, and no writer changes or removes it", async () => {
  const { request, step, requestId, requests, steps } = await staged();
  const plan = planChecklistTicks([note(request.legacyUuid, step.legacyUuid)], requests, steps);
  await store.importChecklistTicks(plan.ticks);
  const id = (await pool.query<{ id: string }>("SELECT id FROM recruit_legacy_checklist_ticks WHERE legacy_note_uuid = $1", [plan.ticks[0]!.legacyUuid])).rows[0]!.id;
  for (const sql of ["UPDATE recruit_legacy_checklist_ticks SET legacy_digest = repeat('4', 64) WHERE id = $1", "DELETE FROM recruit_legacy_checklist_ticks WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [id]), /read-only/, sql);
  }
  // TRUNCATE skips row triggers: the statement guard refuses it, directly and cascaded from a parent, and the tick stays.
  for (const sql of ["TRUNCATE recruit_legacy_checklist_ticks", "TRUNCATE recruit_requests CASCADE", "TRUNCATE recruit_checklist_items CASCADE"]) {
    await assert.rejects(pool.query(sql), /read-only/, sql);
  }
  assert.equal(await ticksOn(requestId), 1, "a refused TRUNCATE removes nothing");
  // Any writer: a tick on a native request, or on a native step, is refused.
  const lead = await admin();
  const storeId = randomUUID(), native = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  const created = await checklist.createItem(lead, { nameEn: `Call ${randomUUID()}`, nameAr: null, required: false, sortOrder: 1 });
  const nativeStep = (created as { itemId: string }).itemId;
  const historyStep = (await pool.query<{ id: string }>("SELECT id FROM recruit_checklist_items WHERE legacy_uuid = $1", [step.legacyUuid])).rows[0]!.id;
  const insert = (req: string, item: string) => pool.query("INSERT INTO recruit_legacy_checklist_ticks(id, request_id, checklist_item_id, legacy_note_uuid, legacy_digest) VALUES($1, $2, $3, $4, repeat('5', 64))",
    [randomUUID(), req, item, `nt-${randomUUID()}`]);
  await assert.rejects(insert(native, historyStep), /imported request only/);
  await assert.rejects(insert(requestId, nativeStep), /imported history step only/);
  // A native request's page keeps its shape: no legacySteps key.
  assert.equal(Object.hasOwn((await checklist.requestNotes(lead, native))!, "legacySteps"), false);
  // Native progress never counts a legacy tick: the imported request's page lists no history step and marks none done.
  const page = (await checklist.requestNotes(lead, requestId))!;
  assert.equal(page.items.some((i) => i.id === historyStep), false, "a request's steps never include a history step");
  assert.equal(page.doneItemIds.includes(historyStep), false, "a legacy tick never counts as native progress");
  assert.deepEqual(await checklist.removeItem(lead, nativeStep), { kind: "removed" });
});
