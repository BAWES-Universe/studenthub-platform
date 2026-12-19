import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-30, candidate evaluations: the question bank (/candidate-evaluations,
// its department and question pages), writing and reading an evaluation (/candidate-evaluations/people/<person>,
// /candidate-evaluations/evaluations/<id> and its PDF) and the reports list (/candidate-evaluations/reports). It is not
// release verification.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database), dropped afterwards even if setup or a close fails. Every
// question and evaluation is written through the gateway's own forms; who may read, write and manage is decided only by
// the real wiring (StudentHub staff read the bank and write evaluations; operator admins also manage the bank and read
// the reports list). Each "written" time is checked against that row's own stored value, never a shared clock.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub-evaluations.test.invalid";
const BANK = "/candidate-evaluations", REPORTS = "/candidate-evaluations/reports";
const person = (id: string) => `/candidate-evaluations/people/${id}`, evaluation = (id: string) => `/candidate-evaluations/evaluations/${id}`;
// What the pages read and write: the bank, its departments, evaluations and their answers, people and profiles, grants and sessions.
const WATCHED = ["candidate_evaluation_questions", "candidate_evaluation_question_departments", "candidate_evaluations", "candidate_evaluation_answers",
  "principals", "person_profiles", "grants", "login_sessions"] as const;
/** Never in any answer: every person's email address (each is in the fixture). */
const NEVER = ["noor@example.invalid", "sara@example.invalid", "staff@example.invalid", "admin@example.invalid", "finance@example.invalid", "owner@example.invalid"];
const BANK_KEYS = ["canManage", "departments", "questionCount", "questions", "status", "unassigned"];
const SUMMARY_KEYS = ["averageRating", "createdAt", "department", "endDate", "id", "staffName", "startDate"];
const DETAIL_KEYS = [...SUMMARY_KEYS, "answers", "personId", "personName"].sort();
const REPORT_KEYS = ["filter", "pageCount", "people", "rows", "staff", "status", "total"];

type Persona = "admin" | "staff" | "finance" | "owner" | "nobody" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const count = async (table: string) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

before(async () => {
  // A mutation harness names the database before it spawns this run (ACCEPTANCE_RUN_DATABASE), so it can drop it if this run never ends.
  db = await isolatedImportDatabase(BASE_URL, "evaluations", (drop) => { dropDb = drop; }, "evaluations_acceptance_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM candidate_evaluation_questions) AS q, (SELECT count(*)::int FROM candidate_evaluations) AS e")).rows,
    [{ g: 0, q: 0, e: 0 }], "the suite's own database starts with no grant, no question and no evaluation");
  // root is StudentHub; P is a company under it.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root')");
  await pool.query(`INSERT INTO principals(id,display_name,email) VALUES ('adm','Admin Synthetic','admin@example.invalid'),('stf','Staff Synthetic','staff@example.invalid'),
    ('fin','Finance Synthetic','finance@example.invalid'),('own','Owner Synthetic','owner@example.invalid'),('nobody',NULL,NULL),
    ('noor','Noor principal','noor@example.invalid'),('sara','Sara Candidate','sara@example.invalid')`);
  // Noor's profile name wins over the principal's.
  await pool.query("INSERT INTO person_profiles(principal_id,display_name,display_name_written_at) VALUES ('noor','Noor Candidate',now())");
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('adm','root','admin','subtree'),('stf','root','staff','subtree'),
    ('fin','root','finance','subtree'),('own','P','org-owner','subtree')`);
  const people = { admin: "adm", staff: "stf", finance: "fin", owner: "own", nobody: "nobody" } as const;
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
  };
  // Each resource's cleanup is registered as soon as it is acquired, and they close in reverse order. Every step runs;
  // the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const runtime = createRuntimeLoginFromEnv(env)!;
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** A request as `persona`. A POST carries `body` as a form; Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition. */
  return (persona: Persona | null, path: string, options: { accept?: string; method?: string; origin?: string | null; site?: string; body?: string } = {}) => {
    const { accept = "application/json", method = "GET", origin = ORIGIN, site = "same-origin", body } = options;
    return fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin === null ? {} : { origin }), "sec-fetch-site": site,
        ...(method === "GET" ? {} : { "content-type": "application/x-www-form-urlencoded" }) }, ...(method === "GET" ? {} : { body: body ?? "" }) });
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
const form = (fields: readonly (readonly [string, string])[]) => new URLSearchParams(fields as [string, string][]).toString();

/** A 200 answer read whole: never cached, and nothing on the NEVER list anywhere in it. */
async function shown(call: Call, persona: Persona, path: string, accept = "text/html"): Promise<string> {
  const res = await call(persona, path, { accept });
  assert.equal(res.status, 200, `${persona} ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: never cached`);
  const body = await res.text();
  for (const word of NEVER) assert.equal(body.includes(word), false, `${persona} ${path} ${accept}: ${word} never appears`);
  return body;
}
const read = async <T>(call: Call, persona: Persona, path: string): Promise<T> => JSON.parse(await shown(call, persona, path, "application/json")) as T;

interface BankQuestion { id: string; question: string }
interface Bank { status: string; departments: { code: number; name: string; questions: BankQuestion[] }[]; unassigned: BankQuestion[]; questionCount: number;
  questions: { id: string; question: string; departments: number[]; version: string }[]; canManage: boolean }
interface Summary { id: string; department: number; startDate: string; endDate: string; staffName: string | null; createdAt: string; averageRating: string }
interface PersonPage { status: string; personId: string; personName: string | null; evaluations: Summary[]; form?: { department: number; questions: { id: string; question: string; version: string }[] } }
interface Detail extends Summary { personId: string; personName: string | null; answers: { question: string; rating: number; answer: string }[] }
interface Reports { status: string; total: number; pageCount: number; rows: (Summary & { personId: string; personName: string | null })[];
  filter: { staff: string | null; person: string | null; department: number | null; page: number }; staff: { id: string; name: string | null }[]; people: { id: string; name: string | null }[] }

async function bank(call: Call, persona: Persona): Promise<Bank> {
  const body = await read<Bank>(call, persona, BANK);
  assert.deepEqual(Object.keys(body).sort(), BANK_KEYS, `${persona}: the bank's fields and no others`);
  return body;
}
const version = (b: Bank, id: string) => b.questions.find((q) => q.id === id)!.version;
/** An admin's question form post, JSON answer. */
async function manage(call: Call, fields: readonly (readonly [string, string])[]): Promise<Response> {
  return call("admin", BANK, { method: "POST", body: form(fields) });
}
async function created(call: Call, question: string, departments: readonly string[]): Promise<string> {
  const res = await manage(call, [["action", "create"], ["question", question], ...departments.map((d) => ["department", d] as const)]);
  assert.equal(res.status, 201, `${question}: created`);
  const body = await res.json() as { status: string; id: string };
  assert.equal(body.status, "ok");
  return body.id;
}
/** The stored "written" time of one evaluation, in Kuwait time as the pages print it. */
const writtenAt = async (id: string) => (await pool.query<{ t: string }>("SELECT to_char(created_at AT TIME ZONE 'Asia/Kuwait','YYYY-MM-DD HH24:MI') AS t FROM candidate_evaluations WHERE id = $1", [id])).rows[0]!.t;
/** The evaluation form for one person and department, as staff fill it in: each question's rating, answer and version. */
function answers(questions: readonly { id: string; version: string }[], filled: readonly (readonly [rating: string, answer: string])[]): [string, string][] {
  return questions.flatMap((q, i) => [[`rating:${q.id}`, filled[i]![0]], [`answer:${q.id}`, filled[i]![1]], [`version:${q.id}`, q.version]] as [string, string][]);
}

