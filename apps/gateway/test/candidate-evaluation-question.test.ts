import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { EvaluationBankService, type EvaluationBankStore, type EvaluationQuestionRecord } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

const BANK: EvaluationQuestionRecord[] = [
  { id: "q1", question: "Greets customers <warmly> & quickly", departments: [1, 3], version: "1" },
  { id: "q2", question: "Knows the product range", departments: [1], version: "1" },
  { id: "q3", question: "Answers within the call target", departments: [3], version: "1" },
  { id: "q4", question: "Kept from legacy with no department", departments: [], version: "1" },
];

async function rig(t: TestContext, options: { service?: boolean; throws?: boolean } = {}) {
  let reads = 0, bankCalls = 0;
  const rows = BANK.map(q => ({ ...q, retired: false }));
  const store: EvaluationBankStore = {
    async questions() { reads++; if (options.throws) throw new Error("private store failure"); return rows.filter(r => !r.retired).map(({ retired: _r, ...q }) => q); },
    async create() { throw new Error("create called"); }, async update() { throw new Error("update called"); },
    async retire(id) { const row = rows.find(q => q.id === id); if (row) row.retired = true; return true; },
  };
  const isStaff = async (id: string) => id === "staff" || id === "admin" || id === "admin2";
  const bank = new EvaluationBankService(store, { isStaff, isAdmin: async id => id === "admin" || id === "admin2" });
  const forbidden = async () => { throw new Error("unrelated service method called"); };
  const candidateEvaluations = { bank: (v: string) => { bankCalls++; return bank.page(v); }, mayManage: forbidden, create: forbidden, update: forbidden,
    retire: forbidden, forPerson: forbidden, form: forbidden, evaluation: forbidden, createEvaluation: forbidden, reports: forbidden };
  const service = options.service === false ? ({ isStaff } as IdCardsHttpService) : ({ isStaff, candidateEvaluations } as unknown as IdCardsHttpService);
  const server = createServer(async (req, res) => {
    try {
      if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff", "s-admin": "admin", "s-admin2": "admin2" } as Record<string, string>)[s])) {
        res.writeHead(418); res.end("fallback");
      }
    } catch { res.writeHead(500, { "content-type": "text/plain" }); res.end("fixed server failure"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(base + path, { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
  return { call, rows, reads: () => reads, bankCalls: () => bankCalls };
}

test("EVALQ_SHOW serves one escaped question with its departments or its unassigned state", async (t) => {
  const x = await rig(t);
  for (const session of ["s-staff", "s-admin"] as const) {
    const res = await x.call("/questions/q1", session, "text/html");
    assert.equal(res.status, 200, "EVALQ_SHOW html status");
    assert.equal(res.headers.get("cache-control"), "no-store", "EVALQ_SHOW no-store");
    const html = await res.text();
    assert.match(html, /<h1>Greets customers &lt;warmly&gt; &amp; quickly<\/h1>/, "EVALQ_SHOW escaped question heading");
    assert.doesNotMatch(html, /<warmly>/, "EVALQ_SHOW raw question hidden");
    assert.match(html, /href="\/candidate-evaluations\/departments\/1">Sales Associate<\/a>/, "EVALQ_SHOW first department link");
    assert.match(html, /Sales Associate[\s\S]*Call Centre Agent/, "EVALQ_SHOW bank department order");
    assert.match(html, /href="\/candidate-evaluations">Back to the bank<\/a>/, "EVALQ_SHOW bank link");
  }
  const q2 = await x.call("/questions/q2", "s-staff");
  assert.equal(q2.headers.get("content-type"), "application/json", "EVALQ_SHOW JSON content type");
  assert.deepEqual(await q2.json(), { status: "ok", question: { id: "q2", question: "Knows the product range" }, departments: [{ code: 1, name: "Sales Associate" }] }, "EVALQ_SHOW exact q2 JSON");
  const q1 = await x.call("/questions/q1", "s-admin");
  assert.deepEqual(await q1.json(), { status: "ok", question: { id: "q1", question: "Greets customers <warmly> & quickly" }, departments: [
    { code: 1, name: "Sales Associate" }, { code: 3, name: "Call Centre Agent" },
  ] }, "EVALQ_SHOW exact q1 JSON");
  const q4 = await x.call("/questions/q4", "s-staff", "text/html");
  assert.match(await q4.text(), /<p>Not asked in any department<\/p>/, "EVALQ_SHOW unassigned HTML");
  assert.deepEqual(await (await x.call("/questions/q4", "s-admin")).json(), { status: "ok", question: { id: "q4", question: "Kept from legacy with no department" }, departments: [] }, "EVALQ_SHOW exact unassigned JSON");
  assert.equal(x.reads(), 6, "EVALQ_SHOW one store read per page");
});

test("EVALQ_READONLY never offers controls and non-GET methods pass through", async (t) => {
  const x = await rig(t);
  for (const session of ["s-staff", "s-admin"] as const) {
    const html = await (await x.call("/questions/q1", session, "text/html")).text();
    assert.doesNotMatch(html, /<form|checkbox|\bAdd\b|\bEdit\b|\bRetire\b|version/, "EVALQ_READONLY no management controls");
  }
  for (const session of [undefined, "s-staff", "s-admin"] as const) for (const method of ["HEAD", "POST"] as const)
    assert.equal((await x.call("/questions/q1", session, "application/json", method)).status, 418, "EVALQ_READONLY methods fall through");
  assert.equal(x.reads(), 2, "EVALQ_READONLY only GET pages read the store");
});

test("EVALQ_INHERITS selects only a live requested question from one bank read", async (t) => {
  const x = await rig(t);
  const shown = await x.call("/questions/q2", "s-staff");
  assert.equal(((await shown.json()) as { question: { id: string } }).question.id, "q2", "EVALQ_INHERITS selected requested id");
  assert.equal(x.reads(), 1, "EVALQ_INHERITS one bank read");
  const unassigned = await x.call("/questions/q4", "s-staff");
  assert.equal(unassigned.status, 200, "EVALQ_INHERITS unassigned question found");
  x.rows.find(q => q.id === "q3")!.retired = true;
  for (const id of ["q3", "q9"] as const) {
    const before = x.reads(), res = await x.call(`/questions/${id}`, "s-staff");
    assert.equal(res.status, 404, "EVALQ_INHERITS unknown or retired not found");
    assert.equal(x.reads(), before + 1, "EVALQ_INHERITS unknown uses one bank read");
  }
  for (const path of ["/questions/q%201", "/questions/%E0%A4%A", `/questions/${"a".repeat(65)}`, "/questions/q1?x=1"] as const) {
    const before = x.reads(), detail = await x.call(path, "s-staff"), bank = await x.call("/questions/q%201", "s-staff");
    assert.equal(detail.status, 404, "EVALQ_INHERITS malformed detail status");
    assert.equal(detail.headers.get("content-type"), bank.headers.get("content-type"), "EVALQ_INHERITS malformed content type");
    assert.equal(await detail.text(), await bank.text(), "EVALQ_INHERITS malformed byte-identical body");
    assert.equal(x.reads(), before, "EVALQ_INHERITS malformed does not read");
  }
});

test("EVALQ_DENY inherits bank authorization and missing-service not-found responses", async (t) => {
  for (const service of [true, false]) {
    const x = await rig(t, { service });
    for (const session of [undefined, "s-nobody", "s-alia"] as const) for (const accept of ["application/json", "text/html"] as const) {
      const detail = await x.call("/questions/q1", session, accept), bank = await x.call("", session, accept);
      assert.equal(detail.status, bank.status, "EVALQ_DENY same status");
      assert.equal(detail.headers.get("content-type"), bank.headers.get("content-type"), "EVALQ_DENY same content type");
      assert.equal(await detail.text(), await bank.text(), "EVALQ_DENY byte-identical body");
    }
    assert.equal(x.bankCalls(), 0, "EVALQ_DENY same status");
    assert.equal(x.reads(), 0, "EVALQ_DENY nothing read");
  }
});

test("EVALQ_PASSTHROUGH preserves other paths and adds each bank question link last", async (t) => {
  const x = await rig(t);
  for (const [path, method] of [["/x", "GET"], ["/questions", "GET"], ["/questions/q1/x", "GET"], ["/people/alia", "GET"], ["/evaluations/e1", "GET"], ["/evaluations/e1/pdf", "GET"], ["/reports", "GET"]] as const) {
    const res = await x.call(path, "s-staff", "application/json", method);
    assert.notEqual(res.status, 200, "EVALQ_PASSTHROUGH detail handler does not claim existing paths");
  }
  const html = await (await x.call("", "s-staff", "text/html")).text();
  for (const id of ["q1", "q2", "q3", "q4"]) assert.equal(html.split(`href="/candidate-evaluations/questions/${id}"`).length - 1, 1, "EVALQ_PASSTHROUGH each live question linked once");
  assert.match(html, /<h2>Not asked in any department<\/h2><ol><li>Kept from legacy with no department<\/li><\/ol><\/section><nav/, "EVALQ_PASSTHROUGH links follow existing staff bank content");
});

test("EVALQ_UNAVAILABLE leaves a throwing bank read to the server for both pages", async (t) => {
  const x = await rig(t, { throws: true });
  for (const accept of ["application/json", "text/html"] as const) for (const path of ["", "/questions/q1"] as const) {
    const res = await x.call(path, "s-staff", accept);
    assert.equal(res.status, 500, "EVALQ_UNAVAILABLE same server status");
    assert.equal(await res.text(), "fixed server failure", "EVALQ_UNAVAILABLE fixed body without error");
  }
});
