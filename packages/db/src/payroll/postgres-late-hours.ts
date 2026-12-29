import type pg from "pg";
import type { PayLineWritePolicy } from "./postgres-pay-lines-store.js";

/**
 * F2 late hours (migration 0563). A generation claim covers a person's contract for a whole period, so hours
 * approved in that period after it was generated (a session created, or approved, later) are paid by no line,
 * and the claim keeps any later generation of that period from paying them. Industry practice is to carry such
 * hours as a prior-period exception that blocks the next pay run until it is reconciled; that is the rule here:
 * every generation of the company lists them (`late_hours_after_generation`) and holds until Finance records,
 * once per session lineage, what became of them: paid by a line Finance added for that person, or waived with a
 * reason. Detection reads the rows as they are each time, so hours that become late after any lock was released
 * are still found by the next run, whatever their timing. The original line is never touched or duplicated.
 */
export interface LateHours {
  /** The claim the hours fall behind: its line, person, contract and period. */
  readonly claimLineId: string; readonly personId: string; readonly contractId: string;
  readonly period: { readonly start: string; readonly end: string };
  /** The session lineage (its first session's id) and the session in force now, with its day and seconds. */
  readonly rootId: string; readonly sessionId: string; readonly workDate: string; readonly durationSeconds: number;
}
export type LateHoursDecision =
  | { readonly kind: "decided"; readonly rootId: string; readonly disposition: "paid" | "waived" }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "not_late" | "invalid_line" | "command_conflict" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Approved, closed, in-force hours of the company's claimed people and contracts, inside each claim's period,
 * whose lineage no generated line pays and no disposition settles. `root` narrows it to one lineage.
 */
export async function lateHoursOf(client: Pick<pg.PoolClient, "query">, companyId: string, root?: string): Promise<readonly LateHours[]> {
  const { rows } = await client.query<{ claim_line_id: string; person_id: string; contract_id: string; period_start: string; period_end: string;
    root_id: string; session_id: string; work_date: string; duration_seconds: number }>(
    `SELECT c.line_id AS claim_line_id, c.person_id, c.contract_id, to_char(c.period_start,'YYYY-MM-DD') AS period_start, to_char(c.period_end,'YYYY-MM-DD') AS period_end,
       root.id::text AS root_id, s.id::text AS session_id, to_char(s.work_date,'YYYY-MM-DD') AS work_date, s.duration_seconds
     FROM pay_generation_claims c JOIN pay_transfers t ON t.id = c.transfer_id
     JOIN work_sessions s ON s.person_principal_id = c.person_id AND s.org_id = t.company_id AND s.work_date BETWEEN c.period_start AND c.period_end
     JOIN work_assignments a ON a.id = s.assignment_id AND a.pay_contract_id::text = c.contract_id
     CROSS JOIN LATERAL (WITH RECURSIVE up(id, parent) AS (
         SELECT s.id, s.corrects_session_id
         UNION ALL SELECT p.id, p.corrects_session_id FROM work_sessions p JOIN up ON p.id = up.parent)
       SELECT id FROM up WHERE parent IS NULL) root
     WHERE t.company_id = $1 AND s.status = 'approved' AND s.ended_at IS NOT NULL AND s.deleted_at IS NULL AND work_session_in_force(s.id)
       AND ($2::text IS NULL OR root.id::text = $2)
       AND NOT EXISTS (SELECT 1 FROM pay_generation_roots r WHERE r.root_id = root.id::text)
       AND NOT EXISTS (SELECT 1 FROM pay_late_hours_dispositions d WHERE d.root_id = root.id::text)
     ORDER BY c.period_start, c.person_id, c.contract_id, s.work_date, root.id`, [companyId, root ?? null]);
  return rows.map(r => Object.freeze({ claimLineId: r.claim_line_id, personId: r.person_id, contractId: r.contract_id,
    period: Object.freeze({ start: r.period_start, end: r.period_end }), rootId: r.root_id, sessionId: r.session_id, workDate: r.work_date, durationSeconds: r.duration_seconds }));
}

