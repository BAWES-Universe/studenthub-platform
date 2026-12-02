import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { CandidateEvaluationsService, EvaluationBankService, type CandidateEvaluationsStore, type EvaluationDetail, type EvaluationValues } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// A-30 slice 3: staff write and read a candidate's evaluations through the real reports handler and service, on an in-memory store.
const Q1 = "00000000-0000-4000-8000-000000000001", Q2 = "00000000-0000-4000-8000-000000000002", Q3 = "00000000-0000-4000-8000-000000000003";
const E1 = "00000000-0000-4000-8000-0000000000e1";
const BANK = [{ id: Q1, question: "Greets <customers>", departments: [1], version: "1" }, { id: Q2, question: "Knows the range", departments: [1], version: "1" }, { id: Q3, question: "Answers calls", departments: [3], version: "1" }];

async function rig(t: TestContext) {
  const saved = new Map<string, EvaluationDetail>();
  saved.set(E1, { id: E1, personId: "alia", personName: "Alia <A>", department: 1, startDate: "2026-11-01", endDate: "2026-11-30", staffName: "Sara", createdAt: "2026-12-01 10:00", averageRating: "8.5",
    answers: [{ question: "Greets <customers>", rating: 9, answer: "Always\nwarm" }, { question: "Knows the range", rating: 8, answer: "Mostly" }] });
  let writes = 0;
  const store: CandidateEvaluationsStore = {
    async person(id) { return id === "alia" ? { name: "Alia <A>" } : id === "a b" ? { name: "Spaced" } : id === "a/b" ? { name: "Slashed" } : undefined; },
    async forPerson(id) { return [...saved.values()].filter(e => e.personId === id).map(({ answers: _a, personId: _p, personName: _n, ...s }) => s); },
    async get(id) { return saved.get(id); },
    async departmentQuestions(d) { return BANK.filter(q => q.departments.includes(d)).map(({ id, question }) => ({ id, question })); },
    async createEvaluation(personId, v: EvaluationValues, staff) {
      writes++;
      if (personId !== "alia") return { refused: "unknown_person" };
      const live = BANK.filter(q => q.departments.includes(v.department));
      if (live.length !== v.answers.length || live.some(q => !v.answers.some(a => a.questionId === q.id))) return { refused: "questions_changed" };
      const id = `00000000-0000-4000-8000-${String(saved.size + 1).padStart(12, "0")}`;
      saved.set(id, { id, personId, personName: "Alia <A>", department: v.department, startDate: v.startDate, endDate: v.endDate, staffName: staff, createdAt: "2026-12-02 10:00", averageRating: "0.0",
        answers: live.map(q => ({ question: q.question, rating: v.answers.find(a => a.questionId === q.id)!.rating, answer: v.answers.find(a => a.questionId === q.id)!.answer })) });
      return { id };
    },
  };
  const isStaff = async (id: string) => id === "staff";
  const evaluations = new CandidateEvaluationsService(store, { isStaff });
  const bank = new EvaluationBankService({ async questions() { return BANK; }, async create() { return { id: "x" }; }, async update() { return true; }, async retire() { return true; } }, { isStaff, isAdmin: async () => false });
  const service = { isStaff, candidateEvaluations: { bank: (v: string) => bank.page(v), mayManage: (v: string) => bank.mayManage(v),
    forPerson: (v: string, p: string) => evaluations.forPerson(v, p), form: (v: string, p: string, d: string) => evaluations.form(v, p, d),
    evaluation: (v: string, id: string) => evaluations.get(v, id), createEvaluation: (v: string, p: string, i: never) => evaluations.create(v, p, i) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const get = (path: string, session?: string, accept = "application/json", method = "GET") =>
    fetch(`${root}${path}`, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  const post = (path: string, session: string | undefined, body: string, headers: Record<string, string> = {}) => fetch(`${root}${path}`, { method: "POST", redirect: "manual", body,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://studenthub.example", accept: "application/json", ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), ...headers } });
  return { get, post, saved, writes: () => writes };
}
const FULL = `department=1&startDate=2026-12-01&endDate=2026-12-31&rating:${Q1}=9&answer:${Q1}=Warm&rating:${Q2}=7&answer:${Q2}=Learning`;

test("EVALREC_LIST staff see a person's evaluations, escaped, with the department picker and the chosen department's form", async (t) => {
  const x = await rig(t);
  const body = await (await x.get("/people/alia", "s-staff")).json() as { personName: string; evaluations: { id: string; averageRating: string }[]; form?: unknown };
  assert.deepEqual([body.personName, body.evaluations.map(e => [e.id, e.averageRating]), body.form], ["Alia <A>", [[E1, "8.5"]], undefined], "EVALREC_LIST json");
  const html = await (await x.get("/people/alia", "s-staff", "text/html")).text();
  assert.match(html, /<h1>Evaluations of Alia &lt;A&gt;<\/h1>/, "EVALREC_LIST escaped name");
  assert.match(html, new RegExp(`<a href="/candidate-evaluations/evaluations/${E1}">Sales Associate</a></th><td>2026-11-01 to 2026-11-30</td><td>8.5</td><td>Sara</td>`), "EVALREC_LIST row");
  assert.doesNotMatch(html, /name="rating:/, "EVALREC_LIST no form until a department is chosen");
  const form = await (await x.get("/people/alia?department=1", "s-staff", "text/html")).text();
  assert.match(form, /<option value="1" selected>Sales Associate<\/option>/, "EVALREC_LIST form");
  assert.match(form, new RegExp(`<legend>1\\. Greets &lt;customers&gt;</legend><label>Rating \\(1 to 10\\) <input type="number" name="rating:${Q1}"`), "EVALREC_LIST form");
  assert.match(form, new RegExp(`name="answer:${Q2}"`), "EVALREC_LIST form");
  assert.doesNotMatch(form, new RegExp(Q3), "EVALREC_LIST form only asks the department's questions");
  const empty = await (await x.get("/people/alia?department=2", "s-staff", "text/html")).text();
  assert.match(empty, /IT has no questions yet, so it cannot be evaluated\./, "EVALREC_LIST empty department");
  const none = await (await x.get("/people/a%20b", "s-staff", "text/html")).text();
  assert.match(none, /<p>No evaluations yet\.<\/p>/, "EVALREC_LIST none yet");
});

test("EVALREC_VIEW staff read one evaluation with its answers as asked", async (t) => {
  const x = await rig(t);
  const html = await (await x.get(`/evaluations/${E1}`, "s-staff", "text/html")).text();
  assert.match(html, /<h1>Evaluation of Alia &lt;A&gt;<\/h1>/, "EVALREC_VIEW page");
  assert.match(html, /<tr><th scope="row">Greets &lt;customers&gt;<\/th><td>9<\/td><td>Always<br>warm<\/td><\/tr>/, "EVALREC_VIEW answers");
  assert.match(html, /<a href="\/candidate-evaluations\/people\/alia">All evaluations of this person<\/a>/, "EVALREC_VIEW back link");
  assert.equal((await x.get("/evaluations/00000000-0000-4000-8000-00000000ffff", "s-staff")).status, 404, "EVALREC_VIEW unknown");
  assert.equal((await x.get("/evaluations/not-an-id", "s-staff")).status, 404, "EVALREC_VIEW unknown");
  assert.equal((await x.get(`/evaluations/${E1}`, "s-staff", "application/json", "POST")).status, 405, "EVALREC_VIEW read only");
});

test("EVALREC_HIDDEN everyone but staff gets the same not found on every path and method, and nothing is written", async (t) => {
  const x = await rig(t);
  for (const [path, session, method] of [["/people/alia", undefined, "GET"], ["/people/alia", "s-alia", "GET"], [`/evaluations/${E1}`, "s-alia", "GET"], ["/people/alia", "s-alia", "PUT"]] as const) {
    const res = await x.get(path, session, "application/json", method);
    assert.equal(res.status, 404, `EVALREC_HIDDEN ${path} ${session ?? "signed out"} ${method}`);
    assert.deepEqual(await res.json(), { status: "not_found" }, `EVALREC_HIDDEN ${path} ${session ?? "signed out"} ${method}`);
  }
  const write = await x.post("/people/alia", "s-alia", FULL);
  assert.equal(write.status, 404, "EVALREC_HIDDEN write");
  assert.equal(x.writes(), 0, "EVALREC_HIDDEN write");
  assert.equal((await x.get("/people/nobody", "s-staff")).status, 404, "EVALREC_HIDDEN unknown person");
  assert.equal((await x.get("/people/", "s-staff")).status, 404, "EVALREC_HIDDEN no person");
  assert.equal((await x.get("/people/alia/extra", "s-staff")).status, 404, "EVALREC_HIDDEN nested path");
  assert.equal((await x.get("/people/a%2Fb", "s-staff")).status, 404, "EVALREC_HIDDEN nested path");
});

test("EVALREC_WRITE staff save an evaluation and land on it; every question of the department must be answered", async (t) => {
  const x = await rig(t);
  const res = await x.post("/people/alia", "s-staff", FULL);
  assert.equal(res.status, 201, "EVALREC_WRITE saved");
  const { id } = await res.json() as { id: string };
  const e = x.saved.get(id)!;
  assert.deepEqual([e.personId, e.department, e.startDate, e.endDate, e.staffName, e.answers], ["alia", 1, "2026-12-01", "2026-12-31", "staff",
    [{ question: "Greets <customers>", rating: 9, answer: "Warm" }, { question: "Knows the range", rating: 7, answer: "Learning" }]], "EVALREC_WRITE saved");
  const html = await x.post("/people/alia", "s-staff", FULL, { accept: "text/html" });
  assert.equal(html.status, 303, "EVALREC_WRITE lands on it");
  assert.match(html.headers.get("location") ?? "", /^\/candidate-evaluations\/evaluations\/[0-9a-f-]{36}$/, "EVALREC_WRITE lands on it");
});

test("EVALREC_REFUSE bad evaluations are refused, say why, and keep the form", async (t) => {
  const x = await rig(t);
  const cases: [string, unknown][] = [
    [FULL.replace("department=1", "department=9"), { status: "invalid", field: "invalid_department" }],
    [FULL.replace("endDate=2026-12-31", "endDate=2026-11-30"), { status: "invalid", field: "invalid_dates" }],
    [FULL.replace("startDate=2026-12-01", "startDate=2026-02-30"), { status: "invalid", field: "invalid_dates" }],
    [FULL.replace(`rating:${Q1}=9`, `rating:${Q1}=11`), { status: "invalid", field: "invalid_rating" }],
    [FULL.replace(`rating:${Q1}=9`, `rating:${Q1}=0`), { status: "invalid", field: "invalid_rating" }],
    [FULL.replace(`answer:${Q1}=Warm`, `answer:${Q1}=+`), { status: "invalid", field: "invalid_answer" }],
    [FULL.replace(`&rating:${Q2}=7&answer:${Q2}=Learning`, ""), { status: "invalid", field: "questions_changed" }],
    [`${FULL}&rating:${Q3}=5&answer:${Q3}=Extra`, { status: "invalid", field: "questions_changed" }],
    [`${FULL}&department=2`, { status: "invalid", field: "form" }],
    [`${FULL}&other=1`, { status: "invalid", field: "form" }],
  ];
  for (const [form, body] of cases) {
    const res = await x.post("/people/alia", "s-staff", form);
    assert.equal(res.status, 400, `EVALREC_REFUSE ${JSON.stringify(body)}`);
    assert.deepEqual(await res.json(), body, `EVALREC_REFUSE ${JSON.stringify(body)}`);
  }
  assert.equal(x.saved.size, 1, "EVALREC_REFUSE nothing saved");
  const page = await x.post("/people/alia", "s-staff", FULL.replace(`rating:${Q1}=9`, `rating:${Q1}=11`), { accept: "text/html" });
  assert.equal(page.status, 400, "EVALREC_REFUSE html");
  const html = await page.text();
  assert.match(html, /<p role="alert">Rate every question from 1 to 10\.<\/p>/, "EVALREC_REFUSE html");
  assert.match(html, new RegExp(`name="rating:${Q1}"`), "EVALREC_REFUSE html keeps the form");
  const unknown = await x.post("/people/nobody", "s-staff", FULL);
  assert.equal(unknown.status, 404, "EVALREC_REFUSE unknown person");
});

test("EVALREC_ORIGIN a cross-site or originless evaluation is forbidden and nothing is written", async (t) => {
  const x = await rig(t);
  for (const headers of [{ origin: "https://evil.example" }, { origin: "" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    assert.equal((await x.post("/people/alia", "s-staff", FULL, headers)).status, 403, `EVALREC_ORIGIN ${JSON.stringify(headers)}`);
  }
  assert.equal(x.writes(), 0, "EVALREC_ORIGIN nothing written");
});
