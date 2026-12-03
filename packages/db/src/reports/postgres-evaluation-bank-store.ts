import { randomUUID } from "node:crypto";
import pg from "pg";
import { databaseUrl } from "../connection.js";

// A-30: the candidate evaluation question bank. Reads list live questions only (a retired
// question stays for the answers that cite it but leaves the bank), oldest first as legacy
// listed them, each with the department codes that ask it. Writes take the question's row lock,
// so an edit and a retire of the same question never interleave, and a question's departments
// are replaced in the same transaction as its wording, as legacy's form saved them together.

export interface EvaluationBankStoreOptions { readonly connectionString?: string; readonly pool?: pg.Pool }
export interface EvaluationQuestionRow { readonly id: string; readonly question: string; readonly departments: number[]; readonly version: string }
export interface EvaluationQuestionWrite { readonly question: string; readonly departments: readonly number[] }
export type EvaluationQuestionWriteRefusal = { refused: "unknown" | "retired" } | { conflict: EvaluationQuestionRow };
// A question's version: updated_at in microseconds since the epoch, as text so no precision is lost.
const VERSION_SQL = "(floor(extract(epoch FROM q.updated_at) * 1000000))::bigint::text";
// Every write moves updated_at strictly forward, even if the clock stalls, so a version never repeats.
const NEXT_UPDATED_AT = "GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')";
/**
 * The bank's lock: every change to the bank (a question added, reworded, moved or retired) holds it
 * exclusively, and saving an evaluation holds it shared, so the department's set of questions and
 * their versions cannot change between the save's check and its insert, including by a new
 * question joining the department. Taken first in each transaction, before any row lock.
 */
export const EVALUATION_BANK_LOCK = 3_059_000_001;
export interface EvaluationWrite {
  readonly department: number; readonly startDate: string; readonly endDate: string;
  readonly answers: readonly { readonly questionId: string; readonly version: string; readonly rating: number; readonly answer: string }[];
}
export interface EvaluationSummaryRow {
  readonly id: string; readonly department: number; readonly startDate: string; readonly endDate: string;
  readonly staffName: string | null; readonly createdAt: string; readonly averageRating: string;
}
export interface EvaluationReportRow extends EvaluationSummaryRow { readonly personId: string; readonly personName: string | null }
export interface EvaluationDetailRow extends EvaluationSummaryRow {
  readonly personId: string; readonly personName: string | null;
  readonly answers: { question: string; rating: number; answer: string }[];
}

// A person's evaluations, newest first: the writer's name, and the average rating to one decimal.
const SUMMARY = `SELECT e.id::text AS id, e.department::int AS department, to_char(e.start_date,'YYYY-MM-DD') AS "startDate", to_char(e.end_date,'YYYY-MM-DD') AS "endDate",
  COALESCE(sp.display_name, s.display_name) AS "staffName", to_char(e.created_at AT TIME ZONE 'Asia/Kuwait','YYYY-MM-DD HH24:MI') AS "createdAt",
  (SELECT to_char(round(avg(a.rating), 1), 'FM990.0') FROM candidate_evaluation_answers a WHERE a.evaluation_id = e.id) AS "averageRating"
 FROM candidate_evaluations e LEFT JOIN principals s ON s.id = e.staff_principal_id LEFT JOIN person_profiles sp ON sp.principal_id = e.staff_principal_id`;

export class PostgresEvaluationBankStore {
  readonly #pool: pg.Pool;
  readonly #owns: boolean;
  constructor(options: EvaluationBankStoreOptions = {}) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close() { if (this.#owns) await this.#pool.end(); }

  async questions(): Promise<EvaluationQuestionRow[]> {
    return (await this.#pool.query<EvaluationQuestionRow>(
      `SELECT q.id::text AS id, q.question,
        COALESCE(array_agg(d.department::int ORDER BY d.department) FILTER (WHERE d.department IS NOT NULL), '{}') AS departments, ${VERSION_SQL} AS version
       FROM candidate_evaluation_questions q LEFT JOIN candidate_evaluation_question_departments d ON d.question_id = q.id
       WHERE q.retired_at IS NULL
       GROUP BY q.id ORDER BY q.created_at, q.id`)).rows;
  }

  async #transaction<T>(work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.#pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      const result = await work(c);
      await c.query("COMMIT");
      return result;
    } catch (error) {
      try { await c.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      c.release(broken);
    }
  }

