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
  const live = BANK.map(q => ({ ...q }));
  const saved = new Map<string, EvaluationDetail>();
  saved.set(E1, { id: E1, personId: "alia", personName: "Alia <A>", department: 1, startDate: "2026-11-01", endDate: "2026-11-30", staffName: "Sara", createdAt: "2026-12-01 10:00", averageRating: "8.5",
    answers: [{ question: "Greets <customers>", rating: 9, answer: "Always\nwarm" }, { question: "Knows the range", rating: 8, answer: "Mostly" }] });
  let writes = 0;
  const store: CandidateEvaluationsStore = {
    async person(id) { return id === "alia" ? { name: "Alia <A>" } : id === "a b" ? { name: "Spaced" } : id === "a/b" ? { name: "Slashed" } : undefined; },
    async forPerson(id) { return [...saved.values()].filter(e => e.personId === id).map(({ answers: _a, personId: _p, personName: _n, ...s }) => s); },
    async get(id) { return saved.get(id); },
    async departmentQuestions(d) { return live.filter(q => q.departments.includes(d)).map(({ id, question, version }) => ({ id, question, version })); },
    async createEvaluation(personId, v: EvaluationValues, staff) {
      writes++;
      if (personId !== "alia") return { refused: "unknown_person" };
      const asked = live.filter(q => q.departments.includes(v.department));
      if (asked.length !== v.answers.length || asked.some(q => !v.answers.some(a => a.questionId === q.id && a.version === q.version))) return { refused: "questions_changed" };
      const id = `00000000-0000-4000-8000-${String(saved.size + 1).padStart(12, "0")}`;
      saved.set(id, { id, personId, personName: "Alia <A>", department: v.department, startDate: v.startDate, endDate: v.endDate, staffName: staff, createdAt: "2026-12-02 10:00", averageRating: "0.0",
        answers: asked.map(q => ({ question: q.question, rating: v.answers.find(a => a.questionId === q.id)!.rating, answer: v.answers.find(a => a.questionId === q.id)!.answer })) });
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
  return { get, post, saved, bank: live, root, writes: () => writes };
}
const FULL = `department=1&startDate=2026-12-01&endDate=2026-12-31&version:${Q1}=1&rating:${Q1}=9&answer:${Q1}=Warm&version:${Q2}=1&rating:${Q2}=7&answer:${Q2}=Learning`;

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
  assert.match(form, new RegExp(`<legend>1\\. Greets &lt;customers&gt;</legend><input type="hidden" name="version:${Q1}" value="1"><label>Rating \\(1 to 10\\) <input type="number" name="rating:${Q1}"`), "EVALREC_LIST form");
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

test("EVALREC_PDF staff download one evaluation as a PDF; everyone else gets the same not found", async (t) => {
  const x = await rig(t);
  assert.match(await (await x.get(`/evaluations/${E1}`, "s-staff", "text/html")).text(), new RegExp(`<a href="/candidate-evaluations/evaluations/${E1}/pdf">Download as PDF</a>`), "EVALREC_PDF link");
  const res = await x.get(`/evaluations/${E1}/pdf`, "s-staff", "*/*");
  assert.equal(res.status, 200, "EVALREC_PDF download");
  assert.deepEqual([res.headers.get("content-type"), res.headers.get("content-disposition"), res.headers.get("cache-control"), res.headers.get("x-content-type-options")],
    ["application/pdf", `attachment; filename="candidate-evaluation-${E1}.pdf"`, "no-store", "nosniff"], "EVALREC_PDF download");
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-", "EVALREC_PDF download");
  assert.equal(res.headers.get("content-length"), String(bytes.length), "EVALREC_PDF download");
  assert.match(bytes.toString("latin1"), /\(About: Alia <A>\) Tj/, "EVALREC_PDF the evaluation's own content");
  for (const [path, session, method] of [[`/evaluations/${E1}/pdf`, "s-alia", "GET"], [`/evaluations/${E1}/pdf`, undefined, "GET"], ["/evaluations/00000000-0000-4000-8000-00000000ffff/pdf", "s-staff", "GET"],
    [`/evaluations/${E1}/pdf/pdf`, "s-staff", "GET"], ["/people/alia/pdf", "s-staff", "GET"]] as const) {
    assert.equal((await x.get(path, session, "application/json", method)).status, 404, `EVALREC_PDF not found ${path} ${session ?? "signed out"}`);
  }
  assert.equal((await x.get(`/evaluations/${E1}/pdf`, "s-staff", "application/json", "POST")).status, 405, "EVALREC_PDF read only");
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
    [FULL.replace(`&version:${Q2}=1&rating:${Q2}=7&answer:${Q2}=Learning`, ""), { status: "invalid", field: "questions_changed" }],
    [`${FULL}&version:${Q3}=1&rating:${Q3}=5&answer:${Q3}=Extra`, { status: "invalid", field: "questions_changed" }],
    [FULL.replace(`version:${Q1}=1&`, ""), { status: "invalid", field: "questions_changed" }],
    [FULL.replace(`answer:${Q1}=Warm`, `answer:${Q1}=${"x".repeat(1001)}`), { status: "invalid", field: "invalid_answer" }],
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

test("EVALREC_STALE the form carries each question's version; a question reworded meanwhile refuses the save, and the form as now shown saves", async (t) => {
  const x = await rig(t);
  const form = await (await x.get("/people/alia?department=1", "s-staff", "text/html")).text();
  assert.match(form, new RegExp(`<input type="hidden" name="version:${Q1}" value="1"><label>Rating \\(1 to 10\\) <input type="number" name="rating:${Q1}"`), "EVALREC_STALE form carries the version");
  assert.match(form, new RegExp(`<textarea name="answer:${Q1}" maxlength="1000" required>`), "EVALREC_STALE answers limited as the server checks");
  x.bank[0]!.question = "Greets customers by name"; x.bank[0]!.version = "2";
  const stale = await x.post("/people/alia", "s-staff", FULL);
  assert.equal(stale.status, 400, "EVALREC_STALE refused");
  assert.deepEqual(await stale.json(), { status: "invalid", field: "questions_changed" }, "EVALREC_STALE refused");
  assert.equal(x.saved.size, 1, "EVALREC_STALE nothing written");
  const again = await x.post("/people/alia", "s-staff", FULL, { accept: "text/html" });
  assert.match(await again.text(), /<p role="alert">The department&#39;s questions changed while the form was open\. Start the evaluation again\.<\/p>.*Greets customers by name.*name="version:[^"]+" value="2"/s, "EVALREC_STALE the fresh form");
  const fresh = await x.post("/people/alia", "s-staff", FULL.replace(`version:${Q1}=1`, `version:${Q1}=2`));
  assert.equal(fresh.status, 201, "EVALREC_STALE the form as now shown saves");
  const { id } = await fresh.json() as { id: string };
  assert.equal(x.saved.get(id)!.answers[0]!.question, "Greets customers by name", "EVALREC_STALE saved with the wording shown");
});

test("EVALREC_LIMIT the largest form a browser sends fits the request limit; an oversized one, chunked or not, gets 400", async (t) => {
  const x = await rig(t);
  const big = new TextEncoder().encode(FULL.replace(`answer:${Q1}=Warm`, `answer:${Q1}=${"x".repeat(2_000_000)}`));
  const chunked = await fetch(`${x.root}/people/alia`, { method: "POST", body: new ReadableStream({ start(c) { for (let i = 0; i < big.length; i += 65536) c.enqueue(big.slice(i, i + 65536)); c.close(); } }), duplex: "half",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://studenthub.example", accept: "application/json", cookie: "__Host-studenthub_session=s-staff" } } as RequestInit);
  assert.equal(chunked.status, 400, "EVALREC_LIMIT oversized chunked");
  assert.deepEqual(await chunked.json(), { status: "invalid", field: "form" }, "EVALREC_LIMIT oversized chunked");
  // Two hundred questions, each answer 1,000 three-byte characters, every byte percent-encoded.
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  x.bank.splice(0, x.bank.length, ...Array.from({ length: 200 }, (_, i) => ({ id: id(1000 + i), question: `Q${i}`, departments: [1], version: "12345678901234567890" })));
  const answer = encodeURIComponent("\u20ac".repeat(1000));
  const largest = `department=1&startDate=2026-12-01&endDate=2026-12-31&` + x.bank.map(q => `version:${q.id}=${q.version}&rating:${q.id}=10&answer:${q.id}=${answer}`).join("&");
  const res = await x.post("/people/alia", "s-staff", largest);
  assert.equal(res.status, 201, `EVALREC_LIMIT the largest form fits (${largest.length} bytes)`);
  const full = await (await x.get("/people/alia?department=1", "s-staff", "text/html")).text();
  assert.equal(full.match(/name="rating:/g)?.length, 200, "EVALREC_LIMIT 200 questions get the form");
  x.bank.push({ id: id(2000), question: "One too many", departments: [1], version: "1" });
  const over = await (await x.get("/people/alia?department=1", "s-staff", "text/html")).text();
  assert.match(over, /<p role="alert">Sales Associate asks 201 questions, more than the 200 an evaluation holds, so it cannot be evaluated yet\. An operator admin needs to retire some of its questions, or take them out of this department, in the <a href="\/candidate-evaluations">question bank<\/a>\.<\/p>/, "EVALREC_LIMIT 201 questions: told why, no form");
  assert.doesNotMatch(over, /name="rating:|Save evaluation/, "EVALREC_LIMIT 201 questions: told why, no form");
});

test("EVALREC_ORIGIN a cross-site or originless evaluation is forbidden and nothing is written", async (t) => {
  const x = await rig(t);
  for (const headers of [{ origin: "https://evil.example" }, { origin: "" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    assert.equal((await x.post("/people/alia", "s-staff", FULL, headers)).status, 403, `EVALREC_ORIGIN ${JSON.stringify(headers)}`);
  }
  assert.equal(x.writes(), 0, "EVALREC_ORIGIN nothing written");
});
