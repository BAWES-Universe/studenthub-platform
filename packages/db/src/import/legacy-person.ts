// The platform person for a legacy candidate, as every M-5 history import resolves it: the legacy link first
// (legacy_account_links: a sign-in claim, a staff link, or a takeover, which links the held principal), else the held
// person the `heldpeople` step made for a payable candidate who never signed in (legacy_held_people, migration 0422).
// A held row is only the person while no link names that candidate.

/** The plan's people map: one person per looked-up candidate, link first, else held. Unlocked. */
export const LEGACY_PERSON_MAP_SQL = `SELECT l.legacy_candidate_id, l.principal_id FROM legacy_account_links l WHERE l.legacy_candidate_id = ANY($1::text[])
  UNION ALL
  SELECT h.legacy_candidate_id, h.principal_id FROM legacy_held_people h WHERE h.legacy_candidate_id = ANY($1::text[])
    AND NOT EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = h.legacy_candidate_id)
  ORDER BY 1`;

/**
 * The held people among the given candidates that no link names, locked `FOR SHARE` to the caller's transaction, so a
 * takeover (which locks the held row `FOR UPDATE` before it writes the link) waits for the commit. Read only for the
 * candidates the link read did not find.
 */
export const HELD_PEOPLE_FOR_SHARE_SQL = `SELECT h.legacy_candidate_id, h.principal_id FROM legacy_held_people h WHERE h.legacy_candidate_id = ANY($1::text[])
  AND NOT EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = h.legacy_candidate_id) FOR SHARE OF h`;

/** One held person, for a per-row recheck after the link read found no link: (principal $1, candidate $2). */
export const HELD_PERSON_HOLDS_SQL = `SELECT 1 FROM legacy_held_people h WHERE h.principal_id = $1 AND h.legacy_candidate_id = $2
  AND NOT EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = $2) FOR SHARE OF h`;
