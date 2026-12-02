import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { EvaluationBankService, type EvaluationBankStore, type EvaluationQuestionRecord } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// A-30: the question bank page through the real reports handler, service and an in-memory store.
const BANK: EvaluationQuestionRecord[] = [
  { id: "q1", question: "Greets customers <warmly> & quickly", departments: [1, 3] },
  { id: "q2", question: "Knows the product range", departments: [1] },
  { id: "q3", question: "Answers within the call target", departments: [3] },
  { id: "q4", question: "Kept from legacy with no department", departments: [] },
];

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function rig(t: TestContext, questions: EvaluationQuestionRecord[] = BANK) {
  let reads = 0, n = 100;
  const rows = questions.map(q => ({ ...q, retired: false }));
  const store: EvaluationBankStore = {
    async questions() { reads++; return rows.filter(r => !r.retired).map(({ retired: _r, ...q }) => q); },
    async create(v) { const id = ID(++n); rows.push({ id, ...v, retired: false }); return { id }; },
    async update(id, v) { const r = rows.find(x => x.id === id); if (!r) return { refused: "unknown" }; if (r.retired) return { refused: "retired" }; Object.assign(r, v); return true; },
    async retire(id) { const r = rows.find(x => x.id === id); if (!r) return { refused: "unknown" }; if (r.retired) return { refused: "retired" }; r.retired = true; return true; },
  };
  const isStaff = async (id: string) => id === "staff" || id === "admin";
  const bank = new EvaluationBankService(store, { isStaff, isAdmin: async id => id === "admin" });
  const service = { isStaff, candidateEvaluations: { bank: (v: string) => bank.page(v), mayManage: (v: string) => bank.mayManage(v), create: (v: string, i: never) => bank.create(v, i),
    update: (v: string, id: string, i: never) => bank.update(v, id, i), retire: (v: string, id: string) => bank.retire(v, id) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff", "s-admin": "admin" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const call = (session?: string, accept = "application/json", method = "GET") =>
    fetch(base, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  const post = (session: string | undefined, body: string, headers: Record<string, string> = {}) => fetch(base, { method: "POST", redirect: "manual", body,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://studenthub.example", accept: "application/json", ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), ...headers } });
  return { call, post, base, rows, reads: () => reads };
}

test("EVALBANK_LIST staff see the bank by department in legacy's order, escaped, with unassigned questions kept", async (t) => {
  const x = await rig(t);
  const res = await x.call("s-staff");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as { status: string; questionCount: number; departments: { code: number; name: string; questions: { id: string }[] }[]; unassigned: { id: string }[] };
  assert.equal(body.status, "ok");
  assert.equal(body.questionCount, 4);
  assert.deepEqual(body.departments.map(d => [d.code, d.name, d.questions.map(q => q.id)]), [
    [1, "Sales Associate", ["q1", "q2"]], [2, "IT", []], [3, "Call Centre Agent", ["q1", "q3"]], [4, "Social Media", []], [5, "Outdoor Sales Representative", []],
  ], "EVALBANK_LIST departments");
  assert.deepEqual(body.unassigned.map(q => q.id), ["q4"], "EVALBANK_LIST unassigned kept");
  const html = await (await x.call("s-staff", "text/html")).text();
  assert.match(html, /<h1>Candidate evaluations<\/h1>/);
  assert.match(html, /4 questions in the bank\./, "EVALBANK_LIST count");
  assert.match(html, /<h2>Sales Associate<\/h2><ol><li>Greets customers &lt;warmly&gt; &amp; quickly<\/li><li>Knows the product range<\/li><\/ol>/, "EVALBANK_LIST rows");
  assert.doesNotMatch(html, /<warmly>/, "EVALBANK_LIST rows");
  assert.match(html, /<h2>IT<\/h2><p>No questions for this department yet\.<\/p>/, "EVALBANK_LIST empty department");
  assert.match(html, /<h2>Not asked in any department<\/h2><ol><li>Kept from legacy with no department<\/li><\/ol>/, "EVALBANK_LIST unassigned kept");
});

test("EVALBANK_HIDDEN everyone but staff gets the same not found, whatever the method, and nothing is read", async (t) => {
  const x = await rig(t);
  for (const [session, method] of [[undefined, "GET"], ["s-alia", "GET"], ["s-alia", "POST"], ["s-nobody", "DELETE"]] as const) {
    const res = await x.call(session, "application/json", method);
    assert.equal(res.status, 404, `EVALBANK_HIDDEN ${session ?? "signed out"} ${method}`);
    assert.deepEqual(await res.json(), { status: "not_found" }, `EVALBANK_HIDDEN ${session ?? "signed out"} ${method}`);
  }
  const html = await x.call("s-alia", "text/html");
  assert.equal(html.status, 404, "EVALBANK_HIDDEN html");
  assert.match(await html.text(), /<h1>Not found<\/h1>/, "EVALBANK_HIDDEN html");
  assert.equal(x.reads(), 0, "EVALBANK_HIDDEN nothing read");
});

test("EVALBANK_METHOD staff who are not admins may only read, and nothing changes", async (t) => {
  const x = await rig(t);
  const res = await x.post("s-staff", "action=create&question=New");
  assert.equal(res.status, 405, "EVALBANK_METHOD read only");
  assert.equal(res.headers.get("allow"), "GET", "EVALBANK_METHOD read only");
  assert.equal(x.rows.length, 4, "EVALBANK_METHOD read only");
  const del = await x.call("s-admin", "application/json", "DELETE");
  assert.equal(del.status, 405, "EVALBANK_METHOD other methods");
  assert.equal(del.headers.get("allow"), "GET, POST", "EVALBANK_METHOD other methods");
  const staffPage = await (await x.call("s-staff")).json() as { canManage: boolean; questions: unknown[] };
  assert.deepEqual([staffPage.canManage, staffPage.questions], [false, []], "EVALBANK_METHOD staff get no forms");
  assert.doesNotMatch(await (await x.call("s-staff", "text/html")).text(), /<form/, "EVALBANK_METHOD staff get no forms");
});

test("EVALBANK_MANAGE an admin adds, edits, assigns and retires questions; retired ones leave the bank", async (t) => {
  const x = await rig(t);
  const html = await (await x.call("s-admin", "text/html")).text();
  assert.match(html, /<h2>Manage questions<\/h2>/, "EVALBANK_MANAGE admin forms");
  assert.match(html, /<input type="checkbox" name="department" value="3" checked> Call Centre Agent/, "EVALBANK_MANAGE admin forms");
  const made = await x.post("s-admin", "action=create&question=+Explains+the+offer+&department=4&department=2");
  assert.equal(made.status, 201, "EVALBANK_MANAGE create");
  const { id } = await made.json() as { id: string };
  assert.deepEqual(x.rows.find(r => r.id === id), { id, question: "Explains the offer", departments: [2, 4], retired: false }, "EVALBANK_MANAGE create");
  const none = await x.post("s-admin", "action=create&question=No+department+yet");
  assert.equal(none.status, 201, "EVALBANK_MANAGE no department, as legacy allowed");
  const edit = await x.post("s-admin", `action=update&id=${id}&question=Explains+the+offer+clearly&department=5`);
  assert.equal(edit.status, 200, "EVALBANK_MANAGE update");
  assert.deepEqual(x.rows.find(r => r.id === id)?.departments, [5], "EVALBANK_MANAGE update");
  assert.equal((await x.post("s-admin", `action=retire&id=${id}`)).status, 200, "EVALBANK_MANAGE retire");
  const page = await (await x.call("s-admin")).json() as { questions: { id: string }[] };
  assert.ok(!page.questions.some(q => q.id === id), "EVALBANK_MANAGE retire");
  const again = await x.post("s-admin", `action=update&id=${id}&question=Back`);
  assert.equal(again.status, 400, "EVALBANK_MANAGE retired stays retired");
  assert.deepEqual(await again.json(), { status: "invalid", field: "retired" }, "EVALBANK_MANAGE retired stays retired");
  const html303 = await x.post("s-admin", "action=create&question=From+the+page", { accept: "text/html" });
  assert.equal(html303.status, 303, "EVALBANK_MANAGE html redirect");
  assert.equal(html303.headers.get("location"), "/candidate-evaluations", "EVALBANK_MANAGE html redirect");
});

test("EVALBANK_REFUSE bad forms are refused and change nothing", async (t) => {
  const x = await rig(t);
  const cases: [string, number, unknown][] = [
    ["action=create&question=", 400, { status: "invalid", field: "invalid_question" }],
    [`action=create&question=${"x".repeat(226)}`, 400, { status: "invalid", field: "invalid_question" }],
    ["action=create&question=Q&department=6", 400, { status: "invalid", field: "invalid_department" }],
    ["action=create&question=Q&department=1&department=1", 400, { status: "invalid", field: "invalid_department" }],
    ["action=update&id=not-a-uuid&question=Q", 400, { status: "invalid", field: "unknown" }],
    [`action=update&id=${ID(999)}&question=Q`, 400, { status: "invalid", field: "unknown" }],
    ["action=create&question=Q&question=R", 400, { status: "invalid", field: "form" }],
    ["action=create&question=Q&extra=1", 400, { status: "invalid", field: "form" }],
    ["action=delete&id=q1", 400, { status: "invalid", field: "form" }],
  ];
  for (const [form, status, body] of cases) {
    const res = await x.post("s-admin", form);
    assert.equal(res.status, status, `EVALBANK_REFUSE ${form.slice(0, 40)}`);
    assert.deepEqual(await res.json(), body, `EVALBANK_REFUSE ${form.slice(0, 40)}`);
  }
  assert.equal(x.rows.length, 4, "EVALBANK_REFUSE nothing changed");
  const page = await x.post("s-admin", "action=create&question=", { accept: "text/html" });
  assert.equal(page.status, 400, "EVALBANK_REFUSE html alert");
  assert.match(await page.text(), /<p role="alert">The question is required and must be at most 225 characters\.<\/p>/, "EVALBANK_REFUSE html alert");
});

test("EVALBANK_ORIGIN a cross-site or originless write is forbidden and changes nothing", async (t) => {
  const x = await rig(t);
  for (const headers of [{ origin: "https://evil.example" }, { origin: "" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    const res = await x.post("s-admin", "action=create&question=Sneaky", headers);
    assert.equal(res.status, 403, `EVALBANK_ORIGIN ${JSON.stringify(headers)}`);
  }
  const wrongType = await x.post("s-admin", "action=create&question=Q", { "content-type": "text/plain" });
  assert.equal(wrongType.status, 400, "EVALBANK_ORIGIN form only");
  assert.equal(x.rows.length, 4, "EVALBANK_ORIGIN nothing changed");
});

test("EVALBANK_EMPTY an empty bank says so, in the singular when there is one question", async (t) => {
  const empty = await rig(t, []);
  const html = await (await empty.call("s-staff", "text/html")).text();
  assert.match(html, /0 questions in the bank\./, "EVALBANK_EMPTY count");
  assert.match(html, /<p>No questions in the bank yet\.<\/p>/, "EVALBANK_EMPTY says so");
  assert.doesNotMatch(html, /<h2>/, "EVALBANK_EMPTY says so");
  const one = await rig(t, [BANK[1]!]);
  assert.match(await (await one.call("s-staff", "text/html")).text(), /1 question in the bank\./, "EVALBANK_EMPTY singular");
});

test("EVALBANK_OTHER other paths are left to the next handler", async (t) => {
  const x = await rig(t);
  const res = await fetch(`${x.base}/x`, { headers: { cookie: "__Host-studenthub_session=s-staff" } });
  assert.equal(res.status, 418, "EVALBANK_OTHER only the exact path");
});
