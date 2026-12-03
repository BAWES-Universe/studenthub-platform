import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { EVALUATION_BANK_LOCK, PostgresEvaluationBankStore } from "@studenthub/db/reports";

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, store: PostgresEvaluationBankStore, staff: string, person: string;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  const authz = new PostgresAuthzStore(pool);
  store = new PostgresEvaluationBankStore({ pool });
  staff = `evb-staff-${randomUUID()}`; person = `evb-person-${randomUUID()}`;
  for (const id of [staff, person]) await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
});
after(async () => { await store.close(); await pool.end(); });

async function question(text: string, departments: number[], at: string, retired = false): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO candidate_evaluation_questions(id, question, created_by_principal_id, created_at, retired_at) VALUES($1,$2,$3,$4,$5)", [id, text, staff, at, retired ? at : null]);
  for (const d of departments) await pool.query("INSERT INTO candidate_evaluation_question_departments(question_id, department) VALUES($1,$2)", [id, d]);
  return id;
}
const all = async (ids: string[]) => (await store.questions()).filter(q => ids.includes(q.id));
const mine = async (ids: string[]) => (await all(ids)).map(({ version: _v, ...q }) => q);
const version = async (id: string) => (await all([id]))[0]?.version ?? "";

test("EVALBANK_STORE live questions, oldest first, with their departments ascending; retired ones leave the bank", async () => {
  const late = await question("Answers within the call target", [3], "2026-12-02T10:00:00Z");
  const early = await question("Greets customers", [3, 1], "2026-12-01T10:00:00Z");
  const none = await question("Kept with no department", [], "2026-12-01T11:00:00Z");
  const gone = await question("Retired question", [2], "2026-12-01T09:00:00Z", true);
  assert.deepEqual(await mine([late, early, none, gone]), [
    { id: early, question: "Greets customers", departments: [1, 3] },
    { id: none, question: "Kept with no department", departments: [] },
    { id: late, question: "Answers within the call target", departments: [3] },
  ]);
});

test("EVALBANK_SCHEMA the tables refuse what legacy refused and keep answers tied to their question", async () => {
  const reject = (sql: string, params: unknown[], why: string) => assert.rejects(pool.query(sql, params), /violates|invalid/, why);
  await reject("INSERT INTO candidate_evaluation_questions(id, question) VALUES($1,$2)", [randomUUID(), ""], "a question needs words");
  await reject("INSERT INTO candidate_evaluation_questions(id, question) VALUES($1,$2)", [randomUUID(), "x".repeat(226)], "at most 225 characters, as legacy");
  await reject("INSERT INTO candidate_evaluation_questions(id, question) VALUES($1,$2)", [randomUUID(), " padded "], "trimmed");
  const q = await question("Knows the product range", [1], "2026-12-01T12:00:00Z");
  await reject("INSERT INTO candidate_evaluation_question_departments(question_id, department) VALUES($1,$2)", [q, 6], "only legacy's five departments");
  await reject("INSERT INTO candidate_evaluation_question_departments(question_id, department) VALUES($1,$2)", [q, 1], "a department asks a question once");
  const legacy = `ceq-${randomUUID()}`;
  await pool.query("INSERT INTO candidate_evaluation_questions(id, question, legacy_ceq_uuid) VALUES($1,$2,$3)", [randomUUID(), "Imported", legacy]);
  await reject("INSERT INTO candidate_evaluation_questions(id, question, legacy_ceq_uuid) VALUES($1,$2,$3)", [randomUUID(), "Imported again", legacy], "a legacy question imports once");

  const evaluation = randomUUID();
  await reject("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date) VALUES($1,$2,1,'2026-12-02','2026-12-01')", [randomUUID(), person], "the period cannot end before it starts");
  await reject("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date) VALUES($1,$2,0,'2026-12-01','2026-12-02')", [randomUUID(), person], "only legacy's five departments");
  await pool.query("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date, staff_principal_id) VALUES($1,$2,1,'2026-12-01','2026-12-02',$3)", [evaluation, person, staff]);
  const answer = "INSERT INTO candidate_evaluation_answers(evaluation_id, position, question_id, question, answer, rating) VALUES($1,$2,$3,$4,$5,$6)";
  await reject(answer, [evaluation, 1, q, "Knows the product range", "Good", 11], "ratings are 1 to 10, as legacy");
  await reject(answer, [evaluation, 1, q, "Knows the product range", "Good", 0], "ratings are 1 to 10, as legacy");
  await reject(answer, [evaluation, 1, q, "Knows the product range", "", 5], "an answer needs words, as legacy");
  await pool.query(answer, [evaluation, 1, q, "Knows the product range", "Good", 10]);
  await reject(answer, [evaluation, 2, q, "Knows the product range", "Again", 5], "a question is answered once per evaluation");
  await reject("DELETE FROM candidate_evaluation_questions WHERE id = $1", [q], "an answered question cannot be deleted, only retired");
  await pool.query("UPDATE candidate_evaluation_questions SET retired_at = clock_timestamp() WHERE id = $1", [q]);
  assert.deepEqual((await pool.query("SELECT question, rating FROM candidate_evaluation_answers WHERE evaluation_id = $1", [evaluation])).rows, [{ question: "Knows the product range", rating: 10 }], "retiring keeps the answer");
  assert.deepEqual(await mine([q]), [], "a retired question leaves the bank");
});

