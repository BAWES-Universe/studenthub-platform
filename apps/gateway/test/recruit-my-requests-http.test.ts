import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitRequests, handleRecruitRequests, renderRequestList, type AssignedRow, type RecruitRequestsStore } from "../src/recruit/requests-http.js";
import { decodeRequestCursor } from "../../../packages/recruit/src/index.js";

// A-08: a recruiter's assigned requests (legacy staff story/active-story and story/all-old-stories). Synthetic data only.
const ORIGIN = "https://studenthub.example.invalid", SESSION = "d".repeat(43), LEAD = "l".repeat(43), ODD = "o".repeat(43), STORE = "123e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
const row = (i: number, over: Partial<AssignedRow> = {}): AssignedRow => ({
  id: `${String(i).padStart(8, "0")}-e89b-42d3-a456-426614174000`, org_id: "co", org_name: "Co <b>", store_id: STORE, store_name: "Avenues",
  position_title: `Cashier ${i}`, description: "d", compensation_text: "c", position_type: "part_time", headcount: 3,
  period_start: null, period_end: null, pay_model: null, gender: "any", location: null, priority: 0, status: "filling", close_reason: null,
  assigned: true, created_at: "2026-11-17T10:00:00.000Z", updated_at: "2026-11-17T11:00:00.000Z", cursor_at: `2026-11-17T10:00:00.${String(i).padStart(6, "0")}Z`,
  assigned_at: new Date("2026-11-18T09:30:00.000Z"), cards: { suggested: 2, contacted: 0, interviewing: 1, offered: 0, placed: 1 }, ...over,
});
let assigned: RecruitRequestsStore["listAssigned"] = async (caller, q) => {
  calls.push(`assigned:${caller}:${q.recruiterId}:${q.state}:${q.cursor?.id ?? ""}:${q.limit}`);
  if (q.recruiterId === "nobody" || (caller !== "lead" && q.recruiterId !== caller)) return null;
  const name = q.recruiterId === caller ? "Rana" : "Badr <x>", seesAllRequests = caller === "lead";
  if (q.state === "past") return { recruiter: { id: q.recruiterId, name }, seesAllRequests, rows: [row(9, { status: "closed", close_reason: "fulfilled", cards: { suggested: 0, contacted: 0, interviewing: 0, offered: 0, placed: 3 } })] };
  return { recruiter: { id: q.recruiterId, name }, seesAllRequests, rows: Array.from({ length: q.recruiterId === "busy" ? 51 : 2 }, (_, i) => row(i + 1, i === 1 ? { position_title: "<script>x</script>", cards: { suggested: 0, contacted: 0, interviewing: 0, offered: 0, placed: 0 } } : {})) };
};
const store = (withList = true): RecruitRequestsStore => ({
  stores: async () => null, create: async () => ({ kind: "not_found" }), transition: async () => ({ kind: "not_found" }), get: async () => null,
  listCompany: async () => null, listStaff: async () => [],
  ...(withList ? { listAssigned: (caller: string, q: Parameters<NonNullable<RecruitRequestsStore["listAssigned"]>>[1]) => assigned!(caller, q) } : {}),
});
const service = (withList = true) => createRecruitRequests({ sessions: { get: async (id) => (id === SESSION ? { id, personId: "rana" } : id === LEAD ? { id, personId: "lead" } : id === ODD ? { id, personId: "odd id/ü" } : undefined) }, store: store(withList) });

