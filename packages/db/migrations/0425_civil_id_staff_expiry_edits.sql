-- PD-33: staff set a candidate's civil ID expiry date (legacy updateCivilExpiryDate).
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): staff/modules/v1/controllers/CandidateController.php
-- actionUpdateCandidateCivilExpiry: a date must be in the future, or empty to clear; no history was kept. Here staff
-- change person_civil_ids.expiry_date on a recorded civil ID (the number, country and review state are untouched), and
-- each change keeps one row naming the staff member, the date before and the date after, at the civil ID revision it
-- produced. Rows are never changed or deleted; they go only with the person's principal.

CREATE TABLE civil_id_staff_expiry_edits (
  id             UUID PRIMARY KEY,
  principal_id   TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  before_expiry  DATE,
  after_expiry   DATE,
  revision       INTEGER NOT NULL CHECK (revision >= 1),
  edited_by      TEXT NOT NULL,
  edited_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (before_expiry IS DISTINCT FROM after_expiry)
);
CREATE INDEX civil_id_staff_expiry_edits_principal_idx ON civil_id_staff_expiry_edits (principal_id, edited_at DESC);

CREATE FUNCTION civil_id_staff_expiry_edits_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'staff civil ID expiry edits are kept as written' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER civil_id_staff_expiry_edits_guard BEFORE UPDATE OR DELETE ON civil_id_staff_expiry_edits
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION civil_id_staff_expiry_edits_guard();

-- A staff expiry edit moves the civil ID's revision on (so an open form goes stale) but changes nothing a review
-- decided on. The revision a review decision still applies from is the current revision, less any trailing revisions
-- that were staff expiry edits of this same recorded civil ID (made since its last write by the person). Readers match a
-- decision whose civil_revision is between that and the current revision.
CREATE FUNCTION civil_id_review_revision(p_principal TEXT, p_revision INTEGER, p_written_at TIMESTAMPTZ) RETURNS INTEGER
  LANGUAGE sql STABLE AS $$
  WITH RECURSIVE back(r) AS (
    SELECT p_revision
    UNION ALL
    SELECT back.r - 1 FROM back
     WHERE EXISTS (SELECT 1 FROM civil_id_staff_expiry_edits e
                    WHERE e.principal_id = p_principal AND e.revision = back.r AND e.edited_at >= p_written_at)
  )
  SELECT min(r) FROM back
$$;
