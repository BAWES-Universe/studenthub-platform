import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitChecklist, handleRecruitChecklist, type RecruitChecklistStore } from "../src/recruit/checklist-http.js";

const ORIGIN = "https://studenthub.example.invalid", SESSION = "s".repeat(43);
const ITEM = "523e4567-e89b-42d3-a456-426614174abc", OPTIONAL = "623e4567-e89b-42d3-a456-426614174def";
const REQUEST = "123e4567-e89b-42d3-a456-426614174000", NOTE = "323e4567-e89b-42d3-a456-426614174000";
const rows = [
  { id: OPTIONAL, name_en: "Optional", name_ar: null, required: false, sort_order: 9 },
  { id: ITEM, name_en: "Check <visa> & passport", name_ar: "تدقيق <الطلب>", required: true, sort_order: 3 },
];
const calls: string[] = [];

function makeStore(mode: "normal" | "null" | "throw" = "normal"): RecruitChecklistStore {
  const unexpected = async (name: string): Promise<never> => { calls.push(name); throw new Error(`unexpected ${name}`); };
  return {
    items: async () => { calls.push("items"); if (mode === "throw") throw new Error("private store failure"); return mode === "null" ? null : rows; },
    createItem: async () => unexpected("createItem"), updateItem: async () => unexpected("updateItem"), removeItem: async () => unexpected("removeItem"),
    requestNotes: async () => unexpected("requestNotes"), addNote: async () => unexpected("addNote"), editNote: async () => unexpected("editNote"), removeNote: async () => unexpected("removeNote"),
  };
}

type Options = { method?: string; html?: boolean; cookie?: string; service?: ReturnType<typeof createRecruitChecklist>; configured?: boolean; origin?: string };
async function call(path: string, options: Options = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = options.method ?? "GET";
  req.headers = { accept: options.html ? "text/html" : "application/json", cookie: options.cookie === undefined ? `__Host-studenthub_session=${SESSION}` : options.cookie };
  let status = 0, payload = "", page: { status: number; title: string; body: string } | undefined;
  const res = { headersSent: false, writeHead(code: number) { status = code; res.headersSent = true; return res; }, end(chunk?: string) { payload = chunk ?? ""; return res; }, destroy() { return res; } };
  const service = options.configured === false ? undefined : options.service ?? createRecruitChecklist({ sessions: { get: async (id) => id === SESSION ? { id, personId: "admin" } : undefined }, store: makeStore() });
  const handled = await handleRecruitChecklist(req, res as unknown as ServerResponse, service, options.origin === undefined ? ORIGIN : options.origin, (s, title, body) => { page = { status: s, title, body }; }, options.html ?? false);
  return { handled, status: page?.status ?? status, json: payload ? JSON.parse(payload) as unknown : undefined, page };
}

test("CHECKSTEP_SHOW detail HTML escapes and shows the selected step; JSON is narrowly shaped", async () => {
  calls.length = 0;
  const result = await call(`/recruit/admin/checklist/${ITEM}`, { html: true });
  assert.equal(result.status, 200);
  const body = result.page!.body;
  for (const value of ["<h1>Check &lt;visa&gt; &amp; passport", '<span dir="rtl" lang="ar">تدقيق &lt;الطلب&gt;</span>', "Required", "Order: 3", 'href="/recruit/admin/checklist"']) assert.ok(body.includes(value), `CHECKSTEP_SHOW renders escaped detail: ${value}`);
  for (const raw of ["Check <visa> & passport", "تدقيق <الطلب>"]) assert.equal(body.includes(raw), false, `CHECKSTEP_SHOW escapes ${raw}`);
  const json = (await call(`/recruit/admin/checklist/${ITEM}`)).json;
  assert.deepEqual(json, { item: { itemId: ITEM, nameEn: "Check <visa> & passport", nameAr: "تدقيق <الطلب>", required: true, sortOrder: 3 } }, "CHECKSTEP_SHOW JSON contains only the unchanged item");
  const optional = (await call(`/recruit/admin/checklist/${OPTIONAL}`, { html: true })).page!.body;
  assert.ok(optional.includes("Optional") && optional.includes("Order: 9"), "CHECKSTEP_SHOW renders an optional step without Arabic");
  assert.equal(optional.includes('lang="ar"'), false);
});

test("CHECKSTEP_READONLY detail is form-free and only GET is served", async () => {
  calls.length = 0;
  const body = (await call(`/recruit/admin/checklist/${ITEM}`, { html: true })).page!.body;
  assert.equal(/<form\b|<input\b|<button\b|\/update|\/remove|\/create/.test(body), false, "CHECKSTEP_READONLY renders no form, field or mutation control");
  for (const method of ["HEAD", "POST", "PUT"]) for (const configured of [true, false]) {
    const result = await call(`/recruit/admin/checklist/${ITEM}`, { method, configured, cookie: configured ? undefined : "" });
    assert.deepEqual([result.handled, result.status], [false, 0], `CHECKSTEP_READONLY ${method} retains bound-head passthrough behavior`);
  }
  assert.deepEqual(calls, ["items"]);
});

