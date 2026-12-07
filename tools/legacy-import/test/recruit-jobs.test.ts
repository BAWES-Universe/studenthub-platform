import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_JOB_COLUMNS, RECRUIT_JOB_INTEREST_COLUMNS, RECRUIT_JOB_REVISION, RecruitJobInputError, jobAreaIds, jobAreaKey, jobCounts, jobInterestCandidateIds, jobInterestParents,
  planJobInterests, planJobs, readRecruitJobSources, recruitJobSourceSql,
} from "../src/recruit-jobs.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every id and text below is invented.
const J1 = "j1111111-job-one", J2 = "j2222222-job-two", RQ = "r1111111-req-one", RD = "a".repeat(64);
const REQUESTS = new Map([[RQ, RD]]);
const AREAS = new Map([[jobAreaKey("77"), "area-item-77"]]);
const job = (uuid: string, extra: Record<string, unknown> = {}) => ({
  job_uuid: uuid, request_uuid: RQ, area_uuid: "77", position: " Import Test Barista ", position_ar: null, hours_per_day: 6, days_per_week: 5,
  compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00",
  available_to: "2024-04-01 00:00:00", status: 1, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null, ...extra,
});
const plan = (rows: Record<string, unknown>[], skills: Record<string, unknown>[] = []) => planJobs({ job: rows, jobSkills: skills }, REQUESTS, AREAS);
const codes = (rows: Record<string, unknown>[], skills: Record<string, unknown>[] = []) => plan(rows, skills).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a live job plans as read-only history on its accepted request: never active, no free text, legacy's own status and Kuwait dates", () => {
  const p = plan([job(J1)], [{ job_uuid: J1, skill: "Latte art" }, { job_uuid: J1, skill: " Cash " }, { job_uuid: J1, skill: "Cash" }]);
  assert.equal(p.revision, RECRUIT_JOB_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.jobs[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `jb:${J1}`, legacyUuid: J1, requestUuid: RQ, requestDigest: RD, areaId: "area-item-77", position: "Import Test Barista", positionAr: null,
    hoursPerDay: 6, daysPerWeek: 5, compensationType: "Hourly", compensationAmount: "1.750", minAge: 18, maxAge: 30, gender: "any",
    availableFrom: "2024-03-01", availableTo: "2024-04-01", status: "closed", legacyStatus: 1, skills: ["Cash", "Latte art"],
    createdAt: "2024-02-20T07:00:00.000Z", legacyUpdatedAt: "2024-02-21T08:00:00.000Z", digest: undefined,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  // Draft stays draft; active and closed are stored closed, legacy's value kept.
  assert.deepEqual([10, 0, 1, 2].map((s) => { const x = plan([job(J1, { status: s })]).jobs[0]!; return [x.status, x.legacyStatus]; }),
    [["draft", 10], ["draft", 0], ["closed", 1], ["closed", 2]]);
  assert.notEqual(plan([job(J1, { status: 2 })]).jobs[0]!.digest, r.digest);
  // Free text is not read at all.
  for (const c of ["description", "description_ar", "compensation_description", "compensation_description_ar", "created_by", "updated_by", "deleted_by"]) {
    assert.equal((RECRUIT_JOB_COLUMNS as readonly string[]).includes(c), false, c);
  }
  assert.equal((RECRUIT_JOB_INTEREST_COLUMNS as readonly string[]).includes("notes"), false);
  assert.equal(JSON.stringify(plan([job(J1, { description: "secret <text>" })]).jobs).includes("secret"), false);
});

