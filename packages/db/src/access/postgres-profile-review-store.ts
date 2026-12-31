import type pg from "pg";

/**
 * PD-04 (migration 0421): the admin profile review queue, legacy candidate.approved.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: admin/modules/v1/controllers/CandidateController.php
 * (actionSearch by=review&review=0, actionTotalToReview, actionApprove) and the admin app's candidate-review-list page,
 * menu badge and candidate page Approve button; staff/modules/v1/controllers/CandidateController.php (the same list
 * and count; approve and unapprove are in the API but no staff page calls them).
 *
 * The queue holds legacy candidates that were not approved when the import read them. A new person signs in through
 * OIDC, the legacy Google/Auth0 path that set approved = 1, so they are never queued. Reads and approvals re-read the
 * caller's grants inside the transaction, FOR SHARE as the other access stores do, and go ahead only when
 * `staffDecision` passes (operator staff or admin). Anyone else gets null or not_found.
 */

type Grant = { readonly org_id: string; readonly role: string; readonly scope: string };

export interface ProfileReviewStoreOptions {
  readonly pool: pg.Pool;
  /** Operator staff or admin. */
  readonly staffDecision: (grants: readonly Grant[]) => boolean;
}

const PAGE_SIZE = 50;

export interface ProfileReviewRow {
  readonly legacyCandidateId: string;
  /** The legacy name, English first, from the imported snapshot; null if the snapshot has none. */
  readonly name: string | null;
  /** The platform person once the candidate has signed in and linked; null before that. */
  readonly principalId: string | null;
  readonly queuedAt: string;
}
export interface ProfileReviewPage { readonly rows: readonly ProfileReviewRow[]; readonly total: number; readonly page: number; readonly pageSize: number }
export interface ProfileReviewQuery { readonly q?: string; readonly page: number }
export type ProfileReviewApproveResult = { kind: "approved" } | { kind: "already_approved" } | { kind: "not_found" };
export interface ProfileReviewQueueRow { readonly legacyCandidateId: string }
export interface ProfileReviewQueueResult { readonly queued: number; readonly alreadyQueued: number }

const LEGACY_ID = /^[1-9][0-9]{0,17}$/;
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();
/** Escapes LIKE wildcards so a search for "50%" means those characters. */
const likeLiteral = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The open queue: queued and not approved. */
const OPEN = `FROM profile_review_queue q
  LEFT JOIN profile_review_approvals a ON a.legacy_candidate_id = q.legacy_candidate_id
  LEFT JOIN legacy_candidate_snapshots s ON s.legacy_candidate_id = q.legacy_candidate_id
  LEFT JOIN legacy_account_links l ON l.legacy_candidate_id = q.legacy_candidate_id
  WHERE a.legacy_candidate_id IS NULL`;
const NAME = "COALESCE(NULLIF(btrim(s.snapshot->>'candidate_name'), ''), NULLIF(btrim(s.snapshot->>'candidate_name_ar'), ''))";

export class PostgresProfileReviewStore {
  /** Rows on one page of the queue. */
  static readonly PAGE_SIZE = PAGE_SIZE;
  readonly #pool: pg.Pool;
  constructor(readonly options: ProfileReviewStoreOptions) { this.#pool = options.pool; }

  async #staffTransaction<T>(actorId: string, work: (c: pg.PoolClient) => Promise<T>): Promise<T | null> {
    const c = await this.#pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      const grants = (await c.query<Grant>("SELECT org_id, role, scope FROM grants WHERE principal_id = $1::text ORDER BY id FOR SHARE", [actorId])).rows;
      const result = this.options.staffDecision(grants) ? await work(c) : null;
      await c.query("COMMIT");
      return result;
    } catch (error) {
      try { await c.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      c.release(broken);
    }
  }

