import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { EvaluationBankService, type EvaluationQuestionRecord } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// A-30 slice 1: the question bank page through the real reports handler, service and an in-memory store.
const BANK: EvaluationQuestionRecord[] = [
  { id: "q1", question: "Greets customers <warmly> & quickly", departments: [1, 3] },
  { id: "q2", question: "Knows the product range", departments: [1] },
  { id: "q3", question: "Answers within the call target", departments: [3] },
  { id: "q4", question: "Kept from legacy with no department", departments: [] },
];

async function rig(t: TestContext, questions: EvaluationQuestionRecord[] = BANK) {
  let reads = 0;
  const isStaff = async (id: string) => id === "staff";
  const bank = new EvaluationBankService({ async questions() { reads++; return questions; } }, { isStaff });
  const service = { isStaff, candidateEvaluations: { bank: (v: string) => bank.page(v) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const call = (session?: string, accept = "application/json", method = "GET") =>
    fetch(base, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, base, reads: () => reads };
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

test("EVALBANK_METHOD staff may only read", async (t) => {
  const x = await rig(t);
  const res = await x.call("s-staff", "application/json", "POST");
  assert.equal(res.status, 405, "EVALBANK_METHOD read only");
  assert.equal(res.headers.get("allow"), "GET", "EVALBANK_METHOD read only");
  assert.equal(x.reads(), 0);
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
