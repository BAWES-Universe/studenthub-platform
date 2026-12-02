import pg from "pg";
import { databaseUrl } from "../connection.js";

// A-30 slice 1: the candidate evaluation question bank, read-only. Live questions only (a
// retired question stays for the answers that cite it but leaves the bank), oldest first as
// legacy listed them, each with the department codes that ask it.

export interface EvaluationBankStoreOptions { readonly connectionString?: string; readonly pool?: pg.Pool }
export interface EvaluationQuestionRow { readonly id: string; readonly question: string; readonly departments: number[] }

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
}