test("EVALBANK_WRITE create, reword and reassign, retire; a retired or unknown question refuses; answers keep their wording", async () => {
  const made = await store.create({ question: "Explains the offer", departments: [2, 4] }, staff);
  assert.deepEqual(await mine([made.id]), [{ id: made.id, question: "Explains the offer", departments: [2, 4] }]);
  assert.equal((await pool.query("SELECT created_by_principal_id FROM candidate_evaluation_questions WHERE id = $1", [made.id])).rows[0].created_by_principal_id, staff);
  const evaluation = randomUUID();
  await pool.query("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date) VALUES($1,$2,2,'2026-12-01','2026-12-02')", [evaluation, person]);
  await pool.query("INSERT INTO candidate_evaluation_answers(evaluation_id, position, question_id, question, answer, rating) VALUES($1,1,$2,'Explains the offer','Well',8)", [evaluation, made.id]);
  assert.match(await version(made.id), /^[0-9]{16}$/, "a version is microseconds since the epoch, as digits");
  assert.equal(await store.update(made.id, await version(made.id), { question: "Explains the offer clearly", departments: [5] }), true);
  assert.deepEqual(await mine([made.id]), [{ id: made.id, question: "Explains the offer clearly", departments: [5] }], "wording and departments replaced together");
  assert.equal(await store.update(made.id, await version(made.id), { question: "No departments now", departments: [] }), true);
  assert.deepEqual(await mine([made.id]), [{ id: made.id, question: "No departments now", departments: [] }]);
  assert.equal((await pool.query("SELECT question FROM candidate_evaluation_answers WHERE evaluation_id = $1", [evaluation])).rows[0].question, "Explains the offer", "an answer keeps the wording it was asked with");
  const last = await version(made.id);
  assert.equal(await store.retire(made.id, last), true);
  assert.deepEqual(await mine([made.id]), []);
  assert.deepEqual(await store.retire(made.id, last), { refused: "retired" });
  assert.deepEqual(await store.update(made.id, last, { question: "Back", departments: [1] }), { refused: "retired" });
  assert.deepEqual(await store.update(randomUUID(), last, { question: "Q", departments: [] }), { refused: "unknown" });
  assert.deepEqual(await store.retire(randomUUID(), last), { refused: "unknown" });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM candidate_evaluation_question_departments WHERE question_id = $1", [made.id])).rows[0].n, 0, "a retired question kept no stray departments from the refused edit");
});

test("EVALBANK_STALE two admins open the same version: the first edit wins, the second edit and a stale retire get the question as it is now and write nothing", async () => {
  const made = await store.create({ question: "Explains the offer", departments: [2] }, staff);
  const opened = await version(made.id);
  assert.equal(await store.update(made.id, opened, { question: "Explains the offer clearly", departments: [5] }), true, "the first admin's edit");
  const now = await version(made.id);
  assert.ok(BigInt(now) > BigInt(opened), "every write moves the version forward");
  const current = { id: made.id, question: "Explains the offer clearly", departments: [5], version: now };
  assert.deepEqual(await store.update(made.id, opened, { question: "Explains pricing", departments: [1, 3] }), { conflict: current }, "the second admin's stale edit");
  assert.deepEqual(await store.retire(made.id, opened), { conflict: current }, "a stale retire");
  assert.deepEqual(await all([made.id]), [current], "neither the wording, the departments nor the version moved");
  assert.equal(await store.update(made.id, now, { question: "Explains pricing", departments: [1, 3] }), true, "the reviewed form goes through");
});