test("EVAL_ACCEPT_NORMAL operator admins build the bank, staff evaluate a candidate against it and read it back as a page and a PDF, and admins list every evaluation written", async (t) => {
  const call = await gateway(t);
  const empty = await bank(call, "admin");
  assert.deepEqual([empty.questionCount, empty.canManage, empty.unassigned, empty.questions], [0, true, [], []], "the bank starts empty, and admins may manage it");
  assert.deepEqual(empty.departments.map((d) => [d.code, d.name, d.questions.length]),
    [[1, "Sales Associate", 0], [2, "IT", 0], [3, "Call Centre Agent", 0], [4, "Social Media", 0], [5, "Outdoor Sales Representative", 0]], "legacy's five departments, in its order");

  // Three questions: one in two departments, one in Sales, one in none. The first is added from the page's own form.
  const page = await call("admin", BANK, { method: "POST", accept: "text/html", body: form([["action", "create"], ["question", "Greets customers warmly?"], ["department", "3"], ["department", "1"]]) });
  assert.deepEqual([page.status, page.headers.get("location")], [303, BANK], "a form add goes back to the bank");
  const greets = (await bank(call, "admin")).questions.find((q) => q.question === "Greets customers warmly?")!.id;
  const product = await created(call, "Knows the product range?", ["1"]);
  const complaints = await created(call, "Handles complaints calmly?", []);
  // The second is reworded and moved into IT too.
  const reword = await manage(call, [["action", "update"], ["id", product], ["version", version(await bank(call, "admin"), product)], ["question", "Knows the full <product> range?"], ["department", "2"], ["department", "1"]]);
  assert.deepEqual([reword.status, await reword.json()], [200, { status: "ok" }], "an edit at the current version is saved");

  // Staff read the bank grouped by department, without the admin's edit forms.
  const staffBank = await bank(call, "staff");
  assert.equal(staffBank.canManage, false, "staff do not manage the bank");
  assert.deepEqual(staffBank.questions, [], "staff get no edit forms");
  assert.equal(staffBank.questionCount, 3, "three questions in the bank");
  const g = { id: greets, question: "Greets customers warmly?" }, p = { id: product, question: "Knows the full <product> range?" }, c = { id: complaints, question: "Handles complaints calmly?" };
  assert.deepEqual(staffBank.departments.map((d) => [d.code, d.questions]), [[1, [g, p]], [2, [p]], [3, [g]], [4, []], [5, []]], "each department's questions, oldest first");
  assert.deepEqual(staffBank.unassigned, [c], "a question no department asks still shows");
  assert.deepEqual((await bank(call, "admin")).questions.map((q) => [q.question, q.departments]),
    [["Greets customers warmly?", [1, 3]], ["Knows the full <product> range?", [1, 2]], ["Handles complaints calmly?", []]], "admins get every question with its departments");
  const department = await read<{ department: { code: number; questions: BankQuestion[] } }>(call, "staff", "/candidate-evaluations/departments/1");
  assert.deepEqual(department.department.questions, [g, p], "a department's own page lists its questions");
  const question = await read<{ question: BankQuestion; departments: { code: number; name: string }[] }>(call, "staff", `/candidate-evaluations/questions/${product}`);
  assert.deepEqual([question.question, question.departments], [p, [{ code: 1, name: "Sales Associate" }, { code: 2, name: "IT" }]], "a question's own page names its departments");
  for (const path of [BANK, "/candidate-evaluations/departments/1", `/candidate-evaluations/questions/${product}`]) {
    const html = await shown(call, "staff", path);
    assert.equal(html.includes("Knows the full <product> range?"), false, `${path}: the question's markup is escaped`);
    assert.ok(html.includes("Knows the full &lt;product&gt; range?"), `${path}: the question shows`);
  }

  // Staff open Noor's page, pick Sales Associate and save an evaluation from the form.
  const before = await read<PersonPage>(call, "staff", `${person("noor")}?department=1`);
  assert.deepEqual([before.personName, before.evaluations, before.form!.department, before.form!.questions.map((q) => q.question)],
    ["Noor Candidate", [], 1, ["Greets customers warmly?", "Knows the full <product> range?"]], "Noor has no evaluation yet; the form asks Sales Associate's questions");
  const save = await call("staff", person("noor"), { method: "POST", accept: "text/html",
    body: form([["department", "1"], ["startDate", "2026-11-01"], ["endDate", "2026-11-30"], ...answers(before.form!.questions, [["8", "Always smiles"], ["5", "Still learning <fast> & well\nsecond line"]])]) });
  assert.equal(save.status, 303, "a saved evaluation goes to its page");
  const first = (await pool.query<{ id: string }>("SELECT id::text AS id FROM candidate_evaluations WHERE person_principal_id = 'noor'")).rows.map((r) => r.id);
  assert.equal(first.length, 1, "one evaluation stored");
  assert.equal(save.headers.get("location"), evaluation(first[0]!), "the redirect names the new evaluation");
  assert.deepEqual((await pool.query("SELECT position, question, rating::int AS rating FROM candidate_evaluation_answers WHERE evaluation_id = $1 ORDER BY position", [first[0]])).rows,
    [{ position: 1, question: "Greets customers warmly?", rating: 8 }, { position: 2, question: "Knows the full <product> range?", rating: 5 }], "one answer a question, in bank order, with its wording");

  // An admin retires the first question: it leaves the bank, and the evaluation keeps it.
  const retire = await manage(call, [["action", "retire"], ["id", greets], ["version", version(await bank(call, "admin"), greets)]]);
  assert.deepEqual([retire.status, await retire.json()], [200, { status: "ok" }], "a retire at the current version is saved");
  assert.equal(await count("candidate_evaluation_questions"), 3, "a retired question is kept, never deleted");
  const after = await bank(call, "staff");
  assert.deepEqual([after.questionCount, after.departments[0]!.questions, after.departments[2]!.questions], [2, [p], []], "a retired question leaves the bank");
  const detail = await read<{ evaluation: Detail }>(call, "staff", evaluation(first[0]!));
  assert.deepEqual(Object.keys(detail.evaluation).sort(), DETAIL_KEYS, "an evaluation's fields and no others");
  assert.deepEqual(detail.evaluation, { id: first[0], department: 1, startDate: "2026-11-01", endDate: "2026-11-30", staffName: "Staff Synthetic", createdAt: await writtenAt(first[0]!),
    averageRating: "6.5", personId: "noor", personName: "Noor Candidate",
    answers: [{ question: "Greets customers warmly?", rating: 8, answer: "Always smiles" }, { question: "Knows the full <product> range?", rating: 5, answer: "Still learning <fast> & well\nsecond line" }] },
  "the evaluation as written: the period, the writer, the average to one decimal, and each answer with the wording it was asked with");
  const html = await shown(call, "staff", evaluation(first[0]!));
  assert.ok(html.includes("Still learning &lt;fast&gt; &amp; well<br>second line"), "an answer shows escaped, line breaks kept");
  assert.ok(html.includes(`href="${evaluation(first[0]!)}/pdf"`), "the page links its PDF");
  const pdf = await call("staff", `${evaluation(first[0]!)}/pdf`, { accept: "application/pdf" });
  assert.deepEqual([pdf.status, pdf.headers.get("content-type"), pdf.headers.get("cache-control"), pdf.headers.get("content-disposition")],
    [200, "application/pdf", "no-store", `attachment; filename="candidate-evaluation-${first[0]}.pdf"`], "the PDF downloads, never cached");
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-", "a PDF document");
  assert.equal(String(bytes.length), pdf.headers.get("content-length"), "the whole document");

  // An admin evaluates Noor for IT, then Sara is evaluated by staff for Sales.
  const it = await read<PersonPage>(call, "admin", `${person("noor")}?department=2`);
  assert.deepEqual(it.form!.questions.map((q) => q.question), ["Knows the full <product> range?"], "IT asks its one live question");
  const second = await call("admin", person("noor"), { method: "POST", body: form([["department", "2"], ["startDate", "2026-12-01"], ["endDate", "2026-12-01"], ...answers(it.form!.questions, [["10", "Expert"]])]) });
  assert.equal(second.status, 201, "a JSON save answers 201");
  const secondId = (await second.json() as { id: string }).id;
  const sales = await read<PersonPage>(call, "staff", `${person("sara")}?department=1`);
  assert.deepEqual(sales.form!.questions.map((q) => q.question), ["Knows the full <product> range?"], "the form leaves out a retired question");
  const third = await call("staff", person("sara"), { method: "POST", body: form([["department", "1"], ["startDate", "2026-10-01"], ["endDate", "2026-10-31"], ...answers(sales.form!.questions, [["3", "Late twice"]])]) });
  assert.equal(third.status, 201);
  const thirdId = (await third.json() as { id: string }).id;
  const noor = await read<PersonPage>(call, "staff", person("noor"));
  for (const e of noor.evaluations) assert.deepEqual(Object.keys(e).sort(), SUMMARY_KEYS, "a listed evaluation's fields and no others");
  assert.deepEqual(noor.evaluations.map((e) => [e.id, e.department, e.averageRating, e.staffName]), [[secondId, 2, "10.0", "Admin Synthetic"], [first[0], 1, "6.5", "Staff Synthetic"]],
    "a person's evaluations, newest first");
  assert.equal(noor.form, undefined, "no form until a department is picked");
  await shown(call, "staff", person("noor"));

  // The reports list: every evaluation written, newest first, narrowed by writer, person and department.
  const all = await read<Reports>(call, "admin", REPORTS);
  assert.deepEqual(Object.keys(all).sort(), REPORT_KEYS, "the reports list's fields and no others");
  assert.deepEqual([all.total, all.pageCount, all.rows.map((r) => [r.id, r.personName])], [3, 1, [[thirdId, "Sara Candidate"], [secondId, "Noor Candidate"], [first[0], "Noor Candidate"]]],
    "every evaluation, newest first");
  assert.deepEqual([all.staff, all.people], [[{ id: "adm", name: "Admin Synthetic" }, { id: "stf", name: "Staff Synthetic" }], [{ id: "noor", name: "Noor Candidate" }, { id: "sara", name: "Sara Candidate" }]],
    "the filters offer who wrote one and who has one, by name");
  for (const [query, expected] of [["staff=stf", [thirdId, first[0]]], ["person=noor", [secondId, first[0]]], ["department=2", [secondId]], ["staff=stf&person=noor&department=1", [first[0]]], ["person=nobody", []]] as const) {
    const found = await read<Reports>(call, "admin", `${REPORTS}?${query}`);
    assert.deepEqual([found.total, found.rows.map((r) => r.id)], [expected.length, expected], `reports filtered by ${query}`);
  }
  await shown(call, "admin", REPORTS);

  // Reading changes nothing.
  const still = await snapshot();
  for (const persona of ["staff", "admin"] as const) for (const path of [BANK, person("noor"), `${person("noor")}?department=1`, evaluation(first[0]!), `${evaluation(first[0]!)}/pdf`])
    assert.equal((await call(persona, path, { accept: "text/html" })).status, 200, `${persona} ${path}`);
  await read<Reports>(call, "admin", REPORTS);
  assert.deepEqual(await snapshot(), still, "the pages only read");
});

