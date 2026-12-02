import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitJobs, handleRecruitJobs, type RecruitJobs, type RecruitJobsStore } from "../src/recruit/jobs-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "s".repeat(43);
const JOB = "a23e4567-e89b-42d3-a456-426614174000", OTHER_JOB = "c23e4567-e89b-42d3-a456-426614174000";
const APP = "b23e4567-e89b-42d3-a456-426614174000", OTHER_APP = "d23e4567-e89b-42d3-a456-426614174000", FIRST_APP = "f23e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
const row = { id: JOB, request_id: "223e4567-e89b-42d3-a456-426614174000", org_name: "Co <one>", store_name: "Store & Sons", area_id: null, area_name: null, position: "Role <lead>", position_ar: null, description: null, description_ar: null, hours_per_day: null, days_per_week: null, compensation_type: null, compensation_amount: null, compensation_description: null, compensation_description_ar: null, min_age: null, max_age: null, gender: "any" as const, available_from: null, available_to: null, status: "active" as const, skills: [], created_at: "2026-11-01T00:00:00.000Z", application_status: null, applications: 2 };
const applications = [
  { id: FIRST_APP, person_principal_id: "p0", person_name: "Other", status: "rejected" as const, note: null, created_at: "2026-11-18T08:00:00.000Z", decided_at: "2026-11-19T09:00:00.000Z" },
  { id: APP, person_principal_id: "p1", person_name: "Noor <script>", status: "shortlisted" as const, note: "Use <b>care</b> & verify", created_at: "2026-11-20T10:11:12.000Z", decided_at: "2026-11-21T12:13:14.000Z" },
];

function makeStore(): RecruitJobsStore {
  return {
    create: async () => { calls.push("create"); return { kind: "not_found" }; },
    update: async () => { calls.push("update"); return { kind: "not_found" }; },
    board: async () => { calls.push("board"); return null; },
    get: async (_p, id) => { calls.push(`get:${id}`); return id === JOB ? { job: row, staff: true } : id === OTHER_JOB ? { job: { ...row, id: OTHER_JOB }, staff: true } : null; },
    apply: async () => { calls.push("apply"); return { kind: "not_found" }; },
    staffList: async () => { calls.push("staffList"); return null; },
    applications: async (_p, id) => { calls.push(`applications:${id}`); return id === JOB ? applications : id === OTHER_JOB ? [{ ...applications[0]!, id: OTHER_APP, person_name: null }] : null; },
    decide: async () => { calls.push("decide"); return { kind: "not_found" }; },
  };
}
const sessions = { get: async (id: string) => id === SESSION ? { id, personId: "staff" } : undefined };
const service = () => createRecruitJobs({ sessions, store: makeStore() });

