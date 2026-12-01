-- A-02 slice 2: staff merge a duplicate person account into another, and restore it.
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): CandidateController::actionMerge and
-- Candidate::merge soft-delete the source and log it out; actionMarkNotDeleted / undoDelete restore
-- it. Here the source is paused through the access pause (grants kept on the pause row, sessions
-- ended, sign-in refused, hidden from employers) and this row links it to the destination and to
-- that pause. A merge is live while it is not undone and its pause is still live. Restoring resumes
-- the same pause and fills undone_*, once. No pay, work or other row changes owner. Rows are never
-- deleted except with the source or destination principal.

CREATE TABLE person_merges (
  id                         UUID PRIMARY KEY,
  source_principal_id        TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  destination_principal_id   TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  pause_id                   UUID NOT NULL UNIQUE REFERENCES account_pauses (id) ON DELETE CASCADE,
  merged_by                  TEXT NOT NULL,
  merged_at                  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  undone_by                  TEXT,
  undone_at                  TIMESTAMPTZ,
  CHECK (source_principal_id <> destination_principal_id),
  CHECK ((undone_by IS NULL) = (undone_at IS NULL))
);
-- At most one live merge per source follows from at most one live pause per person.
CREATE INDEX person_merges_source_idx ON person_merges (source_principal_id, merged_at DESC);
CREATE INDEX person_merges_destination_idx ON person_merges (destination_principal_id, merged_at DESC);

-- The pause must be the source's own.
CREATE FUNCTION person_merges_pause_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM account_pauses WHERE id = NEW.pause_id AND principal_id = NEW.source_principal_id AND resumed_at IS NULL) THEN
    RAISE EXCEPTION 'a merge needs the source''s own live pause' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_merges_pause_matches BEFORE INSERT ON person_merges
  FOR EACH ROW EXECUTE FUNCTION person_merges_pause_matches();

CREATE FUNCTION person_merges_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'person merges are undone, never deleted' USING ERRCODE = '55000';
  END IF;
  IF OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL OR NEW.id <> OLD.id OR NEW.source_principal_id <> OLD.source_principal_id
     OR NEW.destination_principal_id <> OLD.destination_principal_id OR NEW.pause_id <> OLD.pause_id
     OR NEW.merged_by <> OLD.merged_by OR NEW.merged_at <> OLD.merged_at THEN
    RAISE EXCEPTION 'a person merge can only be undone, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_merges_guard BEFORE UPDATE ON person_merges
  FOR EACH ROW EXECUTE FUNCTION person_merges_guard();
CREATE TRIGGER person_merges_no_delete BEFORE DELETE ON person_merges
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION person_merges_guard();
