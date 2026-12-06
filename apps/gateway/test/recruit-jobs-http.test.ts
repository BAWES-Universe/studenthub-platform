import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitJobs, handleRecruitJobs, type RecruitJobsStore } from "../src/recruit/jobs-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "j".repeat(43), STAFF = "q".repeat(43);
const REQ = "223e4567-e89b-42d3-a456-426614174000", JOB = "a23e4567-e89b-42d3-a456-426614174000", APP = "b23e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
const row = { id: JOB, request_id: REQ, org_name: "Sultan <Co>", store_name: "Avenues", area_id: null, area_name: "Hawalli", position: "Cashier <x>", position_ar: null, description: "Hi <script>", description_ar: null, hours_per_day: 6, days_per_week: 5,
  compensation_type: "hourly", compensation_amount: "3 KWD", compensation_description: null, compensation_description_ar: null, min_age: 18, max_age: null, gender: "female" as const, available_from: null, available_to: null,
  status: "active" as const, skills: ["Arabic"], created_at: "2026-11-17T10:00:00.000Z", application_status: null, applications: 2 };
const store: RecruitJobsStore = {
  create: async (p, f) => { calls.push(`create:${p}:${f.position}:${f.skills.join("|")}`); return p === "staff" ? { kind: "saved", jobId: JOB } : { kind: "not_found" }; },
  update: async (p, id, f) => { calls.push(`update:${p}:${id}:${f.status}`); return f.areaId ? { kind: "area_invalid" } : { kind: "saved", jobId: id }; },
  board: async (p, q) => { calls.push(`board:${p}:${q.q}:${q.applied}:${q.page}`); return p === "me" ? { jobs: [row], total: 30 } : null; },
  get: async (p, id) => id !== JOB ? null : { job: row, staff: p === "staff" },
  apply: async (p, id, note) => { calls.push(`apply:${id}:${note}`); return id !== JOB || p !== "me" ? { kind: "not_found" } : note === "again" ? { kind: "duplicate", applicationId: APP } : note === "late" ? { kind: "job_closed" } : { kind: "applied", applicationId: APP }; },
  staffList: async (p) => p === "staff" ? [row] : null,
  applications: async (p) => p === "staff" ? [{ id: APP, person_principal_id: "p1", person_name: "Noor <b>", status: "interested", note: "Monday <ok>", created_at: "2026-11-17T10:00:00.000Z", decided_at: null }] : null,
  decide: async (p, id, to) => p !== "staff" || id !== APP ? { kind: "not_found" } : to === "shortlisted" ? { kind: "decided", status: to } : { kind: "refused", status: "rejected" },
};
const sessions = { get: async (id: string) => (id === SESSION ? { id, personId: "me" } : id === STAFF ? { id, personId: "staff" } : undefined) };
const service = createRecruitJobs({ sessions, store });

