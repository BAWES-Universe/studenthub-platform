import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AccountPauseSnapshotRow, PostgresAccessPausesStore } from "./postgres-access-pauses-store.js";

/**
 * PD-36 (migration 0424): delete a candidate's account, and restore it.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: admin/modules/v1/controllers/CandidateController.php actionDelete
 * (deleted = 1 and the search entry removed; already deleted answers success) and actionRestore (deleted = 0); staff
 * CandidateController actionMarkNotDeleted (Candidate::undoDelete). A deleted legacy candidate could not sign in and was
 * left out of lists and search; nothing else was removed.
 *
 * A deletion pauses the person through the access pause (one transaction: grants kept on the pause row, sessions ended,
 * sign-in refused, hidden from employers) and records person_deletions with that pause. The pause decision (operator
 * staff or admin; a StudentHub staff account only by an admin; never oneself) is the access lane's, passed in as
 * `decide`. Stricter than legacy: an account with a current or future work assignment is refused, so a working person is
 * never hidden from their store by a delete. Nothing else changes: pay, work, documents and history stay.
 * Restoring resumes that same pause and marks the deletion restored, only for the deletion the staff member saw; a pause
 * that no deletion made (a merge, or a pause on the Access page) is never resumed here.
 */

type Grant = { readonly org_id: string; readonly role: string; readonly scope: string };
type PauseDecision = { readonly kind: "apply" } | { readonly kind: "refused"; readonly reason: string };
type PauseRequest = { readonly targetPrincipalId: string; readonly action: "pause" | "resume"; readonly reason: string };

export interface PersonDeletionStoreOptions {
  readonly pool: pg.Pool;
  readonly pauses: Pick<PostgresAccessPausesStore, "apply">;
  /** The access lane's pause decision (decidePause). */
  readonly decide: (callerId: string, request: PauseRequest, snapshot: AccountPauseSnapshotRow) => PauseDecision;
  /** Operator staff or admin, for reads. */
  readonly staffDecision: (grants: readonly Grant[]) => boolean;
  readonly newId?: () => string;
}

export type PersonDeletionRefusal = "assigned" | "not_deleted" | "stale_deletion" | "has_roles" | "reauth_stale" | string;
export type PersonDeleteResult = { readonly kind: "deleted"; readonly deletionId: string } | { readonly kind: "refused"; readonly reason: PersonDeletionRefusal };
export type PersonUndeleteResult = { readonly kind: "restored"; readonly restored: number; readonly leftOut: number } | { readonly kind: "refused"; readonly reason: PersonDeletionRefusal };

export interface PersonDeletionRecord {
  readonly deletionId: string;
  readonly deletedByName: string | null; readonly deletedAt: string;
  /** The person deleted their own account (PD-29). */
  readonly bySelf: boolean;
  /** live: deleted now; restored: restored here; resumed: the pause was resumed elsewhere (Access page). */
  readonly state: "live" | "restored" | "resumed";
  readonly restoredByName: string | null; readonly restoredAt: string | null;
}
export interface PersonDeletions {
  /** Deletions of this person, newest first; at most one is live. */
  readonly deletions: readonly PersonDeletionRecord[];
  /** The person is paused now by something other than a deletion (a merge, or a pause on the Access page). */
  readonly pausedOtherwise: boolean;
}

const NAME = (column: string) => `(SELECT COALESCE(pp.display_name, p.display_name) FROM principals p LEFT JOIN person_profiles pp ON pp.principal_id = p.id WHERE p.id = ${column})`;
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();
const DELETE_REASON = "Account deleted";
const RESTORE_REASON = "Deleted account restored";
const SELF_DELETE_REASON = "Account deleted by the person";

