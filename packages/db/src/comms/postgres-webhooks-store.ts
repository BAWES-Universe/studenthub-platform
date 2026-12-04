import pg from "pg";
import { databaseUrl } from "../connection.js";

/**
 * Webhooks' Postgres side (contract A-23, C-6; migration 0360). One live webhook per event and
 * endpoint is enforced by the partial unique index, so `create` and `update` report `duplicate`
 * rather than throwing. A webhook is removed (its `removed_at` set), never deleted, and every
 * change moves `version` on by one: `update` and `remove` take the version the admin's form was
 * made from and refuse `stale` if it has moved since, in the same statement that writes.
 *
 * The types below mirror `WebhooksStore` in `packages/comms` structurally (db does not depend on
 * comms); the gateway wiring checks that this class satisfies that interface.
 */
export interface WebhookValues { readonly event: string; readonly endpoint: string; readonly method: string }
export interface WebhookRow {
  readonly id: string; readonly event: string; readonly endpoint: string; readonly method: string; readonly version: number; readonly removed: boolean;
  readonly createdAt: string; readonly updatedAt: string; readonly createdBy: string | null; readonly updatedBy: string | null; readonly legacyId: number | null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = (v: number) => Number.isSafeInteger(v) && v >= 1 && v <= 2147483647;
const NAME = (alias: string, column: string) =>
  `(SELECT COALESCE(pp.display_name, p.display_name) FROM principals p LEFT JOIN person_profiles pp ON pp.principal_id = p.id WHERE p.id = ${alias}.${column})`;
const KUWAIT = (column: string) => `to_char(w.${column} AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI')`;

export class PostgresWebhooksStore {
  readonly #pool: pg.Pool; readonly #owns: boolean;
  constructor(options: { connectionString?: string; pool?: pg.Pool } = {}) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /** Every webhook: live ones by event, endpoint and id, removed ones after (latest removed first). */
  async list(): Promise<readonly WebhookRow[]> {
    const result = await this.#pool.query<Omit<WebhookRow, "legacyId"> & { legacyId: string | null }>(
      `SELECT w.id, w.event, w.endpoint, w.method, w.version, (w.removed_at IS NOT NULL) AS removed,
              ${KUWAIT("created_at")} AS "createdAt", ${KUWAIT("updated_at")} AS "updatedAt",
              ${NAME("w", "created_by_principal_id")} AS "createdBy", ${NAME("w", "updated_by_principal_id")} AS "updatedBy",
              w.legacy_webhook_id::text AS "legacyId"
         FROM comms_webhooks w
        ORDER BY (w.removed_at IS NOT NULL), w.removed_at DESC, w.event, w.endpoint, w.id`);
    return result.rows.map(r => ({ ...r, legacyId: r.legacyId === null ? null : Number(r.legacyId) }));
  }

  async create(values: WebhookValues, by: string, at: Date): Promise<{ id: string } | { refused: "duplicate" }> {
    const result = await this.#pool.query<{ id: string }>(
      `INSERT INTO comms_webhooks(id, event, endpoint, method, created_by_principal_id, updated_by_principal_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $4, $5, $5)
         ON CONFLICT (event, endpoint) WHERE removed_at IS NULL DO NOTHING RETURNING id`,
      [values.event, values.endpoint, values.method, by, at]);
    return result.rowCount ? { id: result.rows[0]!.id } : { refused: "duplicate" };
  }

  /** Why a write to `id` matched no row: unknown, removed or (it exists and is live) stale. */
  async #why(id: string): Promise<{ refused: "unknown" | "removed" | "stale" }> {
    const found = await this.#pool.query<{ removed: boolean; version: number }>(
      "SELECT (removed_at IS NOT NULL) AS removed, version FROM comms_webhooks WHERE id = $1", [id]);
    const row = found.rows[0];
    return { refused: !row ? "unknown" : row.removed ? "removed" : "stale" };
  }

  async update(id: string, version: number, values: WebhookValues, by: string, at: Date): Promise<true | { refused: "unknown" | "removed" | "stale" | "duplicate" }> {
    if (!UUID.test(id)) return { refused: "unknown" };
    if (!VERSION(version)) return this.#why(id);
    try {
      // The version check and the write are one statement, so a change committed in between is never overwritten.
      const result = await this.#pool.query(
        `UPDATE comms_webhooks SET event = $3, endpoint = $4, method = $5, version = version + 1, updated_by_principal_id = $6, updated_at = $7
          WHERE id = $1 AND version = $2 AND removed_at IS NULL`,
        [id, version, values.event, values.endpoint, values.method, by, at]);
      return result.rowCount ? true : this.#why(id);
    } catch (error) {
      // Another live webhook already sends that event to that endpoint.
      if ((error as { code?: string }).code === "23505") return { refused: "duplicate" };
      throw error;
    }
  }

  async remove(id: string, version: number, by: string, at: Date): Promise<true | { refused: "unknown" | "removed" | "stale" }> {
    if (!UUID.test(id)) return { refused: "unknown" };
    if (!VERSION(version)) return this.#why(id);
    const result = await this.#pool.query(
      `UPDATE comms_webhooks SET version = version + 1, removed_at = $3, removed_by_principal_id = $4, updated_by_principal_id = $4, updated_at = $3
        WHERE id = $1 AND version = $2 AND removed_at IS NULL`, [id, version, at, by]);
    return result.rowCount ? true : this.#why(id);
  }
}