test("a deleted, unbound or out-of-range job is held under its own code; nothing is guessed", () => {
  assert.deepEqual(codes([job(J1, { deleted_at: "2024-03-02 10:00:00" })]), [`jb:${J1}:deleted`]);
  assert.deepEqual(codes([job(J1, { deleted_at: "garbage" })]), [`jb:${J1}:bad_timestamp`]);
  assert.deepEqual(codes([job(J1, { request_uuid: "r9999999-other" })]), [`jb:${J1}:no_request`]);
  assert.deepEqual(codes([job(J1, { area_uuid: "78" })]), [`jb:${J1}:no_area`]);
  assert.equal(plan([job(J1, { area_uuid: 0 })]).jobs[0]!.areaId, null);
  for (const p of [null, "", "x".repeat(256), "a\u0007b"]) assert.deepEqual(codes([job(J1, { position: p })]), [`jb:${J1}:bad_position`], String(p));
  for (const extra of [{ hours_per_day: 25 }, { days_per_week: 0 }, { min_age: 13 }, { min_age: 40, max_age: 30 }, { max_age: "x" }]) {
    assert.deepEqual(codes([job(J1, extra)]), [`jb:${J1}:bad_number`], JSON.stringify(extra));
  }
  for (const a of ["1,5", "-1", "1.2345", "abc"]) assert.deepEqual(codes([job(J1, { compensation_amount: a })]), [`jb:${J1}:bad_amount`], a);
  assert.equal(plan([job(J1, { compensation_amount: 12 })]).jobs[0]!.compensationAmount, "12");
  for (const s of [3, 5, null, "x"]) assert.deepEqual(codes([job(J1, { status: s })]), [`jb:${J1}:unmapped_status`], String(s));
  for (const g of [0, 5, null]) assert.deepEqual(codes([job(J1, { gender: g })]), [`jb:${J1}:unmapped_gender`], String(g));
  assert.deepEqual(codes([job(J1, { compensation_type: "DAILY" })]), [`jb:${J1}:unmapped_compensation_type`]);
  assert.equal(plan([job(J1, { compensation_type: null })]).jobs[0]!.compensationType, null);
  assert.deepEqual(codes([job(J1, { created_at: null })]), [`jb:${J1}:bad_timestamp`]);
  assert.deepEqual(codes([job(J1, { available_from: "2024-05-01 00:00:00" })]), [`jb:${J1}:bad_timestamp`]);
  assert.equal(plan([job(J1, { updated_at: null })]).jobs[0]!.legacyUpdatedAt, null);
  assert.deepEqual(codes([job(J1)], [{ job_uuid: J1, skill: "" }]), [`jb:${J1}:bad_skill`]);
  assert.deepEqual(codes([job(J1)], Array.from({ length: 31 }, (_, i) => ({ job_uuid: J1, skill: `s${i}` }))), [`jb:${J1}:too_many_skills`]);
  // A repeated uuid holds both; an unusable uuid and an orphan skill are counted only.
  const p = plan([job(J1), job(J1), job(""), job(J2)], [{ job_uuid: "nope", skill: "x" }, { job_uuid: null, skill: "y" }]);
  assert.deepEqual([p.issues.map((i) => i.code), p.unaccounted, p.orphanSkills, p.jobs.map((j) => j.legacyUuid)], [["duplicate_ref", "duplicate_ref"], 1, 2, [J2]]);
  assert.deepEqual(jobAreaIds([job(J1), job(J2, { area_uuid: 0 }), job(J2, { area_uuid: " 9 " })]), ["77", "9"]);
});

const interest = (uuid: string, extra: Record<string, unknown> = {}) => ({
  job_interest_uuid: uuid, job_uuid: J1, candidate_id: 41, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", ...extra,
});
const PEOPLE = new Map([["41", "person-41"], ["42", "person-42"]]);

test("an interest binds to the exact job this plan accepted and the person through the M-1 map; legacy's update stays a legacy update", () => {
  const jobs = plan([job(J1)]).jobs;
  const parents = jobInterestParents(jobs);
  const p = planJobInterests([interest("i1"), interest("i2", { candidate_id: 42, status: "SHORTLISTED" }), interest("i3", { candidate_id: "42", job_uuid: J2 })], PEOPLE, parents);
  assert.deepEqual(p.issues, [{ legacyRef: "ji:i3", code: "no_job" }]);
  assert.deepEqual(p.interests.map((x) => ({ ...x, digest: undefined })), [
    { legacyRef: "ji:i1", legacyUuid: "i1", jobUuid: J1, jobDigest: jobs[0]!.digest, principalId: "person-41", status: "interested", legacyStatus: "INTERESTED", createdAt: "2024-03-02T07:00:00.000Z", legacyUpdatedAt: null, digest: undefined },
    { legacyRef: "ji:i2", legacyUuid: "i2", jobUuid: J1, jobDigest: jobs[0]!.digest, principalId: "person-42", status: "shortlisted", legacyStatus: "SHORTLISTED", createdAt: "2024-03-02T07:00:00.000Z", legacyUpdatedAt: "2024-03-03T08:00:00.000Z", digest: undefined },
  ]);
  // The job's digest is part of the interest's.
  const other = planJobInterests([interest("i1")], PEOPLE, new Map([[J1, "b".repeat(64)]])).interests[0]!;
  assert.notEqual(other.digest, p.interests[0]!.digest);
  assert.deepEqual(jobInterestCandidateIds([interest("a"), interest("b", { candidate_id: "42" }), interest("c", { candidate_id: null })]), ["41", "42"]);
});