async function call(path: string, o: { method?: string; html?: boolean; cookie?: boolean; service?: RecruitJobs } = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = o.method ?? "GET"; req.headers = o.cookie === false ? {} : { cookie: `__Host-studenthub_session=${SESSION}` };
  let status = 0, payload = "", page: { status: number; title: string; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number) { status = code; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitJobs(req, fake as unknown as ServerResponse, o.service ?? service(), ORIGIN, (s, title, body) => { page = { status: s, title, body }; }, o.html ?? false);
  return { handled, status: page?.status ?? status, raw: payload, json: payload ? JSON.parse(payload) as Record<string, unknown> : undefined, page };
}
const detail = (applicationId = APP, jobId = JOB) => `/recruit/staff/jobs/${jobId}/applications/${applicationId}`;

test("JOBAPPDET_SHOW the selected application has an escaped HTML page and a narrow JSON view", async () => {
  calls.length = 0;
  const shown = await call(detail(), { html: true });
  assert.equal(shown.status, 200);
  const body = shown.page!.body;
  for (const value of ["<h1>Noor &lt;script&gt;", "Role &lt;lead&gt;", "Co &lt;one&gt;", "Store &amp; Sons", "Shortlisted", '<time datetime="2026-11-20T10:11:12.000Z">2026-11-20 10:11</time>', '<time datetime="2026-11-21T12:13:14.000Z">2026-11-21 12:13</time>', `href="/recruit/staff/jobs/${JOB}"`]) assert.ok(body.includes(value), `JOBAPPDET_SHOW renders ${value}`);
  assert.ok(body.includes("Use &lt;b&gt;care&lt;/b&gt; &amp; verify"), "JOBAPPDET_SHOW escapes the applicant note");
  const json = (await call(detail())).json!;
  assert.deepEqual(Object.keys(json).sort(), ["application", "job"], "JOBAPPDET_SHOW JSON has no applications list");
  assert.deepEqual(json, { job: { jobId: JOB, position: "Role <lead>", company: "Co <one>", store: "Store & Sons" }, application: { applicationId: APP, personId: "p1", personName: "Noor <script>", status: "shortlisted", note: "Use <b>care</b> & verify", appliedAt: "2026-11-20T10:11:12.000Z", decidedAt: "2026-11-21T12:13:14.000Z" } });
  assert.ok((await call(detail(OTHER_APP, OTHER_JOB), { html: true })).page!.body.includes("<h1>Unnamed person"));
});

test("JOBAPPDET_READONLY the detail is GET-only and contains no controls", async () => {
  const body = (await call(detail(), { html: true })).page!.body;
  assert.equal(/<form\b|<button\b|\/shortlist|\/reject|Edit job/i.test(body), false, "JOBAPPDET_READONLY contains no form or control");
  for (const method of ["POST", "HEAD", "PUT"]) assert.equal((await call(detail(), { method })).handled, false, `JOBAPPDET_READONLY ${method} retains passthrough`);
});

test("JOBAPPDET_INHERITS selects only the asked application through one staff-job read", async () => {
  calls.length = 0;
  const selected = await call(detail());
  assert.equal((selected.json!.application as { applicationId: string }).applicationId, APP, "JOBAPPDET_INHERITS selects the requested application");
  assert.deepEqual(calls, [`get:${JOB}`, `applications:${JOB}`], "JOBAPPDET_INHERITS uses only one staffJob read");
  for (const applicationId of ["e23e4567-e89b-42d3-a456-426614174000", "bad"]) {
    calls.length = 0;
    assert.deepEqual((await call(detail(applicationId))).json, { error: "not_found" });
    if (applicationId === "bad") assert.deepEqual(calls, [], "JOBAPPDET_INHERITS malformed application ids do not read");
  }
  calls.length = 0;
  assert.deepEqual((await call(detail(APP, OTHER_JOB))).json, { error: "not_found" });
  assert.deepEqual(calls, [`get:${OTHER_JOB}`, `applications:${OTHER_JOB}`]);
});

test("JOBAPPDET_DENY and JOBAPPDET_PASSTHROUGH preserve authorization and unrelated paths", async () => {
  const noSessionJson = await call(detail(), { cookie: false });
  const staffNoSessionJson = await call(`/recruit/staff/jobs/${JOB}`, { cookie: false });
  assert.equal(noSessionJson.raw, staffNoSessionJson.raw);
  const noSessionHtml = await call(detail(), { cookie: false, html: true });
  const staffNoSessionHtml = await call(`/recruit/staff/jobs/${JOB}`, { cookie: false, html: true });
  assert.deepEqual(noSessionHtml.page, staffNoSessionHtml.page);
  assert.equal((await call(`${detail()}/x`)).handled, false);
});

test("JOBAPPDET_UNAVAILABLE a failed or missing service returns the staff-job 503", async () => {
  const brokenStore = makeStore();
  brokenStore.applications = async () => { throw new Error("private failure"); };
  const broken = createRecruitJobs({ sessions, store: brokenStore });
  const response = await call(detail(), { service: broken });
  assert.deepEqual(response.json, { error: "recruit_unavailable" }, "JOBAPPDET_UNAVAILABLE a thrown staffJob is 503");
  assert.equal(response.status, 503);
  const req = Readable.from([]) as IncomingMessage; req.url = detail(); req.method = "GET"; req.headers = {};
  let status = 0;
  const res = { headersSent: false, writeHead(code: number) { status = code; return res; }, end() { return res; }, destroy() { return res; } };
  await handleRecruitJobs(req, res as unknown as ServerResponse, undefined, ORIGIN, () => {}, false);
  assert.equal(status, 503);
});
