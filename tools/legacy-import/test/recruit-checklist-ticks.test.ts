import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_CHECKLIST_TICK_COLUMNS, RECRUIT_CHECKLIST_TICK_REVISION, RecruitChecklistTickInputError, checklistTickCounts, planChecklistTicks,
  readRecruitChecklistTickSources, recruitChecklistTickSourceSql,
} from "../src/recruit-checklist-ticks.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented, and no text is ever given to the planner.
const RQ = "rq-1111", RC = "rc-2222", N1 = "nt-0001", N2 = "nt-0002";
const requests = new Map([[RQ, "a".repeat(64)]]), steps = new Map([[RC, "b".repeat(64)]]);
const note = (uuid: string, extra: Record<string, unknown> = {}) => ({ note_uuid: uuid, request_uuid: RQ, request_checklist_uuid: RC, ...extra });
const codes = (rows: Record<string, unknown>[]) => planChecklistTicks(rows, requests, steps).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a note naming a step plans as a tick on the request and step the run accepted; text, type, times and authors are never read", () => {
  const p = planChecklistTicks([note(N1, { note_text: "Secret", note_type: "call", note_created_datetime: "2024-01-01 00:00:00", created_by: 9 }), note(N2)], requests, steps);
  assert.equal(p.revision, RECRUIT_CHECKLIST_TICK_REVISION);
  assert.deepEqual(p.issues, []);
  const [a, b] = p.ticks;
  assert.deepEqual({ ...a, digest: undefined }, { legacyRef: `rt:${N1}`, legacyUuid: N1, requestUuid: RQ, requestDigest: "a".repeat(64), stepUuid: RC, stepDigest: "b".repeat(64), digest: undefined });
  assert.match(a!.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(a!.digest, b!.digest, "two notes on one step stay two ticks");
  assert.equal(JSON.stringify(p).includes("Secret"), false);
  for (const c of ["note_text", "note_type", "note_created_datetime", "note_updated_datetime", "created_by", "updated_by"]) {
    assert.equal((RECRUIT_CHECKLIST_TICK_COLUMNS as readonly string[]).includes(c), false, c);
  }
  // The digest follows the parents it hangs off.
  assert.notEqual(planChecklistTicks([note(N1)], new Map([[RQ, "c".repeat(64)]]), steps).ticks[0]!.digest, a!.digest);
  assert.equal(planChecklistTicks([note(N1)], requests, steps).ticks[0]!.digest, a!.digest);
});

test("an unknown step or request, a missing request or a repeated note is held under its own code; nothing is guessed", () => {
  assert.deepEqual(codes([note(N1, { request_checklist_uuid: "rc-other" }), note(N2, { request_checklist_uuid: null })]), [`rt:${N1}:unresolved_step`, `rt:${N2}:unresolved_step`]);
  assert.deepEqual(codes([note(N1, { request_uuid: null }), note(N2, { request_uuid: "rq-other" })]), [`rt:${N1}:no_request_ref`, `rt:${N2}:unresolved_request`]);
  assert.deepEqual(codes([note(N1), note(N1)]), [`rt:${N1}:duplicate_ref`, `rt:${N1}:duplicate_ref`]);
  const p = planChecklistTicks([note(N1), note(" "), note(N2, { request_uuid: "rq-other" })], requests, steps);
  assert.deepEqual([p.ticks.length, p.unaccounted, p.legacyRefs], [1, 1, [`rt:${N1}`, `rt:${N2}`]]);
  assert.deepEqual(checklistTickCounts(p), { planned: 1, unaccounted: 1, unresolved_request: 1 });
});

test("the read: three fixed columns of notes that name a step, refused unless the count holds; errors carry a code only", async () => {
  assert.equal(recruitChecklistTickSourceSql(),
    "SELECT JSON_OBJECT('note_uuid', `note_uuid`, 'request_uuid', `request_uuid`, 'request_checklist_uuid', `request_checklist_uuid`) FROM `note` WHERE `request_checklist_uuid` IS NOT NULL");
  const rows = [note(N1), note(N2)];
  const reader = (shrink = false, fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) { assert.match(sql, /WHERE `request_checklist_uuid` IS NOT NULL$/); return [{ n: rows.length }]; }
      if (fail) throw new Error("secret detail");
      return shrink ? rows.slice(1) : rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitChecklistTickSources(reader())).length, 2);
  await assert.rejects(readRecruitChecklistTickSources(reader(true)), (e) => e instanceof RecruitChecklistTickInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitChecklistTickSources(reader(false, true)), (e) => e instanceof RecruitChecklistTickInputError && e.message === "recruit.read.note_ticks");
});
