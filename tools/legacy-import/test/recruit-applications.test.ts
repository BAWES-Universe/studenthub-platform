import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_APPLICATION_COLUMNS, RECRUIT_APPLICATION_REVISION, RecruitApplicationInputError, applicationCandidateIds, applicationCounts, applicationParents, planApplications,
  readRecruitApplicationSources, recruitApplicationSourceSql,
} from "../src/recruit-applications.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented.
const A1 = "a1111111-app-one", A2 = "a2222222-app-two", A3 = "a3333333-app-three";
const RQ = "r1111111-req-one", RQ2 = "r2222222-req-two";
const RD = "a".repeat(64), RD2 = "b".repeat(64);
const PEOPLE = new Map([["41", "person-41"], ["42", "person-42"], ["43", "person-41"]]);
const PARENTS = applicationParents([{ legacyUuid: RQ, digest: RD }, { legacyUuid: RQ2, digest: RD2 }]);
const ap = (uuid: string, extra: Record<string, unknown> = {}) => ({
  application_uuid: uuid, request_uuid: RQ, candidate_id: 41, fulltimer_uuid: null, status: 0,
  created_at: "2024-03-01 10:00:00", updated_at: "2024-03-02 11:00:00", ...extra,
});
const plan = (rows: Record<string, unknown>[]) => planApplications(rows, PEOPLE, PARENTS);
const codes = (rows: Record<string, unknown>[]) => plan(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("an application plans as read-only history on the accepted request, with legacy's own status, Kuwait times and a digest", () => {
  const p = plan([ap(A1)]);
  assert.equal(p.revision, RECRUIT_APPLICATION_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.applications[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `ap:${A1}`, legacyUuid: A1, requestUuid: RQ, requestDigest: RD, principalId: "person-41",
    status: "applied", legacyStatus: 0, createdAt: "2024-03-01T07:00:00.000Z", decidedAt: null, digest: undefined,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(plan([ap(A1)]).applications[0]!.digest, r.digest);
  assert.notEqual(plan([ap(A1, { status: 3 })]).applications[0]!.digest, r.digest);
  // The request's digest is part of the application's: a request planned with other data changes it.
  const other = planApplications([ap(A1)], PEOPLE, applicationParents([{ legacyUuid: RQ, digest: RD2 }])).applications[0]!;
  assert.deepEqual([other.requestDigest, other.digest === r.digest], [RD2, false]);
});

test("legacy's own statuses: 0 applied, 1 and 2 accepted (kept apart), 3 rejected; a decision keeps legacy's update time; anything else is reported", () => {
  const one = (extra: Record<string, unknown>) => plan([ap(A1, extra)]).applications[0]!;
  const decided = "2024-03-02T08:00:00.000Z";
  assert.deepEqual([one({}).status, one({}).legacyStatus, one({}).decidedAt], ["applied", 0, null]);
  assert.deepEqual([one({ status: 1 }).status, one({ status: 1 }).legacyStatus, one({ status: 1 }).decidedAt], ["accepted", 1, decided]);
  assert.deepEqual([one({ status: "2" }).status, one({ status: "2" }).legacyStatus, one({ status: "2" }).decidedAt], ["accepted", 2, decided]);
  assert.deepEqual([one({ status: 3 }).status, one({ status: 3 }).legacyStatus, one({ status: 3 }).decidedAt], ["rejected", 3, decided]);
  assert.notEqual(one({ status: 1 }).digest, one({ status: 2 }).digest);
  for (const s of [4, -1, null, "", "x", 1.5, true]) assert.deepEqual(codes([ap(A1, { status: s })]), [`ap:${A1}:unmapped_status`], String(s));
});

test("a required time missing, or any time malformed, holds the row; nothing is invented", () => {
  assert.deepEqual(codes([ap(A1, { created_at: null })]), [`ap:${A1}:bad_timestamp`]);
  assert.deepEqual(codes([ap(A1, { created_at: "0000-00-00 00:00:00" })]), [`ap:${A1}:bad_timestamp`]);
  // A decision with no decision time is held; an open application needs none.
  assert.deepEqual(codes([ap(A1, { status: 2, updated_at: null })]), [`ap:${A1}:bad_timestamp`]);
  assert.deepEqual(codes([ap(A1, { status: 3, updated_at: "" })]), [`ap:${A1}:bad_timestamp`]);
  assert.deepEqual(plan([ap(A1, { updated_at: null })]).issues, []);
  assert.deepEqual(codes([ap(A1, { updated_at: "garbage" })]), [`ap:${A1}:bad_timestamp`]);
});

test("a person through the M-1 map, on a request this run accepted; a full-timer has no verified person and is held under its own code", () => {
  for (const c of [null, "", 0, "x", -4]) assert.deepEqual(codes([ap(A1, { candidate_id: c })]), [`ap:${A1}:bad_subject`], String(c));
  assert.deepEqual(codes([ap(A1, { candidate_id: null, fulltimer_uuid: "f1111111-ft" })]), [`ap:${A1}:fulltimer_subject`]);
  assert.deepEqual(codes([ap(A1, { candidate_id: "x", fulltimer_uuid: "f1111111-ft" })]), [`ap:${A1}:bad_subject`]);
  assert.deepEqual(codes([ap(A1, { request_uuid: "r-not-planned" })]), [`ap:${A1}:no_request`]);
  assert.deepEqual(codes([ap(A1, { request_uuid: null })]), [`ap:${A1}:no_request`]);
  assert.deepEqual(codes([ap(A1, { candidate_id: 99 })]), [`ap:${A1}:no_person`]);
  assert.deepEqual(applicationCandidateIds([ap(A1), ap(A2, { candidate_id: "42" }), ap(A3, { candidate_id: null }), ap(A3, { candidate_id: "x" })]), ["41", "42"]);
});

test("a shared uuid and every member of a would-be shared application are held; no member wins", () => {
  assert.deepEqual(codes([ap(A1), ap(` ${A1} `, { request_uuid: RQ2 })]), [`ap:${A1}:duplicate_ref`, `ap:${A1}:duplicate_ref`]);
  assert.deepEqual(codes([ap(A1), ap(A2, { candidate_id: 43, status: 2, created_at: "2025-01-01 10:00:00" })]), [`ap:${A1}:duplicate_application`, `ap:${A2}:duplicate_application`]);
  assert.deepEqual(codes([ap(A1), ap(A2, { status: 9 })]), [`ap:${A1}:duplicate_application`, `ap:${A2}:duplicate_application`]);
  const p = plan([ap(A1), ap(A2, { request_uuid: RQ2 }), ap(A3, { candidate_id: 42 })]);
  assert.deepEqual([p.applications.length, p.issues], [3, []]);
  const A4 = "a4444444-app-four";
  for (const bad of ["bad uuid", null, ""]) {
    const q = plan([ap(A1), { ...ap(A4, { candidate_id: 43 }), application_uuid: bad }]);
    assert.deepEqual([q.applications.length, q.issues.map((i) => `${i.legacyRef}:${i.code}`), q.unaccounted], [0, [`ap:${A1}:duplicate_application`], 1], String(bad));
  }
  assert.deepEqual(plan([ap(A1), ap(A2, { candidate_id: 99 }), { ...ap(A3, { candidate_id: 99 }), application_uuid: "bad uuid" }]).applications.map((r) => r.legacyRef), [`ap:${A1}`]);
});

test("counts carry codes and numbers only", () => {
  const p = plan([ap(A1), ap(A2, { candidate_id: 99 }), { ...ap(A3, { request_uuid: RQ2 }), application_uuid: "" }]);
  assert.deepEqual(applicationCounts(p), { planned: 1, issues: { no_person: 1 }, unaccounted: 1 });
  assert.doesNotMatch(JSON.stringify(applicationCounts(p)), /person-41|a1111111/);
});

test("the read takes fixed columns only and refuses a read whose row count differs from the table's before or after it", async () => {
  assert.equal(recruitApplicationSourceSql(), `SELECT JSON_OBJECT(${RECRUIT_APPLICATION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request_application\``);
  const reader = (counts: number[], rows: Record<string, unknown>[], fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: counts.shift() }];
      if (fail) throw new Error("secret value in a driver error");
      return rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitApplicationSources(reader([1, 1], [ap(A1)]))).length, 1);
  await assert.rejects(readRecruitApplicationSources(reader([1, 2], [ap(A1)])), (e) => e instanceof RecruitApplicationInputError && e.message === "recruit.inputIncomplete");
  await assert.rejects(readRecruitApplicationSources(reader([2, 2], [ap(A1)])), (e) => e instanceof RecruitApplicationInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitApplicationSources(reader([1, 1], [], true)), (e) => e instanceof RecruitApplicationInputError && e.message === "recruit.read.request_application");
});
