import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_CHECKLIST_COLUMNS, RECRUIT_CHECKLIST_REVISION, RecruitChecklistInputError, checklistCounts, checklistParents, checklistPlaceholderAr,
  checklistPlaceholderEn, checklistPlaceholderKey, planChecklist, readRecruitChecklistSources, recruitChecklistSourceSql,
} from "../src/recruit-checklist.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented, and no label is ever given to the planner.
const C1 = "c1111111-step-one", C2 = "c2222222-step-two";
const step = (uuid: string, extra: Record<string, unknown> = {}) => ({ request_checklist_uuid: uuid, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00", ...extra });
const codes = (rows: Record<string, unknown>[]) => planChecklist(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a legacy step plans as an inert history step: a placeholder keyed by its uuid, legacy's flag and Kuwait times, never a label", () => {
  const p = planChecklist([step(C1), step(C2, { is_require: "0", updated_at: null })]);
  assert.equal(p.revision, RECRUIT_CHECKLIST_REVISION);
  assert.deepEqual(p.issues, []);
  const [a, b] = p.steps;
  assert.deepEqual({ ...a, digest: undefined }, {
    legacyRef: `rc:${C1}`, legacyUuid: C1, nameEn: `Legacy step ${checklistPlaceholderKey(C1)}`, nameAr: `خطوة من النظام السابق ${checklistPlaceholderKey(C1)}`,
    legacyRequired: true, createdAt: "2021-11-26T07:00:00.000Z", legacyUpdatedAt: "2021-11-27T08:00:00.000Z", digest: undefined,
  });
  assert.deepEqual([b!.legacyRequired, b!.legacyUpdatedAt], [false, null]);
  assert.match(a!.digest, /^[0-9a-f]{64}$/);
  // Placeholders come from the uuid only: deterministic, distinct, and the same whatever else the row says.
  assert.equal(checklistPlaceholderEn(C1), a!.nameEn);
  assert.equal(checklistPlaceholderAr(C1), a!.nameAr);
  assert.notEqual(a!.nameEn, b!.nameEn);
  assert.equal(planChecklist([step(C1, { status_name: "anything", sort_order: 9 })]).steps[0]!.nameEn, a!.nameEn);
  assert.ok(a!.nameEn.length <= 100 && a!.nameAr.length <= 100);
  // The digest follows what is planned.
  assert.notEqual(planChecklist([step(C1, { is_require: 0 })]).steps[0]!.digest, a!.digest);
  assert.equal(planChecklist([step(C1)]).steps[0]!.digest, a!.digest);
  // Labels and order are never read; nothing planned carries a label key.
  for (const c of ["status_name", "status_name_ar", "sort_order"]) assert.equal((RECRUIT_CHECKLIST_COLUMNS as readonly string[]).includes(c), false, c);
  assert.equal(JSON.stringify(planChecklist([step(C1, { status_name: "Secret label", status_name_ar: "سري" })])).includes("Secret label"), false, "a label never reaches the plan");
  assert.deepEqual([...checklistParents(p.steps).entries()], [[C1, a!.digest], [C2, b!.digest]]);
});

test("a step with an unknown flag, a bad time or a repeated uuid is held under its own code; nothing is guessed", () => {
  assert.deepEqual(codes([step(C1, { is_require: 2 }), step(C2, { is_require: null })]), [`rc:${C1}:unmapped_required`, `rc:${C2}:unmapped_required`]);
  assert.deepEqual(codes([step(C1, { created_at: null }), step(C2, { updated_at: "0000-00-00 00:00:00" })]), [`rc:${C1}:bad_timestamp`, `rc:${C2}:bad_timestamp`]);
  assert.deepEqual(codes([step(C1), step(C1)]), [`rc:${C1}:duplicate_ref`, `rc:${C1}:duplicate_ref`]);
  const p = planChecklist([step(C1), step(" "), step(C2, { is_require: "yes" })]);
  assert.deepEqual([p.steps.length, p.unaccounted, p.legacyRefs], [1, 1, [`rc:${C1}`, `rc:${C2}`]]);
  assert.deepEqual(checklistCounts(p), { planned: 1, unaccounted: 1, unmapped_required: 1 });
  assert.equal(planChecklist([step(C1, { is_require: true })]).steps[0]!.legacyRequired, true);
});

test("the read: fixed columns without labels or order, refused unless the count holds; errors carry a code only", async () => {
  assert.equal(recruitChecklistSourceSql(), "SELECT JSON_OBJECT('request_checklist_uuid', `request_checklist_uuid`, 'is_require', `is_require`, 'created_at', `created_at`, 'updated_at', `updated_at`) FROM `request_checklist`");
  const rows = [step(C1), step(C2)];
  const reader = (shrink = false, fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: rows.length }];
      if (fail) throw new Error("secret detail");
      return shrink ? rows.slice(1) : rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitChecklistSources(reader())).length, 2);
  await assert.rejects(readRecruitChecklistSources(reader(true)), (e) => e instanceof RecruitChecklistInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitChecklistSources(reader(false, true)), (e) => e instanceof RecruitChecklistInputError && e.message === "recruit.read.request_checklist");
});