export class PostgresPersonDeletionStore {
  readonly #pool: pg.Pool;
  constructor(readonly options: PersonDeletionStoreOptions) { this.#pool = options.pool; }

  /** Delete `principalId`: pause the account and record the deletion, in one transaction. */
  async delete(actorId: string, principalId: string): Promise<PersonDeleteResult> {
    const id = (this.options.newId ?? randomUUID)();
    const request = { targetPrincipalId: principalId, action: "pause" as const, reason: DELETE_REASON };
    const outcome = await this.options.pauses.apply<string>({
      callerId: actorId, request,
      decide: (snapshot) => this.options.decide(actorId, request, snapshot),
      within: async (c, pauseId) => {
        if ((await c.query(`SELECT 1 FROM work_assignments WHERE person_principal_id = $1::text
            AND (end_date IS NULL OR end_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date) LIMIT 1`, [principalId])).rowCount) return "assigned";
        await c.query("INSERT INTO person_deletions (id, principal_id, pause_id, deleted_by) VALUES ($1::uuid, $2, $3::uuid, $4)", [id, principalId, pauseId, actorId]);
        return undefined;
      },
    });
    return outcome.kind === "paused" ? { kind: "deleted", deletionId: id } : outcome.kind === "refused" ? outcome : { kind: "refused", reason: "not_allowed" };
  }

  /**
   * PD-29 (migration 0426): the signed-in person deletes their own account, after a sign-in from the last five minutes
   * (`authTime`, the ID token's auth_time in seconds; the database checks it again). The same pause and record as
   * `delete`, made by the person, with no staff decision. Refused for someone who holds any access beyond the
   * candidate role (staff remove it first, so a staff or admin account is never deleted this way), and, as `delete`,
   * for a current or future work assignment. Staff can restore it.
   */
  async selfDelete(principalId: string, authTime: number): Promise<PersonDeleteResult> {
    const id = (this.options.newId ?? randomUUID)();
    const request = { targetPrincipalId: principalId, action: "pause" as const, reason: SELF_DELETE_REASON };
    const outcome = await this.options.pauses.apply<string>({
      callerId: principalId, request,
      decide: (snapshot) => !snapshot.targetExists ? { kind: "refused", reason: "unknown_person" }
        : snapshot.paused ? { kind: "refused", reason: "already_paused" }
        : snapshot.targetGrants.some((g) => g.role !== "candidate") ? { kind: "refused", reason: "has_roles" }
        : { kind: "apply" },
      within: async (c, pauseId) => {
        if ((await c.query("SELECT 1 FROM account_pauses WHERE id = $1::uuid AND suspended_stores <> '[]'::jsonb", [pauseId])).rowCount) return "has_roles";
        if ((await c.query(`SELECT 1 FROM work_assignments WHERE person_principal_id = $1::text
            AND (end_date IS NULL OR end_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date) LIMIT 1`, [principalId])).rowCount) return "assigned";
        try {
          await c.query("SAVEPOINT self_delete");
          await c.query(`INSERT INTO person_deletions (id, principal_id, pause_id, deleted_by, self_auth_time)
              VALUES ($1::uuid, $2, $3::uuid, $2, to_timestamp($4::double precision))`, [id, principalId, pauseId, authTime]);
          await c.query("RELEASE SAVEPOINT self_delete");
        } catch (error) {
          if ((error as { code?: string }).code !== "23514") throw error;
          await c.query("ROLLBACK TO SAVEPOINT self_delete");
          return "reauth_stale";
        }
        return undefined;
      },
    });
    return outcome.kind === "paused" ? { kind: "deleted", deletionId: id } : outcome.kind === "refused" ? outcome : { kind: "refused", reason: "not_allowed" };
  }

  /**
   * Restore the person's live deletion `deletionId` (the one the staff member saw): resume its pause and mark it
   * restored, in one transaction. If the live pause is not that deletion's (a stale form, or a merge), nothing changes.
   */
  async restore(actorId: string, principalId: string, deletionId: string): Promise<PersonUndeleteResult> {
    const request = { targetPrincipalId: principalId, action: "resume" as const, reason: RESTORE_REASON };
    const outcome = await this.options.pauses.apply<string>({
      callerId: actorId, request,
      decide: (snapshot) => this.options.decide(actorId, request, snapshot),
      within: async (c, pauseId) => {
        const owner = (await c.query<{ id: string }>("SELECT id FROM person_deletions WHERE pause_id = $1::uuid AND restored_at IS NULL FOR UPDATE", [pauseId])).rows[0];
        if (!owner) return "not_deleted";
        if (owner.id !== deletionId) return "stale_deletion";
        await c.query("UPDATE person_deletions SET restored_by = $2, restored_at = clock_timestamp() WHERE id = $1::uuid", [owner.id, actorId]);
        return undefined;
      },
    });
    return outcome.kind === "resumed" ? { kind: "restored", restored: outcome.restored, leftOut: outcome.leftOut }
      : outcome.kind === "refused" ? outcome : { kind: "refused", reason: "not_deleted" };
  }

  /** The person's deletions, for operator staff and admin; null for anyone else or no such person. */
  async read(actorId: string, principalId: string): Promise<PersonDeletions | null> {
    const c = await this.#pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      const grants = (await c.query<Grant>("SELECT org_id, role, scope FROM grants WHERE principal_id = $1::text ORDER BY id FOR SHARE", [actorId])).rows;
      const exists = (await c.query("SELECT 1 FROM principals WHERE id = $1::text FOR SHARE", [principalId])).rowCount === 1;
      let result: PersonDeletions | null = null;
      if (this.options.staffDecision(grants) && exists) {
        const rows = (await c.query<{ id: string; deleted_by_name: string | null; deleted_at: Date; restored_by_name: string | null; restored_at: Date | null; resumed: boolean; by_self: boolean }>(
          `SELECT d.id, ${NAME("d.deleted_by")} AS deleted_by_name, d.deleted_at, (d.deleted_by = d.principal_id) AS by_self, ${NAME("d.restored_by")} AS restored_by_name, d.restored_at,
                  (a.resumed_at IS NOT NULL) AS resumed
             FROM person_deletions d JOIN account_pauses a ON a.id = d.pause_id
            WHERE d.principal_id = $1::text ORDER BY d.deleted_at DESC, d.id`, [principalId])).rows;
        const deletions = rows.map((r): PersonDeletionRecord => ({
          deletionId: r.id, deletedByName: r.deleted_by_name, deletedAt: iso(r.deleted_at), bySelf: r.by_self,
          state: r.restored_at !== null ? "restored" : r.resumed ? "resumed" : "live",
          restoredByName: r.restored_by_name, restoredAt: r.restored_at === null ? null : iso(r.restored_at),
        }));
        const pausedOtherwise = (await c.query(`SELECT 1 FROM account_pauses a WHERE a.principal_id = $1::text AND a.resumed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM person_deletions d WHERE d.pause_id = a.id)`, [principalId])).rowCount === 1;
        result = { deletions, pausedOtherwise };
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
