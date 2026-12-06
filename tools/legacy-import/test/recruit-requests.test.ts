import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_REQUEST_COLUMNS, RECRUIT_REQUEST_REVISION, REQUEST_NONBLOCKING, RecruitRequestInputError, planRequests, readRecruitRequestSources, recruitRequestSourceSql,
  requestCompanyIds, requestCounts, requestStaffIds,
} from "../src/recruit-requests.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: every title and text below is invented.
const U1 = "r1111111-req-one", U2 = "r2222222-req-two";
const ORG = "org_test_1";
const COMPANIES = new Map([["7", ORG]]);
const rq = (uuid: string, extra: Record<string, unknown> = {}) => ({
  request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: " Cashier ", request_job_description: "<p>Front desk</p>\nweekends",
  request_compensation: "3 KWD per hour", request_number_of_employees: "4", request_location: "Salmiya", request_status: "started", request_priority: 2, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: "2024-03-02 10:00:00", ...extra,
});
const codes = (rows: Record<string, unknown>[]) => planRequests(rows, COMPANIES).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("a legacy request plans company-level, through the recruit form rules, with Kuwait times and a digest", () => {
  const plan = planRequests([rq(U1)], COMPANIES);
  assert.equal(plan.revision, RECRUIT_REQUEST_REVISION);
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.requests.length, 1);
  const r = plan.requests[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `rq:${U1}`, legacyUuid: U1, digest: undefined,
    fields: { orgId: ORG, positionTitle: "Cashier", description: "<p>Front desk</p>\nweekends", compensationText: "3 KWD per hour", positionType: "part_time",
      headcount: 4, periodStart: null, periodEnd: null, payModel: null, gender: "any", location: "Salmiya", priority: 2, status: "filling", closeReason: null },
    createdAt: "2024-03-01T07:00:00.000Z", updatedAt: "2024-03-02T07:00:00.000Z", recruiter: null,
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(planRequests([rq(U1)], COMPANIES).requests[0]!.digest, r.digest);
  assert.notEqual(planRequests([rq(U1, { request_priority: 3 })], COMPANIES).requests[0]!.digest, r.digest);
});

test("legacy statuses, position types and genders map by legacy's own constants; anything else is reported", () => {
  const status = (s: unknown) => planRequests([rq(U1, { request_status: s })], COMPANIES).requests[0]?.fields;
  assert.deepEqual([status("pending")!.status, status("re_work")!.status, status("delivered")!.status], ["open", "filling", "filled"]);
  assert.deepEqual([status("finished_by_recruitment")!.closeReason, status("cancelled")!.closeReason], ["fulfilled", "cancelled"]);
  assert.deepEqual(codes([rq(U1, { request_status: "archived" })]), [`rq:${U1}:unmapped_status`]);
  assert.deepEqual(codes([rq(U1, { request_status: null })]), [`rq:${U1}:unmapped_status`]);
  const type = (t: unknown) => planRequests([rq(U1, { request_position_type: t })], COMPANIES).requests[0]?.fields.positionType;
  assert.deepEqual([type(1), type("2")], ["full_time", "part_time"]);
  for (const t of [0, 3, null, "", "x"]) assert.deepEqual(codes([rq(U1, { request_position_type: t })]), [`rq:${U1}:unmapped_position_type`]);
  const gender = (g: unknown) => planRequests([rq(U1, { gender: g })], COMPANIES).requests[0]?.fields.gender;
  assert.deepEqual([gender(0), gender(null), gender(1), gender("2"), gender(3)], ["any", "any", "male", "female", "other"]);
  for (const g of [4, -1, "any"]) assert.deepEqual(codes([rq(U1, { gender: g })]), [`rq:${U1}:unmapped_gender`]);
});

