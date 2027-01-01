import { randomUUID } from "node:crypto";
import type pg from "pg";

/**
 * PD-33 (migration 0425): staff set a candidate's civil ID expiry date.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: staff/modules/v1/controllers/CandidateController.php
 * actionUpdateCandidateCivilExpiry (a date must be after now, so today is refused; empty clears it). Here only a recorded,
 * unreleased civil ID's expiry_date changes: the country, number and review state stay (a completed review decision
 * still applies: civil_id_review_revision in 0425), and the revision moves on so a
 * review form opened before goes stale. One edit row is kept in the same transaction.
 *
 * Every read and write re-reads the caller's grants FOR SHARE inside its own transaction and goes ahead only when
 * `staffDecision` passes (operator staff or admin); anyone else, and a person who does not exist, gets null or not_found.
 */

type Grant = { readonly org_id: string; readonly role: string; readonly scope: string };
export interface StaffCivilExpiryStoreOptions { readonly pool: pg.Pool; readonly staffDecision: (grants: readonly Grant[]) => boolean }

/** recorded: the civil ID's expiry and revision; none: no civil ID is recorded (or it was released). */
export type StaffCivilExpiryView =
  | { readonly kind: "recorded"; readonly expiry: string | null; readonly version: string; readonly edits: readonly StaffCivilExpiryEdit[] }
  | { readonly kind: "none"; readonly edits: readonly StaffCivilExpiryEdit[] };
export interface StaffCivilExpiryEdit { readonly before: string | null; readonly after: string | null; readonly editedByName: string | null; readonly editedAt: string }
export type StaffCivilExpiryResult =
  | { readonly kind: "saved"; readonly version: string } | { readonly kind: "unchanged" } | { readonly kind: "stale" }
  | { readonly kind: "no_civil_id" } | { readonly kind: "not_future" } | { readonly kind: "not_found" };

const NAME = (column: string) => `(SELECT COALESCE(pp.display_name, p.display_name) FROM principals p LEFT JOIN person_profiles pp ON pp.principal_id = p.id WHERE p.id = ${column})`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * The form's version: the revision and how many times the person has written this civil ID (0425
 * civil_id_person_writes). A released civil ID recorded again starts its revisions over, so the revision alone could
 * match a form read before the release; the write count only goes up, and every recording adds one.
 */
const WRITES = "civil_id_person_writes(principal_id)";
const VERSION = `revision::text || '.' || ${WRITES}::text`;

export class PostgresStaffCivilExpiryStore {
  /** How many staff expiry edits are listed, newest first. */
  static readonly EDITS_SHOWN = 20;
  readonly #pool: pg.Pool;
  constructor(readonly options: StaffCivilExpiryStoreOptions) { this.#pool = options.pool; }

  async #staffTransaction<T>(actorId: string, principalId: string, work: (c: pg.PoolClient) => Promise<T>): Promise<T | null> {
    const c = await this.#pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      const grants = (await c.query<Grant>("SELECT org_id, role, scope FROM grants WHERE principal_id = $1::text ORDER BY id FOR SHARE", [actorId])).rows;
      const exists = (await c.query("SELECT 1 FROM principals WHERE id = $1::text FOR SHARE", [principalId])).rowCount === 1;
      const result = this.options.staffDecision(grants) && exists ? await work(c) : null;
      await c.query("COMMIT");
      return result;
    } catch (error) {
      try { await c.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally { c.release(broken); }
  }

  async #edits(c: pg.PoolClient, principalId: string): Promise<StaffCivilExpiryEdit[]> {
    return (await c.query<{ before_expiry: string | null; after_expiry: string | null; edited_by_name: string | null; edited_at: Date }>(
      `SELECT e.before_expiry::text, e.after_expiry::text, ${NAME("e.edited_by")} AS edited_by_name, e.edited_at
         FROM civil_id_staff_expiry_edits e WHERE e.principal_id = $1 ORDER BY e.edited_at DESC, e.id LIMIT $2`, [principalId, PostgresStaffCivilExpiryStore.EDITS_SHOWN])).rows
      .map((r) => ({ before: r.before_expiry, after: r.after_expiry, editedByName: r.edited_by_name, editedAt: r.edited_at.toISOString() }));
  }

  async read(actorId: string, principalId: string): Promise<StaffCivilExpiryView | null> {
    return this.#staffTransaction(actorId, principalId, async (c) => {
      const row = (await c.query<{ expiry: string | null; version: string }>(`SELECT expiry_date::text AS expiry, ${VERSION} AS version FROM person_civil_ids WHERE principal_id = $1 AND released_at IS NULL`, [principalId])).rows[0];
      const edits = await this.#edits(c, principalId);
      return row ? { kind: "recorded" as const, expiry: row.expiry, version: row.version, edits } : { kind: "none" as const, edits };
    });
  }

  /** Set the expiry to `expiry` (YYYY-MM-DD after today in Kuwait) or clear it (null), at the revision the form was read at. */
  async set(actorId: string, principalId: string, input: { readonly expiry: string | null; readonly expectedVersion: string }): Promise<StaffCivilExpiryResult> {
    if (input.expiry !== null && !DATE.test(input.expiry)) throw new TypeError("expiry must be YYYY-MM-DD or null");
    const result = await this.#staffTransaction(actorId, principalId, async (c): Promise<StaffCivilExpiryResult> => {
      // Lock first, read second. Under READ COMMITTED a statement that waits on the row lock sees the row as it is once
      // the lock is granted, but a function in that same statement (civil_id_person_writes) still reads the snapshot
      // taken before the wait. So a release and re-record committed during the wait could pair the new revision with
      // the old write count. The read below is a new statement, with a snapshot taken after the lock.
      const locked = (await c.query("SELECT 1 FROM person_civil_ids WHERE principal_id = $1 AND released_at IS NULL FOR UPDATE", [principalId])).rowCount === 1;
      if (!locked) return { kind: "no_civil_id" };
      const row = (await c.query<{ expiry: string | null; version: string }>(
        `SELECT expiry_date::text AS expiry, ${VERSION} AS version FROM person_civil_ids WHERE principal_id = $1 AND released_at IS NULL`, [principalId])).rows[0];
      if (!row) return { kind: "no_civil_id" };
      if (row.version !== input.expectedVersion) return { kind: "stale" };
      if (row.expiry === input.expiry) return { kind: "unchanged" };
      if (input.expiry !== null && (await c.query<{ future: boolean }>("SELECT $1::date > (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date AS future", [input.expiry])).rows[0]!.future !== true) return { kind: "not_future" };
      const { revision, generation, version } = (await c.query<{ revision: number; generation: number; version: string }>(
        `UPDATE person_civil_ids SET expiry_date = $2::date, revision = revision + 1, updated_at = clock_timestamp() WHERE principal_id = $1 RETURNING revision, ${WRITES} AS generation, ${VERSION} AS version`, [principalId, input.expiry])).rows[0]!;
      await c.query("INSERT INTO civil_id_staff_expiry_edits (id, principal_id, before_expiry, after_expiry, revision, generation, edited_by) VALUES ($1, $2, $3::date, $4::date, $5, $6, $7)",
        [randomUUID(), principalId, row.expiry, input.expiry, revision, generation, actorId]);
      return { kind: "saved", version };
    });
    return result ?? { kind: "not_found" };
  }
}
