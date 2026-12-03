import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitChecklist, handleRecruitChecklist, type RecruitChecklistStore } from "../src/recruit/checklist-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "s".repeat(43);
const REQUEST = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_REQUEST = "223e4567-e89b-42d3-a456-426614174000";
const NOTE = "323e4567-e89b-42d3-a456-426614174000";
const OTHER_NOTE = "423e4567-e89b-42d3-a456-426614174000";
const ITEM = "523e4567-e89b-42d3-a456-426614174000";
const calls: string[] = [];

const requestNotes = {
  title: "Role <lead>",
  items: [{ id: ITEM, name_en: "Screen <step>", name_ar: null, required: true, sort_order: 1 }],
  doneItemIds: [ITEM], cards: [],
  notes: [
    { id: OTHER_NOTE, card_id: null, person_name: null, checklist_item_id: null, checklist_name: null, note_type: "email" as const, note_text: "first", author_name: null, created_at: "2026-11-16T08:00:00.000Z", updated_at: "2026-11-16T08:00:00.000Z" },
    { id: NOTE, card_id: "card", person_name: "Person <one>", checklist_item_id: ITEM, checklist_name: "Screen <step>", note_type: "phone_call" as const, note_text: "Talked <script>&", author_name: "Author <two>", created_at: "2026-11-17T10:00:00.000Z", updated_at: "2026-11-17T11:00:00.000Z" },
  ],
};

function makeStore(mode: "normal" | "throw" = "normal"): RecruitChecklistStore {
  const unexpected = async (name: string): Promise<never> => { calls.push(name); throw new Error(`unexpected ${name}`); };
  return {
    items: async () => unexpected("items"), createItem: async () => unexpected("createItem"), updateItem: async () => unexpected("updateItem"), removeItem: async () => unexpected("removeItem"),
    addNote: async () => unexpected("addNote"), editNote: async () => unexpected("editNote"), removeNote: async () => unexpected("removeNote"),
    requestNotes: async (_principal, requestId) => { calls.push(`requestNotes:${requestId}`); if (mode === "throw") throw new Error("private store failure"); return requestId === REQUEST ? requestNotes : null; },
  };
}