async function call(path: string, o: { body?: string; method?: string; headers?: Record<string, string>; html?: boolean; session?: string } = {}) {
  const req = Readable.from(o.body ? [o.body] : []) as IncomingMessage;
  req.url = path; req.method = o.method ?? "GET";
  req.headers = { origin: ORIGIN, "content-type": "application/json", cookie: `__Host-studenthub_session=${o.session ?? SESSION}`, ...o.headers };
  let status = 0, payload = "", headers: Record<string, string> = {}, page: { status: number; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number, h: Record<string, string>) { status = code; headers = h; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitJobs(req, fake as unknown as ServerResponse, service, ORIGIN, (s, _t, body) => { page = { status: s, body }; }, o.html ?? false);
  return { handled, status: page?.status ?? status, headers, json: payload ? JSON.parse(payload) as Record<string, unknown> : undefined, page };
}
const post = (value: unknown, session?: string) => ({ body: JSON.stringify(value), method: "POST", ...(session ? { session } : {}) });
const form = (body: string, session?: string) => ({ body, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, html: true, ...(session ? { session } : {}) });

test("REC7_HTTP people browse and apply once; staff publish and decide; refusals reveal nothing", async () => {
  calls.length = 0;
  const board = (await call("/recruit/jobs?q=cash&page=2")).json!;
  assert.deepEqual([board.total, board.page, board.pageSize, (board.jobs as { canApply: boolean }[])[0]!.canApply], [30, 2, 25, true]);
  assert.equal(calls[0], "board:me:cash:false:2");
  assert.equal((await call("/recruit/jobs?applied=yes")).status, 400);
  assert.deepEqual((await call(`/recruit/jobs/${JOB}/apply`, post({ note: "Hi" }))).json, { applicationId: APP, created: true });
  assert.deepEqual((await call(`/recruit/jobs/${JOB}/apply`, post({ note: "again" }))).json, { applicationId: APP, created: false });
  assert.deepEqual((await call(`/recruit/jobs/${JOB}/apply`, post({ note: "late" }))).json, { error: "job_closed" });
  assert.equal((await call(`/recruit/jobs/${JOB}/apply`, post({ note: "x", extra: 1 }))).status, 400);
  assert.equal((await call(`/recruit/jobs/${JOB}/apply`)).status, 404, "applying is a POST");
  assert.equal(((await call(`/recruit/jobs/${JOB}`)).json!.job as Record<string, unknown>).applications, undefined, "people never see application counts");
  assert.equal(((await call(`/recruit/jobs/${JOB}`, { session: STAFF })).json!.job as Record<string, unknown>).applications, 2);
  assert.equal((await call("/recruit/staff/jobs")).status, 404);
  assert.equal((await call("/recruit/staff/jobs?status=open", { session: STAFF })).status, 400);
  assert.deepEqual((await call("/recruit/staff/jobs", post({ requestId: REQ, position: "Cashier", skills: ["Arabic", "Arabic"] }, STAFF))).json, { jobId: JOB });
  assert.equal(calls.at(-1), "create:staff:Cashier:Arabic");
  assert.equal((await call("/recruit/staff/jobs", post({ requestId: REQ, position: "Cashier" }))).status, 404);
  assert.deepEqual((await call(`/recruit/staff/jobs/${JOB}`, post({ requestId: REQ, position: "Cashier", areaId: REQ }, STAFF))).json, { error: "area_invalid" });
  assert.deepEqual((await call(`/recruit/staff/applications/${APP}/shortlist`, post({}, STAFF))).json, { applicationId: APP, status: "shortlisted" });
  assert.deepEqual((await call(`/recruit/staff/applications/${APP}/reject`, post({}, STAFF))).json, { error: "application_decided", status: "rejected" });
  assert.equal((await call(`/recruit/staff/applications/${APP}/shortlist`, post({}))).status, 404);
  assert.equal((await call("/recruit/jobs", { session: STAFF })).status, 404, "the board is the candidate surface; a staff or employer account is not a candidate");
  assert.equal((await call(`/recruit/jobs/${JOB}/apply`, post({}, STAFF))).status, 404, "nor does a non-candidate apply");
  assert.equal((await call("/recruit/jobs", { session: "x" })).status, 401);
  assert.equal((await call(`/recruit/jobs/${JOB}/apply`, { ...post({}), headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/recruit/jobsx")).handled, false);
});

test("REC7_HTTP_PAGE pages escape every value; criteria read as preferences; forms redirect to the job", async () => {
  const board = (await call("/recruit/jobs", { html: true })).page!.body;
  for (const text of ["Cashier &lt;x&gt;", "Sultan &lt;Co&gt;", 'href="/recruit/jobs?page=2"', "My applications"]) assert.ok(board.includes(text), text);
  const job = (await call(`/recruit/jobs/${JOB}`, { html: true })).page!.body;
  for (const text of ["Hi &lt;script&gt;", "<dt>Preferred age</dt><dd>18 to any</dd>", "<dt>Preferred</dt><dd>Female</dd>", 'action="/recruit/jobs/' + JOB + '/apply"']) assert.ok(job.includes(text), text);
  const applied = await call(`/recruit/jobs/${JOB}/apply`, form("note=Monday"));
  assert.deepEqual([applied.status, applied.headers.location], [303, `/recruit/jobs/${JOB}`]);
  const staff = (await call(`/recruit/staff/jobs/${JOB}`, { html: true, session: STAFF })).page!.body;
  for (const text of ["Noor &lt;b&gt;", "Monday &lt;ok&gt;", "Shortlist", 'name="jobId" value="' + JOB + '"', 'name="skills"']) assert.ok(staff.includes(text), text);
  const saved = await call("/recruit/staff/jobs", form(`requestId=${REQ}&position=Cashier&skills=Arabic%0AEnglish&status=active&gender=any`, STAFF));
  assert.deepEqual([saved.status, saved.headers.location], [303, `/recruit/staff/jobs/${JOB}`]);
  const decided = await call(`/recruit/staff/applications/${APP}/shortlist`, form(`jobId=${JOB}`, STAFF));
  assert.deepEqual([decided.status, decided.headers.location], [303, `/recruit/staff/jobs/${JOB}`]);
  const prefilled = (await call(`/recruit/staff/jobs?request=${REQ}`, { html: true, session: STAFF })).page!.body;
  assert.ok(prefilled.includes(`name="requestId" value="${REQ}"`));
});

test("REC7_HTTP_IMPORTED an imported job and its applications are read-only history: no edit form, no decision, legacy's labels; native shapes unchanged", async () => {
  const IMP = "c23e4567-e89b-42d3-a456-426614174000";
  const importedRow = { ...row, status: "closed" as const, description: null, imported: true, legacy_status: 1 };
  const importedStore: RecruitJobsStore = {
    ...store,
    get: async (p, id) => id !== JOB ? null : { job: { ...importedRow, application_status: p === "me" ? "shortlisted" as const : null }, staff: p === "staff" },
    applications: async (p) => p === "staff" ? [{ id: IMP, person_principal_id: "p2", person_name: "Huda <i>", status: "shortlisted", note: null, created_at: "2024-03-02T07:00:00.000Z", decided_at: "2024-03-03T08:00:00.000Z", imported: true, legacy_status: "SHORTLISTED" }] : null,
  };
  const s = createRecruitJobs({ sessions, store: importedStore });
  const at = async (path: string, html: boolean, session: string) => {
    const req = Readable.from([]) as IncomingMessage;
    req.url = path; req.method = "GET"; req.headers = { origin: ORIGIN, cookie: `__Host-studenthub_session=${session}` };
    let payload = "", page = "";
    const fake = { headersSent: false, writeHead() { fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
    await handleRecruitJobs(req, fake as unknown as ServerResponse, s, ORIGIN, (_s, _t, body) => { page = body; }, html);
    return html ? page : JSON.parse(payload) as Record<string, unknown>;
  };
  const staffJson = await at(`/recruit/staff/jobs/${JOB}`, false, STAFF) as { job: Record<string, unknown>; applications: Record<string, unknown>[] };
  assert.deepEqual([staffJson.job.imported, staffJson.job.legacyStatus, staffJob(staffJson.job)], [true, 1, false], "imported job JSON is marked and never applicable");
  assert.deepEqual(staffJson.applications[0], { applicationId: IMP, personId: "p2", personName: "Huda <i>", status: "shortlisted", note: null, appliedAt: "2024-03-02T07:00:00.000Z",
    imported: true, legacyStatus: "SHORTLISTED", legacyUpdatedAt: "2024-03-03T08:00:00.000Z" }, "imported application JSON names legacy's update, never a decision");
  const staffPage = await at(`/recruit/staff/jobs/${JOB}`, true, STAFF) as string;
  for (const text of ["Imported from legacy StudentHub", "Active in legacy · history", "Huda &lt;i&gt;"]) assert.ok(staffPage.includes(text), text);
  // A legacy-active job is stored closed only as a guard: it is never shown as closed.
  assert.equal(staffPage.includes(" · Closed · "), false, "an imported job never reads as closed here");
  for (const text of ["<h2>Edit</h2>", "/shortlist\"", "/reject\"", 'name="position"']) assert.equal(staffPage.includes(text), false, `no ${text} on an imported job`);
  const detail = await at(`/recruit/staff/jobs/${JOB}/applications/${IMP}`, true, STAFF) as string;
  assert.ok(detail.includes("Last updated in legacy") && !detail.includes("Decided"), "an imported application shows legacy's update, never a decision");
  const mine = await at(`/recruit/jobs/${JOB}`, true, SESSION) as string;
  assert.ok(mine.includes("Imported from legacy StudentHub") && !mine.includes('action="/recruit/jobs/') , "the person sees history and no apply form");
  // A native job and application keep their shape: no imported keys, decidedAt as before.
  const native = (await call(`/recruit/staff/jobs/${JOB}`, { session: STAFF })).json as { job: Record<string, unknown>; applications: Record<string, unknown>[] };
  assert.deepEqual([Object.hasOwn(native.job, "imported"), Object.hasOwn(native.job, "legacyStatus"), Object.hasOwn(native.applications[0]!, "imported"), native.applications[0]!.decidedAt], [false, false, false, null], "native shapes are unchanged");
});
test("REC7_HTTP_HISTORY_LIST native staff lists and legacy history never mix; history is its own discoverable view", async () => {
  const filters: { status: string | null; requestId: string | null; history: boolean }[] = [];
  const legacyRow = { ...row, status: "closed" as const, description: null, imported: true, legacy_status: 1, applications: 2 };
  const s = createRecruitJobs({ sessions, store: { ...store, staffList: async (p, f) => { filters.push(f); return p !== "staff" ? null : f.history ? [legacyRow] : [{ ...row, applications: 0 }]; } } });
  const at = async (path: string, html: boolean) => {
    const req = Readable.from([]) as IncomingMessage;
    req.url = path; req.method = "GET"; req.headers = { origin: ORIGIN, cookie: `__Host-studenthub_session=${STAFF}` };
    let payload = "", page = "", code = 0;
    const fake = { headersSent: false, writeHead(c: number) { code = c; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
    await handleRecruitJobs(req, fake as unknown as ServerResponse, s, ORIGIN, (c, _t, body) => { code = c; page = body; }, html);
    return { code, page, json: payload ? JSON.parse(payload) as Record<string, unknown> : null };
  };
  const closed = await at("/recruit/staff/jobs?status=closed", true);
  assert.deepEqual(filters.at(-1), { status: "closed", requestId: null, history: false }, "a native status list asks for native jobs only");
  assert.ok(closed.page.includes('href="/recruit/staff/jobs?source=legacy">Legacy history</a>'), "the history view is linked from the jobs page");
  assert.ok(closed.page.includes("<h2>New job</h2>") && !closed.page.includes("Imported from legacy StudentHub"), "a native list keeps its form and no history note");
  const history = await at(`/recruit/staff/jobs?source=legacy&request=${REQ}`, true);
  assert.deepEqual(filters.at(-1), { status: null, requestId: REQ, history: true }, "the history view asks for imported jobs only");
  assert.ok(history.page.includes("<h2>Legacy history</h2>") && history.page.includes("Active in legacy · history") && history.page.includes("Imported from legacy StudentHub"), "the history view reads as history");
  assert.equal(history.page.includes("<h2>New job</h2>"), false, "no new-job form on legacy history");
  const json = await at("/recruit/staff/jobs?source=legacy", false);
  assert.deepEqual([json.json!.history, (json.json!.jobs as Record<string, unknown>[])[0]!.legacyStatus], [true, 1]);
  assert.equal(Object.hasOwn((await at("/recruit/staff/jobs", false)).json!, "history"), false, "the native list keeps its shape");
  const before = filters.length;
  for (const bad of ["?source=native", "?source=legacy&status=closed", "?source=legacy&source=legacy"]) assert.equal((await at(`/recruit/staff/jobs${bad}`, false)).json!.error, "invalid_request", bad);
  assert.equal(filters.length, before, "refused queries never reach the store");
});
const staffJob = (job: Record<string, unknown>) => job.canApply;