async function call(path: string, options: { method?: string; session?: string; html?: boolean; withList?: boolean } = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = { origin: ORIGIN, cookie: options.session === "" ? "" : `__Host-studenthub_session=${options.session ?? SESSION}` };
  let status = 0, payload = "", page: { status: number; title: string; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number) { status = code; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitRequests(req, fake as unknown as ServerResponse, service(options.withList ?? true), ORIGIN, (s, title, body) => { page = { status: s, title, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, json: payload ? JSON.parse(payload) as Record<string, unknown> : undefined, page };
}

test("MYREQ_OWN a recruiter's own requests: what they are working on, with the pipeline counts, as JSON or a page linking each to its pipeline", async () => {
  calls.length = 0;
  const r = await call("/recruit/staff/my-requests");
  assert.equal(r.status, 200);
  const body = r.json as { recruiterId: string; recruiterName: string; mine: boolean; state: string; nextCursor: string | null; requests: { requestId: string; assignedAt: string; cards: unknown; status: string; organizationName: string }[] };
  assert.deepEqual([body.recruiterId, body.recruiterName, body.mine, body.state, body.nextCursor, (body as { seesAllRequests?: boolean }).seesAllRequests], ["rana", "Rana", true, "active", null, false]);
  assert.deepEqual(body.requests[0], { requestId: row(1).id, orgId: "co", organizationName: "Co <b>", storeName: "Avenues", positionTitle: "Cashier 1", headcount: 3, status: "filling", closeReason: null,
    lastChange: "2026-11-17T11:00:00.000Z", assignedAt: "2026-11-18T09:30:00.000Z", cards: { suggested: 2, contacted: 0, interviewing: 1, offered: 0, placed: 1 } });
  const page = await call("/recruit/staff/my-requests", { html: true });
  assert.equal(page.page?.title, "My requests");
  const html = page.page!.body;
  for (const text of ["<h1>My requests", `<a class="text-link" href="/recruit/staff/requests/${row(1).id}">Cashier 1</a>`, "<td>Co &lt;b&gt;</td>", "<td>Filling</td>",
    "<td>2 suggested · 1 interviewing · 1 placed of 3</td>", "<td>No one yet of 3</td>", '<time datetime="2026-11-18T09:30:00.000Z">2026-11-18 09:30</time>',
    '<a class="text-link" aria-current="page" href="/recruit/staff/my-requests">Working on</a>', '<a class="text-link" href="/recruit/staff/my-requests?state=past">Finished</a>',
    '<a class="text-link" href="/workspace">Workspaces</a>', "&lt;script&gt;x&lt;/script&gt;"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<script>|<form/, "escaped, and no form: the page only reads");
  assert.doesNotMatch(html, /href="\/recruit\/staff\/requests"/, "a recruiter-only caller is not sent to the all-staff queue they cannot open");
  assert.deepEqual(calls, ["assigned:rana:rana:active::51", "assigned:rana:rana:active::51"]);
});

test("MYREQ_PAST finished requests are their own tab; a full page links the next one", async () => {
  calls.length = 0;
  const past = await call("/recruit/staff/my-requests?state=past", { html: true });
  for (const text of ["<td>Closed (fulfilled)</td>", "<td>3 placed of 3</td>", '<a class="text-link" aria-current="page" href="/recruit/staff/my-requests?state=past">Finished</a>']) assert.ok(past.page!.body.includes(text), text);
  const busy = await call("/recruit/staff/my-requests?recruiter=busy", { session: LEAD });
  const b = busy.json as { requests: unknown[]; nextCursor: string };
  assert.equal(b.requests.length, 50);
  assert.equal(decodeRequestCursor(b.nextCursor)?.id, row(50).id);
  await call(`/recruit/staff/my-requests?recruiter=busy&cursor=${encodeURIComponent(b.nextCursor)}`, { session: LEAD });
  assert.deepEqual(calls, ["assigned:rana:rana:past::51", "assigned:lead:busy:active::51", `assigned:lead:busy:active:${row(50).id}:51`]);
});

test("MYREQ_LEAD a lead opens another recruiter's list; the page names them and keeps them in every link", async () => {
  const r = await call("/recruit/staff/my-requests?recruiter=badr", { session: LEAD, html: true });
  assert.equal(r.page?.title, "Recruiter's requests");
  for (const text of ["<h1>Requests of Badr &lt;x&gt;", '<a class="text-link" aria-current="page" href="/recruit/staff/my-requests?recruiter=badr">Working on</a>', '<a class="text-link" href="/recruit/staff/my-requests?recruiter=badr&amp;state=past">Finished</a>'])
    assert.ok(r.page!.body.includes(text), text);
  assert.ok(r.page!.body.includes('<a class="text-link" href="/workspace">Workspaces</a> · <a class="text-link" href="/recruit/staff/requests">All requests</a>'), "a lead who sees the queue is linked back to it");
  assert.equal(((await call("/recruit/staff/my-requests?recruiter=badr", { session: LEAD })).json as { mine: boolean }).mine, false);
});

test("MYREQ_REFUSED a refused caller and an unknown recruiter are the same 404; no session is 401 and bad input 400, both before the store", async () => {
  calls.length = 0;
  assert.deepEqual((await call("/recruit/staff/my-requests?recruiter=badr")).json, { error: "not_found" }, "a recruiter cannot open a peer's list");
  assert.deepEqual((await call("/recruit/staff/my-requests?recruiter=nobody", { session: LEAD })).json, { error: "not_found" });
  assert.equal((await call("/recruit/staff/my-requests?recruiter=badr", { html: true })).page?.status, 404);
  const before = calls.length;
  assert.equal((await call("/recruit/staff/my-requests", { session: "" })).status, 401);
  for (const query of ["state=open", "state=active&state=past", "page=2", "cursor=nope", "recruiter=a%20b", `recruiter=${"x".repeat(257)}`])
    assert.deepEqual((await call(`/recruit/staff/my-requests?${query}`)).json, { error: "invalid_request" }, query);
  assert.equal(calls.length, before, "no store call for a missing session or bad input");
  assert.equal((await call("/recruit/staff/my-requests", { method: "POST" })).status, 404, "the page has no write");
  assert.equal((await call("/recruit/staff/my-requests/x")).handled, false, "a deeper path is not this page");
});

test("MYREQ_UNAVAILABLE without the assigned-requests read, or when it throws, the page is 503", async () => {
  assert.deepEqual((await call("/recruit/staff/my-requests", { withList: false })).json, { error: "recruit_unavailable" });
  const saved = assigned;
  assigned = async () => { throw new Error("boom"); };
  try {
    assert.deepEqual((await call("/recruit/staff/my-requests")).json, { error: "recruit_unavailable" });
    assert.equal((await call("/recruit/staff/my-requests", { html: true })).page?.status, 503);
  } finally { assigned = saved; }
});

test("MYREQ_LINK the staff request list links My requests", () => {
  const list = renderRequestList("All requests", { requests: [], nextCursor: null, status: null }, "/recruit/staff/requests", {}, undefined, "/recruit/staff/requests");
  assert.match(list, /<a class="text-link" href="\/recruit\/staff\/my-requests">My requests<\/a>/);
  assert.doesNotMatch(renderRequestList("Requests", { requests: [], nextCursor: null, status: null }, "/recruit/requests", { org: "co" }), /my-requests/, "the company list does not");
});

test("MYREQ_PATH a recruiter-only operator reaches My requests from the workspace, opens a pipeline from it and comes back", async () => {
  const { renderWorkspace } = await import("../src/web-ui.js");
  const { createRecruitPipeline, handleRecruitPipeline } = await import("../src/recruit/pipeline-http.js");
  const workspace = (orgId: string, role: string) => renderWorkspace({ status: 200, body: { contexts: [{ orgId, role, organizationName: "X" }], active: { orgId, role, organizationName: "X" } } } as never, {} as never);
  for (const role of ["recruiter", "staff", "admin"]) assert.match(workspace("root", role), /<a class="nav-item" href="\/recruit\/staff\/my-requests">My requests<\/a>/, role);
  assert.doesNotMatch(workspace("acme", "recruiter"), /my-requests/, "a company's own recruiter is no operator recruiter");
  assert.doesNotMatch(workspace("root", "candidate"), /my-requests/);
  // The recruiter's own list links each request to its pipeline, which the assigned recruiter may open; the pipeline links back.
  const list = await call("/recruit/staff/my-requests", { html: true });
  assert.ok(list.page!.body.includes(`href="/recruit/staff/requests/${row(1).id}"`));
  const pipeline = createRecruitPipeline({ sessions: { get: async (id) => (id === SESSION ? { id, personId: "rana" } : undefined) }, store: {
    assign: async () => ({ kind: "not_found" }), addCard: async () => ({ kind: "not_found" }), addFulltimerCard: async () => ({ kind: "not_found" }), move: async () => ({ kind: "not_found" }),
    view: async (_p: string, r: string) => (r !== row(1).id ? null : { request: { id: r, org_name: "Co", store_name: "Avenues", position_title: "Cashier 1", headcount: 3, status: "filling", assigned_recruiter_principal_id: "rana", recruiter_name: "Rana", assigned_at: "2026-11-18T09:30:00.000Z" },
      cards: [], events: [], canAssign: false, canMove: true, canPlacePeople: false, recruiters: [] }),
  } as never });
  const req = Readable.from([]) as IncomingMessage;
  req.url = `/recruit/staff/requests/${row(1).id}`; req.method = "GET"; req.headers = { origin: ORIGIN, cookie: `__Host-studenthub_session=${SESSION}` };
  let page: { status: number; body: string } | undefined;
  await handleRecruitPipeline(req, {} as ServerResponse, pipeline, ORIGIN, (s, _t, body) => { page = { status: s, body }; }, true);
  assert.equal(page?.status, 200);
  assert.ok(page!.body.includes('<a class="text-link" href="/recruit/staff/my-requests">My requests</a>'), "the pipeline links back to My requests");
});

test("MYREQ_IDS any principal opens their own list without naming it; a lead may name an id in the access grammar, including +", async () => {
  calls.length = 0;
  assert.equal((await call("/recruit/staff/my-requests", { session: ODD })).status, 200, "an own id outside the query grammar still opens their own list");
  assert.equal((await call("/recruit/staff/my-requests?recruiter=rana%2Bkw@example.invalid", { session: LEAD })).status, 200, "a + in a named id is accepted");
  assert.deepEqual(calls, ["assigned:odd id/ü:odd id/ü:active::51", "assigned:lead:rana+kw@example.invalid:active::51"]);
});
