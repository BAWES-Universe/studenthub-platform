import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitInterviews, handleRecruitInterviews, type RecruitInterviewsStore } from "../src/recruit/interviews-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "q".repeat(43), STAFF = "s".repeat(43);
const REQUEST = "223e4567-e89b-42d3-a456-426614174000", INTERVIEW = "923e4567-e89b-42d3-a456-426614174000", OTHER = "823e4567-e89b-42d3-a456-426614174000", CARD = "323e4567-e89b-42d3-a456-426614174000";
const row = { id: INTERVIEW, card_id: CARD, person_name: "Noor <lead>", scheduled_at: "2026-11-18T07:30:00.000Z", duration_minutes: 45, mode: "video" as const, location: "Room <5>", status: "completed" as const, outcome: "passed" as const, rating: 4, shared_note: "Shared <note>", internal_note: "Internal <note>", scheduled_by_name: "Sara <staff>", evaluation_version: 2 };

function setup(options: { internal?: boolean; refused?: boolean; throws?: boolean; rows?: (typeof row)[] } = {}) {
  const calls: string[] = [];
  const store: RecruitInterviewsStore = {
    forRequest: async (principal, id) => { calls.push(`forRequest:${principal}:${id}`); if (options.throws) throw new Error("private stack"); if (options.refused || id !== REQUEST) return null; return { request: { id: REQUEST, position_title: "Cook <one>", org_name: "Co & Sons", store_name: "Store <west>" }, interviews: options.rows ?? [row], cards: [{ id: CARD, person_name: "Noor", stage: "interviewing" }], canWrite: true, seesInternal: options.internal ?? false }; },
    schedule: async () => { calls.push("schedule"); return { kind: "scheduled", interviewId: INTERVIEW }; },
    cancel: async () => { calls.push("cancel"); return { kind: "cancelled" }; },
    evaluate: async () => { calls.push("evaluate"); return { kind: "evaluated", version: 3 }; },
    mine: async () => { calls.push("mine"); return []; },
    forOrganization: async () => { calls.push("forOrganization"); return null; },
    forStaff: async () => { calls.push("forStaff"); return null; },
  };
  const sessions = { get: async (cookie: string) => cookie === SESSION ? { id: cookie, personId: "company" } : cookie === STAFF ? { id: cookie, personId: "staff" } : undefined };
  return { calls, service: createRecruitInterviews({ sessions, store }) };
}

async function call(service: ReturnType<typeof createRecruitInterviews> | undefined, path: string, options: { method?: string; html?: boolean; cookie?: string | false; body?: string } = {}) {
  const req = Readable.from(options.body ? [options.body] : []) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET"; req.headers = { accept: options.html ? "text/html" : "application/json", origin: ORIGIN, "content-type": "application/json", ...(options.cookie === false ? {} : { cookie: `__Host-studenthub_session=${options.cookie ?? SESSION}` }) };
  let status = 0, payload = "", headers: Record<string, string> = {}, page: { status: number; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number, h: Record<string, string>) { status = code; headers = h; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitInterviews(req, fake as unknown as ServerResponse, service, ORIGIN, (s, _title, body) => { page = { status: s, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, payload, headers, page, json: payload ? JSON.parse(payload) as any : undefined };
}

test("REQINTDET_SHOW detail renders escaped request interview fields and its exact JSON projection", async () => {
  const { service, calls } = setup({ internal: true });
  const shown = await call(service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW.toUpperCase()}`, { html: true, cookie: STAFF });
  assert.equal(shown.status, 200);
  assert.ok(!shown.page!.body.includes("Shared <note>"), "REQINTDET_SHOW the shared note is escaped");
  for (const value of ["<h1>Noor &lt;lead&gt;</h1>", "Cook &lt;one&gt;", "Co &amp; Sons", "Store &lt;west&gt;", "2026-11-18 10:30 (Kuwait)", "45 min", "Video", "Room &lt;5&gt;", "Completed", "Passed · 4/5 · corrected (version 2)", "Shared &lt;note&gt;", `href="/recruit/requests/${REQUEST}/interviews"`]) assert.ok(shown.page!.body.includes(value), `REQINTDET_SHOW renders ${value}`);
  const json = await call(service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { cookie: STAFF });
  assert.deepEqual(Object.keys(json.json).sort(), ["interview", "request"], "REQINTDET_SHOW JSON has only request and interview");
  assert.deepEqual(json.json.request, { requestId: REQUEST, positionTitle: "Cook <one>", company: "Co & Sons", store: "Store <west>" });
  assert.equal(json.json.interview.internalNote, row.internal_note);
  assert.equal(json.json.interview.interviewId, INTERVIEW);
  assert.deepEqual(calls, [`forRequest:staff:${REQUEST}`, `forRequest:staff:${REQUEST}`]);
});

test("REQINTDET_READONLY detail has no controls and hides internal notes exactly with seesInternal", async () => {
  const company = setup();
  const guardedService = {
    ...company.service,
    async forRequest(session: string | undefined, requestId: string) {
      const result = await company.service.forRequest(session, requestId);
      if (result.status !== 200) return result;
      return { ...result, body: { ...result.body, interviews: result.body.interviews.map((interview) => ({ ...interview, internalNote: "Must stay private" })) } };
    },
  };
  const body = (await call(guardedService, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { html: true })).page!.body;
  assert.equal(/<form|<button|<input|<select|<textarea/i.test(body), false, "REQINTDET_READONLY the detail has no form or control");
  assert.equal(body.includes("Internal"), false, "REQINTDET_READONLY internal note is hidden without seesInternal");
  assert.equal("internalNote" in (await call(company.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`)).json.interview, false);
  const staff = setup({ internal: true });
  assert.ok((await call(staff.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { html: true, cookie: STAFF })).page!.body.includes("Internal: Internal &lt;note&gt;"));
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await call(company.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { method })).handled, false, `REQINTDET_READONLY ${method} falls through`);
  assert.equal((await call(company.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { method: "HEAD" })).status, 200);
});