  /**
   * One page of the open queue, oldest first (the order legacy staff worked it in), searched by legacy id or name.
   * Null when the caller is not operator staff or admin.
   */
  async page(actorId: string, query: ProfileReviewQuery): Promise<ProfileReviewPage | null> {
    const q = query.q?.trim() || null;
    const byId = q !== null && LEGACY_ID.test(q) ? q : null;
    const like = q === null ? null : `%${likeLiteral(q.toLowerCase())}%`;
    const page = Math.max(1, Math.trunc(query.page));
    return this.#staffTransaction(actorId, async (c) => {
      const filter = `($1::text IS NULL OR q.legacy_candidate_id = $2::text OR lower(${NAME}) LIKE $1::text ESCAPE '\\')`;
      const total = Number((await c.query<{ n: string }>(`SELECT count(*)::bigint AS n ${OPEN} AND ${filter}`, [like, byId])).rows[0]!.n);
      const rows = (await c.query<{ legacy_candidate_id: string; name: string | null; principal_id: string | null; queued_at: Date }>(
        `SELECT q.legacy_candidate_id, ${NAME} AS name, l.principal_id, q.queued_at ${OPEN} AND ${filter}
         ORDER BY q.queued_at, length(q.legacy_candidate_id), q.legacy_candidate_id LIMIT $3::integer OFFSET $4::integer`,
        [like, byId, PAGE_SIZE, (page - 1) * PAGE_SIZE])).rows;
      return {
        rows: rows.map((r) => ({ legacyCandidateId: r.legacy_candidate_id, name: r.name, principalId: r.principal_id, queuedAt: iso(r.queued_at) })),
        total, page, pageSize: PAGE_SIZE,
      };
    });
  }

  /** Approves one queued candidate (legacy actionApprove). Approved once; a second approval changes nothing. */
  async approve(actorId: string, legacyCandidateId: string): Promise<ProfileReviewApproveResult> {
    if (!LEGACY_ID.test(legacyCandidateId)) return { kind: "not_found" };
    const result = await this.#staffTransaction(actorId, async (c): Promise<ProfileReviewApproveResult> => {
      const queued = (await c.query("SELECT 1 FROM profile_review_queue WHERE legacy_candidate_id = $1::text FOR SHARE", [legacyCandidateId])).rowCount === 1;
      if (!queued) return { kind: "not_found" };
      const inserted = await c.query(
        "INSERT INTO profile_review_approvals (legacy_candidate_id, approved_by) VALUES ($1::text, $2::text) ON CONFLICT (legacy_candidate_id) DO NOTHING",
        [legacyCandidateId, actorId]);
      return inserted.rowCount === 1 ? { kind: "approved" } : { kind: "already_approved" };
    });
    return result ?? { kind: "not_found" };
  }

  /**
   * The counts the statistics tiles show (legacy total-to-review, and approvals in a period). No caller check: the
   * statistics page gates its own readers. `approvedInPeriod` counts approvals made here, by approved_at.
   */
  static async counts(pool: Pick<pg.Pool, "query">, period?: { readonly from: Date; readonly to: Date }): Promise<{ readonly toReview: number; readonly approvedInPeriod: number | null }> {
    const toReview = Number((await pool.query<{ n: string }>(`SELECT count(*)::bigint AS n ${OPEN}`)).rows[0]!.n);
    if (!period) return { toReview, approvedInPeriod: null };
    const approved = Number((await pool.query<{ n: string }>(
      "SELECT count(*)::bigint AS n FROM profile_review_approvals WHERE approved_at >= $1::timestamptz AND approved_at < $2::timestamptz",
      [period.from.toISOString(), period.to.toISOString()])).rows[0]!.n);
    return { toReview, approvedInPeriod: approved };
  }

  /**
   * The import step: queues the legacy candidates the run read with approved = 0. Idempotent; a candidate already
   * queued (approved or not) is left as it is, so an approval made here is never undone by a re-run.
   */
  static async queueLegacyUnapproved(client: Pick<pg.PoolClient, "query">, run: string, rows: readonly ProfileReviewQueueRow[]): Promise<ProfileReviewQueueResult> {
    const ids = [...new Set(rows.map((r) => r.legacyCandidateId))];
    if (ids.some((id) => !LEGACY_ID.test(id))) throw new Error("profile review queue: a legacy candidate id is not canonical");
    if (ids.length === 0) return { queued: 0, alreadyQueued: 0 };
    const inserted = await client.query(
      "INSERT INTO profile_review_queue (legacy_candidate_id, queued_by_run) SELECT unnest($1::text[]), $2::text ON CONFLICT (legacy_candidate_id) DO NOTHING",
      [ids, run]);
    const queued = inserted.rowCount ?? 0;
    return { queued, alreadyQueued: ids.length - queued };
  }
}
