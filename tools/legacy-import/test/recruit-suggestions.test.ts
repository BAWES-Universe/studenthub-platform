import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_SUGGESTION_COLUMNS, RECRUIT_SUGGESTION_REVISION, RecruitSuggestionInputError, planSuggestions, readRecruitSuggestionSources, recruitSuggestionSourceSql,
  suggestionCandidateIds, suggestionCounts, suggestionParents,
} from "../src/recruit-suggestions.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented.
const S1 = "s1111111-sug-one", S2 = "s2222222-sug-two", S3 = "s3333333-sug-three";
const RQ = "r1111111-req-one", RQ2 = "r2222222-req-two", FT = "f1111111-ft-one";
const RD = "a".repeat(64), RD2 = "b".repeat(64), FD = "c".repeat(64);
const PEOPLE = new Map([["41", "person-41"], ["42", "person-42"], ["43", "person-41"]]);
const PARENTS = suggestionParents([{ legacyUuid: RQ, digest: RD }, { legacyUuid: RQ2, digest: RD2 }], [{ legacyUuid: FT, digest: FD }]);
const sg = (uuid: string, extra: Record<string, unknown> = {}) => ({
  suggestion_uuid: uuid, request_uuid: RQ, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-01 10:00:00", ...extra,
});
const plan = (rows: Record<string, unknown>[]) => planSuggestions(rows, PEOPLE, PARENTS);
const codes = (rows: Record<string, unknown>[]) => plan(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a suggestion plans as a read-only history card on the accepted request, with legacy's own status, a Kuwait time and a digest", () => {
  const p = plan([sg(S1)]);
  assert.equal(p.revision, RECRUIT_SUGGESTION_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.suggestions[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `sg:${S1}`, legacyUuid: S1, requestUuid: RQ, requestDigest: RD, subject: { kind: "person", principalId: "person-41" },
    stage: "suggested", legacyStatus: 1, suggestedAt: "2024-03-01T07:00:00.000Z", digest: undefined,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(plan([sg(S1)]).suggestions[0]!.digest, r.digest);
  assert.notEqual(plan([sg(S1, { suggestion_status: 3 })]).suggestions[0]!.digest, r.digest);
  // The parent's digest is part of the card's: a parent planned with other data changes the card.
  const other = planSuggestions([sg(S1)], PEOPLE, suggestionParents([{ legacyUuid: RQ, digest: RD2 }], [])).suggestions[0]!;
  assert.deepEqual([other.requestDigest, other.digest === r.digest], [RD2, false]);
  const ft = plan([sg(S2, { candidate_id: null, fulltimer_uuid: ` ${FT} `, suggestion_status: "2" })]).suggestions[0]!;
  assert.deepEqual([ft.subject, ft.stage, ft.legacyStatus], [{ kind: "fulltimer", fulltimerUuid: FT, fulltimerDigest: FD }, "withdrawn", 2]);
});

test("legacy history, not operational action: 1 suggested, 2 withdrawn, 3 offered; 0 is held; anything else is reported", () => {
  const stage = (s: unknown) => plan([sg(S1, { suggestion_status: s })]).suggestions[0];
  assert.deepEqual([1, 2, 3, "3"].map((s) => [stage(s)?.stage, stage(s)?.legacyStatus]), [["suggested", 1], ["withdrawn", 2], ["offered", 3], ["offered", 3]]);
  assert.deepEqual(codes([sg(S1, { suggestion_status: 0 })]), [`sg:${S1}:pending_not_sent`]);
  assert.deepEqual(codes([sg(S1, { suggestion_status: "0" })]), [`sg:${S1}:pending_not_sent`]);
  for (const s of [4, -1, null, "", "x", 1.5, true]) assert.deepEqual(codes([sg(S1, { suggestion_status: s })]), [`sg:${S1}:unmapped_status`], String(s));
  assert.deepEqual(codes([sg(S1, { suggestion_datetime: "0000-00-00 00:00:00" })]), [`sg:${S1}:bad_timestamp`]);
  assert.equal(plan([sg(S1, { suggestion_datetime: null })]).suggestions[0]!.suggestedAt, null);
});

test("exactly one valid subject, on parents this run accepted; a person through the M-1 map", () => {
  for (const extra of [{ fulltimer_uuid: FT }, { candidate_id: null }, { candidate_id: "", fulltimer_uuid: " " }, { candidate_id: 0 }, { candidate_id: "x" }, { candidate_id: null, fulltimer_uuid: "bad uuid" }]) {
    assert.deepEqual(codes([sg(S1, extra)]), [`sg:${S1}:bad_subject`], JSON.stringify(extra));
  }
  assert.deepEqual(codes([sg(S1, { request_uuid: "r-not-planned" })]), [`sg:${S1}:no_request`]);
  assert.deepEqual(codes([sg(S1, { request_uuid: null })]), [`sg:${S1}:no_request`]);
  assert.deepEqual(codes([sg(S1, { candidate_id: 99 })]), [`sg:${S1}:no_person`]);
  assert.deepEqual(codes([sg(S1, { candidate_id: null, fulltimer_uuid: "f-not-planned" })]), [`sg:${S1}:no_fulltimer`]);
  assert.deepEqual(suggestionCandidateIds([sg(S1), sg(S2, { candidate_id: "42" }), sg(S3, { candidate_id: null }), sg(S3, { candidate_id: "x" })]), ["41", "42"]);
});

test("a shared uuid and every member of a would-be shared card are held; no member wins", () => {
  assert.deepEqual(codes([sg(S1), sg(` ${S1} `, { request_uuid: RQ2 })]), [`sg:${S1}:duplicate_ref`, `sg:${S1}:duplicate_ref`]);
  // Same request and the same person, through two candidate ids that map to one person, in different statuses and times.
  assert.deepEqual(codes([sg(S1), sg(S2, { candidate_id: 43, suggestion_status: 2, suggestion_datetime: "2025-01-01 10:00:00" })]), [`sg:${S1}:duplicate_card`, `sg:${S2}:duplicate_card`]);
  // A held member (pending) still holds the group: the other is not imported alone.
  assert.deepEqual(codes([sg(S1), sg(S2, { suggestion_status: 0 })]), [`sg:${S1}:duplicate_card`, `sg:${S2}:duplicate_card`]);
  assert.deepEqual(codes([sg(S1, { candidate_id: null, fulltimer_uuid: FT }), sg(S2, { candidate_id: null, fulltimer_uuid: FT })]), [`sg:${S1}:duplicate_card`, `sg:${S2}:duplicate_card`]);
  // Different requests, or a person and a full-timer, are different cards.
  const p = plan([sg(S1), sg(S2, { request_uuid: RQ2 }), sg(S3, { candidate_id: null, fulltimer_uuid: FT })]);
  assert.deepEqual([p.suggestions.length, p.issues], [3, []]);
  // A row whose own ref is shared or unusable still holds the card it would share: the valid peer is not the winner.
  const S4 = "s4444444-sug-four";
  assert.deepEqual(codes([sg(S1), sg(S2, { candidate_id: 43 }), sg(S2, { request_uuid: RQ2 })]), [`sg:${S1}:duplicate_card`, `sg:${S2}:duplicate_ref`, `sg:${S2}:duplicate_ref`]);
  for (const bad of ["bad uuid", null, ""]) {
    const p = plan([sg(S1), { ...sg(S4, { candidate_id: 43, suggestion_status: 3 }), suggestion_uuid: bad }]);
    assert.deepEqual([p.suggestions.length, p.issues.map((i) => `${i.legacyRef}:${i.code}`), p.unaccounted], [0, [`sg:${S1}:duplicate_card`], 1], String(bad));
  }
  // A row that resolves to no card (no person here) holds no one.
  assert.deepEqual(plan([sg(S1), sg(S2, { candidate_id: 99 }), { ...sg(S3, { candidate_id: 99 }), suggestion_uuid: "bad uuid" }]).suggestions.map((r) => r.legacyRef), [`sg:${S1}`]);
  const unusable = plan([sg(S1), { ...sg(S2, { request_uuid: RQ2 }), suggestion_uuid: "bad uuid" }, { ...sg(S3, { request_uuid: RQ2 }), suggestion_uuid: null }]);
  assert.deepEqual([unusable.unaccounted, unusable.legacyRefs, unusable.suggestions.length], [2, [`sg:${S1}`], 1]);
});

test("counts carry codes and numbers only", () => {
  const p = plan([sg(S1), sg(S2, { candidate_id: 99 }), { ...sg(S3, { request_uuid: RQ2 }), suggestion_uuid: "" }]);
  assert.deepEqual(suggestionCounts(p), { planned: 1, issues: { no_person: 1 }, unaccounted: 1 });
  assert.doesNotMatch(JSON.stringify(suggestionCounts(p)), /person-41|s1111111/);
});

test("the read takes fixed columns only and refuses a read whose row count differs from the table's before or after it", async () => {
  assert.equal(recruitSuggestionSourceSql(), `SELECT JSON_OBJECT(${RECRUIT_SUGGESTION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`suggestion\``);
  const reader = (counts: number[], rows: Record<string, unknown>[], fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: counts.shift() }];
      if (fail) throw new Error("secret value in a driver error");
      return rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitSuggestionSources(reader([1, 1], [sg(S1)]))).length, 1);
  await assert.rejects(readRecruitSuggestionSources(reader([1, 2], [sg(S1)])), (e) => e instanceof RecruitSuggestionInputError && e.message === "recruit.inputIncomplete");
  await assert.rejects(readRecruitSuggestionSources(reader([2, 2], [sg(S1)])), (e) => e instanceof RecruitSuggestionInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitSuggestionSources(reader([1, 1], [], true)), (e) => e instanceof RecruitSuggestionInputError && e.message === "recruit.read.suggestion");
});
