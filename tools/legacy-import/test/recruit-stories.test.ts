import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_STORY_COLUMNS, RECRUIT_STORY_REVISION, RecruitStoryInputError, STORY_NONBLOCKING, planStories, readRecruitStorySources, recruitStorySourceSql,
  storyCounts, storyParents, storyRef, storyStaffIds,
} from "../src/recruit-stories.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented.
const RQ = "rq-1111", RQ2 = "rq-3333", SG = "sg-2222", SG2 = "sg-4444", S1 = "st-0001", S2 = "st-0002";
const RD = "a".repeat(64), RD2 = "c".repeat(64), CD = "b".repeat(64), CD2 = "d".repeat(64);
const requests = new Map([[RQ, RD], [RQ2, RD2]]);
const cards = storyParents([{ legacyUuid: SG, digest: CD, requestUuid: RQ, requestDigest: RD }, { legacyUuid: SG2, digest: CD2, requestUuid: RQ2, requestDigest: RD2 }]);
const staff = { principals: new Map([["12", "person-recruiter"]]) };
const story = (uuid: string, extra: Record<string, unknown> = {}) => ({
  story_uuid: uuid, request_uuid: RQ, suggestion_uuid: SG, staff_id: 12, story_status: 3, story_time_spent: 45, number_of_employees: 2, is_old: 0,
  story_created_at: "2024-03-02 10:00:00", story_last_updated_at: "2024-03-03 11:30:00", ...extra,
});
const plan = (rows: Record<string, unknown>[]) => planStories(rows, cards, requests, staff);
const codes = (rows: Record<string, unknown>[]) => plan(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a story plans as read-only history on the exact card and its request, raw status and is_old kept opaque, recruiter resolved", () => {
  const p = plan([story(S1), story(S2, { story_status: "7", is_old: null, staff_id: null, story_time_spent: null, number_of_employees: "0", story_last_updated_at: null })]);
  assert.equal(p.revision, RECRUIT_STORY_REVISION);
  assert.deepEqual(p.issues, []);
  const [a, b] = p.stories;
  assert.deepEqual({ ...a, digest: undefined }, {
    legacyRef: storyRef(S1), legacyUuid: S1, cardUuid: SG, cardDigest: CD, requestUuid: RQ, requestDigest: RD, legacyStatus: 3, legacyIsOld: 0, timeSpent: 45,
    numberOfEmployees: 2, recruiterPrincipalId: "person-recruiter", createdAt: "2024-03-02T07:00:00.000Z", updatedAt: "2024-03-03T08:30:00.000Z", digest: undefined,
  });
  assert.match(a!.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual([b!.legacyStatus, b!.legacyIsOld, b!.recruiterPrincipalId, b!.timeSpent, b!.numberOfEmployees, b!.updatedAt], [7, null, null, null, 0, null]);
  // The plan carries no stage, request status or meaning: only legacy's raw values.
  for (const k of ["stage", "status", "requestStatus", "isOld"]) assert.equal(Object.hasOwn(a!, k), false, k);
  // The digest follows the card and request it hangs off, and every raw value.
  const again = (c: typeof cards, r: typeof requests, row = story(S1)) => planStories([row], c, r, staff).stories[0]?.digest;
  assert.equal(again(cards, requests), a!.digest);
  assert.notEqual(again(storyParents([{ legacyUuid: SG, digest: "e".repeat(64), requestUuid: RQ, requestDigest: RD }]), requests), a!.digest);
  assert.notEqual(again(cards, requests, story(S1, { story_status: 4 })), a!.digest);
  assert.notEqual(again(cards, requests, story(S1, { is_old: 1 })), a!.digest);
  assert.deepEqual(storyStaffIds([story(S1), story(S2, { staff_id: "12" }), story(S2, { staff_id: "x" }), story(S2, { staff_id: 7 })]), ["7", "12"]);
});

