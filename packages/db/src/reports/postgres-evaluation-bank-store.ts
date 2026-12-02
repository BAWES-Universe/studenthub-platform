import { randomUUID } from "node:crypto";
import pg from "pg";
import { databaseUrl } from "../connection.js";

// A-30: the candidate evaluation question bank. Reads list live questions only (a retired
// question stays for the answers that cite it but leaves the bank), oldest first as legacy
// listed them, each with the department codes that ask it. Writes take the question's row lock,
// so an edit and a retire of the same question never interleave, and a question's departments
// are replaced in the same transaction as its wording, as legacy's form saved them together.

export interface EvaluationBankStoreOptions { readonly connectionString?: string; readonly pool?: pg.Pool }
export interface EvaluationQuestionRow { readonly id: string; readonly question: string; readonly departments: number[] }
export interface EvaluationQuestionWrite { readonly question: string; readonly departments: readonly number[] }
export type EvaluationQuestionWriteRefusal = { refused: "unknown" | "retired" };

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
        COALESCE(array_agg(d.department::int ORDER BY d.department) FILTER (WHERE d.department IS NOT NULL), '{}') AS departments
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

  /** The live question, locked; a refusal when it is missing or retired. */
  async #lock(c: pg.PoolClient, id: string): Promise<EvaluationQuestionWriteRefusal | null> {
    const row = (await c.query<{ retired: boolean }>("SELECT retired_at IS NOT NULL AS retired FROM candidate_evaluation_questions WHERE id = $1::uuid FOR UPDATE", [id])).rows[0];
    return !row ? { refused: "unknown" } : row.retired ? { refused: "retired" } : null;
  }

  async create(values: EvaluationQuestionWrite, actor: string): Promise<{ id: string }> {
    const id = randomUUID();
    await this.#transaction(async c => {
      await c.query("INSERT INTO candidate_evaluation_questions(id, question, created_by_principal_id) VALUES($1::uuid, $2, $3)", [id, values.question, actor]);
      await this.#departments(c, id, values.departments);
    });
    return { id };
  }

  async update(id: string, values: EvaluationQuestionWrite): Promise<true | EvaluationQuestionWriteRefusal> {
    return this.#transaction(async c => {
      const refused = await this.#lock(c, id);
      if (refused) return refused;
      await c.query("UPDATE candidate_evaluation_questions SET question = $2, updated_at = clock_timestamp() WHERE id = $1::uuid", [id, values.question]);
      await this.#departments(c, id, values.departments);
      return true as const;
    });
  }

  async retire(id: string): Promise<true | EvaluationQuestionWriteRefusal> {
    return this.#transaction(async c => {
      const refused = await this.#lock(c, id);
      if (refused) return refused;
      await c.query("UPDATE candidate_evaluation_questions SET retired_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1::uuid", [id]);
      return true as const;
    });
  }
}
