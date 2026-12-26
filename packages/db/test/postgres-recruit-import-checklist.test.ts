import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitChecklistStore, PostgresRecruitImportStore, checklistPlaceholderNames, runMigrations, type RecruitImportChecklistStep } from "@studenthub/db";
import { checklistAdminDecision, recruitNotesDecision } from "../../recruit/src/index.js";
import { planChecklist } from "../../../tools/legacy-import/src/recruit-checklist.js";

// Recruit import C1 (0468): legacy checklist steps become inert history steps with placeholder names keyed by their
// source uuid. They never join the native catalogue, its progress, its required counts or its forms, and no writer
// changes them. Synthetic rows only: every id below is invented, unique per run, and no label exists anywhere.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rchk-ops-${randomUUID()}`;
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
  ORG = `rchk-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  checklist = new PostgresRecruitChecklistStore({ pool, adminDecision: (r) => checklistAdminDecision(r, OPS), notesDecision: (r) => recruitNotesDecision(r, OPS) });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[]) {
  const id = `rchk-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const admin = () => person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
const step = (extra: Record<string, unknown> = {}) => ({ request_checklist_uuid: `rc-${randomUUID()}`, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00", ...extra });
/** A native request, as a company opens one. */
async function nativeRequest() {
  const storeId = randomUUID(), id = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [id, ORG, storeId]);
  return id;
}
const idOf = async (legacyUuid: string) => (await pool.query<{ id: string }>("SELECT id FROM recruit_checklist_items WHERE legacy_uuid = $1", [legacyUuid])).rows[0]!.id;
const activeRequired = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_checklist_items WHERE status = 'active' AND required")).rows[0]!.n;

test("RECRUIT_IMPORT_CHECKLIST: steps are inert history with placeholder names; native catalogue and required counts never change", async () => {
  const plan = planChecklist([step(), step({ is_require: 0, updated_at: null })]);
  assert.deepEqual(plan.issues, []);
  const [a, b] = plan.steps as unknown as [RecruitImportChecklistStep & { nameEn: string }, RecruitImportChecklistStep];
  const lead = await admin();
  const catalogue = (await checklist.items(lead))!.map((i) => i.id).sort();
  const required = await activeRequired();
  const r = await store.importChecklist(plan.steps);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [2, 0, [], []]);
  const stored = (await pool.query(`SELECT name_en, name_ar, required, sort_order, status, legacy_required, legacy_digest, created_at, updated_at
    FROM recruit_checklist_items WHERE legacy_uuid = ANY($1::text[]) ORDER BY legacy_required DESC`, [[a.legacyUuid, b.legacyUuid]])).rows;
  assert.deepEqual(stored.map((s) => [s.name_en, s.name_ar, s.required, s.sort_order, s.status, s.legacy_required, s.legacy_digest, s.created_at.toISOString(), s.updated_at.toISOString()]), [
    [a.nameEn, a.nameAr, false, 0, "history", true, a.digest, "2021-11-26T07:00:00.000Z", "2021-11-27T08:00:00.000Z"],
    [b.nameEn, b.nameAr, false, 0, "history", false, b.digest, "2021-11-26T07:00:00.000Z", "2021-11-26T07:00:00.000Z"],
  ]);
  // The native catalogue, its required count and a request's progress are exactly as before.
  assert.deepEqual((await checklist.items(lead))!.map((i) => i.id).sort(), catalogue, "the native catalogue never lists a history step");
  assert.equal(await activeRequired(), required, "native required counts never change");
  const request = await nativeRequest();
  const page = (await checklist.requestNotes(lead, request))!;
  assert.equal(page.items.some((i) => [a.nameEn, b.nameEn].includes(i.name_en)), false, "a request's steps never include a history step");
  // Nothing is sent: no outbox row names a step.
  const ids = [await idOf(a.legacyUuid), await idOf(b.legacyUuid)];
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_outbox WHERE subject_id = ANY($1::uuid[])", [ids])).rows[0]!.n, 0);
  // Re-runs are unchanged; another digest for a stored uuid is held, never overwritten.
  assert.equal((await store.importChecklist(plan.steps)).unchanged, 2);
  const moved: RecruitImportChecklistStep = { ...a, digest: "9".repeat(64), legacyRequired: false };
  assert.deepEqual((await store.importChecklist([moved])).conflicts, [{ legacyUuid: a.legacyUuid, existingDigest: a.digest, incomingDigest: "9".repeat(64) }]);
  assert.deepEqual((await store.importChecklist([{ ...a, legacyUuid: `rc-${randomUUID()}`, nameEn: "" }])).refused.map((x) => x.code), ["invalid"]);
  // The store derives the names itself: the planner's placeholders agree, and any other text is refused, never stored.
  assert.deepEqual(checklistPlaceholderNames(a.legacyUuid), { nameEn: a.nameEn, nameAr: a.nameAr });
  const other = `rc-${randomUUID()}`, own = checklistPlaceholderNames(other);
  for (const names of [{ nameEn: "Supplied text", nameAr: own.nameAr }, { nameEn: own.nameEn, nameAr: "نص" }, { nameEn: a.nameEn, nameAr: a.nameAr }]) {
    assert.deepEqual((await store.importChecklist([{ ...a, legacyUuid: other, ...names }])).refused.map((x) => x.code), ["invalid"], `supplied names ${JSON.stringify(names)}`);
  }
  assert.equal((await pool.query("SELECT 1 FROM recruit_checklist_items WHERE legacy_uuid = $1", [other])).rowCount, 0, "a refused step is not stored");
  const rec = await store.reconcileChecklist(plan.steps);
  assert.deepEqual([rec.legacy, rec.present, rec.missing, rec.changed, rec.held, rec.edited, rec.liveMatchesPlan], [2, 2, [], [], [], [], true]);
  assert.deepEqual((await store.reconcileChecklist(plan.steps, rec.extra)).extra, []);
});