test("REQINTDET_INHERITS selects only the requested interview from one forRequest read", async () => {
  const { service, calls } = setup();
  const unknown = await call(service, `/recruit/requests/${REQUEST}/interviews/${OTHER}`);
  const malformed = await call(service, `/recruit/requests/${REQUEST}/interviews/not-an-id`);
  const refused = setup({ refused: true });
  const denied = await call(refused.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`);
  assert.deepEqual([unknown.status, malformed.status, denied.status], [404, 404, 404], "REQINTDET_INHERITS unavailable interviews are 404");
  assert.deepEqual([unknown.payload, malformed.payload, denied.payload], [unknown.payload, unknown.payload, unknown.payload]);
  assert.deepEqual(calls, [`forRequest:company:${REQUEST}`], "REQINTDET_INHERITS one existing read and no mutation or list method");
  assert.deepEqual(refused.calls, [`forRequest:company:${REQUEST}`]);
  const detailPage = await call(service, `/recruit/requests/${OTHER}/interviews/${INTERVIEW}`, { html: true });
  const requestPage = await call(service, `/recruit/requests/${OTHER}/interviews`, { html: true });
  assert.equal(detailPage.page!.body, requestPage.page!.body, "REQINTDET_INHERITS HTML 404 is byte-identical to the request page");
});

test("REQINTDET_DENY missing sessions inherit request-page unauthorized answers", async () => {
  const { service, calls } = setup();
  const json = await call(service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { cookie: false });
  const page = await call(service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { cookie: false, html: true });
  assert.deepEqual([json.status, json.json, page.status, page.page!.body], [401, { error: "unauthorized" }, 401, ""]);
  assert.deepEqual(calls, []);
});

test("REQINTDET_UNAVAILABLE failures and missing configuration are generic 503 answers", async () => {
  const broken = setup({ throws: true });
  const json = await call(broken.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`);
  const page = await call(broken.service, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`, { html: true });
  assert.deepEqual([json.status, json.json, page.status], [503, { error: "recruit_unavailable" }, 503], "REQINTDET_UNAVAILABLE thrown reads are 503");
  assert.equal(json.payload.includes("private"), false);
  assert.equal((await call(undefined, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}`)).status, 503);
});

test("REQINTDET_PASSTHROUGH unrelated and deeper paths remain unhandled", async () => {
  const { service } = setup();
  for (const path of [`/recruit/requests/${REQUEST}`, `/recruit/requests/${REQUEST}/interviews/${INTERVIEW}/x`, `/organization/org/interviews`]) assert.equal((await call(service, path)).handled, false, `REQINTDET_PASSTHROUGH ${path}`);
});

test("REQINTDET_LINK each interview on the request's list links to a detail page that opens", async () => {
  const second = { ...row, id: OTHER, person_name: "Huda" };
  const { service } = setup({ rows: [row, second] });
  const list = await call(service, `/recruit/requests/${REQUEST}/interviews`, { html: true });
  assert.equal(list.status, 200);
  for (const [interviewId, heading] of [[INTERVIEW, "<h1>Noor &lt;lead&gt;</h1>"], [OTHER, "<h1>Huda</h1>"]] as const) {
    const href = `/recruit/requests/${REQUEST}/interviews/${interviewId}`;
    assert.ok(list.page!.body.includes(`href="${href}">Details</a>`), "REQINTDET_LINK each interview links to its detail page");
    const followed = await call(service, href, { html: true });
    assert.equal(followed.status, 200, `${href} opens`);
    assert.ok(followed.page!.body.includes(heading), `${href} shows ${heading}`);
  }
  const odd = setup({ rows: [{ ...row, id: "not-a-recruit-id" }] });
  const oddList = await call(odd.service, `/recruit/requests/${REQUEST}/interviews`, { html: true });
  assert.equal(oddList.status, 200);
  assert.equal(oddList.page!.body.includes(`/recruit/requests/${REQUEST}/interviews/not-a-recruit-id`), false, "REQINTDET_LINK no link for an id the detail route refuses");
});
