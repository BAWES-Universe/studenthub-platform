import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_INTERVIEW_COLUMNS, RECRUIT_INTERVIEW_REVISION, RecruitInterviewInputError, countRecruitEvaluations, interviewCandidateIds, interviewCounts, interviewParents, planInterviews,
  readRecruitInterviewSources, recruitInterviewSourceSql,
} from "../src/recruit-interviews.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented.
const N1 = "n1111111-int-one", N2 = "n2222222-int-two", N3 = "n3333333-int-three";
const RQ = "r1111111-req-one", RQ2 = "r2222222-req-two", AP = "a1111111-app-one", AP2 = "a2222222-app-two";
const AD = "a".repeat(64), AD2 = "b".repeat(64);
const PEOPLE = new Map([["41", "person-41"], ["42", "person-42"]]);
const PARENTS = interviewParents([{ legacyUuid: AP, digest: AD, requestUuid: RQ, principalId: "person-41" }, { legacyUuid: AP2, digest: AD2, requestUuid: RQ2, principalId: "person-42" }]);
const iv = (uuid: string, extra: Record<string, unknown> = {}) => ({
  request_interview_uuid: uuid, request_uuid: RQ, application_uuid: AP, candidate_id: 41, fulltimer_uuid: null, status: 1,
  interview_at: "2024-03-05 13:00:00", created_at: "2024-03-01 10:00:00", updated_at: "2024-03-02 11:00:00", ...extra,
});
const plan = (rows: Record<string, unknown>[]) => planInterviews(rows, PEOPLE, PARENTS);
const codes = (rows: Record<string, unknown>[]) => plan(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("an interview plans as read-only history on its accepted application, with legacy's own status, Kuwait times and a digest", () => {
  const p = plan([iv(N1)]);
  assert.equal(p.revision, RECRUIT_INTERVIEW_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.interviews[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `in:${N1}`, legacyUuid: N1, applicationUuid: AP, applicationDigest: AD, requestUuid: RQ, principalId: "person-41",
    status: "scheduled", legacyStatus: 1, createdAt: "2024-03-01T07:00:00.000Z", interviewAt: "2024-03-05T10:00:00.000Z", legacyUpdatedAt: null, digest: undefined,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(plan([iv(N1)]).interviews[0]!.digest, r.digest);
  assert.notEqual(plan([iv(N1, { status: 0 })]).interviews[0]!.digest, r.digest);
  // The application's digest is part of the interview's.
  const other = planInterviews([iv(N1)], PEOPLE, interviewParents([{ legacyUuid: AP, digest: AD2, requestUuid: RQ, principalId: "person-41" }])).interviews[0]!;
  assert.deepEqual([other.applicationDigest, other.digest === r.digest], [AD2, false]);
});

test("legacy's own statuses: 0 and 1 scheduled, 2 and 3 cancelled with legacy's last update; never completed; anything else is reported", () => {
  const one = (extra: Record<string, unknown>) => plan([iv(N1, extra)]).interviews[0]!;
  const updated = "2024-03-02T08:00:00.000Z";
  assert.deepEqual([0, 1, 2, 3].map((s) => { const r = one({ status: s }); return [r.status, r.legacyStatus, r.legacyUpdatedAt]; }),
    [["scheduled", 0, null], ["scheduled", 1, null], ["cancelled", 2, updated], ["cancelled", 3, updated]]);
  assert.equal(one({ status: "3" }).legacyStatus, 3);
  for (const s of [4, -1, null, "", "x", 1.5, true]) assert.deepEqual(codes([iv(N1, { status: s })]), [`in:${N1}:unmapped_status`], String(s));
});

test("a required time missing, or any time malformed, holds the row; nothing is invented", () => {
  for (const c of ["created_at", "interview_at"]) {
    assert.deepEqual(codes([iv(N1, { [c]: null })]), [`in:${N1}:bad_timestamp`], c);
    assert.deepEqual(codes([iv(N1, { [c]: "0000-00-00 00:00:00" })]), [`in:${N1}:bad_timestamp`], c);
  }
  assert.deepEqual(codes([iv(N1, { status: 3, updated_at: null })]), [`in:${N1}:bad_timestamp`]);
  assert.deepEqual(plan([iv(N1, { updated_at: null })]).issues, []);
  assert.deepEqual(codes([iv(N1, { updated_at: "garbage" })]), [`in:${N1}:bad_timestamp`]);
});

test("a person through the M-1 map, on the application this run accepted for the same request and person", () => {
  for (const c of [null, "", 0, "x", -4]) assert.deepEqual(codes([iv(N1, { candidate_id: c })]), [`in:${N1}:bad_subject`], String(c));
  assert.deepEqual(codes([iv(N1, { candidate_id: null, fulltimer_uuid: "f1111111-ft" })]), [`in:${N1}:fulltimer_subject`]);
  assert.deepEqual(codes([iv(N1, { candidate_id: 99 })]), [`in:${N1}:no_person`]);
  assert.deepEqual(codes([iv(N1, { application_uuid: "a-not-planned" })]), [`in:${N1}:no_application`]);
  assert.deepEqual(codes([iv(N1, { application_uuid: null })]), [`in:${N1}:no_application`]);
  assert.deepEqual(codes([iv(N1, { request_uuid: RQ2 })]), [`in:${N1}:application_mismatch`]);
  assert.deepEqual(codes([iv(N1, { request_uuid: null })]), [`in:${N1}:application_mismatch`]);
  assert.deepEqual(codes([iv(N1, { candidate_id: 42 })]), [`in:${N1}:application_mismatch`]);
  assert.deepEqual(interviewCandidateIds([iv(N1), iv(N2, { candidate_id: "42" }), iv(N3, { candidate_id: null })]), ["41", "42"]);
});

test("a shared uuid is held; several interviews on one application are each history", () => {
  assert.deepEqual(codes([iv(N1), iv(` ${N1} `, { status: 3 })]), [`in:${N1}:duplicate_ref`, `in:${N1}:duplicate_ref`]);
  const p = plan([iv(N1), iv(N2, { status: 3, interview_at: "2024-03-04 09:00:00" }), iv(N3, { request_uuid: RQ2, application_uuid: AP2, candidate_id: 42 })]);
  assert.deepEqual([p.interviews.length, p.issues], [3, []]);
  const q = plan([iv(N1), { ...iv(N2), request_interview_uuid: "bad uuid" }]);
  assert.deepEqual([q.interviews.length, q.unaccounted], [1, 1]);
});

test("counts carry codes and numbers only, and every legacy evaluation is held", () => {
  const p = plan([iv(N1), iv(N2, { candidate_id: 99 }), { ...iv(N3), request_interview_uuid: "" }]);
  assert.deepEqual(interviewCounts(p, 4), { planned: 1, issues: { no_person: 1 }, unaccounted: 1, evaluations: { held: 4, code: "evaluation_no_outcome" } });
  assert.doesNotMatch(JSON.stringify(interviewCounts(p)), /person-41|n1111111/);
});

test("the read takes fixed columns only, never a note or who scheduled it, and refuses a read whose row count differs", async () => {
  assert.equal(recruitInterviewSourceSql(), `SELECT JSON_OBJECT(${RECRUIT_INTERVIEW_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request_interview\``);
  for (const c of ["internal_note", "interview_note", "staff_id", "created_by"]) assert.ok(!(RECRUIT_INTERVIEW_COLUMNS as readonly string[]).includes(c), c);
  const reader = (counts: number[], rows: Record<string, unknown>[], fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) { if (fail && sql.includes("interview_evaluation")) throw new Error("secret"); return [{ n: counts.shift() }]; }
      if (fail) throw new Error("secret value in a driver error");
      return rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitInterviewSources(reader([1, 1], [iv(N1)]))).length, 1);
  await assert.rejects(readRecruitInterviewSources(reader([1, 2], [iv(N1)])), (e) => e instanceof RecruitInterviewInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitInterviewSources(reader([2, 2], [iv(N1)])), (e) => e instanceof RecruitInterviewInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitInterviewSources(reader([1, 1], [], true)), (e) => e instanceof RecruitInterviewInputError && e.message === "recruit.read.request_interview");
  assert.equal(await countRecruitEvaluations(reader([7], [])), 7);
  await assert.rejects(countRecruitEvaluations(reader([], [], true)), (e) => e instanceof RecruitInterviewInputError && e.code === "recruit.read.interview_evaluation");
});
