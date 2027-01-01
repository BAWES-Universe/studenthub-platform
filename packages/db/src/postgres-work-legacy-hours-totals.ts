import pg from "pg";
import { databaseUrl } from "./connection.js";

/**
 * M-5 candidate hours, reconciled to legacy totals: the imported work sessions totalled per (legacy candidate, legacy
 * store, month, status), the shape `compareLegacyHours` (packages/work/src/legacy-hours-totals.ts) sets against
 * legacy's raw rows.
 *
 * Only imported sessions count (`source = 'import'`), and not deleted ones. The seconds are the stored whole seconds
 * from start to end (`duration_seconds`); the month is the Kuwait month of the work date. The person reads back to the
 * legacy candidate only through `legacy_account_links`, else the held person no link names (`legacy_held_people`), and the store only through the M-4 store map
 * (`legacy_id_maps`, legacy table `store`). A store mapped from several legacy stores, or a person or store with no
 * mapping, reads as a null id, so it can never match a legacy key by chance.
 *
 * Read only, in one read-only snapshot; it writes nothing.
 */
const TOTALS_SQL = `
  WITH people AS (
    SELECT principal_id, legacy_candidate_id FROM legacy_account_links
    UNION
    SELECT h.principal_id, h.legacy_candidate_id FROM legacy_held_people h
    WHERE NOT EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = h.legacy_candidate_id)
  ), person AS (
    SELECT principal_id, CASE WHEN count(*) = 1 THEN min(legacy_candidate_id) END AS legacy_id FROM people GROUP BY principal_id
  ), store AS (
    SELECT platform_id, CASE WHEN count(*) = 1 THEN min(legacy_id) END AS legacy_id FROM legacy_id_maps WHERE legacy_table = 'store' GROUP BY platform_id
  )
  SELECT p.legacy_id AS "legacyCandidateId", st.legacy_id AS "legacyStoreId", to_char(s.work_date, 'YYYY-MM') AS month, s.status,
    count(*)::int AS sessions, sum(s.duration_seconds)::text AS seconds
  FROM work_sessions s
  LEFT JOIN person p ON p.principal_id = s.person_principal_id
  LEFT JOIN store st ON st.platform_id = s.store_id::text
  WHERE s.source = 'import' AND s.deleted_at IS NULL
  GROUP BY 1, 2, 3, 4
  ORDER BY 1 NULLS FIRST, 2 NULLS FIRST, 3, 4`;

export interface WorkLegacyHoursTotal {
  readonly key: { readonly legacyCandidateId: string | null; readonly legacyStoreId: string | null; readonly month: string; readonly status: "pending" | "approved" | "rejected" };
  readonly totals: { readonly sessions: number; readonly seconds: number };
}

export class PostgresWorkLegacyHoursTotals {
  readonly #pool: pg.Pool;
  readonly #owns: boolean;
  constructor(options: { connectionString?: string; pool?: pg.Pool } = {}) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /** The imported hours per key, from one snapshot. A sum too large to be an exact number reads as NaN, which the comparison names unreadable. */
  async totals(): Promise<readonly WorkLegacyHoursTotal[]> {
    const client = await this.#pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const { rows } = await client.query<{ legacyCandidateId: string | null; legacyStoreId: string | null; month: string; status: WorkLegacyHoursTotal["key"]["status"];
        sessions: number; seconds: string }>(TOTALS_SQL);
      await client.query("COMMIT");
      return Object.freeze(rows.map((r) => {
        const seconds = Number(r.seconds);
        return Object.freeze({
          key: Object.freeze({ legacyCandidateId: r.legacyCandidateId, legacyStoreId: r.legacyStoreId, month: r.month, status: r.status }),
          totals: Object.freeze({ sessions: r.sessions, seconds: Number.isSafeInteger(seconds) ? seconds : Number.NaN }),
        });
      }));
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
