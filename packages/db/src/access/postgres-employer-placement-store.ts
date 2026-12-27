import pg from "pg";

/**
 * Access lane (decision SHU-200, B3): whether a person currently works for a recruit request's company, from
 * authoritative Work evidence only. A recruit card's stage, a suggestion or an accepted invitation is never a hire;
 * imported assignments count like any other. "Currently" means an assignment at one of the request's company's stores
 * (at the request's own store, when it names one) that has not ended: its end date, the last day worked, is today or
 * later in Kuwait, or it has none. An assignment that starts later already counts, as legacy's store assignment did.
 * Once it ends, sight ends with it, with no grace period.
 */
const PLACED_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM recruit_requests r
      JOIN work_assignments a ON a.person_principal_id = $1 AND a.org_id = r.org_id AND (r.store_id IS NULL OR a.store_id = r.store_id)
     WHERE r.id = $2::uuid
       AND (a.end_date IS NULL OR a.end_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)) AS placed`;

export class PostgresEmployerPlacementStore {
  readonly #pool: pg.Pool;
  readonly #ownsPool: boolean;

  constructor(options: { readonly pool: pg.Pool } | { readonly connectionString: string }) {
    if ("pool" in options) { this.#pool = options.pool; this.#ownsPool = false; }
    else { this.#pool = new pg.Pool({ connectionString: options.connectionString }); this.#ownsPool = true; }
  }

  /** True while the person has an assignment, not yet ended, at the request's company (and store, if it names one). */
  async placedThrough(personId: string, requestId: string): Promise<boolean> {
    return Boolean((await this.#pool.query<{ placed: boolean }>(PLACED_SQL, [personId, requestId])).rows[0]?.placed);
  }

  async close(): Promise<void> { if (this.#ownsPool) await this.#pool.end(); }
}