test("unmatched and malformed references are held under distinct codes; a request that is not the card's is held", () => {
  assert.deepEqual(codes([story(S1, { suggestion_uuid: null }), story(S2, { suggestion_uuid: "bad uuid!" })]), [`st:${S1}:no_card_ref`, `st:${S2}:bad_card_ref`]);
  assert.deepEqual(codes([story(S1, { suggestion_uuid: "sg-other" })]), [`st:${S1}:unresolved_card`]);
  assert.deepEqual(codes([story(S1, { request_uuid: "" }), story(S2, { request_uuid: { x: 1 } })]), [`st:${S1}:no_request_ref`, `st:${S2}:bad_request_ref`]);
  assert.deepEqual(codes([story(S1, { request_uuid: "rq-other" })]), [`st:${S1}:unresolved_request`]);
  // An accepted request, but another card's: never re-homed.
  assert.deepEqual(codes([story(S1, { request_uuid: RQ2 })]), [`st:${S1}:request_mismatch`]);
  assert.deepEqual(planStories([story(S1)], cards, new Map([[RQ, "f".repeat(64)]]), staff).issues.map((i) => i.code), ["request_mismatch"]);
  // Another request with the same digest is still another request.
  assert.deepEqual(planStories([story(S1, { request_uuid: RQ2 })], cards, new Map([[RQ, RD], [RQ2, RD]]), staff).issues.map((i) => i.code), ["request_mismatch"]);
  assert.deepEqual(codes([story(S1), story(S1)]), [`st:${S1}:duplicate_ref`, `st:${S1}:duplicate_ref`]);
});

test("a raw value that is not an integer is malformed, an integer outside legacy's constants is unknown; both are held, apart", () => {
  assert.deepEqual(codes([story(S1, { story_status: "three" }), story(S2, { story_status: null })]), [`st:${S1}:bad_status`, `st:${S2}:bad_status`]);
  assert.deepEqual(codes([story(S1, { story_status: 8 }), story(S2, { story_status: -1 })]), [`st:${S1}:unknown_status`, `st:${S2}:unknown_status`]);
  assert.deepEqual(codes([story(S1, { story_status: 1.5 })]), [`st:${S1}:bad_status`]);
  assert.deepEqual(codes([story(S1, { is_old: "yes" }), story(S2, { is_old: 2 })]), [`st:${S1}:bad_is_old`, `st:${S2}:unknown_is_old`]);
  assert.deepEqual(codes([story(S1, { story_time_spent: -5 }), story(S2, { story_time_spent: "1h" })]), [`st:${S1}:bad_time_spent`, `st:${S2}:bad_time_spent`]);
  assert.deepEqual(codes([story(S1, { number_of_employees: -1 }), story(S2, { number_of_employees: 3_000_000_000 })]), [`st:${S1}:bad_number`, `st:${S2}:bad_number`]);
  assert.deepEqual(codes([story(S1, { story_created_at: "0000-00-00 00:00:00" }), story(S2, { story_last_updated_at: "2024-02-30 10:00:00" })]), [`st:${S1}:bad_timestamp`, `st:${S2}:bad_timestamp`]);
  // Every status legacy defines (0 to 7, though its validation admits 0 to 5) is kept as is, never mapped.
  assert.deepEqual(plan([0, 1, 2, 3, 4, 5, 6, 7].map((s) => story(`st-s${s}`, { story_status: s }))).stories.map((s) => s.legacyStatus), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test("an unresolved recruiter is non-blocking: the story is imported with no recruiter; counts carry codes and raw statuses only", () => {
  const p = plan([story(S1, { staff_id: 99 }), story(S2, { staff_id: "junk" }), story("st-0003", { story_status: 5 }), story(" "), story("st-0004", { suggestion_uuid: "sg-other" })]);
  assert.deepEqual(p.stories.map((s) => [s.legacyUuid, s.recruiterPrincipalId]), [[S1, null], [S2, null], ["st-0003", "person-recruiter"]]);
  assert.ok(STORY_NONBLOCKING.has("recruiter_unresolved"));
  assert.deepEqual(storyCounts(p), { planned: 3, issues: { recruiter_unresolved: 2, unresolved_card: 1 }, unaccounted: 1, byLegacyStatus: { "3": 2, "5": 1 } });
  assert.equal(JSON.stringify(storyCounts(p)).includes("st-"), false, "counts carry no ref");
});

test("the read: ten fixed columns of story, refused unless the count holds; errors carry a code only", async () => {
  assert.equal(recruitStorySourceSql(), `SELECT JSON_OBJECT(${RECRUIT_STORY_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`story\``);
  assert.equal(RECRUIT_STORY_COLUMNS.length, 10);
  const rows = [story(S1), story(S2)];
  let reads = 0;
  const reader = (shrink = false, fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: rows.length }];
      reads++;
      if (fail) throw new Error("secret detail");
      return shrink ? rows.slice(1) : rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitStorySources(reader())).length, 2);
  assert.equal(reads, 1, "one read");
  await assert.rejects(readRecruitStorySources(reader(true)), (e) => e instanceof RecruitStoryInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitStorySources(reader(false, true)), (e) => e instanceof RecruitStoryInputError && e.message === "recruit.read.story");
});
