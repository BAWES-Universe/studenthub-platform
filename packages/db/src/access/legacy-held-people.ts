import type pg from "pg";

/**
 * Step 5a of the 1 February move (migration 0422; design access-lane/held-legacy-people/DESIGN.md, desk #1293
 * 8249494479): a held person for each payable legacy candidate who has not signed in, so contracts, hours, pay and
 * bank details have someone to belong to.
 *
 * The importer lane's `m4 heldpeople` picks the payable candidates and calls `hold` in its own transaction, under its
 * writer lock, then `grantCandidate` with an authz store once that transaction commits (the grant goes through the
 * audited store, in its own transaction). Both are safe to run again at every sync: `hold` leaves existing held
 * people and takeovers as they are, and `ungranted` names every held person still without the candidate grant, so a
 * run that stopped between the two is repaired by the next one.
 */

export interface HeldPersonRow { readonly legacyCandidateId: string; readonly displayName: string | null }
export interface HoldResult {
  /** Held people created by this call. */
  readonly held: number;
  /** Candidates that already had a held person. */
  readonly alreadyHeld: number;
  /** Candidates already linked to a person who signed in or was linked by staff: no held person is needed. */
  readonly linked: number;
}
type Grants = { grantMany(principalId: string, entries: readonly { orgId: string; role: string; scope: "self" | "subtree" }[]): Promise<void> };

const LEGACY_ID = /^[1-9][0-9]{0,17}$/;
const NAME_MAX = 200;
export const heldPrincipalId = (legacyCandidateId: string) => `legacy-candidate-${legacyCandidateId}`;

export class PostgresLegacyHeldPeople {
  /** The principal id a held person gets. */
  static readonly principalId = heldPrincipalId;

  /**
   * Creates the held people this run needs, in the caller's transaction. Each candidate is either linked already
   * (skipped), held already (left as it is), or gets principal `legacy-candidate-<id>` with the name, no email, and
   * its held row. Every id is checked before anything is written; a duplicate in the input counts once.
   */
  static async hold(client: Pick<pg.PoolClient, "query">, run: string, rows: readonly HeldPersonRow[]): Promise<HoldResult> {
    if (typeof run !== "string" || run.length < 1 || run.length > 200) throw new Error("held people: the run name must be 1 to 200 characters");
    const byId = new Map<string, string | null>();
    for (const row of rows) {
      if (!LEGACY_ID.test(row.legacyCandidateId)) throw new Error("held people: a legacy candidate id is not canonical");
      const name = row.displayName?.trim() ? [...row.displayName.trim()].slice(0, NAME_MAX).join("") : null;
      if (!byId.has(row.legacyCandidateId)) byId.set(row.legacyCandidateId, name);
    }
    const ids = [...byId.keys()];
    if (ids.length === 0) return { held: 0, alreadyHeld: 0, linked: 0 };
    const known = (await client.query<{ legacy_candidate_id: string; linked: boolean }>(
      `SELECT id AS legacy_candidate_id, EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = id) AS linked
       FROM unnest($1::text[]) AS id
       WHERE EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = id)
          OR EXISTS (SELECT 1 FROM legacy_held_people h WHERE h.legacy_candidate_id = id)`, [ids])).rows;
    const linkedIds = new Set(known.filter((r) => r.linked).map((r) => r.legacy_candidate_id));
    const skip = new Set(known.map((r) => r.legacy_candidate_id));
    const fresh = ids.filter((id) => !skip.has(id));
    let held = 0;
    if (fresh.length) {
      const principals = fresh.map(heldPrincipalId), names = fresh.map((id) => byId.get(id) ?? null);
      // ON CONFLICT: a concurrent run that held the same candidate first wins; this one counts it as already held.
      const inserted = await client.query<{ principal_id: string }>(
        `WITH p AS (
           INSERT INTO principals (id, display_name, email)
           SELECT pid, name, NULL FROM unnest($1::text[], $2::text[]) AS t(pid, name)
           ON CONFLICT (id) DO NOTHING RETURNING id)
         INSERT INTO legacy_held_people (principal_id, legacy_candidate_id, created_by_run)
         SELECT p.id, substr(p.id, 18), $3::text FROM p
         ON CONFLICT DO NOTHING RETURNING principal_id`, [principals, names, run]);
      held = inserted.rowCount ?? 0;
      // A principal with the held id but no held row is not ours (it may have an email or a sign-in): never adopt it.
      // A concurrent run that held the candidate first left its held row, which this statement sees once it commits.
      const stray = (await client.query<{ id: string }>(
        `SELECT id FROM unnest($1::text[]) AS id
         WHERE NOT EXISTS (SELECT 1 FROM legacy_held_people h WHERE h.principal_id = id) ORDER BY id LIMIT 1`, [principals])).rows[0];
      if (stray) throw new Error(`held people: principal ${stray.id} exists without a held row; it is never adopted`);
    }
    return { held, alreadyHeld: ids.length - held - linkedIds.size, linked: linkedIds.size };
  }

  /** Held people, not yet taken over, still without a candidate grant on the operator root. */
  static async ungranted(db: Pick<pg.Pool, "query">, rootOrgId: string): Promise<readonly string[]> {
    return (await db.query<{ principal_id: string }>(
      `SELECT h.principal_id FROM legacy_held_people h
       WHERE h.taken_over_by IS NULL
         AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = h.principal_id AND g.org_id = $1 AND g.role = 'candidate')
       ORDER BY h.principal_id`, [rootOrgId])).rows.map((r) => r.principal_id);
  }

  /**
   * Gives each held person still without it the candidate grant (candidate/self on the operator root), through the
   * audited authz store. Run after `hold` commits. Returns how many held people lacked the grant when read; each has it
   * afterwards (a grant made meanwhile by another run is not made twice, since grantMany skips an existing grant).
   */
  static async grantCandidate(db: Pick<pg.Pool, "query">, authz: Grants, rootOrgId: string): Promise<number> {
    const pending = await PostgresLegacyHeldPeople.ungranted(db, rootOrgId);
    for (const principalId of pending) await authz.grantMany(principalId, [{ orgId: rootOrgId, role: "candidate", scope: "self" }]);
    return pending.length;
  }

  /**
   * The platform person for a legacy candidate: the legacy link first (a sign-in claim, a staff link, or a takeover,
   * which links the held principal), else the held person; undefined when there is neither.
   */
  static async personFor(db: Pick<pg.Pool, "query">, legacyCandidateId: string): Promise<string | undefined> {
    if (!LEGACY_ID.test(legacyCandidateId)) return undefined;
    const row = (await db.query<{ principal_id: string }>(
      `SELECT principal_id FROM legacy_account_links WHERE legacy_candidate_id = $1
       UNION ALL
       SELECT principal_id FROM legacy_held_people WHERE legacy_candidate_id = $1
         AND NOT EXISTS (SELECT 1 FROM legacy_account_links WHERE legacy_candidate_id = $1)
       LIMIT 1`, [legacyCandidateId])).rows[0];
    return row?.principal_id;
  }
}
