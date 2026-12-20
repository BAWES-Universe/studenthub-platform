import pg from "pg";
import type { StoredPayTotals } from "@studenthub/billing";
import { databaseUrl } from "../connection.js";

/**
 * M-5 finance history, reconciled to legacy totals: the legacy-history read model (migration 0664) totalled the way
 * `readLegacyPayTotals` (@studenthub/billing) totals legacy's raw rows, so `compareLegacyPayTotals` can set one
 * against the other.
 *
 * Per (legacy company, period, legacy status): transfers, lines, the candidate and company sums, and the candidate
 * side of settled lines, as exact numeric text. Every line counts once, on the transfer that holds it, so a
 * sub-company's line counts under its parent's company. The legacy company is read back through the M-4
 * organization map (`legacy_id_maps`, company to organization); an organization that maps to no legacy company, or
 * to several, reads as a null company and so can never match a legacy key by chance.
 *
 * Read only, in one read-only snapshot; it writes nothing and reads no pay table.
 */
const TOTALS_SQL = `
  WITH per_transfer AS (
    SELECT t.legacy_ref, t.org_id, t.period_start, t.period_end, t.legacy_status,
      count(l.legacy_ref)::int AS lines,
      COALESCE(sum(l.candidate_total), 0.000) AS candidate,
      COALESCE(sum(l.company_total), 0.000) AS company,
      COALESCE(sum(l.candidate_total) FILTER (WHERE l.settled), 0.000) AS settled_candidate
    FROM legacy_pay_history_transfers t
    LEFT JOIN legacy_pay_history_lines l ON l.transfer_ref = t.legacy_ref
    GROUP BY t.legacy_ref
  ), company AS (
    SELECT platform_id AS org_id, CASE WHEN count(*) = 1 THEN min(legacy_id) END AS legacy_company_id
    FROM legacy_id_maps WHERE legacy_table = 'company' AND entity = 'organization' GROUP BY platform_id
  )
  SELECT c.legacy_company_id AS "legacyCompanyId", p.period_start::text AS "periodStart", p.period_end::text AS "periodEnd",
    p.legacy_status AS status, count(*)::int AS transfers, sum(p.lines)::int AS lines,
    -- Unbounded numeric: every input has three places, so the sums keep them, at any size.
    sum(p.candidate)::text AS candidate, sum(p.company)::text AS company, sum(p.settled_candidate)::text AS "settledCandidate"
  FROM per_transfer p LEFT JOIN company c ON c.org_id = p.org_id
  GROUP BY 1, 2, 3, 4
  ORDER BY 1 NULLS FIRST, 2, 3, 4`;

export class PostgresLegacyPayTotalsReads {
  readonly #pool: pg.Pool;
  readonly #owns: boolean;
  constructor(options: { connectionString?: string; pool?: pg.Pool } = {}) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /** The read model's totals per key, from one snapshot. */
  async totals(): Promise<readonly StoredPayTotals[]> {
    const client = await this.#pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const { rows } = await client.query<{ legacyCompanyId: string | null; periodStart: string; periodEnd: string; status: StoredPayTotals["key"]["status"];
        transfers: number; lines: number; candidate: string; company: string; settledCandidate: string }>(TOTALS_SQL);
      await client.query("COMMIT");
      return Object.freeze(rows.map((r) => Object.freeze({
        key: Object.freeze({ legacyCompanyId: r.legacyCompanyId, periodStart: r.periodStart, periodEnd: r.periodEnd, status: r.status }),
        totals: Object.freeze({ transfers: r.transfers, lines: r.lines, candidate: r.candidate, company: r.company, settledCandidate: r.settledCandidate }),
      })));
    } catch (error) {
      // A read that fails on a healthy connection is rolled back and the connection kept: on the importer's writer
      // session, a broken release would mark the lock lost. Only a connection the rollback cannot reach is discarded.
      try { await client.query("ROLLBACK"); } catch (broken) { failure = broken instanceof Error ? broken : new Error(String(broken)); }
      throw error;
    } finally {
      client.release(failure);
    }
  }
}
