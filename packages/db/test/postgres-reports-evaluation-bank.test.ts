import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresEvaluationBankStore } from "@studenthub/db/reports";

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
const mine = async (ids: string[]) => (await store.questions()).filter(q => ids.includes(q.id));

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