/** Finance's list of a company's late hours and its record of what became of each, under the A-18 write rule. */
export class PostgresLateHoursDispositions {
  readonly #pool: pg.Pool;
  readonly #policy: PayLineWritePolicy;
  constructor(pool: pg.Pool, policy: PayLineWritePolicy) { this.#pool = pool; this.#policy = policy; }

  /** The company's late hours; null when the company is not the actor's to generate. */
  async list(actorId: string, companyId: string): Promise<readonly LateHours[] | null> {
    return this.#transaction(async (c) => await this.#policy(c, actorId, companyId) ? lateHoursOf(c, companyId) : null, true);
  }

  /**
   * Records once what became of one late lineage: `paid` by a line Finance added for that person at that company
   * (never a generated line), or `waived` with a reason. The same command id returns the same answer.
   */
  async decide(actorId: string, companyId: string, input: { readonly rootId: string; readonly command: string } &
    ({ readonly kind: "paid"; readonly lineId: string } | { readonly kind: "waived"; readonly reason: string })): Promise<LateHoursDecision> {
    if (!actorId || !companyId || !UUID.test(input.rootId ?? "") || !UUID.test(input.command ?? "")
      || (input.kind === "paid" ? !input.lineId : input.kind !== "waived" || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500)) {
      return { kind: "refused", code: "invalid_input" };
    }
    try { return await this.#decide(actorId, companyId, input); }
    catch (error) {
      // The command lock makes this unreachable; should a command id still meet its unique index, it is a conflict, not an outage.
      const e = error as { code?: string; constraint?: string };
      if (e.code === "23505" && e.constraint === "pay_late_hours_dispositions_command_id_key") return { kind: "refused", code: "command_conflict" };
      throw error;
    }
  }

  async #decide(actorId: string, companyId: string, input: { readonly rootId: string; readonly command: string } &
    ({ readonly kind: "paid"; readonly lineId: string } | { readonly kind: "waived"; readonly reason: string })): Promise<LateHoursDecision> {
    return this.#transaction(async (c): Promise<LateHoursDecision> => {
      if (!await this.#policy(c, actorId, companyId)) return { kind: "refused", code: "not_found" };
      // One use of a command id at a time, then one decision at a time per lineage (the lock generation's root
      // reservation also takes, migration 0563). A replay is answered from the stored row, and only when it is the
      // same decision in every detail.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5631))", [input.command]);
      await c.query("SELECT pay_late_hours_lineage_lock($1::text)", [input.rootId]);
      const replay = (await c.query<{ root_id: string; kind: "paid" | "waived"; decided_by: string; paid_line_id: string | null; reason: string | null }>(
        "SELECT root_id, kind, decided_by, paid_line_id, reason FROM pay_late_hours_dispositions WHERE command_id = $1", [input.command])).rows[0];
      if (replay) return replay.root_id === input.rootId && replay.decided_by === actorId && replay.kind === input.kind
        && replay.paid_line_id === (input.kind === "paid" ? input.lineId : null) && replay.reason === (input.kind === "waived" ? input.reason.trim() : null)
        ? { kind: "decided", rootId: replay.root_id, disposition: replay.kind } : { kind: "refused", code: "command_conflict" };
      const late = (await lateHoursOf(c, companyId, input.rootId))[0];
      if (!late) return { kind: "refused", code: "not_late" };
      if (input.kind === "paid") {
        // The line and its transfer are held FOR SHARE until COMMIT: an edit or a cancel waits, then meets the
        // disposition (migration 0563 keeps a paying line's amounts and its transfer). A line that pays nothing pays nothing.
        const ok = (await c.query(`SELECT 1 FROM pay_transfer_lines l JOIN pay_transfers t ON t.id = l.transfer_id
          WHERE l.id = $1 AND l.person_id = $2 AND t.company_id = $3 AND NOT t.deleted AND t.status <> 'cancelled' AND l.candidate_total > 0
            AND NOT EXISTS (SELECT 1 FROM pay_generation_claims g WHERE g.line_id = l.id) FOR SHARE OF l, t`,
        [input.lineId, late.personId, companyId])).rowCount;
        if (!ok) return { kind: "refused", code: "invalid_line" };
      }
      await c.query(`INSERT INTO pay_late_hours_dispositions(root_id, claim_line_id, kind, paid_line_id, reason, command_id, decided_by) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [input.rootId, late.claimLineId, input.kind, input.kind === "paid" ? input.lineId : null, input.kind === "waived" ? input.reason.trim() : null, input.command, actorId]);
      return { kind: "decided", rootId: input.rootId, disposition: input.kind };
    });
  }

  async #transaction<T>(work: (client: pg.PoolClient) => Promise<T>, rollback = false): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query(rollback ? "ROLLBACK" : "COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => { broken = true; }); throw error; }
    finally { client.release(broken); }
  }
}