test("a company the M-4 map does not hold, a shared uuid and a bad time are reported, never guessed", () => {
  assert.deepEqual(codes([rq(U1, { company_id: 8 }), rq(U2, { company_id: 0 })]), [`rq:${U1}:no_company`, `rq:${U2}:no_company`]);
  assert.deepEqual(codes([rq(U1), rq(` ${U1} `)]), [`rq:${U1}:duplicate_ref`, `rq:${U1}:duplicate_ref`]);
  assert.deepEqual(codes([rq(U1, { request_created_datetime: "0000-00-00 00:00:00" })]), [`rq:${U1}:bad_timestamp`]);
  const none = planRequests([rq(U1, { request_created_datetime: null, request_updated_datetime: "" })], COMPANIES).requests[0]!;
  assert.deepEqual([none.createdAt, none.updatedAt], [null, null]);
  const plan = planRequests([rq(U1), { ...rq(U2), request_uuid: "bad uuid" }, { ...rq(U2), request_uuid: null }], COMPANIES);
  assert.equal(plan.unaccounted, 2);
  assert.deepEqual(plan.legacyRefs, [`rq:${U1}`]);
  assert.deepEqual(requestCompanyIds([rq(U1, { company_id: 10 }), rq(U2), rq(U2, { company_id: "x" })]), ["7", "10"]);
});

test("a request the form would refuse is reported with the first rule it fails", () => {
  const one = (extra: Record<string, unknown>) => codes([rq(U1, extra)]);
  assert.deepEqual(one({ request_position_title: "  " }), [`rq:${U1}:bad_title`]);
  assert.deepEqual(one({ request_position_title: "x".repeat(256) }), [`rq:${U1}:bad_title`]);
  assert.deepEqual(one({ request_position_title: "a\nb" }), [`rq:${U1}:bad_title`]);
  assert.deepEqual(one({ request_job_description: null }), [`rq:${U1}:bad_description`]);
  assert.deepEqual(one({ request_job_description: "x".repeat(5001) }), [`rq:${U1}:bad_description`]);
  assert.deepEqual(one({ request_compensation: "" }), [`rq:${U1}:bad_compensation`]);
  assert.deepEqual(one({ request_number_of_employees: null }), [`rq:${U1}:bad_headcount`]);
  assert.deepEqual(one({ request_number_of_employees: 0 }), [`rq:${U1}:bad_headcount`]);
  assert.deepEqual(one({ request_number_of_employees: 1.5 }), [`rq:${U1}:bad_headcount`]);
  assert.deepEqual(one({ request_location: "a\nb" }), [`rq:${U1}:bad_location`]);
  assert.deepEqual(one({ request_priority: 11 }), [`rq:${U1}:bad_priority`]);
  assert.deepEqual(one({ request_priority: -1 }), [`rq:${U1}:bad_priority`]);
  // Malformed is refused, never defaulted; a malformed priority on an otherwise bad request reports the first rule.
  for (const p of ["high", 1.5, "2.0", true]) assert.deepEqual(one({ request_priority: p }), [`rq:${U1}:bad_priority`]);
  assert.deepEqual(one({ request_priority: "high", request_position_title: "" }), [`rq:${U1}:bad_title`]);
  assert.deepEqual(one({ request_number_of_employees: "x", request_position_title: "" }), [`rq:${U1}:bad_title`]);
  assert.equal(planRequests([rq(U1, { request_priority: "high" })], COMPANIES).requests.length, 0);
  // Valid zero is zero; blank takes the form's default 0.
  const pr = (v: unknown) => planRequests([rq(U1, { request_priority: v })], COMPANIES).requests[0]!.fields.priority;
  assert.deepEqual([pr(0), pr("0"), pr(""), pr(null), pr(" 7 ")], [0, 0, 0, 0, 7]);
  // An empty location is the form's own default.
  assert.equal(planRequests([rq(U1, { request_location: "" })], COMPANIES).requests[0]!.fields.location, null);
});

test("counts carry codes and numbers only", () => {
  const plan = planRequests([rq(U1), rq(U2, { company_id: 8 }), { ...rq(U2), request_uuid: "" }], COMPANIES);
  assert.deepEqual(requestCounts(plan), { planned: 1, issues: { no_company: 1 }, unaccounted: 1 });
  assert.doesNotMatch(JSON.stringify(requestCounts(plan)), /Cashier|Salmiya|r1111111/);
});