type CallOptions = { method?: string; html?: boolean; cookie?: string; service?: ReturnType<typeof createRecruitChecklist>; configured?: boolean; origin?: string };
async function call(path: string, options: CallOptions = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = { accept: options.html ? "text/html" : "application/json", cookie: options.cookie === undefined ? `__Host-studenthub_session=${SESSION}` : options.cookie };
  let status = 0, payload = "", responseHeaders: Record<string, string> = {}, page: { status: number; title: string; body: string } | undefined;
  const res = { headersSent: false, writeHead(code: number, headers: Record<string, string>) { status = code; responseHeaders = headers; res.headersSent = true; return res; }, end(chunk?: string) { payload = chunk ?? ""; return res; }, destroy() { return res; } };
  const service = options.configured === false ? undefined : options.service ?? createRecruitChecklist({ sessions: { get: async (id) => id === SESSION ? { id, personId: "reader" } : undefined }, store: makeStore() });
  const handled = await handleRecruitChecklist(req, res as unknown as ServerResponse, service, options.origin === undefined ? ORIGIN : options.origin, (s, title, body) => { page = { status: s, title, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, headers: responseHeaders, json: payload ? JSON.parse(payload) as unknown : undefined, page };
}

test("REQNOTEDET_SHOW detail HTML escapes and shows the selected note; JSON is narrowly shaped", async () => {
  calls.length = 0;
  const result = await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { html: true });
  assert.equal(result.status, 200);
  const body = result.page!.body;
  for (const value of ["Role &lt;lead&gt;", "Phone call", "Screen &lt;step&gt;", "Person &lt;one&gt;", "Author &lt;two&gt;", '<time datetime="2026-11-17T10:00:00.000Z">2026-11-17 10:00</time>', "(edited)", "Talked &lt;script&gt;&amp;", `/recruit/staff/requests/${REQUEST}/notes`]) assert.ok(body.includes(value), `REQNOTEDET_SHOW renders escaped detail: ${value}`);
  for (const raw of ["Role <lead>", "Screen <step>", "Person <one>", "Author <two>", "Talked <script>&"]) assert.equal(body.includes(raw), false, `REQNOTEDET_SHOW escapes ${raw}`);
  const json = (await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`)).json;
  assert.deepEqual(json, { requestId: REQUEST, title: "Role <lead>", note: { noteId: NOTE, type: "phone_call", text: "Talked <script>&", cardId: "card", personName: "Person <one>", checklistItemId: ITEM, checklistName: "Screen <step>", author: "Author <two>", createdAt: "2026-11-17T10:00:00.000Z", edited: true } }, "REQNOTEDET_SHOW JSON contains only requestId, title and unchanged note");
  assert.deepEqual(calls, [`requestNotes:${REQUEST}`, `requestNotes:${REQUEST}`]);
});

test("REQNOTEDET_READONLY detail is form-free and only GET is served", async () => {
  calls.length = 0;
  const body = (await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { html: true })).page!.body;
  assert.equal(/<form\b|add-note|\/edit|\/remove/.test(body), false, "REQNOTEDET_READONLY renders no form or mutation control");
  for (const method of ["HEAD", "POST", "PUT"]) {
    const result = await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { method });
    assert.deepEqual([result.handled, result.status, calls.length], [false, 0, 1], `REQNOTEDET_READONLY ${method} retains bound-head passthrough behavior`);
  }
});

test("REQNOTEDET_INHERITS selects in memory from one authorized request notes read", async () => {
  calls.length = 0;
  const selected = (await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`)).json as { note: { noteId: string } };
  assert.equal(selected.note.noteId, NOTE, "REQNOTEDET_INHERITS selects the asked note rather than the first note");
  assert.deepEqual(calls, [`requestNotes:${REQUEST}`], "REQNOTEDET_INHERITS reads request notes exactly once and calls no write service");
  for (const [requestId, noteId] of [[REQUEST, "623e4567-e89b-42d3-a456-426614174000"], [OTHER_REQUEST, NOTE]]) {
    calls.length = 0;
    assert.deepEqual((await call(`/recruit/staff/requests/${requestId}/notes/${noteId}`)).json, { error: "not_found" });
    assert.deepEqual(calls, [`requestNotes:${requestId}`]);
  }
  calls.length = 0;
  assert.deepEqual((await call(`/recruit/staff/requests/${REQUEST}/notes/not-an-id`)).json, { error: "not_found" });
  assert.deepEqual(calls, [], "REQNOTEDET_INHERITS malformed note ids cause no notes read");
  const detail404 = await call(`/recruit/staff/requests/${OTHER_REQUEST}/notes/${NOTE}`, { html: true });
  const list404 = await call(`/recruit/staff/requests/${OTHER_REQUEST}/notes`, { html: true });
  assert.deepEqual(detail404.page, list404.page, "REQNOTEDET_INHERITS refused request and unknown note share the list's HTML 404");
});

test("REQNOTEDET_DENY missing sessions match request notes for HTML and JSON", async () => {
  for (const html of [false, true]) {
    const detail = await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { html, cookie: "" });
    const list = await call(`/recruit/staff/requests/${REQUEST}/notes`, { html, cookie: "" });
    assert.deepEqual(html ? detail.page : [detail.status, detail.json], html ? list.page : [list.status, list.json]);
  }
});

test("REQNOTEDET_PASSTHROUGH unrelated and deeper paths retain their dispatch behavior", async () => {
  calls.length = 0;
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}`)).handled, false);
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}/x`)).handled, false);
  assert.equal((await call(`/recruit/staff/requests/${REQUEST}/notes`, { method: "POST" })).status, 403);
  assert.equal((await call(`/recruit/staff/notes/${NOTE}/edit`, { method: "POST" })).status, 403);
  assert.deepEqual(calls, [], "REQNOTEDET_PASSTHROUGH detail dispatch does not claim or call unrelated paths");
});

test("REQNOTEDET_UNAVAILABLE thrown reads and missing configuration are 503 without leaks", async () => {
  calls.length = 0;
  const throwing = createRecruitChecklist({ sessions: { get: async () => ({ id: SESSION, personId: "reader" }) }, store: makeStore("throw") });
  const result = await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { service: throwing });
  assert.deepEqual([result.status, result.json], [503, { error: "recruit_unavailable" }], "REQNOTEDET_UNAVAILABLE a thrown notes read is 503");
  assert.equal(JSON.stringify(result).includes("private store failure"), false);
  assert.deepEqual((await call(`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, { configured: false })).json, { error: "recruit_unavailable" });
});
