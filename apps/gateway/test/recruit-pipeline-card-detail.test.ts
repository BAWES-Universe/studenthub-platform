import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitPipeline, handleRecruitPipeline, type RecruitPipeline, type RecruitPipelineStore } from "../src/recruit/pipeline-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "s".repeat(43);
const REQUEST = "123e4567-e89b-42d3-a456-426614174000", CARD = "223e4567-e89b-42d3-a456-426614174000";
const OTHER_CARD = "323e4567-e89b-42d3-a456-426614174000", FULLTIMER = "423e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];

const row = {
  request: { id: REQUEST, org_name: "Co <org>", store_name: "Store & Sons", position_title: "Cook > Lead", headcount: 1, status: "filling" as const, assigned_recruiter_principal_id: null, recruiter_name: null, assigned_at: null },
  cards: [
    { id: OTHER_CARD, person_principal_id: "other", person_name: "Other", stage: "suggested" as const, updated_at: "2026-01-01T00:00:00.000Z" },
    { id: CARD, person_principal_id: null, fulltimer_id: FULLTIMER, person_name: "Aisha <script>", stage: "contacted" as const, updated_at: "2026-02-01T00:00:00.000Z" },
  ],
  events: [
    { card_id: CARD, from_stage: "suggested" as const, to_stage: "contacted" as const, actor_name: "Recruiter & One", at: "2026-02-02T12:30:00.000Z" },
    { card_id: CARD, from_stage: null, to_stage: "suggested" as const, actor_name: null, at: "2026-02-01T10:15:00.000Z" },
  ],
  canAssign: true, canMove: true, canPlacePeople: true, recruiters: [],
};

function makeStore(view: RecruitPipelineStore["view"] = async (_principal, requestId) => {
  calls.push(`view:${requestId}`);
  return requestId === REQUEST ? row : null;
}): RecruitPipelineStore {
  return {
    view,
    assign: async () => { calls.push("assign"); return { kind: "not_found" }; },
    addCard: async () => { calls.push("addCard"); return { kind: "not_found" }; },
    addFulltimerCard: async () => { calls.push("addFulltimerCard"); return { kind: "not_found" }; },
    move: async () => { calls.push("move"); return { kind: "not_found" }; },
  };
}

const service = (store = makeStore()) => createRecruitPipeline({ sessions: { get: async (id) => id === SESSION ? { id, personId: "staff" } : undefined }, store });

async function call(path: string, options: { method?: string; html?: boolean; cookie?: string; service?: RecruitPipeline | null; origin?: string } = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = { cookie: options.cookie === undefined ? `__Host-studenthub_session=${SESSION}` : options.cookie, accept: options.html ? "text/html" : "application/json" };
  let status = 0, payload = "", headers: Record<string, string> = {}, page: { status: number; title: string; body: string } | undefined;
  const fake = { headersSent: false, writeHead(code: number, value: Record<string, string>) { status = code; headers = value; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const selectedService = options.service === null ? undefined : options.service ?? service();
  const handled = await handleRecruitPipeline(req, fake as unknown as ServerResponse, selectedService, options.origin === undefined ? ORIGIN : options.origin, (s, title, body) => { page = { status: s, title, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, headers, payload, json: payload ? JSON.parse(payload) as unknown : undefined, page };
}

test("PIPECARD_SHOW the selected full-timer card renders as HTML and JSON", async () => {
  calls.length = 0;
  const path = `/recruit/staff/requests/${REQUEST}/cards/${CARD.toUpperCase()}`;
  const shown = await call(path, { html: true });
  assert.equal(shown.status, 200);
  assert.ok(shown.page?.body.includes("<h1><a"), "PIPECARD_SHOW the person's escaped name is the heading");
  assert.equal(shown.page?.body.includes("Aisha <script>"), false, "PIPECARD_SHOW the person's name stays escaped");
  for (const value of ["Aisha &lt;script&gt;", "(full-timer)", `/recruit/staff/fulltimers/${FULLTIMER}`, "Contacted", "Cook &gt; Lead", "Co &lt;org&gt;", "Store &amp; Sons", `/recruit/staff/requests/${REQUEST}`, "Recruiter &amp; One"]) assert.ok(shown.page?.body.includes(value), `shows ${value}`);
  const first = shown.page!.body.indexOf("2026-02-01 10:15"), second = shown.page!.body.indexOf("2026-02-02 12:30");
  assert.ok(first >= 0 && second > first, "history is oldest first");
  assert.ok(shown.page?.body.includes('datetime="2026-02-01T10:15:00.000Z"'));
  assert.ok(shown.page?.body.includes("Suggested → Contacted"));
  const unnamedStore = makeStore(async () => ({ ...row, cards: [{ ...row.cards[1]!, person_name: null }] }));
  const unnamed = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html: true, service: service(unnamedStore) });
  assert.ok(unnamed.page?.body.includes(">Unnamed person</a> (full-timer)</h1>"));
  const json = await call(path);
  assert.equal(json.status, 200);
  assert.deepEqual(json.json, { request: { requestId: REQUEST, organizationName: row.request.org_name, storeName: row.request.store_name, positionTitle: row.request.position_title, headcount: 1, status: "filling", recruiter: null, assignedAt: null }, card: { cardId: CARD, personId: null, fulltimerId: FULLTIMER, personName: row.cards[1]!.person_name, stage: "contacted", allowedMoves: ["interviewing", "offered", "withdrawn"], history: [{ from: null, to: "suggested", actor: null, at: "2026-02-01T10:15:00.000Z" }, { from: "suggested", to: "contacted", actor: "Recruiter & One", at: "2026-02-02T12:30:00.000Z" }] } });
});

test("PIPECARD_LINK each pipeline card links to a detail page that opens", async () => {
  const pipeline = await call(`/recruit/staff/requests/${REQUEST}`, { html: true });
  assert.equal(pipeline.status, 200);
  for (const [cardId, heading] of [[CARD, "Aisha &lt;script&gt;"], [OTHER_CARD, "Other"]] as const) {
    const href = `/recruit/staff/requests/${REQUEST}/cards/${cardId}`;
    assert.ok(pipeline.page!.body.includes(`href="${href}">Details</a>`), "PIPECARD_LINK each pipeline card links to its detail page");
    const followed = await call(href, { html: true });
    assert.equal(followed.status, 200, `${href} opens`);
    assert.ok(followed.page!.body.includes(heading), `${href} shows ${heading}`);
  }
  const odd = makeStore(async () => ({ ...row, cards: [{ ...row.cards[0]!, id: "not-a-recruit-id" }], events: [] }));
  const oddPage = await call(`/recruit/staff/requests/${REQUEST}`, { html: true, service: service(odd) });
  assert.equal(oddPage.status, 200);
  assert.equal(oddPage.page!.body.includes(`/requests/${REQUEST}/cards/not-a-recruit-id`), false, "PIPECARD_LINK no link for an id the detail route refuses");
});

test("PIPECARD_READONLY the card detail has no forms or pipeline controls", async () => {
  const body = (await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html: true })).page!.body;
  assert.equal(/<form\b|<button\b|\/move\b|\/assign\b|Suggest a full-timer|Add a person/.test(body), false, "PIPECARD_READONLY no move forms render on detail");
  for (const method of ["HEAD", "POST", "PUT", "DELETE"]) assert.deepEqual((await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { method })).json, { error: "not_found" });
});

