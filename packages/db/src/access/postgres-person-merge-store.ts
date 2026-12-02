import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AccountPauseSnapshotRow, PostgresAccessPausesStore } from "./postgres-access-pauses-store.js";

/**
 * A-02 slice 2 (migration 0596): staff merge a duplicate person account into another, and restore it.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: staff/modules/v1/controllers/CandidateController.php
 * actionMerge (source and destination must exist) and actionMarkNotDeleted; common/models/Candidate.php merge (the
 * source is logged out and soft-deleted), softDelete and undoDelete; admin CandidateController restore.
 *
 * A merge pauses the source through the access pause (one transaction: grants kept on the pause row, sessions ended,
 * sign-in refused, hidden from employers) and records person_merges with that pause. The pause decision (operator staff
 * or admin; an operator-role person only by an admin; never oneself) is the access lane's, passed in as `decide`.
 * Stricter than legacy: the destination must exist and not be paused (so no cycle), an account others are merged into
 * is not merged itself (so no chain), and a source with a current or future work
 * assignment is refused (legacy actionMarkDuplicate's filterNotAssigned). No pay, work or other row changes owner.
 * Restoring resumes that same pause and marks the merge undone, only for the merge the staff member saw; a pause that
 * no merge made, or that a later merge made, is never resumed here.
 */

type Grant = { readonly org_id: string; readonly role: string; readonly scope: string };
type PauseDecision = { readonly kind: "apply" } | { readonly kind: "refused"; readonly reason: string };
type PauseRequest = { readonly targetPrincipalId: string; readonly action: "pause" | "resume"; readonly reason: string };

export interface PersonMergeStoreOptions {
  readonly pool: pg.Pool;
  readonly pauses: Pick<PostgresAccessPausesStore, "apply">;
  /** The access lane's pause decision (decidePause). */
  readonly decide: (callerId: string, request: PauseRequest, snapshot: AccountPauseSnapshotRow) => PauseDecision;
  /** Operator staff or admin, for reads. */
  readonly staffDecision: (grants: readonly Grant[]) => boolean;
  readonly newId?: () => string;
}

export type PersonMergeRefusal = "same_person" | "unknown_destination" | "destination_paused" | "source_is_destination" | "source_assigned" | "not_merged" | "stale_merge" | "busy" | string;
export type PersonMergeResult = { readonly kind: "merged"; readonly mergeId: string } | { readonly kind: "refused"; readonly reason: PersonMergeRefusal };
export type PersonRestoreResult = { readonly kind: "restored"; readonly restored: number; readonly leftOut: number } | { readonly kind: "refused"; readonly reason: PersonMergeRefusal };

export interface PersonMergeLink {
  readonly mergeId: string; readonly principalId: string; readonly name: string | null;
  readonly mergedByName: string | null; readonly mergedAt: string;
  /** live: merged now; undone: restored here; resumed: the pause was resumed elsewhere (Access page). */
  readonly state: "live" | "undone" | "resumed";
  readonly undoneByName: string | null; readonly undoneAt: string | null;
}
export interface PersonMerges {
  /** Merges of this person into another, newest first; at most one is live. */
  readonly into: readonly PersonMergeLink[];
  /** Merges of other accounts into this person, newest first. */
  readonly from: readonly PersonMergeLink[];
}

const NAME = (column: string) => `(SELECT COALESCE(pp.display_name, p.display_name) FROM principals p LEFT JOIN person_profiles pp ON pp.principal_id = p.id WHERE p.id = ${column})`;
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();
const PRINCIPAL_LOCK_KEY = 5959;

