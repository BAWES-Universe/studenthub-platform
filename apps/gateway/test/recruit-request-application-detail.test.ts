import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitRequestApplications, handleRecruitRequestApplications, type RecruitRequestApplications, type RecruitRequestApplicationsStore } from "../src/recruit/request-applications-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "a".repeat(43);
const REQ = "223e4567-e89b-42d3-a456-426614174000", OTHER_REQ = "323e4567-e89b-42d3-a456-426614174000";
const APP = "a23e4567-e89b-42d3-a456-426614174000", ACCEPTED = "b23e4567-e89b-42d3-a456-426614174000", UNNAMED = "c23e4567-e89b-42d3-a456-426614174000", OTHER_APP = "d23e4567-e89b-42d3-a456-426614174000", CARD = "e23e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];
let who = "company", throwRead = false;
const rows = [
  { id: APP, person_principal_id: "noor", person_name: "Noor <N> & Co", status: "applied" as const, created_at: "2026-11-17T09:00:00Z", decided_at: null, card_id: null },
  { id: ACCEPTED, person_principal_id: "amal", person_name: "Amal", status: "accepted" as const, created_at: "2026-11-18T10:00:00Z", decided_at: "2026-11-19T11:30:00Z", card_id: CARD },
  { id: UNNAMED, person_principal_id: "unknown", person_name: null, status: "rejected" as const, created_at: "2026-11-20T12:00:00Z", decided_at: "2026-11-21T13:00:00Z", card_id: null },
];
const store: RecruitRequestApplicationsStore = {
  board: async () => { calls.push("board"); return null; },
  openRequest: async () => { calls.push("request"); return null; },
  apply: async () => { calls.push("apply"); return { kind: "not_found" }; },
  forRequest: async (person, id) => {
    calls.push(`forRequest:${person}:${id}`);
    if (throwRead) throw new Error("private failure");
    if (person === "stranger") return null;
    if (id === REQ) return { canDecide: person === "company", applications: rows };
    if (id === OTHER_REQ) return { canDecide: true, applications: [{ ...rows[0]!, id: OTHER_APP }] };
    return null;
  },
  decide: async () => { calls.push("decide"); return { kind: "not_found" }; },
};
const service = createRecruitRequestApplications({ sessions: { get: async (id) => (id === SESSION ? { id, personId: who } : undefined) }, store });

