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

async function rig(t: TestContext, options: { questions?: EvaluationQuestionRecord[]; service?: boolean; throws?: boolean } = {}) {
  let reads = 0, bankCalls = 0;
  const store: EvaluationBankStore = {
    async questions() { reads++; if (options.throws) throw new Error("private store failure"); return options.questions ?? BANK; },
    async create() { throw new Error("create called"); }, async update() { throw new Error("update called"); }, async retire() { throw new Error("retire called"); },
  };
  const isStaff = async (id: string) => id === "staff" || id === "admin" || id === "admin2";
  const bank = new EvaluationBankService(store, { isStaff, isAdmin: async id => id === "admin" || id === "admin2" });
  const forbidden = async () => { throw new Error("unrelated service method called"); };
  const candidateEvaluations = { bank: (v: string) => { bankCalls++; return bank.page(v); }, mayManage: forbidden, create: forbidden, update: forbidden, retire: forbidden,
    forPerson: forbidden, form: forbidden, evaluation: forbidden, createEvaluation: forbidden, reports: forbidden };
  const service = options.service === false ? ({ isStaff } as IdCardsHttpService) : ({ isStaff, candidateEvaluations } as unknown as IdCardsHttpService);
  const server = createServer(async (req, res) => {
    try {
      if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff", "s-admin": "admin", "s-admin2": "admin2" } as Record<string, string>)[s])) { res.writeHead(418); res.end("fallback"); }
    } catch { res.writeHead(500, { "content-type": "text/plain" }); res.end("fixed server failure"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(base + path, { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
  return { call, reads: () => reads, bankCalls: () => bankCalls };
}

test("EVALDEPT_SHOW serves the selected department alone as escaped HTML and unchanged JSON", async (t) => {
  const x = await rig(t);
  for (const session of ["s-staff", "s-admin"] as const) {
    const res = await x.call("/departments/1", session, "text/html");
    assert.equal(res.status, 200, "EVALDEPT_SHOW html status");
    assert.equal(res.headers.get("cache-control"), "no-store", "EVALDEPT_SHOW no-store");
    const html = await res.text();
    assert.match(html, /<h1>Sales Associate<\/h1>/, "EVALDEPT_SHOW department heading");
    assert.match(html, /2 questions/, "EVALDEPT_SHOW count");
    assert.match(html, /<ol><li>Greets customers &lt;warmly&gt; &amp; quickly<\/li><li>Knows the product range<\/li><\/ol>/, "EVALDEPT_SHOW escaped ordered questions");
    assert.match(html, /href="\/candidate-evaluations"/, "EVALDEPT_SHOW bank link");
    assert.doesNotMatch(html, /<form|<warmly>/, "EVALDEPT_SHOW read-only escaped page");
  }
  const json = await x.call("/departments/3", "s-staff");
  assert.equal(json.headers.get("content-type"), "application/json", "EVALDEPT_SHOW json content type");
  assert.deepEqual(await json.json(), { status: "ok", department: { code: 3, name: "Call Centre Agent", questions: [
    { id: "q1", question: "Greets customers <warmly> & quickly" }, { id: "q3", question: "Answers within the call target" },
  ] } }, "EVALDEPT_SHOW exact JSON body");
  const empty = await (await x.call("/departments/2", "s-admin", "text/html")).text();
  assert.match(empty, /<h1>IT<\/h1><p>0 questions<\/p><p>No questions for this department yet\.<\/p>/, "EVALDEPT_SHOW empty department");
  const many = await rig(t, { questions: Array.from({ length: 201 }, (_, i) => ({ id: `m${i}`, question: `Question ${i}`, departments: [1], version: "1" })) });
  const over = await (await many.call("/departments/1", "s-staff", "text/html")).text();
  assert.match(over, /role="alert">201 questions: an evaluation holds at most 200/, "EVALDEPT_SHOW over-limit alert");
});

test("EVALDEPT_READONLY never offers controls and non-GET methods pass through", async (t) => {
  const x = await rig(t);
  for (const session of ["s-staff", "s-admin"] as const) {
    const html = await (await x.call("/departments/1", session, "text/html")).text();
    assert.doesNotMatch(html, /<form|checkbox|\bAdd\b|\bEdit\b|\bRetire\b/, "EVALDEPT_READONLY no management controls");
  }
  for (const session of [undefined, "s-staff", "s-admin"] as const) for (const method of ["HEAD", "POST"] as const) {
    const res = await x.call("/departments/1", session, "application/json", method);
    assert.equal(res.status, 418, "EVALDEPT_READONLY methods fall through");
  }
});

test("EVALDEPT_INHERITS selects by code from one bank read and rejects malformed, queried, or unknown details", async (t) => {
  const x = await rig(t);
  const shown = await x.call("/departments/3", "s-staff");
  assert.equal(shown.status, 200, "EVALDEPT_INHERITS known code served");
  assert.equal(((await shown.json()) as { department: { code: number } }).department.code, 3, "EVALDEPT_INHERITS selected requested code");
  assert.equal(x.reads(), 1, "EVALDEPT_INHERITS one bank read");
  for (const path of ["/departments/0", "/departments/01", "/departments/1x", "/departments/abc", "/departments/%E0%A4%A", "/departments/1?x=1"] as const) {
    const before = x.reads(), res = await x.call(path, "s-staff");
    assert.equal(res.status, 404, "EVALDEPT_INHERITS malformed detail not found");
    assert.deepEqual(await res.json(), { status: "not_found" }, "EVALDEPT_INHERITS malformed body");
    assert.equal(x.reads(), before, "EVALDEPT_INHERITS malformed detail does not read");
  }
  const unknown = await x.call("/departments/9", "s-staff");
  assert.equal(unknown.status, 404, "EVALDEPT_INHERITS unknown code not found");
  assert.deepEqual(await unknown.json(), { status: "not_found" }, "EVALDEPT_INHERITS unknown body");
  assert.equal(x.reads(), 2, "EVALDEPT_INHERITS unknown code uses one bank read");
});

test("EVALDEPT_DENY inherits the bank authorization and missing-service not-found response", async (t) => {
  for (const service of [true, false]) {
    const x = await rig(t, { service });
    for (const session of [undefined, "s-nobody", "s-alia"] as const) for (const accept of ["application/json", "text/html"] as const) {
      const detail = await x.call("/departments/1", session, accept), bank = await x.call("", session, accept);
      assert.equal(detail.status, bank.status, "EVALDEPT_DENY same status");
      assert.equal(detail.headers.get("content-type"), bank.headers.get("content-type"), "EVALDEPT_DENY same content type");
      assert.equal(await detail.text(), await bank.text(), "EVALDEPT_DENY byte-identical body");
    }
    assert.equal(x.bankCalls(), 0, "EVALDEPT_DENY same status");
    assert.equal(x.reads(), 0, "EVALDEPT_DENY nothing read");
  }
});

test("EVALDEPT_PASSTHROUGH preserves other paths and adds bank links after department content", async (t) => {
  const x = await rig(t);
  for (const [path, method] of [["/x", "GET"], ["/departments", "GET"], ["/departments/1/x", "GET"], ["", "PUT"]] as const) {
    const res = await x.call(path, "s-staff", "application/json", method);
    assert.equal(res.status, path === "" ? 405 : 418, "EVALDEPT_PASSTHROUGH existing path behavior");
  }
  const html = await (await x.call("", "s-staff", "text/html")).text();
  assert.match(html, /Knows the product range<\/li><\/ol><p><a href="\/candidate-evaluations\/departments\/1">Open Sales Associate<\/a>/, "EVALDEPT_PASSTHROUGH bank detail link follows content");
  assert.match(html, /No questions for this department yet\.<\/p><p><a href="\/candidate-evaluations\/departments\/2">Open IT<\/a>/, "EVALDEPT_PASSTHROUGH empty detail link follows content");
});

test("EVALDEPT_UNAVAILABLE leaves a throwing bank read to the server for both pages", async (t) => {
  const x = await rig(t, { throws: true });
  for (const accept of ["application/json", "text/html"] as const) for (const path of ["", "/departments/1"] as const) {
    const res = await x.call(path, "s-staff", accept);
    assert.equal(res.status, 500, "EVALDEPT_UNAVAILABLE same server status");
    assert.equal(await res.text(), "fixed server failure", "EVALDEPT_UNAVAILABLE fixed body without error");
  }
});