test("EVALBANK_ATOMIC an edit whose departments fail writes nothing: the wording and version stay as they were", async () => {
  const made = await store.create({ question: "Keeps the till balanced", departments: [1] }, staff);
  const before = await all([made.id]);
  await assert.rejects(store.update(made.id, before[0]!.version, { question: "Half written", departments: [1, 6] }), /violates/);
  assert.deepEqual(await all([made.id]), before, "no partial write");
  await assert.rejects(store.create({ question: "Half created", departments: [7] }, staff), /violates/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM candidate_evaluation_questions WHERE question = 'Half created'")).rows[0].n, 0, "no partial create");
});

test("EVALBANK_RACE a retire and an edit from the same form never both land", async () => {
  const made = await store.create({ question: "Race", departments: [1] }, staff);
  const opened = await version(made.id);
  const results = await Promise.all([store.retire(made.id, opened), store.update(made.id, opened, { question: "Race edited", departments: [2, 3] })]);
  const retiredFirst = results[0] === true;
  assert.equal(results.filter(r => r === true).length, 1, "exactly one write lands");
  const row = (await pool.query("SELECT question, retired_at IS NOT NULL AS retired FROM candidate_evaluation_questions WHERE id = $1", [made.id])).rows[0];
  assert.deepEqual(row, retiredFirst ? { question: "Race", retired: true } : { question: "Race edited", retired: false });
  if (retiredFirst) assert.deepEqual(results[1], { refused: "retired" });
  else assert.deepEqual(results[0], { conflict: { id: made.id, question: "Race edited", departments: [2, 3], version: await version(made.id) } });
});

const answer = async (questionId: string, rating: number, text: string) => ({ questionId, version: await version(questionId), rating, answer: text });
const retireDepartment = (dept: number) => pool.query("UPDATE candidate_evaluation_questions q SET retired_at = clock_timestamp() FROM candidate_evaluation_question_departments d WHERE d.question_id = q.id AND d.department = $1 AND q.retired_at IS NULL", [dept]);

test("EVALREC_STORE an evaluation saves with the department's questions in bank order, keeps their wording, and lists newest first", async () => {
  const dept = 4;
  await retireDepartment(dept);
  const a = await store.create({ question: "First asked", departments: [dept] }, staff);
  const b = await store.create({ question: "Second asked", departments: [dept, 1] }, staff);
  assert.deepEqual(await store.departmentQuestions(dept), [{ id: a.id, question: "First asked", version: await version(a.id) }, { id: b.id, question: "Second asked", version: await version(b.id) }]);
  assert.deepEqual(await store.person(person), { name: null });
  assert.equal(await store.person(`missing-${randomUUID()}`), undefined);
  const values = { department: dept, startDate: "2026-11-01", endDate: "2026-11-30", answers: [await answer(b.id, 6, "Fine"), await answer(a.id, 9, "Great")] };
  const made = await store.createEvaluation(person, values, staff);
  assert.ok("id" in made);
  assert.equal(await store.update(a.id, await version(a.id), { question: "First asked, reworded", departments: [dept] }), true);
  const detail = await store.get(made.id);
  assert.deepEqual(detail && { ...detail, createdAt: "x", staffName: detail.staffName === null ? null : "named" }, {
    id: made.id, department: dept, startDate: "2026-11-01", endDate: "2026-11-30", staffName: null, createdAt: "x", averageRating: "7.5", personId: person, personName: null,
    answers: [{ question: "First asked", rating: 9, answer: "Great" }, { question: "Second asked", rating: 6, answer: "Fine" }],
  });
  const later = await store.createEvaluation(person, { ...values, answers: [await answer(b.id, 10, "Better"), await answer(a.id, 10, "Best")] }, staff);
  assert.ok("id" in later);
  assert.deepEqual((await store.forPerson(person)).filter(e => [made.id, later.id].includes(e.id)).map(e => [e.id, e.averageRating]), [[later.id, "10.0"], [made.id, "7.5"]]);
  assert.equal(await store.get(randomUUID()), undefined);
});

test("EVALREC_GUARD an evaluation needs exactly the department's live questions and a known person; refusals write nothing", async () => {
  const dept = 5;
  await retireDepartment(dept);
  const a = await store.create({ question: "Only question", departments: [dept] }, staff);
  const other = await store.create({ question: "Elsewhere", departments: [2] }, staff);
  const base = { department: dept, startDate: "2026-11-01", endDate: "2026-11-02" };
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM candidate_evaluations WHERE department = $1", [dept])).rows[0].n as number;
  const before = await count();
  assert.deepEqual(await store.createEvaluation(person, { ...base, answers: [] }, staff), { refused: "questions_changed" }, "nothing answered");
  assert.deepEqual(await store.createEvaluation(person, { ...base, answers: [await answer(other.id, 5, "x")] }, staff), { refused: "questions_changed" }, "another department's question");
  assert.deepEqual(await store.createEvaluation(person, { ...base, answers: [await answer(a.id, 5, "x"), await answer(other.id, 5, "x")] }, staff), { refused: "questions_changed" }, "an extra question");
  assert.deepEqual(await store.createEvaluation(`missing-${randomUUID()}`, { ...base, answers: [await answer(a.id, 5, "x")] }, staff), { refused: "unknown_person" });
  const shown = await answer(a.id, 5, "x");
  assert.equal(await store.retire(a.id, shown.version), true);
  assert.deepEqual(await store.createEvaluation(person, { ...base, answers: [shown] }, staff), { refused: "questions_changed" }, "a question retired while the form was open");
  assert.equal(await count(), before, "refusals wrote nothing");
});

test("EVALREC_STALE a question reworded while the form was open refuses the save and writes nothing; the form as now shown saves", async () => {
  const dept = 3;
  await retireDepartment(dept);
  const a = await store.create({ question: "Handles complaints", departments: [dept] }, staff);
  const b = await store.create({ question: "Keeps call notes", departments: [dept] }, staff);
  const shown = [await answer(a.id, 8, "Calmly"), await answer(b.id, 7, "Usually")];
  assert.equal(await store.update(a.id, shown[0]!.version, { question: "Handles complaints within a day", departments: [dept] }), true, "reworded, same departments");
  const base = { department: dept, startDate: "2026-11-01", endDate: "2026-11-02" };
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM candidate_evaluations WHERE department = $1", [dept])).rows[0].n as number;
  const before = await count();
  assert.deepEqual(await store.createEvaluation(person, { ...base, answers: shown }, staff), { refused: "questions_changed" }, "stale wording refused");
  assert.equal(await count(), before, "nothing written");
  const fresh = await store.createEvaluation(person, { ...base, answers: [await answer(a.id, 8, "Calmly"), shown[1]!] }, staff);
  assert.ok("id" in fresh, "the form as now shown saves");
  assert.deepEqual((await store.get(fresh.id))!.answers.map(x => x.question), ["Handles complaints within a day", "Keeps call notes"], "with the wording shown");
});

test("EVALREC_LOCK a bank change and an evaluation save never overlap: a new question waits for the save, and the save waits for a bank change", async () => {
  const dept = 2;
  await retireDepartment(dept);
  const a = await store.create({ question: "Explains the product", departments: [dept] }, staff);
  const settled = async (p: Promise<unknown>) => Promise.race([p.then(() => true, () => true), new Promise(r => setTimeout(() => r(false), 300))]);
  // An evaluation save in progress holds the bank lock shared: a question joining the department waits.
  const saving = await pool.connect(), changing = await pool.connect();
  try {
    await saving.query("BEGIN"); await saving.query("SELECT pg_advisory_xact_lock_shared($1)", [EVALUATION_BANK_LOCK]);
    const joining = store.create({ question: "Upsells accessories", departments: [dept] }, staff);
    const moving = store.update(a.id, await version(a.id), { question: "Explains the product", departments: [dept, 1] });
    const joined = await settled(joining), moved = await settled(moving);
    await saving.query("COMMIT");
    assert.equal(joined, false, "a new question waits for the save");
    assert.equal(moved, false, "an edit waits for the save");
    await joining; assert.equal(await moving, true);
    // A bank change in progress holds it exclusively: a save waits, then sees the new question and refuses the stale form.
    const shown = [await answer(a.id, 6, "Clearly")];
    await changing.query("BEGIN"); await changing.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_BANK_LOCK]);
    const joins = randomUUID();
    await changing.query("INSERT INTO candidate_evaluation_questions(id, question) VALUES($1, 'Joins mid-save')", [joins]);
    await changing.query("INSERT INTO candidate_evaluation_question_departments(question_id, department) VALUES($1, $2)", [joins, dept]);
    const save = store.createEvaluation(person, { department: dept, startDate: "2026-11-01", endDate: "2026-11-02", answers: shown }, staff);
    const waited = !(await settled(save));
    await changing.query("COMMIT");
    assert.ok(waited, "the save waits for the bank change");
    assert.deepEqual(await save, { refused: "questions_changed" }, "and then refuses: a question joined the department");
  } finally {
    for (const c of [saving, changing]) { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
  }
});