test("EVAL_ACCEPT_STALE a stale question form, a bank that changed under an open evaluation form and invalid answers are refused and change nothing", async (t) => {
  const call = await gateway(t);
  const q = await created(call, "Arrives on time?", ["4"]);
  const opened = version(await bank(call, "admin"), q);
  // Another admin rewords it; the first form's edit and retire then come back as conflicts.
  assert.equal((await manage(call, [["action", "update"], ["id", q], ["version", opened], ["question", "Arrives on time, every shift?"], ["department", "4"]])).status, 200);
  const unchanged = await snapshot();
  const edit = await manage(call, [["action", "update"], ["id", q], ["version", opened], ["question", "Stale wording"], ["department", "5"]]);
  assert.equal(edit.status, 409, "an edit from a stale form is a conflict");
  const conflict = await edit.json() as { status: string; current: { question: string; departments: number[] }; attempted: { question: string } };
  assert.deepEqual([conflict.status, conflict.current.question, conflict.current.departments, conflict.attempted.question], ["conflict", "Arrives on time, every shift?", [4], "Stale wording"],
    "the question as it is now, beside the text that was not saved");
  assert.equal((await manage(call, [["action", "retire"], ["id", q], ["version", opened]])).status, 409, "a retire from a stale form is a conflict");
  assert.deepEqual(await snapshot(), unchanged, "a conflict writes nothing");
  const bad = await manage(call, [["action", "create"], ["question", "x".repeat(226)]]);
  assert.deepEqual([bad.status, await bad.json()], [400, { status: "invalid", field: "invalid_question" }], "a question over 225 characters is refused");
  assert.deepEqual(await snapshot(), unchanged, "a refused question writes nothing");

  // Staff open Sara's Social Media form; meanwhile an admin rewords its question. The save is refused.
  const open = (await read<PersonPage>(call, "staff", `${person("sara")}?department=4`)).form!.questions;
  assert.equal(open.length, 1);
  const fill = (questions: typeof open, rating = "7", from = "2026-11-01", to = "2026-11-30") => form([["department", "4"], ["startDate", from], ["endDate", to], ...answers(questions, [[rating, "On time"]])]);
  assert.equal((await manage(call, [["action", "update"], ["id", q], ["version", version(await bank(call, "admin"), q)], ["question", "Arrives on time for every shift?"], ["department", "4"]])).status, 200);
  const moved = await snapshot();
  const reworded = await call("staff", person("sara"), { method: "POST", body: fill(open) });
  assert.deepEqual([reworded.status, await reworded.json()], [400, { status: "invalid", field: "questions_changed" }], "a question reworded under the open form: refused");
  // A question joining the department under the open form is refused too.
  const fresh = (await read<PersonPage>(call, "staff", `${person("sara")}?department=4`)).form!.questions;
  await created(call, "Wears the uniform?", ["4"]);
  const joined = await snapshot();
  const extra = await call("staff", person("sara"), { method: "POST", body: fill(fresh) });
  assert.deepEqual([extra.status, await extra.json()], [400, { status: "invalid", field: "questions_changed" }], "a question added under the open form: refused");
  assert.deepEqual(await snapshot(), joined, "a refused evaluation writes nothing");
  const current = (await read<PersonPage>(call, "staff", `${person("sara")}?department=4`)).form!.questions;
  const twice = form([["department", "4"], ["startDate", "2026-11-01"], ["endDate", "2026-11-30"], ...answers(current, [["7", "On time"], ["7", "Yes"]])]);
  for (const [name, body, field] of [["a rating of 11", form([["department", "4"], ["startDate", "2026-11-01"], ["endDate", "2026-11-30"], ...answers(current, [["11", "On time"], ["7", "Yes"]])]), "invalid_rating"],
    ["a period that ends before it starts", form([["department", "4"], ["startDate", "2026-11-30"], ["endDate", "2026-11-01"], ...answers(current, [["7", "On time"], ["7", "Yes"]])]), "invalid_dates"],
    ["an empty answer", form([["department", "4"], ["startDate", "2026-11-01"], ["endDate", "2026-11-30"], ...answers(current, [["7", ""], ["7", "Yes"]])]), "invalid_answer"]] as const) {
    const res = await call("staff", person("sara"), { method: "POST", body });
    assert.deepEqual([res.status, await res.json()], [400, { status: "invalid", field }], `${name}: refused`);
  }
  assert.deepEqual(await snapshot(), joined, "refused answers write nothing");
  assert.equal((await call("staff", person("sara"), { method: "POST", body: twice })).status, 201, "the same form, filled in properly, is saved");
  assert.notDeepEqual(moved, joined);

  // Retiring twice: the second is refused as retired, not taken again.
  const latest = version(await bank(call, "admin"), q);
  assert.equal((await manage(call, [["action", "retire"], ["id", q], ["version", latest]])).status, 200);
  const retired = await snapshot();
  const again = await manage(call, [["action", "retire"], ["id", q], ["version", latest]]);
  assert.deepEqual([again.status, await again.json()], [400, { status: "invalid", field: "retired" }], "a retired question cannot be retired again");
  const edited = await manage(call, [["action", "update"], ["id", q], ["version", latest], ["question", "Back again?"]]);
  assert.deepEqual([edited.status, await edited.json()], [400, { status: "invalid", field: "retired" }], "nor edited");
  assert.deepEqual(await snapshot(), retired, "nothing changes after a retire");
});

