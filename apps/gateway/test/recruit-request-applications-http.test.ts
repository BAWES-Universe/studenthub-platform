import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitRequestApplications, handleRecruitRequestApplications, type RecruitRequestApplicationsStore } from "../src/recruit/request-applications-http.js";
import type { OpenRequestRow } from "../../../packages/recruit/src/index.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "a".repeat(43);
const REQ = "223e4567-e89b-42d3-a456-426614174000", CLOSED = "323e4567-e89b-42d3-a456-426614174000", APP = "a23e4567-e89b-42d3-a456-426614174000", CARD = "c23e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
const row: OpenRequestRow = { id: REQ, org_name: "Sultan <Co>", store_name: "Avenues", position_title: "Cashier <c>", description: "Day <shifts>", position_type: "part_time", compensation_text: "3 KWD <h>",
  pay_model: "hourly", period_start: "2026-12-01", period_end: "2026-12-31", location: null, status: "open", created_at: "2026-11-17T08:00:00Z", application_id: null, application_status: null };
const store: RecruitRequestApplicationsStore = {
  board: async (p, q) => { calls.push(`board:${p}:${q.q}:${q.positionType}:${q.applied}:${q.page}`); return p === "company" ? null : { requests: [row], total: 26 }; },
  openRequest: async (_p, id) => (id === REQ ? row : null),
  apply: async (p, id) => { calls.push(`apply:${p}:${id}`); return id === REQ ? { kind: "applied", applicationId: APP } : id === CLOSED ? { kind: "request_not_open" } : { kind: "not_found" }; },
  forRequest: async (p, id) => (id === REQ && p !== "stranger" ? { canDecide: p === "company", applications: [{ id: APP, person_principal_id: "noor", person_name: "Noor <n>", status: "applied", created_at: "2026-11-17T09:00:00Z", decided_at: null, card_id: null }] } : null),
  decide: async (p, id, to) => { calls.push(`decide:${p}:${id}:${to}`); return p === "company" ? { kind: "decided", status: to, cardId: to === "accepted" ? CARD : null } : { kind: "not_found" }; },
};
let who = "noor";
const service = createRecruitRequestApplications({ sessions: { get: async (id) => (id === SESSION ? { id, personId: who } : undefined) }, store });