test("the read takes fixed columns only and refuses a read whose row count differs from the table's before or after it", async () => {
  assert.equal(recruitRequestSourceSql(), `SELECT JSON_OBJECT(${RECRUIT_REQUEST_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request\``);
  const reader = (counts: number[], rows: Record<string, unknown>[], fail = false): LegacyReader => ({
    rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: counts.shift() }];
      if (fail) throw new Error("secret value in a driver error");
      return rows;
    },
  } as unknown as LegacyReader);
  assert.equal((await readRecruitRequestSources(reader([1, 1], [rq(U1)]))).length, 1);
  await assert.rejects(readRecruitRequestSources(reader([1, 2], [rq(U1)])), (e) => e instanceof RecruitRequestInputError && e.message === "recruit.inputIncomplete");
  await assert.rejects(readRecruitRequestSources(reader([2, 2], [rq(U1)])), (e) => e instanceof RecruitRequestInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitRequestSources(reader([1, 1], [], true)), (e) => e instanceof RecruitRequestInputError && e.message === "recruit.read.request");
});

test("the recruiter legacy recorded is planned at insert through the M-5 rule, with legacy's own time; anything else leaves the request unassigned", () => {
  const STAFF = { principals: new Map([["12", "staff-principal"]]) };
  const one = (extra: Record<string, unknown>) => planRequests([rq(U1, extra)], COMPANIES, STAFF);
  const assigned = one({ staff_id: "12", request_assigned_at: "2024-03-01 09:30:00" });
  assert.deepEqual([assigned.requests[0]!.recruiter, assigned.issues], [{ principalId: "staff-principal", assignedAt: "2024-03-01T06:30:00.000Z" }, []]);
  assert.equal(one({ staff_id: 12, request_assigned_at: "2024-03-01 09:30:00" }).requests[0]!.digest, assigned.requests[0]!.digest);
  assert.notEqual(one({ staff_id: "12", request_assigned_at: "2024-03-01 09:31:00" }).requests[0]!.digest, assigned.requests[0]!.digest, "the assignment is in the digest");
  // Nobody assigned: no recruiter, nothing reported.
  for (const staff of [null, undefined, "", " ", 0, "0"]) {
    const plan = one({ staff_id: staff, request_assigned_at: "2024-03-01 09:30:00" });
    assert.deepEqual([plan.requests[0]!.recruiter, plan.issues], [null, []]);
  }
  // Imported anyway, unassigned, with a code: never a guessed person or the current time.
  const unassigned = (extra: Record<string, unknown>, code: string) => {
    const plan = one(extra);
    assert.deepEqual([plan.requests.length, plan.requests[0]!.recruiter, plan.issues], [1, null, [{ legacyRef: `rq:${U1}`, code }]]);
  };
  unassigned({ staff_id: "13", request_assigned_at: "2024-03-01 09:30:00" }, "recruiter_unresolved");
  unassigned({ staff_id: "x", request_assigned_at: "2024-03-01 09:30:00" }, "recruiter_unresolved");
  unassigned({ staff_id: "12", request_assigned_at: null }, "recruiter_no_time");
  unassigned({ staff_id: "12", request_assigned_at: "0000-00-00 00:00:00" }, "recruiter_bad_time");
  assert.deepEqual([...REQUEST_NONBLOCKING].sort(), ["recruiter_bad_time", "recruiter_no_time", "recruiter_unresolved"]);
  assert.deepEqual(requestCounts(one({ staff_id: "13" })), { planned: 1, issues: { recruiter_unresolved: 1 }, unaccounted: 0 });
  // Without a staff resolution, a named recruiter is unresolved.
  assert.deepEqual(codes([rq(U1, { staff_id: "12", request_assigned_at: "2024-03-01 09:30:00" })]), [`rq:${U1}:recruiter_unresolved`]);
  assert.deepEqual(requestStaffIds([rq(U1, { staff_id: "12" }), rq(U2, { staff_id: 3 }), rq(U2, { staff_id: "x" }), rq(U2, { staff_id: 12 })]), ["3", "12"]);
});
