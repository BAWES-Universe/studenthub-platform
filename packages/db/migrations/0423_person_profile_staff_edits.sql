-- PD-31: staff update a candidate's profile fields (legacy staffUpdate).
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): staff/modules/v1/controllers/CandidateController.php
-- actionUpdate (PATCH v1/candidates/<id>) with the staffUpdate scenario in common/models/Candidate.php. Legacy kept
-- no history of a staff change. Here staff write the same person_profiles columns the person edits, one field at a
-- time, and each change keeps one row naming the field, the staff member, the value before (and whether StudentHub held it
-- or it was the imported legacy value shown) and the value after.
-- Rows are never changed or deleted; they go only when the person's principal is deleted.

CREATE TABLE person_profile_staff_edits (
  id            UUID PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  field         TEXT NOT NULL CHECK (field IN ('displayName', 'arabicName', 'objective', 'intro', 'preferredTime', 'gender',
                  'birthDate', 'drivingLicence', 'jobSearchStatus', 'phone', 'handle', 'nationality', 'university', 'kuwaitiMother')),
  before_value  TEXT,
  -- Where before_value came from: a value StudentHub held ('platform', a NULL here is an earlier clear), or the
  -- imported legacy profile shown because StudentHub held nothing ('imported'). A clear of an imported-only value is
  -- recorded as imported value -> NULL, so it is never mistaken for a clear of a platform value.
  before_source TEXT NOT NULL CHECK (before_source IN ('platform', 'imported')),
  after_value   TEXT,
  edited_by     TEXT NOT NULL,
  edited_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (before_value IS DISTINCT FROM after_value),
  CHECK (before_source = 'platform' OR before_value IS NOT NULL)
);
CREATE INDEX person_profile_staff_edits_principal_idx ON person_profile_staff_edits (principal_id, edited_at DESC);

CREATE FUNCTION person_profile_staff_edits_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'staff profile edits are kept as written' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER person_profile_staff_edits_guard BEFORE UPDATE OR DELETE ON person_profile_staff_edits
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION person_profile_staff_edits_guard();