test("RECRUIT_IMPORT_CHECKLIST_READ_ONLY: no admin renames, removes or activates a history step; no native note ticks one", async () => {
  const plan = planChecklist([step()]);
  const s = plan.steps[0]!;
  await store.importChecklist(plan.steps);
  const id = await idOf(s.legacyUuid), lead = await admin();
  // The admin store never reaches it.
  assert.deepEqual(await checklist.updateItem(lead, id, { nameEn: "Renamed", nameAr: null, required: true, sortOrder: 1 }), { kind: "not_found" });
  assert.deepEqual(await checklist.removeItem(lead, id), { kind: "not_found" });
  // Staff can't tick it on a native request, through the store or any writer.
  const request = await nativeRequest();
  assert.deepEqual(await checklist.addNote(lead, request, { type: "task", text: "done", checklistItemId: id, cardId: null }), { kind: "item_not_found" });
  await assert.rejects(pool.query(`INSERT INTO recruit_request_notes(id, request_id, checklist_item_id, note_type, note_text) VALUES($1, $2, $3, 'task', 'x')`, [randomUUID(), request, id]),
    /cannot tick an imported legacy checklist step/);
  // No writer changes it, by any column, or removes it.
  for (const sql of ["UPDATE recruit_checklist_items SET name_en = 'Renamed' WHERE id = $1", "UPDATE recruit_checklist_items SET status = 'active' WHERE id = $1",
    "UPDATE recruit_checklist_items SET status = 'deleted' WHERE id = $1", "UPDATE recruit_checklist_items SET legacy_uuid = NULL, legacy_digest = NULL, legacy_required = NULL WHERE id = $1",
    "DELETE FROM recruit_checklist_items WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [id]), /read-only|provenance/, sql);
  }
  // The shape holds for any writer: a history step is imported, never active or required; a native step is never history.
  const insert = (status: string, required: boolean, legacy: boolean) => pool.query(`INSERT INTO recruit_checklist_items(id, name_en, required, status, legacy_uuid, legacy_digest, legacy_required)
    VALUES($1, 'x', $2, $3, $4, $5, $6)`, [randomUUID(), required, status, legacy ? `rc-${randomUUID()}` : null, legacy ? "7".repeat(64) : null, legacy ? true : null]);
  for (const [status, required, legacy] of [["active", false, true], ["history", true, true], ["history", false, false]] as const) {
    await assert.rejects(insert(status, required, legacy), (e) => (e as { constraint?: string }).constraint === "recruit_checklist_items_legacy_shape", `${status} ${required} ${legacy}`);
  }
  // Every history term must be present: a CHECK passes on NULL, so a missing digest, flag or Arabic name is refused outright.
  const shape = (e: unknown) => (e as { constraint?: string }).constraint === "recruit_checklist_items_legacy_shape";
  for (const [digest, legacyRequired, nameAr] of [[null, true, "x"], [ "7".repeat(64), null, "x"], ["7".repeat(64), true, null]] as const) {
    await assert.rejects(pool.query(`INSERT INTO recruit_checklist_items(id, name_en, name_ar, required, status, legacy_uuid, legacy_digest, legacy_required)
      VALUES($1, 'x', $2, false, 'history', $3, $4, $5)`, [randomUUID(), nameAr, `rc-${randomUUID()}`, digest, legacyRequired]), shape, `history with ${digest} ${legacyRequired} ${nameAr}`);
  }
  // A native step keeps working as before.
  const created = await checklist.createItem(lead, { nameEn: `Call ${randomUUID()}`, nameAr: null, required: false, sortOrder: 1 });
  assert.equal(created.kind, "created");
  assert.deepEqual(await checklist.removeItem(lead, (created as { itemId: string }).itemId), { kind: "removed" });
  // The reconcile sees a change made with the rules off.
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE recruit_checklist_items SET name_en = 'Edited' WHERE id = $1", [id]);
    await client.query("COMMIT");
  } finally { client.release(); }
  assert.deepEqual((await store.reconcileChecklist(plan.steps)).edited, [s.legacyUuid]);
});