async function call(path: string, o: { body?: string; method?: string; headers?: Record<string, string>; html?: boolean } = {}) {
  const req = Readable.from(o.body ? [o.body] : []) as IncomingMessage;
  req.url = path; req.method = o.method ?? "GET";
  req.headers = { origin: ORIGIN, "content-type": "application/json", cookie: `__Host-studenthub_session=${SESSION}`, ...o.headers };
  let status = 0, payload = "", headers: Record<string, string> = {}, page: { status: number; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number, h: Record<string, string>) { status = code; headers = h; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitRequestApplications(req, fake as unknown as ServerResponse, service, ORIGIN, (s, _t, body) => { page = { status: s, body }; }, o.html ?? false);
  return { handled, status: page?.status ?? status, headers, json: payload ? JSON.parse(payload) as Record<string, unknown> : undefined, page };
}
const post = (value: unknown) => ({ body: JSON.stringify(value), method: "POST" });
const form = (body: string) => ({ body, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, html: true });

test("REC7B_HTTP people browse and apply; the company decides; strangers see nothing; posts need the origin", async () => {
  calls.length = 0; who = "noor";
  const board = (await call("/recruit/open-requests?q=cash&type=part_time&page=2")).json!;
  assert.deepEqual([board.total, board.page, board.pageSize, (board.requests as { canApply: boolean }[])[0]!.canApply], [26, 2, 25, true]);
  assert.equal(calls[0], "board:noor:cash:part_time:false:2");
  assert.equal((await call("/recruit/open-requests?gender=male")).status, 400, "no gender filter");
  who = "company";
  assert.equal((await call("/recruit/open-requests")).status, 404, "the open-request board is for candidates");
  who = "noor";
  assert.equal((await call(`/recruit/open-requests/${CLOSED}`)).status, 404);
  assert.deepEqual((await call(`/recruit/open-requests/${REQ}/apply`, post({}))).json, { applicationId: APP, created: true });
  assert.deepEqual((await call(`/recruit/open-requests/${CLOSED}/apply`, post({}))).json, { error: "request_not_open" });
  assert.equal((await call(`/recruit/open-requests/${REQ}/apply`, post({ note: "x" }))).status, 400);
  assert.equal((await call(`/recruit/open-requests/${REQ}/apply`)).status, 404, "applying is a POST");
  assert.equal((await call(`/recruit/open-requests/${REQ}/apply`, { ...post({}), headers: { origin: "https://evil.example" } })).status, 403);
  who = "stranger";
  assert.equal((await call(`/recruit/requests/${REQ}/applications`)).status, 404);
  assert.equal((await call(`/recruit/request-applications/${APP}/accept`, post({}))).status, 404);
  who = "company";
  assert.deepEqual((await call(`/recruit/requests/${REQ}/applications`)).json!.canDecide, true);
  assert.deepEqual((await call(`/recruit/request-applications/${APP}/accept`, post({}))).json, { applicationId: APP, status: "accepted", cardId: CARD });
  assert.equal((await call("/recruit/open-requestsx")).handled, false);
  assert.equal((await call(`/recruit/requests/${REQ}`)).handled, false, "the request page stays with the requests handler");
});

test("REC7B_HTTP_PAGE pages escape every value; deciders get buttons, readers do not; forms redirect back", async () => {
  who = "noor";
  const list = (await call("/recruit/open-requests?type=part_time", { html: true })).page!.body;
  for (const text of ["Cashier &lt;c&gt;", "Sultan &lt;Co&gt;", "type=part_time&amp;page=2", 'value="part_time" selected']) assert.ok(list.includes(text), text);
  const one = (await call(`/recruit/open-requests/${REQ}`, { html: true })).page!.body;
  for (const text of ["Day &lt;shifts&gt;", "3 KWD &lt;h&gt;", "(Hourly)", `action="/recruit/open-requests/${REQ}/apply"`]) assert.ok(one.includes(text), text);
  const applied = await call(`/recruit/open-requests/${REQ}/apply`, form(""));
  assert.deepEqual([applied.status, applied.headers.location], [303, `/recruit/open-requests/${REQ}`]);
  who = "company";
  const decider = (await call(`/recruit/requests/${REQ}/applications`, { html: true })).page!.body;
  assert.ok(decider.includes("Noor &lt;n&gt;") && decider.includes(`/recruit/request-applications/${APP}/accept`));
  who = "staff";
  assert.equal((await call(`/recruit/requests/${REQ}/applications`, { html: true })).page!.body.includes("/accept"), false, "staff read only");
  who = "company";
  const decided = await call(`/recruit/request-applications/${APP}/reject`, form(`requestId=${REQ}`));
  assert.deepEqual([decided.status, decided.headers.location], [303, `/recruit/requests/${REQ}/applications`]);
});

test("REC7B_MY_APPLICATIONS a person's own applications page lists each request they applied to with its status", async () => {
  who = "noor"; calls.length = 0;
  const mine = { ...row, application_id: APP, application_status: "rejected" } as OpenRequestRow;
  const original = store.board, originalOne = store.openRequest;
  store.board = async (p, q) => { calls.push(`board:${p}:${q.q}:${q.positionType}:${q.applied}:${q.page}`); return { requests: q.applied ? [mine] : [row], total: 1 }; };
  store.openRequest = async (_p, id) => (id === REQ ? mine : null);
  try {
    const page = (await call("/recruit/open-requests?applied=1", { html: true })).page!;
    assert.equal(page.status, 200);
    for (const text of ["<h1>My applications", `href="/recruit/open-requests/${REQ}">Cashier &lt;c&gt;</a> <span class="badge">Not selected</span>`,
      'name="applied" value="1"', '<a class="text-link" href="/recruit/open-requests">Browse open positions</a>']) assert.ok(page.body.includes(text), text);
    const one = (await call(`/recruit/open-requests/${REQ}`, { html: true })).page!.body;
    assert.ok(one.includes('<span class="badge">Not selected</span>'), "the request shows the application's status");
    assert.equal(one.includes("/apply"), false, "no second application");
    assert.deepEqual((await call("/recruit/open-requests?applied=1")).json?.applied, true);
    assert.deepEqual(calls, ["board:noor:null:null:true:1", "board:noor:null:null:true:1"]);
    store.board = async () => ({ requests: [], total: 0 });
    assert.ok((await call("/recruit/open-requests?applied=1", { html: true })).page!.body.includes("You have not applied to a position yet."));
  } finally { store.board = original; store.openRequest = originalOne; }
});

test("REC7B_HTTP_IMPORTED an application imported from legacy is read-only history: marked for the person, and no decision for staff", async () => {
  const IMP = "b23e4567-e89b-42d3-a456-426614174000";
  const importedRow: OpenRequestRow = { ...row, status: "filled", application_id: IMP, application_status: "accepted", application_imported: true, application_legacy_status: 1 };
  const imported: RecruitRequestApplicationsStore = {
    ...store,
    openRequest: async (_p, id) => (id === REQ ? importedRow : null),
    forRequest: async (p, id) => (id === REQ && p !== "stranger" ? { canDecide: false, imported: true, applications: [{ id: IMP, person_principal_id: "noor", person_name: "Noor", status: "accepted", created_at: "2024-03-01T07:00:00Z", decided_at: "2024-03-02T08:00:00Z", card_id: null, legacy_status: 1 }] } : null),
  };
  const s = createRecruitRequestApplications({ sessions: { get: async (id) => (id === SESSION ? { id, personId: who } : undefined) }, store: imported });
  const at = async (path: string, html: boolean) => {
    const req = Readable.from([]) as IncomingMessage;
    req.url = path; req.method = "GET"; req.headers = { origin: ORIGIN, cookie: `__Host-studenthub_session=${SESSION}` };
    let payload = "", page = "";
    const fake = { headersSent: false, writeHead() { fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
    await handleRecruitRequestApplications(req, fake as unknown as ServerResponse, s, ORIGIN, (_s, _t, body) => { page = body; }, html);
    return html ? page : JSON.parse(payload) as Record<string, unknown>;
  };
  who = "noor";
  const mine = await at(`/recruit/open-requests/${REQ}`, false) as { request: { application: { imported?: true; legacyStatus?: number }; canApply: boolean } };
  assert.deepEqual([mine.request.application.imported, mine.request.application.legacyStatus, mine.request.canApply], [true, 1, false]);
  const minePage = await at(`/recruit/open-requests/${REQ}`, true) as string;
  assert.ok(minePage.includes("Imported from legacy StudentHub. This is read-only history.") && !minePage.includes("/apply\""));
  who = "company";
  const staff = await at(`/recruit/requests/${REQ}/applications`, false) as { imported?: true; canDecide: boolean; applications: unknown[] };
  assert.deepEqual([staff.imported, staff.canDecide], [true, false]);
  const staffPage = await at(`/recruit/requests/${REQ}/applications`, true) as string;
  assert.ok(staffPage.includes("Imported from legacy StudentHub. This is read-only history: no one is accepted or rejected here."));
  assert.ok(!staffPage.includes("/accept\"") && !staffPage.includes("/reject\""));
  const detail = await at(`/recruit/requests/${REQ}/applications/${IMP}`, true) as string;
  assert.ok(detail.includes("Imported from legacy StudentHub. This is read-only history."));
  // Legacy's later time is its last update, never shown as a decision; legacy 1 reads "Interview scheduled".
  assert.ok(detail.includes("Last updated in legacy") && !detail.includes("Decided"));
  assert.ok(staffPage.includes("Interview scheduled") && minePage.includes("Interview scheduled"));
  assert.equal((await at(`/recruit/requests/${REQ}/applications/${IMP}`, false) as { imported?: true }).imported, true);
  // In JSON too, legacy's later time is named for what it is: legacyUpdatedAt, never decidedAt.
  const [one] = staff.applications as unknown as Record<string, unknown>[];
  assert.deepEqual([Object.hasOwn(one!, "decidedAt"), one!.legacyUpdatedAt], [false, "2024-03-02T08:00:00.000Z"]);
  // A native request and application keep their shape: no imported key at all.
  const native = (await call(`/recruit/requests/${REQ}/applications`)).json!;
  assert.equal(Object.hasOwn(native, "imported"), false);
  who = "noor";
  const nativeOne = (await call(`/recruit/open-requests/${REQ}`)).json as { request: { application: unknown } };
  assert.equal(nativeOne.request.application, null);
});