test("CHECKSTEP_INHERITS selects in memory from one authorized checklist read", async () => {
  calls.length = 0;
  const selected = (await call(`/recruit/admin/checklist/${ITEM.toUpperCase()}`)).json as { item?: { itemId: string } };
  assert.equal(selected.item?.itemId, ITEM, "CHECKSTEP_INHERITS selects the asked item rather than the first item and lower-cases its id");
  assert.deepEqual(calls, ["items"], "CHECKSTEP_INHERITS reads items exactly once and calls no other service");
  calls.length = 0;
  assert.deepEqual((await call("/recruit/admin/checklist/723e4567-e89b-42d3-a456-426614174000")).json, { error: "not_found" });
  assert.deepEqual(calls, ["items"]);
  calls.length = 0;
  assert.deepEqual((await call("/recruit/admin/checklist/not-an-id")).json, { error: "not_found" });
  assert.deepEqual(calls, [], "CHECKSTEP_INHERITS malformed item ids cause no items read");
  const refused = createRecruitChecklist({ sessions: { get: async () => ({ id: SESSION, personId: "admin" }) }, store: makeStore("null") });
  const detail404 = await call(`/recruit/admin/checklist/${ITEM}`, { html: true, service: refused });
  const list404 = await call("/recruit/admin/checklist", { html: true, service: refused });
  assert.deepEqual(detail404.page, list404.page, "CHECKSTEP_INHERITS refused and unknown details share the checklist HTML 404");
  assert.deepEqual((await call("/recruit/admin/checklist/create")).json, { error: "not_found" }, "CHECKSTEP_INHERITS create keeps its GET precedence");
});

test("CHECKSTEP_DENY missing sessions match the checklist for HTML and JSON", async () => {
  calls.length = 0;
  for (const html of [false, true]) {
    const detail = await call(`/recruit/admin/checklist/${ITEM}`, { html, cookie: "" });
    const list = await call("/recruit/admin/checklist", { html, cookie: "" });
    assert.deepEqual(html ? detail.page : [detail.status, detail.json], html ? list.page : [list.status, list.json], "CHECKSTEP_DENY detail matches checklist denial");
  }
  assert.deepEqual(calls, [], "CHECKSTEP_DENY reaches no store");
});

test("CHECKSTEP_PASSTHROUGH existing paths retain dispatch and checklist steps gain detail links", async () => {
  const admin = (await call("/recruit/admin/checklist", { html: true })).page!.body;
  assert.ok(admin.includes(`href="/recruit/admin/checklist/${ITEM}"`), "CHECKSTEP_PASSTHROUGH checklist links to the step detail");
  for (const value of [`action="/recruit/admin/checklist/${ITEM}/update"`, `action="/recruit/admin/checklist/${ITEM}/remove"`, 'action="/recruit/admin/checklist/create"']) assert.ok(admin.includes(value));
  for (const [path, method, handled] of [
    ["/recruit/admin/checklist", "GET", true], ["/recruit/admin/checklist/create", "POST", true],
    [`/recruit/admin/checklist/${ITEM}/update`, "GET", true], [`/recruit/admin/checklist/${ITEM}/update`, "POST", true],
    [`/recruit/admin/checklist/${ITEM}/remove`, "GET", true], [`/recruit/admin/checklist/${ITEM}/remove`, "POST", true],
    [`/recruit/staff/requests/${REQUEST}/notes`, "GET", true], [`/recruit/staff/requests/${REQUEST}/notes`, "POST", true],
    [`/recruit/staff/requests/${REQUEST}/notes/${NOTE}`, "GET", true], [`/recruit/staff/notes/${NOTE}/edit`, "POST", true], [`/recruit/staff/notes/${NOTE}/remove`, "POST", true],
    [`/recruit/admin/checklist/${ITEM}/x`, "GET", false],
  ] as const) assert.equal((await call(path, { method })).handled, handled, `CHECKSTEP_PASSTHROUGH ${method} ${path}`);
});

test("CHECKSTEP_UNAVAILABLE thrown reads and missing configuration match checklist 503s without leaks", async () => {
  const throwing = createRecruitChecklist({ sessions: { get: async () => ({ id: SESSION, personId: "admin" }) }, store: makeStore("throw") });
  for (const html of [false, true]) {
    const detail = await call(`/recruit/admin/checklist/${ITEM}`, { html, service: throwing });
    const list = await call("/recruit/admin/checklist", { html, service: throwing });
    assert.deepEqual(html ? detail.page : [detail.status, detail.json], html ? list.page : [list.status, list.json], "CHECKSTEP_UNAVAILABLE thrown detail matches checklist 503");
    assert.equal(JSON.stringify(detail).includes("private store failure"), false);
  }
  assert.deepEqual((await call(`/recruit/admin/checklist/${ITEM}`, { configured: false })).json, { error: "recruit_unavailable" });
  assert.deepEqual((await call(`/recruit/admin/checklist/${ITEM}`, { origin: "" })).json, { error: "recruit_unavailable" });
});
