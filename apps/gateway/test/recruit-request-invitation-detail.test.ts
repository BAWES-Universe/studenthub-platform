import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitInvitations, handleRecruitInvitations, type RecruitInvitationsStore } from "../src/recruit/invitations-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "s".repeat(43);
const REQUEST = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_REQUEST = "223e4567-e89b-42d3-a456-426614174000";
const INVITATION = "823e4567-e89b-42d3-a456-426614174000";
const OTHER_INVITATION = "923e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
const rows = [
  { id: INVITATION, person_principal_id: "person-1", person_name: "A <B> & C", status: "accepted" as const, created_at: "2026-11-17T10:00:00.000Z", answered_at: "2026-11-18T11:30:00.000Z" },
  { id: OTHER_INVITATION, person_principal_id: "person-2", person_name: null, status: "sent" as const, created_at: "2026-11-19T12:00:00.000Z", answered_at: null },
];
let refused = false, throws = false;
const store: RecruitInvitationsStore = {
  forRequest: async (person, requestId) => { calls.push(`forRequest:${person}:${requestId}`); if (throws) throw new Error("private stack"); return refused || requestId !== REQUEST ? null : { imported: false, invitations: rows }; },
  mine: async () => { calls.push("mine"); return []; },
  answer: async () => { calls.push("answer"); return { kind: "not_found" }; },
  invite: async () => { calls.push("invite"); return { kind: "not_found" }; },
  withdraw: async () => { calls.push("withdraw"); return { kind: "not_found" }; },
  openMatches: async () => { calls.push("matches"); return { rows: [], more: false }; },
};
const sessions = { get: async (id: string) => id === SESSION ? { id, personId: "staff" } : undefined };
const service = createRecruitInvitations({ sessions, store });