test("EVAL_ACCEPT_DENIED everyone but StudentHub staff gets the same not found on every page and form, staff who are not admins cannot manage the bank or read the reports, and a write from another site is refused", async (t) => {
  const call = await gateway(t);
  const q = await created(call, "Speaks clearly?", ["5"]);
  const opened = await read<PersonPage>(call, "staff", `${person("sara")}?department=5`);
  const saved = await call("staff", person("sara"), { method: "POST", body: form([["department", "5"], ["startDate", "2026-09-01"], ["endDate", "2026-09-30"], ...answers(opened.form!.questions, [["9", "Very clear"]])]) });
  assert.equal(saved.status, 201);
  const id = (await saved.json() as { id: string }).id;
  const unchanged = await snapshot();
  const paths = [BANK, "/candidate-evaluations/departments/5", `/candidate-evaluations/questions/${q}`, person("sara"), `${person("sara")}?department=5`, evaluation(id), `${evaluation(id)}/pdf`, REPORTS];
  const posts = [[BANK, form([["action", "create"], ["question", "Denied question"], ["department", "5"]])], [BANK, form([["action", "retire"], ["id", q], ["version", version(await bank(call, "admin"), q)]])],
    [person("sara"), form([["department", "5"], ["startDate", "2026-09-01"], ["endDate", "2026-09-30"], ...answers(opened.form!.questions, [["1", "Denied"]])])]] as const;
  const notFound = {} as Record<string, string>;
  for (const accept of ["application/json", "text/html"]) {
    const res = await call(null, BANK, { accept });
    assert.equal(res.status, 404, `signed out ${accept}: not found`);
    notFound[accept] = `${res.status} ${await res.text()}`;
  }
  for (const persona of ["finance", "owner", "nobody", "unknown", null] as const) {
    for (const accept of ["application/json", "text/html"]) {
      for (const path of paths) {
        const res = await call(persona, path, { accept });
        assert.equal(`${res.status} ${await res.text()}`, notFound[accept], `${persona ?? "signed out"} GET ${path} ${accept}: the same not found`);
      }
      for (const [path, body] of posts) {
        const res = await call(persona, path, { method: "POST", accept, body });
        assert.equal(`${res.status} ${await res.text()}`, notFound[accept], `${persona ?? "signed out"} POST ${path} ${accept}: the same not found`);
      }
    }
  }
  assert.deepEqual(await snapshot(), unchanged, "no refused request writes anything");

  // Staff who are not admins read the bank but may not change it, and do not see the reports list.
  const staffPost = await call("staff", BANK, { method: "POST", body: posts[0][1] });
  assert.deepEqual([staffPost.status, staffPost.headers.get("allow")], [405, "GET"], "staff POST to the bank: method not allowed");
  for (const accept of ["application/json", "text/html"]) {
    const res = await call("staff", REPORTS, { accept });
    assert.equal(`${res.status} ${await res.text()}`, notFound[accept], `staff GET reports ${accept}: the same not found`);
  }
  // A write must come from this gateway's own pages: another origin, no origin, or a cross-site fetch is refused.
  for (const [name, options] of [["another origin", { origin: "https://elsewhere.test.invalid", site: "cross-site" }], ["no origin", { origin: null }],
    ["another origin that says it is same-site", { origin: "https://elsewhere.test.invalid" }],
    ["a cross-site fetch with this origin", { site: "cross-site" }]] as const) {
    const bankPost = await call("admin", BANK, { method: "POST", body: posts[0][1], ...options });
    assert.deepEqual([bankPost.status, await bankPost.json()], [403, { status: "forbidden" }], `an admin's bank write from ${name}: forbidden`);
    const evalPost = await call("staff", person("sara"), { method: "POST", body: posts[2][1], ...options });
    assert.deepEqual([evalPost.status, await evalPost.json()], [403, { status: "forbidden" }], `a staff evaluation from ${name}: forbidden`);
  }
  assert.deepEqual(await snapshot(), unchanged, "nothing refused writes anything");
});