export class PostgresPersonMergeStore {
  readonly #pool: pg.Pool;
  constructor(readonly options: PersonMergeStoreOptions) { this.#pool = options.pool; }

  /** Merge `sourceId` into `destinationId`: pause the source and link it, in one transaction. */
  async merge(actorId: string, sourceId: string, destinationId: string): Promise<PersonMergeResult> {
    if (sourceId === destinationId) return { kind: "refused", reason: "same_person" };
    const id = (this.options.newId ?? randomUUID)();
    // Two opposite merges can deadlock on each other's lock; the loser rolls back whole and is told to try again.
    const outcome = await this.options.pauses.apply<string>({
      callerId: actorId,
      request: { targetPrincipalId: sourceId, action: "pause", reason: `Merged into ${destinationId}` },
      decide: (snapshot) => this.options.decide(actorId, { targetPrincipalId: sourceId, action: "pause", reason: `Merged into ${destinationId}` }, snapshot),
      within: async (c, pauseId) => {
        // The destination is locked as the pause locks a principal, so two crossing merges cannot both commit.
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [destinationId, PRINCIPAL_LOCK_KEY]);
        if ((await c.query("SELECT 1 FROM principals WHERE id = $1::text FOR SHARE", [destinationId])).rowCount !== 1) return "unknown_destination";
        if ((await c.query("SELECT 1 FROM account_pauses WHERE principal_id = $1::text AND resumed_at IS NULL", [destinationId])).rowCount) return "destination_paused";
        // No chains: an account others are merged into (live) is not merged on; the source's own lock serializes this.
        if ((await c.query(`SELECT 1 FROM person_merges m JOIN account_pauses a ON a.id = m.pause_id
            WHERE m.destination_principal_id = $1::text AND a.resumed_at IS NULL LIMIT 1`, [sourceId])).rowCount) return "source_is_destination";
        if ((await c.query(`SELECT 1 FROM work_assignments WHERE person_principal_id = $1::text
            AND (end_date IS NULL OR end_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date) LIMIT 1`, [sourceId])).rowCount) return "source_assigned";
        await c.query("INSERT INTO person_merges (id, source_principal_id, destination_principal_id, pause_id, merged_by) VALUES ($1::uuid, $2, $3, $4::uuid, $5)",
          [id, sourceId, destinationId, pauseId, actorId]);
        return undefined;
      },
    }).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "40P01") return { kind: "refused" as const, reason: "busy" };
      throw error;
    });
    return outcome.kind === "paused" ? { kind: "merged", mergeId: id } : outcome.kind === "refused" ? outcome : { kind: "refused", reason: "not_allowed" };
  }

  /**
   * Undo the source's live merge `mergeId` (the one the staff member saw): resume its merge pause and mark the merge
   * undone, in one transaction. If the live pause belongs to another merge (a stale form), nothing changes.
   */
  async restore(actorId: string, sourceId: string, mergeId: string): Promise<PersonRestoreResult> {
    const outcome = await this.options.pauses.apply<string>({
      callerId: actorId,
      request: { targetPrincipalId: sourceId, action: "resume", reason: "Merge undone" },
      decide: (snapshot) => this.options.decide(actorId, { targetPrincipalId: sourceId, action: "resume", reason: "Merge undone" }, snapshot),
      within: async (c, pauseId) => {
        const owner = (await c.query<{ id: string }>("SELECT id FROM person_merges WHERE pause_id = $1::uuid AND undone_at IS NULL FOR UPDATE", [pauseId])).rows[0];
        if (!owner) return "not_merged";
        if (owner.id !== mergeId) return "stale_merge";
        await c.query("UPDATE person_merges SET undone_by = $2, undone_at = clock_timestamp() WHERE id = $1::uuid", [owner.id, actorId]);
        return undefined;
      },
    });
    return outcome.kind === "resumed" ? { kind: "restored", restored: outcome.restored, leftOut: outcome.leftOut }
      : outcome.kind === "refused" ? outcome : { kind: "refused", reason: "not_merged" };
  }

  /** The person's merges both ways, for operator staff and admin; null for anyone else or no such person. */
  async read(actorId: string, principalId: string): Promise<PersonMerges | null> {
    const c = await this.#pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      const grants = (await c.query<Grant>("SELECT org_id, role, scope FROM grants WHERE principal_id = $1::text ORDER BY id FOR SHARE", [actorId])).rows;
      const exists = (await c.query("SELECT 1 FROM principals WHERE id = $1::text FOR SHARE", [principalId])).rowCount === 1;
      let result: PersonMerges | null = null;
      if (this.options.staffDecision(grants) && exists) {
        const rows = (await c.query<{ id: string; source: string; destination: string; merged_by_name: string | null; merged_at: Date; undone_by_name: string | null; undone_at: Date | null; resumed: boolean; source_name: string | null; destination_name: string | null }>(
          `SELECT m.id, m.source_principal_id AS source, m.destination_principal_id AS destination, ${NAME("m.merged_by")} AS merged_by_name, m.merged_at,
                  ${NAME("m.undone_by")} AS undone_by_name, m.undone_at, (a.resumed_at IS NOT NULL) AS resumed,
                  ${NAME("m.source_principal_id")} AS source_name, ${NAME("m.destination_principal_id")} AS destination_name
             FROM person_merges m JOIN account_pauses a ON a.id = m.pause_id
            WHERE m.source_principal_id = $1::text OR m.destination_principal_id = $1::text
            ORDER BY m.merged_at DESC, m.id`, [principalId])).rows;
        const link = (r: typeof rows[number], other: "source" | "destination"): PersonMergeLink => ({
          mergeId: r.id, principalId: r[other], name: other === "source" ? r.source_name : r.destination_name,
          mergedByName: r.merged_by_name, mergedAt: iso(r.merged_at),
          state: r.undone_at !== null ? "undone" : r.resumed ? "resumed" : "live",
          undoneByName: r.undone_by_name, undoneAt: r.undone_at === null ? null : iso(r.undone_at),
        });
        result = {
          into: rows.filter((r) => r.source === principalId).map((r) => link(r, "destination")),
          from: rows.filter((r) => r.destination === principalId).map((r) => link(r, "source")),
        };
      }
      await c.query("COMMIT");
      return result;
    } catch (error) {
      try { await c.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      c.release(broken);
    }
  }
}
