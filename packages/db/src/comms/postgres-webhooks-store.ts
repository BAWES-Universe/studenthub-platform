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

/**
 * A store that owns its pool waits at most this for a connection, the server cancels each query past it,
 * and the client abandons the query soon after.
 */
export const WEBHOOK_STATEMENT_TIMEOUT_MS = 5_000;

export class PostgresWebhooksStore {
  readonly #pool: pg.Pool; readonly #owns: boolean;
  constructor(options: { connectionString?: string; pool?: pg.Pool; statementTimeoutMs?: number } = {}) {
    this.#owns = !options.pool;
    const timeout = options.statementTimeoutMs ?? WEBHOOK_STATEMENT_TIMEOUT_MS;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl(), connectionTimeoutMillis: timeout, statement_timeout: timeout, query_timeout: timeout + 1_000 });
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

  /**
   * Queues a test call to a live webhook (legacy's admin test). `unknown` or `removed` when it is
   * not a live webhook. The call is due at once and goes out with the job's next run.
   */
  async queueTest(id: string, eventKey: string, body: string, by: string, at: Date): Promise<{ delivery: string } | { refused: "unknown" | "removed" }> {
    if (!UUID.test(id)) return { refused: "unknown" };
    const result = await this.#pool.query<{ delivery: string | null; removed: boolean }>(
      `WITH hook AS (SELECT id, version, removed_at FROM comms_webhooks WHERE id = $1),
            queued AS (INSERT INTO comms_webhook_deliveries(id, webhook_id, webhook_version, event, event_key, body, next_attempt_at, queued_by_principal_id, created_at)
                         SELECT gen_random_uuid(), id, version, 'Test event', $2, $3, $5, $4, $5 FROM hook WHERE removed_at IS NULL RETURNING id)
       SELECT (SELECT id FROM queued) AS delivery, (removed_at IS NOT NULL) AS removed FROM hook`, [id, eventKey, body, by, at]);
    const row = result.rows[0];
    return !row ? { refused: "unknown" } : row.delivery ? { delivery: row.delivery } : { refused: "removed" };
  }

  /**
   * Up to `limit` due calls, oldest due first. Each is leased for `leaseSeconds` (its next attempt
   * moved past the run) in the statement that picks it, with SKIP LOCKED, so two workers never send
   * the same call. If a worker dies mid-run the lease runs out and the call is sent again. A call
   * whose webhook was removed, or changed since it was queued, comes back without a destination.
   */
  async claimDue(limit: number, at: Date, leaseSeconds = 600): Promise<readonly DueRow[]> {
    const result = await this.#pool.query<DueRow>(
      `WITH due AS (SELECT id, next_attempt_at AS due_at FROM comms_webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= $2 ORDER BY next_attempt_at, id LIMIT $1 FOR UPDATE SKIP LOCKED),
            leased AS (UPDATE comms_webhook_deliveries d SET next_attempt_at = $2::timestamptz + make_interval(secs => $3), claim = gen_random_uuid() FROM due WHERE d.id = due.id
                         RETURNING d.id, d.webhook_id, d.webhook_version, d.event, d.body, d.attempts, d.claim, due.due_at)
       SELECT l.id, l.webhook_id AS "webhookId", l.event, l.body, l.attempts, l.claim,
              CASE WHEN w.removed_at IS NULL AND w.version = l.webhook_version THEN w.endpoint END AS endpoint,
              CASE WHEN w.removed_at IS NULL AND w.version = l.webhook_version THEN w.method END AS method,
              CASE WHEN w.removed_at IS NOT NULL THEN 'webhook_removed' WHEN w.version <> l.webhook_version THEN 'webhook_changed' END AS gone
         FROM leased l JOIN comms_webhooks w ON w.id = l.webhook_id ORDER BY l.due_at, l.id`, [Math.max(0, Math.trunc(limit)), at, leaseSeconds]);
    return result.rows;
  }

  /**
   * Records what one attempt led to, only for the claim that sent it: a worker whose lease lapsed and
   * whose call another worker claimed since changes nothing, finished or not.
   */
  async finish(id: string, outcome: { delivered: string } | { retry: string; at: Date } | { dead: string }, at: Date, claim: string): Promise<void> {
    if (!UUID.test(id) || !UUID.test(claim)) return;
    if ("retry" in outcome) {
      await this.#pool.query(
        `UPDATE comms_webhook_deliveries SET attempts = attempts + 1, last_attempt_at = $2, last_result = $3, next_attempt_at = $4 WHERE id = $1 AND status = 'pending' AND claim = $5`,
        [id, at, outcome.retry, outcome.at, claim]);
      return;
    }
    const [status, label] = "delivered" in outcome ? ["delivered", outcome.delivered] : ["dead", outcome.dead];
    // A call whose webhook was removed or changed is given up without an attempt.
    const attempted = label !== "webhook_removed" && label !== "webhook_changed";
    await this.#pool.query(
      `UPDATE comms_webhook_deliveries SET status = $2, last_result = $3, attempts = attempts + $4::int,
              last_attempt_at = CASE WHEN $4::int = 1 THEN $5 ELSE last_attempt_at END, body = NULL, next_attempt_at = NULL, finished_at = $5
        WHERE id = $1 AND status = 'pending' AND claim = $6`, [id, status, label, attempted ? 1 : 0, at, claim]);
  }

  /** The latest `perWebhook` calls of each webhook, newest first: what happened, never what was sent. */
  async deliveryLog(perWebhook: number): Promise<readonly WebhookDeliveryRow[]> {
    const result = await this.#pool.query<WebhookDeliveryRow>(
      `SELECT d.id, d.webhook_id AS "webhookId", d.event, d.status, d.attempts, d.last_result AS "lastResult", (d.queued_by_principal_id IS NOT NULL OR d.event_key LIKE 'test:%') AS test,
              to_char(d.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS "queuedAt",
              to_char(d.last_attempt_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS "lastAttemptAt",
              CASE WHEN d.status = 'pending' THEN to_char(d.next_attempt_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') END AS "nextAttemptAt"
         FROM comms_webhooks w
         CROSS JOIN LATERAL (SELECT * FROM comms_webhook_deliveries x WHERE x.webhook_id = w.id ORDER BY x.created_at DESC, x.id DESC LIMIT $1) d
        ORDER BY d.webhook_id, d.created_at DESC, d.id DESC`, [Math.max(0, Math.trunc(perWebhook))]);
    return result.rows;
  }
}

type DueRow = { id: string; webhookId: string; event: string; body: string; attempts: number; claim: string; endpoint: string | null; method: string | null; gone: "webhook_removed" | "webhook_changed" | null };

export interface WebhookDeliveryRow {
  readonly id: string; readonly webhookId: string; readonly event: string; readonly status: "pending" | "delivered" | "dead"; readonly attempts: number;
  readonly lastResult: string | null; readonly test: boolean; readonly queuedAt: string; readonly lastAttemptAt: string | null; readonly nextAttemptAt: string | null;
}