async function call(path: string, options: { method?: string; html?: boolean; cookie?: string; service?: boolean; origin?: string | undefined } = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = { accept: options.html ? "text/html" : "application/json", cookie: options.cookie ?? `__Host-studenthub_session=${SESSION}`, origin: ORIGIN };
  let status = 0, payload = "", page: { status: number; body: string } | undefined;
  const response = { headersSent: false, writeHead(code: number) { status = code; response.headersSent = true; return response; }, end(chunk?: string) { payload = chunk ?? ""; return response; }, destroy() { return response; } };
  const handled = await handleRecruitInvitations(req, response as unknown as ServerResponse, options.service === false ? undefined : service, "origin" in options ? options.origin : ORIGIN, (s, _title, body) => { page = { status: s, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, body: page?.body ?? payload, json: payload ? JSON.parse(payload) as unknown : undefined };
}
const detail = (request = REQUEST, invitation = INVITATION) => `/recruit/staff/requests/${request}/invitations/${invitation}`;

test("REQINVDET_SHOW renders the selected invitation and returns only it as JSON", async () => {
  calls.length = 0;
  const shown = await call(detail(), { html: true });
  assert.equal(shown.status, 200);
  for (const value of ["<h1>A &lt;B&gt; &amp; C</h1>", "Accepted", '<time datetime="2026-11-17T10:00:00.000Z">2026-11-17 10:00</time>', '<time datetime="2026-11-18T11:30:00.000Z">2026-11-18 11:30</time>', `href="/recruit/staff/requests/${REQUEST}/invitations"`]) assert.ok(shown.body.includes(value), `REQINVDET_SHOW escaped page contains ${value}`);
  const unnamed = await call(detail(REQUEST, OTHER_INVITATION), { html: true });
  assert.ok(unnamed.body.includes("<h1>Unnamed person</h1>"), "REQINVDET_SHOW absent name uses Unnamed person");
  assert.equal(unnamed.body.includes("Answered <time"), false, "REQINVDET_SHOW unanswered invitation omits answered time");
  const json = await call(detail());
  assert.deepEqual(json.json, { requestId: REQUEST, invitation: { invitationId: INVITATION, personId: "person-1", personName: "A <B> & C", status: "accepted", invitedAt: "2026-11-17T10:00:00.000Z", answeredAt: "2026-11-18T11:30:00.000Z" } }, "REQINVDET_SHOW JSON has only requestId and selected invitation");
});

test("REQINVDET_READONLY detail has no controls and non-GET methods always fall through", async () => {
  const page = await call(detail(REQUEST, OTHER_INVITATION), { html: true });
  assert.equal(page.body.includes("<form"), false, "REQINVDET_READONLY detail page has no form");
  for (const method of ["HEAD", "POST", "PUT"]) for (const options of [{}, { cookie: "" }, { service: false }]) {
    calls.length = 0;
    assert.equal((await call(detail(), { method, ...options })).handled, false, `REQINVDET_READONLY ${method} falls through before dependencies`);
    assert.deepEqual(calls, [], `REQINVDET_READONLY ${method} reads nothing`);
  }
});

test("REQINVDET_INHERITS selects in memory from one existing request read", async () => {
  calls.length = 0;
  const selected = await call(detail(REQUEST, OTHER_INVITATION));
  assert.equal((selected.json as { invitation: { invitationId: string } }).invitation.invitationId, OTHER_INVITATION, "REQINVDET_INHERITS selects the asked invitation in memory");
  assert.deepEqual(calls, [`forRequest:staff:${REQUEST}`], "REQINVDET_INHERITS one forRequest read and no other service method");
  for (const [requestId, path, reads] of [[REQUEST, detail(REQUEST, "723e4567-e89b-42d3-a456-426614174000"), 1], [OTHER_REQUEST, detail(OTHER_REQUEST, INVITATION), 1], [REQUEST, detail(REQUEST, "bad-id"), 0]] as const) {
    refused = true;
    const referenceJson = await call(`/recruit/staff/requests/${requestId}/invitations`);
    const referenceHtml = await call(`/recruit/staff/requests/${requestId}/invitations`, { html: true });
    refused = false;
    calls.length = 0;
    const json = await call(path), html = await call(path, { html: true });
    assert.deepEqual([json.status, json.body], [referenceJson.status, referenceJson.body], "REQINVDET_INHERITS denied JSON is byte-identical to request 404");
    assert.deepEqual([html.status, html.body], [referenceHtml.status, referenceHtml.body], "REQINVDET_INHERITS denied HTML is byte-identical to request 404");
    assert.equal(calls.length, reads * 2, "REQINVDET_INHERITS malformed id skips the store and valid misses read once per page");
  }
});

test("REQINVDET_DENY inherits request invitation authentication", async () => {
  calls.length = 0;
  const requestJson = await call(`/recruit/staff/requests/${REQUEST}/invitations`, { cookie: "" });
  const requestHtml = await call(`/recruit/staff/requests/${REQUEST}/invitations`, { cookie: "", html: true });
  const json = await call(detail(), { cookie: "" }), html = await call(detail(), { cookie: "", html: true });
  assert.deepEqual([json.status, json.body], [requestJson.status, requestJson.body], "REQINVDET_DENY JSON matches request page exactly");
  assert.deepEqual([html.status, html.body], [requestHtml.status, requestHtml.body], "REQINVDET_DENY HTML matches request page exactly");
  assert.deepEqual(calls, [], "REQINVDET_DENY no store call");
});

test("REQINVDET_PASSTHROUGH existing paths remain owned and request rows link to detail", async () => {
  const list = await call(`/recruit/staff/requests/${REQUEST}/invitations`, { html: true });
  assert.ok(list.body.includes(`href="${detail()}"`), "REQINVDET_PASSTHROUGH request list links invitation detail");
  assert.ok(list.body.includes(`action="/recruit/staff/invitations/${OTHER_INVITATION}/withdraw"`), "REQINVDET_PASSTHROUGH withdraw form remains");
  for (const [path, method] of [[`/recruit/staff/requests/${REQUEST}/invitations`, "GET"], [`/recruit/staff/requests/${REQUEST}/invitations`, "POST"], [`/recruit/staff/invitations/${INVITATION}/withdraw`, "POST"], ["/recruit/invitations", "GET"], [`/recruit/invitations/${INVITATION}`, "GET"], [`/recruit/invitations/${INVITATION}/seen`, "POST"], [`/recruit/invitations/${INVITATION}/accept`, "POST"], [`/recruit/invitations/${INVITATION}/decline`, "POST"], ["/recruit/staff/matches", "GET"]] as const) assert.equal((await call(path, { method })).handled, true, `REQINVDET_PASSTHROUGH ${method} ${path} remains handled`);
  assert.equal((await call(`${detail()}/x`)).handled, false, "REQINVDET_PASSTHROUGH deeper path falls through");
});

test("REQINVDET_UNAVAILABLE request read failures and missing configuration are private 503s", async () => {
  throws = true;
  try {
    const json = await call(detail()), html = await call(detail(), { html: true });
    assert.deepEqual([json.status, json.json], [503, { error: "recruit_unavailable" }], "REQINVDET_UNAVAILABLE thrown read is unavailable");
    assert.equal(html.status === 503 && !html.body.includes("private stack") && !html.body.includes("A &lt;B&gt;"), true, "REQINVDET_UNAVAILABLE HTML reveals no failure or invitation");
  } finally { throws = false; }
  for (const options of [{ service: false }, { origin: undefined }]) assert.deepEqual([(await call(detail(), options)).status, (await call(detail(), { ...options, html: true })).status], [503, 503], "REQINVDET_UNAVAILABLE missing configuration is 503");
});