type Options = { method?: string; html?: boolean; cookie?: boolean; service?: RecruitRequestApplications | null; origin?: string };
async function call(path: string, options: Options = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = options.cookie === false ? {} : { cookie: `__Host-studenthub_session=${SESSION}` };
  let status = 0, payload = "", page: { status: number; title: string; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number) { status = code; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const handled = await handleRecruitRequestApplications(req, fake as unknown as ServerResponse, options.service === null ? undefined : options.service ?? service, options.origin === undefined ? ORIGIN : options.origin, (s, title, body) => { page = { status: s, title, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, json: payload ? JSON.parse(payload) as Record<string, unknown> : undefined, page };
}
const detail = (applicationId = APP, requestId = REQ) => `/recruit/requests/${requestId}/applications/${applicationId}`;

test("REQAPPDET_SHOW the detail page and JSON show only the selected escaped application", async () => {
  calls.length = 0; who = "company";
  const shown = await call(detail(), { html: true });
  assert.equal(shown.status, 200);
  assert.equal(shown.page!.body.includes("Noor <N> & Co"), false, "REQAPPDET_SHOW escapes the person's name");
  for (const text of ["<h1>Noor &lt;N&gt; &amp; Co", "<span class=\"badge\">Applied</span>", '<time datetime="2026-11-17T09:00:00.000Z">2026-11-17 09:00</time>', `href="/recruit/requests/${REQ}/applications">Back to applicants`])
    assert.ok(shown.page!.body.includes(text), `REQAPPDET_SHOW page contains ${text}`);
  const accepted = (await call(detail(ACCEPTED), { html: true })).page!.body;
  assert.ok(accepted.includes('<time datetime="2026-11-19T11:30:00.000Z">2026-11-19 11:30</time>'), "REQAPPDET_SHOW renders the decided time");
  assert.ok(accepted.includes(`href="/recruit/requests/${REQ}/interviews">Interviews`), "REQAPPDET_SHOW accepted card links to interviews");
  assert.ok((await call(detail(UNNAMED), { html: true })).page!.body.includes("<h1>Unnamed person"), "REQAPPDET_SHOW supplies the absent name");
  const json = await call(detail());
  assert.deepEqual(json.json, { requestId: REQ, application: { applicationId: APP, personId: "noor", personName: "Noor <N> & Co", status: "applied", appliedAt: "2026-11-17T09:00:00.000Z", decidedAt: null, cardId: null } }, "REQAPPDET_SHOW JSON has only requestId and the unchanged application");
});

test("REQAPPDET_READONLY detail is read-only for every caller and non-GET methods fall through", async () => {
  who = "company";
  for (const applicationId of [APP, ACCEPTED, UNNAMED]) {
    const body = (await call(detail(applicationId), { html: true })).page!.body;
    assert.equal(body.includes("<form"), false, "REQAPPDET_READONLY has no form even for a decider");
    assert.equal(body.includes("/accept"), false, "REQAPPDET_READONLY has no accept control");
    assert.equal(body.includes("/reject"), false, "REQAPPDET_READONLY has no reject control");
  }
  for (const method of ["HEAD", "POST"]) for (const configured of [true, false]) for (const cookie of [true, false]) {
    calls.length = 0;
    const result = await call(detail(), { method, cookie, service: configured ? service : null, origin: configured ? ORIGIN : "" });
    assert.equal(result.handled, false, `REQAPPDET_READONLY ${method} falls through before dependencies`);
    assert.deepEqual(calls, [], "REQAPPDET_READONLY non-GET does no work");
  }
});

test("REQAPPDET_INHERITS selects in memory through one existing forRequest read and hides all other applications", async () => {
  who = "company";
  for (const [path, expectedCall] of [[detail(ACCEPTED.toUpperCase()), `forRequest:company:${REQ}`], [detail(OTHER_APP), `forRequest:company:${REQ}`], [detail(APP, OTHER_REQ), `forRequest:company:${OTHER_REQ}`]] as const) {
    calls.length = 0;
    const result = await call(path);
    assert.equal(result.status, path.includes(ACCEPTED.toUpperCase()) ? 200 : 404, "REQAPPDET_INHERITS returns only the application selected from that request");
    if (result.status === 200) assert.equal((result.json!.application as { applicationId: string }).applicationId, ACCEPTED, "REQAPPDET_INHERITS returns only the application selected from that request");
    assert.deepEqual(calls, [expectedCall], "REQAPPDET_INHERITS uses forRequest exactly once and no other service method");
  }
  calls.length = 0;
  assert.equal((await call(detail("not-an-id"))).status, 404, "REQAPPDET_INHERITS malformed application id is not found");
  assert.deepEqual(calls, [], "REQAPPDET_INHERITS malformed application id never reads the store");
  who = "stranger"; calls.length = 0;
  assert.equal((await call(detail())).status, 404, "REQAPPDET_INHERITS a refused request hides its applications");
  assert.deepEqual(calls, [`forRequest:stranger:${REQ}`], "REQAPPDET_INHERITS refusal still uses one existing read");
});

test("REQAPPDET_DENY missing sessions receive the applicants-page unauthorized response", async () => {
  calls.length = 0; who = "company";
  const listJson = await call(`/recruit/requests/${REQ}/applications`, { cookie: false });
  const detailJson = await call(detail(), { cookie: false });
  assert.deepEqual([detailJson.status, detailJson.json], [listJson.status, listJson.json], "REQAPPDET_DENY JSON is byte-equivalent in status and body");
  const listHtml = await call(`/recruit/requests/${REQ}/applications`, { cookie: false, html: true });
  const detailHtml = await call(detail(), { cookie: false, html: true });
  assert.deepEqual(detailHtml.page, listHtml.page, "REQAPPDET_DENY HTML is byte-identical to applicants unauthorized");
  assert.deepEqual(calls, [], "REQAPPDET_DENY never calls the store");
});

test("REQAPPDET_PASSTHROUGH existing paths and deeper paths retain ownership while applicant rows link to detail", async () => {
  who = "company";
  assert.equal((await call(`/recruit/requests/${REQ}/applications`, { html: true })).page!.body.includes(`href="${detail()}">Noor &lt;N&gt; &amp; Co</a>`), true, "REQAPPDET_PASSTHROUGH applicant list links to detail");
  for (const path of [`${detail()}/x`, `/recruit/requests/${REQ}`, "/recruit/open-requests/x/y"]) assert.equal((await call(path)).handled, false, `REQAPPDET_PASSTHROUGH ${path} falls through`);
  assert.equal((await call("/recruit/open-requests")).handled, true);
  assert.equal((await call(`/recruit/open-requests/${REQ}`)).handled, true);
  assert.equal((await call(`/recruit/open-requests/${REQ}/apply`, { method: "POST" })).handled, true);
  assert.equal((await call(`/recruit/request-applications/${APP}/accept`, { method: "POST" })).handled, true);
  assert.equal((await call(`/recruit/request-applications/${APP}/reject`, { method: "POST" })).handled, true);
});

test("REQAPPDET_UNAVAILABLE detail uses the applicants-page unavailable response without leaking failures", async () => {
  who = "company"; throwRead = true;
  try {
    const listJson = await call(`/recruit/requests/${REQ}/applications`), detailJson = await call(detail());
    assert.deepEqual([detailJson.status, detailJson.json], [503, { error: "recruit_unavailable" }], "REQAPPDET_UNAVAILABLE thrown JSON matches applicants 503");
    assert.deepEqual([detailJson.status, detailJson.json], [listJson.status, listJson.json], "REQAPPDET_UNAVAILABLE thrown JSON matches applicants 503");
    const listHtml = await call(`/recruit/requests/${REQ}/applications`, { html: true }), detailHtml = await call(detail(), { html: true });
    assert.deepEqual(detailHtml.page, listHtml.page, "REQAPPDET_UNAVAILABLE thrown HTML matches applicants 503");
    assert.equal(detailHtml.page!.body.includes("private failure"), false, "REQAPPDET_UNAVAILABLE never exposes a stack or exception");
  } finally { throwRead = false; }
  const missingJson = await call(detail(), { service: null, origin: "" });
  assert.deepEqual([missingJson.status, missingJson.json], [503, { error: "recruit_unavailable" }], "REQAPPDET_UNAVAILABLE missing configuration is 503");
  const missingHtml = await call(detail(), { html: true, service: null, origin: "" });
  assert.equal(missingHtml.status, 503, "REQAPPDET_UNAVAILABLE missing configuration has the HTML 503");
});