test("EVALREPORT_STORE every evaluation newest first, each filter narrowing and combining, paged with the full count; the filters offer who has evaluations", async () => {
  const authz = new PostgresAuthzStore(pool);
  const writer = `evr-staff-${randomUUID()}`, b = `evr-person-b-${randomUUID()}`, c = `evr-person-c-${randomUUID()}`;
  for (const id of [writer, b, c]) await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await pool.query("UPDATE principals SET display_name = $2 WHERE id = $1", [writer, "Zed Writer"]);
  await pool.query("UPDATE principals SET display_name = $2 WHERE id = $1", [b, "Bea"]);
  const q = await question("Reports question", [], "2026-12-01T13:00:00Z");
  const evaluation = async (who: string, department: number, at: string, ratings: number[] = [], by: string | null = writer) => {
    const id = randomUUID();
    await pool.query("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date, staff_principal_id, created_at) VALUES($1,$2,$3,'2026-11-01','2026-11-30',$4,$5)", [id, who, department, by, at]);
    for (const [i, r] of ratings.entries()) await pool.query("INSERT INTO candidate_evaluation_answers(evaluation_id, position, question_id, question, answer, rating) VALUES($1,$2,$3,'Reports question','Fine',$4)", [id, i + 1, i === 0 ? q : await question(`Reports question ${i}`, [], "2026-12-01T13:00:00Z"), r]);
    return id;
  };
  const e1 = await evaluation(b, 2, "2030-01-01T10:00:00Z", [7, 8]);
  const e2 = await evaluation(b, 4, "2030-01-02T10:00:00Z");
  const e3 = await evaluation(c, 2, "2030-01-03T10:00:00Z");
  const unsigned = await evaluation(c, 2, "2030-01-04T10:00:00Z", [], null);
  const ids = async (f: { staff?: string; person?: string; department?: number }, limit = 50, offset = 0) => {
    const found = await store.reports({ staff: f.staff ?? null, person: f.person ?? null, department: f.department ?? null }, limit, offset);
    return [found.total, found.rows.map(r => r.id)];
  };
  assert.deepEqual(await ids({ staff: writer }), [3, [e3, e2, e1]], "by writer, newest first");
  assert.deepEqual(await ids({ person: b }), [2, [e2, e1]], "by person");
  assert.deepEqual(await ids({ person: c }), [2, [unsigned, e3]], "by person, with an evaluation whose writer is gone");
  assert.deepEqual(await ids({ staff: writer, department: 2 }), [2, [e3, e1]], "writer and department combine");
  assert.deepEqual(await ids({ staff: writer, person: b, department: 2 }), [1, [e1]], "all three combine");
  assert.deepEqual(await ids({ staff: writer }, 1, 1), [3, [e2]], "a page keeps the full count");
  assert.deepEqual(await ids({ staff: writer }, 50, 50), [3, []], "a page past the end is empty and keeps the count");
  assert.deepEqual(await ids({ staff: `evr-nobody-${randomUUID()}` }), [0, []], "a well-formed id with no evaluations: none, not an error");
  // The count and the page are read in one statement, so from one snapshot: a save between them cannot skew the pages.
  let statements = 0;
  const counted = new PostgresEvaluationBankStore({ pool: { query: (...args: unknown[]) => { statements++; return (pool.query as (...a: unknown[]) => unknown).apply(pool, args); } } as unknown as typeof pool });
  assert.deepEqual((await counted.reports({ staff: writer, person: null, department: null }, 1, 5)).total, 3);
  assert.equal(statements, 1, "EVALREPORT_SNAPSHOT count and page in one statement, including a page past the end");
  const all = await store.reports({ staff: null, person: null, department: null }, 2, 0);
  assert.deepEqual(all.rows.map(r => r.id), [unsigned, e3], "no filter: everything, newest first");
  const [row] = (await store.reports({ staff: writer, person: b, department: 2 }, 50, 0)).rows;
  assert.deepEqual({ ...row, createdAt: row!.createdAt.length }, { id: e1, department: 2, startDate: "2026-11-01", endDate: "2026-11-30", staffName: "Zed Writer", createdAt: 16, averageRating: "7.5", personId: b, personName: "Bea" });
  const choices = await store.reportChoices();
  assert.deepEqual(choices.staff.filter(s => s.id === writer), [{ id: writer, name: "Zed Writer" }], "a writer is offered once, by name");
  assert.ok(!choices.staff.some(s => s.id === null), "an evaluation with no writer offers no blank writer");
  assert.deepEqual(choices.people.filter(p => p.id === b || p.id === c), [{ id: b, name: "Bea" }, ...(choices.people.filter(p => p.id === c))], "people with evaluations, named first");
  assert.equal(choices.people.filter(p => p.id === c).length, 1, "a person is offered once");
});