test("interest holds: subject, person, duplicates, status and times", () => {
  const parents = jobInterestParents(plan([job(J1)]).jobs);
  const c = (rows: Record<string, unknown>[]) => planJobInterests(rows, PEOPLE, parents).issues.map((i) => `${i.legacyRef}:${i.code}`);
  for (const v of [null, "", 0, "x"]) assert.deepEqual(c([interest("i1", { candidate_id: v })]), ["ji:i1:bad_subject"], String(v));
  assert.deepEqual(c([interest("i1", { candidate_id: 43 })]), ["ji:i1:no_person"]);
  for (const s of ["interested", "HIRED", null]) assert.deepEqual(c([interest("i1", { status: s })]), ["ji:i1:unmapped_status"], String(s));
  assert.deepEqual(c([interest("i1", { status: "REJECTED", updated_at: null })]), ["ji:i1:bad_timestamp"]);
  assert.deepEqual(c([interest("i1", { created_at: "0000-00-00 00:00:00" })]), ["ji:i1:bad_timestamp"]);
  // Every member of a (job, person) group is held, including one whose own ref is unusable.
  const p = planJobInterests([interest("i1"), interest("i2"), interest("")], PEOPLE, parents);
  assert.deepEqual([p.issues.map((i) => `${i.legacyRef}:${i.code}`), p.unaccounted, p.interests.length], [["ji:i1:duplicate_interest", "ji:i2:duplicate_interest"], 1, 0]);
  assert.deepEqual(c([interest("i1"), interest("i1", { candidate_id: 42 })]), ["ji:i1:duplicate_ref", "ji:i1:duplicate_ref"]);
  assert.deepEqual(jobCounts(plan([job(J1), job(J2, { deleted_at: "2024-03-02 10:00:00" })]), p), {
    jobs: { planned: 1, issues: { deleted: 1 }, unaccounted: 0, orphanSkills: 0 }, interests: { planned: 0, issues: { duplicate_interest: 2 }, unaccounted: 1 },
  });
});

test("the read: fixed columns, three tables, refused unless each count holds; errors carry a code only", async () => {
  assert.equal(recruitJobSourceSql("job_skills"), "SELECT JSON_OBJECT('job_uuid', `job_uuid`, 'skill', `skill`) FROM `job_skills`");
  const tables: Record<string, Record<string, unknown>[]> = { job: [job(J1)], job_skills: [], job_interest: [interest("i1"), interest("i2")] };
  const reader = (shrink?: string, fail?: string): LegacyReader => ({
    rows: async (sql: string) => {
      const table = /FROM `([a-z_]+)`/.exec(sql)![1]!;
      if (sql.includes("COUNT(*)")) return [{ n: tables[table]!.length }];
      if (table === fail) throw new Error("secret detail");
      return table === shrink ? tables[table]!.slice(1) : tables[table]!;
    },
  } as unknown as LegacyReader);
  const read = await readRecruitJobSources(reader());
  assert.deepEqual([read.job.length, read.jobSkills.length, read.jobInterest.length], [1, 0, 2]);
  await assert.rejects(readRecruitJobSources(reader("job_interest")), (e) => e instanceof RecruitJobInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitJobSources(reader(undefined, "job_skills")), (e) => e instanceof RecruitJobInputError && e.message === "recruit.read.job_skills");
});