test("PIPECARD_INHERITS selects only the requested card from one authorized view", async () => {
  calls.length = 0;
  const selected = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`);
  assert.equal((selected.json as { card: { cardId: string } }).card.cardId, CARD, "PIPECARD_INHERITS the requested card is selected");
  assert.deepEqual(calls, [`view:${REQUEST}`], "only view is called once");
  for (const id of ["not-a-recruit-id", "523e4567-e89b-42d3-a456-426614174000"]) {
    calls.length = 0;
    const missing = await call(`/recruit/staff/requests/${REQUEST}/cards/${id}`);
    assert.deepEqual(missing.json, { error: "not_found" });
    assert.deepEqual(calls, id.startsWith("not-") ? [] : [`view:${REQUEST}`]);
  }
  const otherRequest = "623e4567-e89b-42d3-a456-426614174000";
  assert.deepEqual((await call(`/recruit/staff/requests/${otherRequest}/cards/${CARD}`)).json, { error: "not_found" });
  const pipeline404 = await call(`/recruit/staff/requests/${otherRequest}`, { html: true });
  const detail404 = await call(`/recruit/staff/requests/${otherRequest}/cards/${CARD}`, { html: true });
  assert.equal(detail404.page?.body, pipeline404.page?.body);
});

test("PIPECARD_DENY card detail inherits pipeline authentication responses", async () => {
  for (const html of [false, true]) {
    const pipeline = await call(`/recruit/staff/requests/${REQUEST}`, { html, cookie: "" });
    const detail = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html, cookie: "" });
    assert.deepEqual(html ? detail.page : { status: detail.status, payload: detail.payload }, html ? pipeline.page : { status: pipeline.status, payload: pipeline.payload });
  }
});

test("PIPECARD_PASSTHROUGH existing and deeper pipeline paths retain their dispatch", async () => {
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}`)).status, 200);
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}/x`)).handled, false);
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}/assign`, { method: "GET" })).status, 404);
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}/cards`, { method: "GET" })).status, 404);
  assert.equal((await call(`/recruit/staff/cards/${CARD}/move`, { method: "GET" })).status, 404);
});

test("PIPECARD_UNAVAILABLE detail reports view and configuration failures as unavailable", async () => {
  const throwing = service(makeStore(async () => { throw new Error("private stack marker"); }));
  for (const html of [false, true]) {
    const result = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html, service: throwing });
    assert.equal(result.status, 503, "PIPECARD_UNAVAILABLE a thrown view remains 503");
    assert.equal((result.page?.body ?? result.payload).includes("private stack marker"), false);
    const absentService = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html, service: null });
    assert.equal(absentService.status, 503);
    const absentOrigin = await call(`/recruit/staff/requests/${REQUEST}/cards/${CARD}`, { html, origin: "" });
    assert.equal(absentOrigin.status, 503);
  }
});

test("PIPE_IMPORTED an imported request's page says it is legacy history and offers no add, move or assign", async () => {
  const store = makeStore(async () => ({ ...row, request: { ...row.request, imported: true }, canAssign: false, canMove: false, recruiters: [{ principal_id: "r1", name: "R" }] }));
  const shown = await call(`/recruit/staff/requests/${REQUEST}`, { html: true, service: service(store) });
  assert.equal(shown.status, 200);
  assert.ok(shown.page?.body.includes("Imported from legacy StudentHub. This is read-only history"));
  for (const action of ["/assign\"", "/cards\"", "/move\""]) assert.ok(!shown.page?.body.includes(action), `no ${action} form`);
  const json = await call(`/recruit/staff/requests/${REQUEST}`, { service: service(store) });
  assert.equal((json.json as { request: { imported?: boolean } }).request.imported, true);
  assert.equal((json.json as { request: { legacyRecruiter?: unknown } }).request.legacyRecruiter, null);
  // The recruiter legacy recorded is shown for the record, never as the request's recruiter.
  const withRecruiter = makeStore(async () => ({ ...row, request: { ...row.request, imported: true, legacy_recruiter_name: "Legacy & Recruiter", legacy_recruiter_at: "2024-03-01T06:30:00.000Z", legacy_recruiter_present: true }, canAssign: false, canMove: false }));
  const recorded = await call(`/recruit/staff/requests/${REQUEST}`, { html: true, service: service(withRecruiter) });
  assert.ok(recorded.page?.body.includes("Recruiter in legacy: Legacy &amp; Recruiter (assigned 2024-03-01 06:30), for the record only."));
  assert.ok(recorded.page?.body.includes("<p>Recruiter: No recruiter yet</p>"), "no live recruiter");
  const recordedJson = (await call(`/recruit/staff/requests/${REQUEST}`, { service: service(withRecruiter) })).json as { request: { recruiter: unknown; legacyRecruiter: unknown } };
  assert.deepEqual([recordedJson.request.recruiter, recordedJson.request.legacyRecruiter], [null, { name: "Legacy & Recruiter", assignedAt: "2024-03-01T06:30:00.000Z", present: true }]);
  // A recruiter who still exists but has no name is not called gone; only one deleted here is.
  for (const [present, text] of [[true, "Recruiter in legacy: name unavailable (assigned"], [false, "Recruiter in legacy: a person no longer here (assigned"]] as const) {
    const unnamed = makeStore(async () => ({ ...row, request: { ...row.request, imported: true, legacy_recruiter_name: null, legacy_recruiter_at: "2024-03-01T06:30:00.000Z", legacy_recruiter_present: present }, canAssign: false, canMove: false }));
    const page = (await call(`/recruit/staff/requests/${REQUEST}`, { html: true, service: service(unnamed) })).page?.body ?? "";
    assert.ok(page.includes(text), text);
    assert.equal(((await call(`/recruit/staff/requests/${REQUEST}`, { service: service(unnamed) })).json as { request: { legacyRecruiter: { present: boolean } } }).request.legacyRecruiter.present, present);
  }
  const native = await call(`/recruit/staff/requests/${REQUEST}`, { html: true });
  assert.ok(!native.page?.body.includes("Imported from legacy"));
  // A native request keeps the JSON shape it had before 0462: no imported key at all.
  const nativeJson = await call(`/recruit/staff/requests/${REQUEST}`, {});
  assert.equal(nativeJson.status, 200);
  assert.equal(Object.hasOwn((nativeJson.json as { request: object }).request, "imported"), false);
});

test("PIPE_IMPORTED_CARD an imported card says what legacy recorded, on the pipeline and on its own page", async () => {
  const imported = { ...row, request: { ...row.request, imported: true }, canMove: false,
    cards: [{ ...row.cards[1]!, stage: "offered" as const, legacy_status: 3, legacy_at: "2024-03-01T07:00:00.000Z" }], events: [] };
  const store = makeStore(async () => imported);
  for (const path of [`/recruit/staff/requests/${REQUEST}`, `/recruit/staff/requests/${REQUEST}/cards/${CARD}`]) {
    const shown = await call(path, { html: true, service: service(store) });
    assert.equal(shown.status, 200);
    const body = shown.page?.body ?? "";
    assert.ok(body.includes('Imported from legacy StudentHub (read-only). Legacy status: Accepted by company. Suggestion created on <time datetime="2024-03-01T07:00:00.000Z">2024-03-01 07:00</time>.'), path);
    // The suggestion's date is never presented as the date of the company's decision.
    assert.ok(!/(Accepted|Rejected) by company on /.test(body), `${path} does not date the decision`);
    assert.ok(!shown.page?.body.includes("/move\""), `${path} offers no move`);
  }
});