  async #departments(c: pg.PoolClient, id: string, departments: readonly number[]): Promise<void> {
    await c.query("DELETE FROM candidate_evaluation_question_departments WHERE question_id = $1::uuid", [id]);
    if (departments.length) await c.query(
      "INSERT INTO candidate_evaluation_question_departments(question_id, department) SELECT $1::uuid, d FROM unnest($2::smallint[]) AS d", [id, departments]);
  }

  /**
   * The live question, locked, at the version the form showed; a refusal when it is missing or
   * retired, or the question as it is now when another admin changed it since the form was opened.
   */
  async #lock(c: pg.PoolClient, id: string, version: string): Promise<EvaluationQuestionWriteRefusal | null> {
    const row = (await c.query<{ retired: boolean; version: string }>(`SELECT q.retired_at IS NOT NULL AS retired, ${VERSION_SQL} AS version FROM candidate_evaluation_questions q WHERE q.id = $1::uuid FOR UPDATE`, [id])).rows[0];
    if (!row) return { refused: "unknown" };
    if (row.retired) return { refused: "retired" };
    if (row.version === version) return null;
    const current = (await c.query<EvaluationQuestionRow>(
      `SELECT q.id::text AS id, q.question, COALESCE(array_agg(d.department::int ORDER BY d.department) FILTER (WHERE d.department IS NOT NULL), '{}') AS departments, ${VERSION_SQL} AS version
       FROM candidate_evaluation_questions q LEFT JOIN candidate_evaluation_question_departments d ON d.question_id = q.id WHERE q.id = $1::uuid GROUP BY q.id`, [id])).rows[0]!;
    return { conflict: current };
  }

  async create(values: EvaluationQuestionWrite, actor: string): Promise<{ id: string }> {
    const id = randomUUID();
    await this.#transaction(async c => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_BANK_LOCK]);
      await c.query("INSERT INTO candidate_evaluation_questions(id, question, created_by_principal_id) VALUES($1::uuid, $2, $3)", [id, values.question, actor]);
      await this.#departments(c, id, values.departments);
    });
    return { id };
  }

  async update(id: string, version: string, values: EvaluationQuestionWrite): Promise<true | EvaluationQuestionWriteRefusal> {
    return this.#transaction(async c => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_BANK_LOCK]);
      const refused = await this.#lock(c, id, version);
      if (refused) return refused;
      await c.query(`UPDATE candidate_evaluation_questions SET question = $2, updated_at = ${NEXT_UPDATED_AT} WHERE id = $1::uuid`, [id, values.question]);
      await this.#departments(c, id, values.departments);
      return true as const;
    });
  }

  async retire(id: string, version: string): Promise<true | EvaluationQuestionWriteRefusal> {
    return this.#transaction(async c => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_BANK_LOCK]);
      const refused = await this.#lock(c, id, version);
      if (refused) return refused;
      await c.query(`UPDATE candidate_evaluation_questions SET retired_at = clock_timestamp(), updated_at = ${NEXT_UPDATED_AT} WHERE id = $1::uuid`, [id]);
      return true as const;
    });
  }

  // ---- Evaluations (slice 3) ----

  async person(personId: string): Promise<{ name: string | null } | undefined> {
    return (await this.#pool.query<{ name: string | null }>(
      "SELECT COALESCE(pp.display_name, p.display_name) AS name FROM principals p LEFT JOIN person_profiles pp ON pp.principal_id = p.id WHERE p.id = $1::text", [personId])).rows[0];
  }

  async forPerson(personId: string): Promise<EvaluationSummaryRow[]> {
    return (await this.#pool.query<EvaluationSummaryRow>(`${SUMMARY} WHERE e.person_principal_id = $1::text ORDER BY e.created_at DESC, e.id`, [personId])).rows;
  }

  async get(id: string): Promise<EvaluationDetailRow | undefined> {
    const row = (await this.#pool.query<Omit<EvaluationDetailRow, "answers">>(
      `SELECT x.*, e.person_principal_id AS "personId", COALESCE(pp.display_name, p.display_name) AS "personName"
       FROM (${SUMMARY} WHERE e.id = $1::uuid) x JOIN candidate_evaluations e ON e.id = x.id::uuid
       JOIN principals p ON p.id = e.person_principal_id LEFT JOIN person_profiles pp ON pp.principal_id = e.person_principal_id`, [id])).rows[0];
    if (!row) return undefined;
    const answers = (await this.#pool.query<{ question: string; rating: number; answer: string }>(
      "SELECT question, rating::int AS rating, answer FROM candidate_evaluation_answers WHERE evaluation_id = $1::uuid ORDER BY position", [id])).rows;
    return { ...row, answers };
  }

  async departmentQuestions(department: number): Promise<{ id: string; question: string; version: string }[]> {
    return (await this.#pool.query<{ id: string; question: string; version: string }>(
      `SELECT q.id::text AS id, q.question, ${VERSION_SQL} AS version FROM candidate_evaluation_questions q JOIN candidate_evaluation_question_departments d ON d.question_id = q.id
       WHERE d.department = $1 AND q.retired_at IS NULL ORDER BY q.created_at, q.id`, [department])).rows;
  }

  /**
   * Writes the evaluation and its answers in one transaction, holding the bank's lock shared so no
   * question can join, leave or change in the department meanwhile. The answers must be exactly the
   * department's live questions, each at the version the form showed; each answer keeps the wording
   * it was asked with, in bank order.
   */
  async createEvaluation(personId: string, values: EvaluationWrite, staff: string): Promise<{ id: string } | { refused: "unknown_person" | "questions_changed" }> {
    return this.#transaction(async c => {
      await c.query("SELECT pg_advisory_xact_lock_shared($1)", [EVALUATION_BANK_LOCK]);
      if (!(await c.query("SELECT 1 FROM principals WHERE id = $1::text FOR SHARE", [personId])).rowCount) return { refused: "unknown_person" as const };
      const live = (await c.query<{ id: string; question: string; version: string }>(
        `SELECT q.id::text AS id, q.question, ${VERSION_SQL} AS version FROM candidate_evaluation_questions q JOIN candidate_evaluation_question_departments d ON d.question_id = q.id
         WHERE d.department = $1 AND q.retired_at IS NULL ORDER BY q.created_at, q.id`, [values.department])).rows;
      const given = new Map(values.answers.map(a => [a.questionId, a]));
      if (live.length === 0 || live.length !== given.size || live.some(q => given.get(q.id)?.version !== q.version)) return { refused: "questions_changed" as const };
      const id = randomUUID();
      await c.query("INSERT INTO candidate_evaluations(id, person_principal_id, department, start_date, end_date, staff_principal_id) VALUES($1::uuid, $2, $3, $4::date, $5::date, $6)",
        [id, personId, values.department, values.startDate, values.endDate, staff]);
      await c.query(
        `INSERT INTO candidate_evaluation_answers(evaluation_id, position, question_id, question, answer, rating)
         SELECT $1::uuid, n, q, t, a, r FROM unnest($2::uuid[], $3::text[], $4::text[], $5::smallint[]) WITH ORDINALITY AS x(q, t, a, r, n)`,
        [id, live.map(q => q.id), live.map(q => q.question), live.map(q => given.get(q.id)!.answer), live.map(q => given.get(q.id)!.rating)]);
      return { id };
    });
  }

  // ---- Reports list (slice 4) ----

  /** Evaluations matching every given filter, newest first, one page of them, and how many match in all. */
  /**
   * One page of every evaluation, newest first, with the count across all pages. The count and the page come from
   * one statement, so one snapshot: an evaluation saved meanwhile is in both or in neither. A page past the end is
   * empty and still carries the count.
   */
  async reports(filter: { staff: string | null; person: string | null; department: number | null }, limit: number, offset: number): Promise<{ total: number; rows: EvaluationReportRow[] }> {
    const where = "($1::text IS NULL OR e.staff_principal_id = $1) AND ($2::text IS NULL OR e.person_principal_id = $2) AND ($3::smallint IS NULL OR e.department = $3)";
    const { rows: [found] } = await this.#pool.query<{ total: number; rows: EvaluationReportRow[] }>(
      `WITH page AS (
         SELECT x.*, e.person_principal_id AS "personId", COALESCE(pp.display_name, p.display_name) AS "personName", e.created_at AS at, e.id AS eid
         FROM (${SUMMARY} WHERE ${where} ORDER BY e.created_at DESC, e.id LIMIT $4 OFFSET $5) x JOIN candidate_evaluations e ON e.id = x.id::uuid
         LEFT JOIN principals p ON p.id = e.person_principal_id LEFT JOIN person_profiles pp ON pp.principal_id = e.person_principal_id)
       SELECT (SELECT count(*)::int FROM candidate_evaluations e WHERE ${where}) AS total,
         COALESCE((SELECT json_agg(to_jsonb(page) - 'at' - 'eid' ORDER BY page.at DESC, page.eid) FROM page), '[]'::json) AS rows`,
      [filter.staff, filter.person, filter.department, limit, offset]);
    return { total: found!.total, rows: found!.rows };
  }

  /** Who the filters offer: staff who wrote an evaluation and people who have one, by name and then id. */
  async reportChoices(): Promise<{ staff: { id: string; name: string | null }[]; people: { id: string; name: string | null }[] }> {
    const choices = (column: "staff_principal_id" | "person_principal_id") => this.#pool.query<{ id: string; name: string | null }>(
      `SELECT DISTINCT e.${column} AS id, COALESCE(pp.display_name, p.display_name) AS name FROM candidate_evaluations e
       LEFT JOIN principals p ON p.id = e.${column} LEFT JOIN person_profiles pp ON pp.principal_id = e.${column}
       WHERE e.${column} IS NOT NULL ORDER BY name NULLS LAST, id`).then(r => r.rows);
    const [staff, people] = await Promise.all([choices("staff_principal_id"), choices("person_principal_id")]);
    return { staff, people };
  }
}
