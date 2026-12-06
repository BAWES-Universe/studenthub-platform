import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_INVITATION_COLUMNS, RECRUIT_INVITATION_REVISION, RecruitInvitationInputError, invitationCandidateIds, invitationCounts, invitationParents, planInvitations,
  readRecruitInvitationSources, recruitInvitationSourceSql,
} from "../src/recruit-invitations.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id below is invented.
const I1 = "i1111111-inv-one", I2 = "i2222222-inv-two", I3 = "i3333333-inv-three";
const RQ = "r1111111-req-one", RQ2 = "r2222222-req-two";
const RD = "a".repeat(64), RD2 = "b".repeat(64);
const PEOPLE = new Map([["41", "person-41"], ["42", "person-42"], ["43", "person-41"]]);
const PARENTS = invitationParents([{ legacyUuid: RQ, digest: RD }, { legacyUuid: RQ2, digest: RD2 }]);
const iv = (uuid: string, extra: Record<string, unknown> = {}) => ({
  invitation_uuid: uuid, request_uuid: RQ, candidate_id: 41, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
  invitation_created_at: "2024-03-01 10:00:00", invitation_updated_at: "2024-03-02 11:00:00", ...extra,
});
const plan = (rows: Record<string, unknown>[]) => planInvitations(rows, PEOPLE, PARENTS);
const codes = (rows: Record<string, unknown>[]) => plan(rows).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("an invitation plans as read-only history on the accepted request, with legacy's own status, Kuwait times and a digest", () => {
  const p = plan([iv(I1)]);
  assert.equal(p.revision, RECRUIT_INVITATION_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.invitations[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `iv:${I1}`, legacyUuid: I1, requestUuid: RQ, requestDigest: RD, principalId: "person-41",
    status: "sent", legacyStatus: 1, createdAt: "2024-03-01T07:00:00.000Z", seenAt: null, answeredAt: null, digest: undefined,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(plan([iv(I1)]).invitations[0]!.digest, r.digest);
  assert.notEqual(plan([iv(I1, { invitation_status: 3 })]).invitations[0]!.digest, r.digest);
  // The request's digest is part of the invitation's: a request planned with other data changes it.
  const other = planInvitations([iv(I1)], PEOPLE, invitationParents([{ legacyUuid: RQ, digest: RD2 }])).invitations[0]!;
  assert.deepEqual([other.requestDigest, other.digest === r.digest], [RD2, false]);
});

test("legacy's own statuses: 1 sent or seen, 2 declined, 3 accepted; an answer keeps legacy's update time; anything else is reported", () => {
  const one = (extra: Record<string, unknown>) => plan([iv(I1, extra)]).invitations[0];
  assert.deepEqual([one({})?.status, one({})?.answeredAt], ["sent", null]);
  // Seen once legacy recorded where it was seen; the app's seen time is kept where legacy has one.
  const seen = one({ invitation_seen_in: 1, invitation_app_seen_at: "2024-03-01 12:00:00" })!;
  assert.deepEqual([seen.status, seen.legacyStatus, seen.seenAt, seen.answeredAt], ["seen", 1, "2024-03-01T09:00:00.000Z", null]);
  assert.deepEqual([one({ invitation_seen_in: "2" })?.status, one({ invitation_seen_in: "2" })?.seenAt], ["seen", null]);
  const declined = one({ invitation_status: 2 })!, accepted = one({ invitation_status: "3" })!;
  assert.deepEqual([declined.status, declined.legacyStatus, declined.answeredAt], ["declined", 2, "2024-03-02T08:00:00.000Z"]);
  assert.deepEqual([accepted.status, accepted.legacyStatus, accepted.answeredAt], ["accepted", 3, "2024-03-02T08:00:00.000Z"]);
  for (const s of [0, 4, -1, null, "", "x", 1.5, true]) assert.deepEqual(codes([iv(I1, { invitation_status: s })]), [`iv:${I1}:unmapped_status`], String(s));
  for (const s of ["x", 1.5, true]) assert.deepEqual(codes([iv(I1, { invitation_seen_in: s })]), [`iv:${I1}:unmapped_status`], String(s));
});

test("a required time missing, or any time malformed, holds the row; nothing is invented", () => {
  assert.deepEqual(codes([iv(I1, { invitation_created_at: null })]), [`iv:${I1}:bad_timestamp`]);
  assert.deepEqual(codes([iv(I1, { invitation_created_at: "0000-00-00 00:00:00" })]), [`iv:${I1}:bad_timestamp`]);
  assert.deepEqual(codes([iv(I1, { invitation_app_seen_at: "not a time" })]), [`iv:${I1}:bad_timestamp`]);
  // An answer with no answer time is held; an open invitation needs none.
  assert.deepEqual(codes([iv(I1, { invitation_status: 3, invitation_updated_at: null })]), [`iv:${I1}:bad_timestamp`]);
  assert.deepEqual(codes([iv(I1, { invitation_status: 2, invitation_updated_at: "" })]), [`iv:${I1}:bad_timestamp`]);
  assert.deepEqual(plan([iv(I1, { invitation_updated_at: null })]).issues, []);
  assert.deepEqual(codes([iv(I1, { invitation_updated_at: "garbage" })]), [`iv:${I1}:bad_timestamp`]);
});

test("a person through the M-1 map, on a request this run accepted", () => {
  for (const c of [null, "", 0, "x", -4]) assert.deepEqual(codes([iv(I1, { candidate_id: c })]), [`iv:${I1}:bad_subject`], String(c));
  assert.deepEqual(codes([iv(I1, { request_uuid: "r-not-planned" })]), [`iv:${I1}:no_request`]);
  assert.deepEqual(codes([iv(I1, { request_uuid: null })]), [`iv:${I1}:no_request`]);
  assert.deepEqual(codes([iv(I1, { candidate_id: 99 })]), [`iv:${I1}:no_person`]);
  assert.deepEqual(invitationCandidateIds([iv(I1), iv(I2, { candidate_id: "42" }), iv(I3, { candidate_id: null }), iv(I3, { candidate_id: "x" })]), ["41", "42"]);
});

test("a shared uuid and every member of a would-be shared invitation are held; no member wins", () => {
  assert.deepEqual(codes([iv(I1), iv(` ${I1} `, { request_uuid: RQ2 })]), [`iv:${I1}:duplicate_ref`, `iv:${I1}:duplicate_ref`]);
  // Same request and the same person, through two candidate ids that map to one person, in different statuses and times.
  assert.deepEqual(codes([iv(I1), iv(I2, { candidate_id: 43, invitation_status: 3, invitation_created_at: "2025-01-01 10:00:00" })]), [`iv:${I1}:duplicate_invitation`, `iv:${I2}:duplicate_invitation`]);
  // A member held for its own status still holds the group.
  assert.deepEqual(codes([iv(I1), iv(I2, { invitation_status: 9 })]), [`iv:${I1}:duplicate_invitation`, `iv:${I2}:duplicate_invitation`]);
  // Different requests or people are different invitations.
  const p = plan([iv(I1), iv(I2, { request_uuid: RQ2 }), iv(I3, { candidate_id: 42 })]);
  assert.deepEqual([p.invitations.length, p.issues], [3, []]);
  // A row whose own ref is shared or unusable still holds the invitation it would share.
  const I4 = "i4444444-inv-four";
  assert.deepEqual(codes([iv(I1), iv(I2, { candidate_id: 43 }), iv(I2, { request_uuid: RQ2 })]), [`iv:${I1}:duplicate_invitation`, `iv:${I2}:duplicate_ref`, `iv:${I2}:duplicate_ref`]);
  for (const bad of ["bad uuid", null, ""]) {
    const q = plan([iv(I1), { ...iv(I4, { candidate_id: 43 }), invitation_uuid: bad }]);
    assert.deepEqual([q.invitations.length, q.issues.map((i) => `${i.legacyRef}:${i.code}`), q.unaccounted], [0, [`iv:${I1}:duplicate_invitation`], 1], String(bad));
  }
  // A row that resolves to no invitation (no person here) holds no one.
  assert.deepEqual(plan([iv(I1), iv(I2, { candidate_id: 99 }), { ...iv(I3, { candidate_id: 99 }), invitation_uuid: "bad uuid" }]).invitations.map((r) => r.legacyRef), [`iv:${I1}`]);
});

test("counts carry codes and numbers only", () => {
  const p = plan([iv(I1), iv(I2, { candidate_id: 99 }), { ...iv(I3, { request_uuid: RQ2 }), invitation_uuid: "" }]);
  assert.deepEqual(invitationCounts(p), { planned: 1, issues: { no_person: 1 }, unaccounted: 1 });
  assert.doesNotMatch(JSON.stringify(invitationCounts(p)), /person-41|i1111111/);
});

test("the read takes fixed columns only and refuses a read whose row count differs from the table's before or after it", async () => {
  assert.equal(recruitInvitationSourceSql(), `SELECT JSON_OBJECT(${RECRUIT_INVITATION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`invitation\``);
  for (const c of ["invitation_created_by_staff", "invitation_email_seen_at", "story_uuid", "job_interest_uuid"]) assert.ok(!(RECRUIT_INVITATION_COLUMNS as readonly string[]).includes(c), c);
  const reader = (counts: number[], rows: Record<string, unknown>[], fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: counts.shift() }];
      if (fail) throw new Error("secret value in a driver error");
      return rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitInvitationSources(reader([1, 1], [iv(I1)]))).length, 1);
  await assert.rejects(readRecruitInvitationSources(reader([1, 2], [iv(I1)])), (e) => e instanceof RecruitInvitationInputError && e.message === "recruit.inputIncomplete");
  await assert.rejects(readRecruitInvitationSources(reader([2, 2], [iv(I1)])), (e) => e instanceof RecruitInvitationInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitInvitationSources(reader([1, 1], [], true)), (e) => e instanceof RecruitInvitationInputError && e.message === "recruit.read.invitation");
});
