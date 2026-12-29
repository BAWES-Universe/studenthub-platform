import pg from "pg";
import { currentDecisions, issueDecisionAuthorization, type CurrentDecision, type IssueOutcome, type IssueRequest } from "./legacy-decisions.js";
// For the database suites and their mutation harness, which must exercise the package's own build.
export { accessTerms, issueDecisionAuthorization } from "./legacy-decisions.js";
export type { DecisionKey } from "./legacy-decisions.js";

/**
 * The gateway's port for the legacy access decision authorize page (migration 0416): the current decisions, and a
 * one-time authorization for one decision, issued only to an operator admin right after a fresh sign-in. Kept out of
 * the access barrel and the root, like the review store.
 */
export class PostgresLegacyAccessDecisions {
  readonly #pool: pg.Pool;
  constructor(options: { connectionString: string }) { this.#pool = new pg.Pool({ connectionString: options.connectionString, max: 2 }); }
  async close(): Promise<void> { await this.#pool.end(); }
  current(): Promise<CurrentDecision[]> { return currentDecisions(this.#pool); }
  issue(request: IssueRequest): Promise<IssueOutcome> { return issueDecisionAuthorization(this.#pool, request); }
}
