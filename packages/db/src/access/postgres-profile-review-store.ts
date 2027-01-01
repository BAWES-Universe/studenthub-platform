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
export type ProfileReviewApproveResult = { kind: "approved" } | { kind: "already_approved" } | { kind: "approved_in_legacy" } | { kind: "not_found" };
/** One legacy candidate as a sync read it: `approved` is legacy candidate.approved for that row, read, never assumed. */
export interface ProfileReviewSourceRow { readonly legacyCandidateId: string; readonly approved: boolean }
export interface ProfileReviewSyncInput {
  readonly rows: readonly ProfileReviewSourceRow[];
  /** The run read every legacy candidate. Only then are open queued candidates it did not read reported as `unread`. */
  readonly complete: boolean;
}
export interface ProfileReviewSyncResult {
  /** Newly queued (read with approved = 0). */
  readonly queued: number;
  /** Read with approved = 0 and already open in the queue. */
  readonly stillOpen: number;
  /** Open in the queue and read with approved = 1: taken off the queue as approved in legacy. */
  readonly resolvedInLegacy: number;
  /** Read with approved = 0 although the candidate already left the queue (approved here or in legacy): not re-queued. */
  readonly unapprovedAgain: number;
  /** A complete run only: open queued candidates this run did not read at all. Reported, never resolved. Null otherwise. */
  readonly unread: number | null;
}

const LEGACY_ID = /^[1-9][0-9]{0,17}$/;
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();
/** Escapes LIKE wildcards so a search for "50%" means those characters. */
const likeLiteral = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The open queue: queued, not approved here and not read approved in legacy since. */
const OPEN = `FROM profile_review_queue q
  LEFT JOIN profile_review_approvals a ON a.legacy_candidate_id = q.legacy_candidate_id
  LEFT JOIN profile_review_source_resolutions r ON r.legacy_candidate_id = q.legacy_candidate_id
  LEFT JOIN legacy_candidate_snapshots s ON s.legacy_candidate_id = q.legacy_candidate_id
  LEFT JOIN legacy_account_links l ON l.legacy_candidate_id = q.legacy_candidate_id
  WHERE a.legacy_candidate_id IS NULL AND r.legacy_candidate_id IS NULL`;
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
      // FOR UPDATE: the same lock the sync takes before it records an approval seen in legacy, so only one of the two is written.
      const queued = (await c.query("SELECT 1 FROM profile_review_queue WHERE legacy_candidate_id = $1::text FOR UPDATE", [legacyCandidateId])).rowCount === 1;
      if (!queued) return { kind: "not_found" };
      if ((await c.query("SELECT 1 FROM profile_review_source_resolutions WHERE legacy_candidate_id = $1::text", [legacyCandidateId])).rowCount === 1) return { kind: "approved_in_legacy" };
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
   * The import step, at each sync: what the run read of legacy candidate.approved. Inside the caller's transaction when
   * given a client; its own when given the pool.
   * - approved = 0 and never queued: queued (the run is kept as who queued it).
   * - approved = 1 and open in the queue: taken off as approved in legacy, with this run as the evidence. It is not a
   *   platform approval and credits no one.
   * - approved = 0 for a candidate who already left the queue: left out (reported as `unapprovedAgain`). A platform
   *   approval is never undone by a sync, and legacy admin had no unapprove page.
   * A candidate the run did not read is never changed: missing or partial input is never an approval. A complete run
   * reports open queued candidates it did not read as `unread`. Every row must say approved true or false; a
   * non-canonical id, a missing status or one id read two ways refuses the whole sync before anything is written.
   */
  static async syncLegacyApproval(db: pg.Pool | pg.PoolClient, run: string, input: ProfileReviewSyncInput): Promise<ProfileReviewSyncResult> {
    if (typeof run !== "string" || run.length < 1 || run.length > 200) throw new Error("profile review queue: the run name must be 1 to 200 characters");
    if (typeof input?.complete !== "boolean" || !Array.isArray(input.rows)) throw new Error("profile review queue: the sync input is not understood");
    const read = new Map<string, boolean>();
    for (const row of input.rows) {
      if (!LEGACY_ID.test(row?.legacyCandidateId ?? "")) throw new Error("profile review queue: a legacy candidate id is not canonical");
      if (typeof row.approved !== "boolean") throw new Error("profile review queue: a row has no approved status");
      if (read.has(row.legacyCandidateId) && read.get(row.legacyCandidateId) !== row.approved) throw new Error("profile review queue: a candidate was read as both approved and not approved");
      read.set(row.legacyCandidateId, row.approved);
    }
    const unapproved = [...read].filter(([, a]) => !a).map(([id]) => id), approved = [...read].filter(([, a]) => a).map(([id]) => id);
    const work = async (c: Pick<pg.PoolClient, "query">): Promise<ProfileReviewSyncResult> => {
      const inserted = unapproved.length ? (await c.query(
        "INSERT INTO profile_review_queue (legacy_candidate_id, queued_by_run) SELECT unnest($1::text[]), $2::text ON CONFLICT (legacy_candidate_id) DO NOTHING RETURNING legacy_candidate_id",
        [unapproved, run])).rows.map((r: { legacy_candidate_id: string }) => r.legacy_candidate_id) : [];
      const fresh = new Set(inserted);
      // Lock every queue row this run read, in one order, as approve does, then see which have left the queue.
      const ids = [...read.keys()];
      const rows = ids.length ? (await c.query<{ id: string; left: boolean }>(
        `SELECT q.legacy_candidate_id AS id,
                (EXISTS (SELECT 1 FROM profile_review_approvals a WHERE a.legacy_candidate_id = q.legacy_candidate_id)
                 OR EXISTS (SELECT 1 FROM profile_review_source_resolutions r WHERE r.legacy_candidate_id = q.legacy_candidate_id)) AS left
           FROM profile_review_queue q WHERE q.legacy_candidate_id = ANY($1::text[]) ORDER BY q.legacy_candidate_id FOR UPDATE OF q`, [ids])).rows : [];
      const left = new Set(rows.filter((r) => r.left).map((r) => r.id)), queuedIds = new Set(rows.map((r) => r.id));
      const resolve = approved.filter((id) => queuedIds.has(id) && !left.has(id));
      if (resolve.length) await c.query(
        `INSERT INTO profile_review_source_resolutions (legacy_candidate_id, resolution, resolved_by_run)
         SELECT unnest($1::text[]), 'approved_in_legacy', $2::text`, [resolve, run]);
      const unread = input.complete ? Number((await c.query<{ n: string }>(
        `SELECT count(*)::bigint AS n ${OPEN} AND NOT (q.legacy_candidate_id = ANY($1::text[]))`, [ids])).rows[0]!.n) : null;
      return {
        queued: fresh.size,
        stillOpen: unapproved.filter((id) => !fresh.has(id) && !left.has(id)).length,
        resolvedInLegacy: resolve.length,
        unapprovedAgain: unapproved.filter((id) => left.has(id)).length,
        unread,
      };
    };
    if (!("release" in db)) {
      const c = await db.connect();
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
    return work(db);
  }
}
