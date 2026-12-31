-- PD-36: an admin or staff member deletes a candidate's account, and restores it.
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): admin/modules/v1/controllers/CandidateController.php
-- actionDelete (deleted = 1, removed from search) and actionRestore (deleted = 0); staff CandidateController
-- actionMarkNotDeleted (undoDelete). A deleted legacy candidate could not sign in and was left out of lists and search.
-- Here the account is paused through the access pause (grants kept on the pause row, sessions ended, sign-in refused,
-- hidden from employers) and this row records the deletion with that pause. Nothing else is removed: pay, work,
-- documents and history stay. Restoring resumes the same pause and fills restored_*, once. Rows are never deleted
-- except with the person's principal.

CREATE TABLE person_deletions (
  id             UUID PRIMARY KEY,
  principal_id   TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  pause_id       UUID NOT NULL UNIQUE REFERENCES account_pauses (id) ON DELETE CASCADE,
  deleted_by     TEXT NOT NULL,
  deleted_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  restored_by    TEXT,
  restored_at    TIMESTAMPTZ,
  CHECK ((restored_by IS NULL) = (restored_at IS NULL))
);
CREATE INDEX person_deletions_principal_idx ON person_deletions (principal_id, deleted_at DESC);

-- The pause must be the person's own live pause.
CREATE FUNCTION person_deletions_pause_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM account_pauses WHERE id = NEW.pause_id AND principal_id = NEW.principal_id AND resumed_at IS NULL) THEN
    RAISE EXCEPTION 'a deletion needs the person''s own live pause' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_deletions_pause_matches BEFORE INSERT ON person_deletions
  FOR EACH ROW EXECUTE FUNCTION person_deletions_pause_matches();

CREATE FUNCTION person_deletions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'person deletions are restored, never deleted' USING ERRCODE = '55000';
  END IF;
  IF OLD.restored_at IS NOT NULL OR NEW.restored_at IS NULL OR NEW.id <> OLD.id OR NEW.principal_id <> OLD.principal_id
     OR NEW.pause_id <> OLD.pause_id OR NEW.deleted_by <> OLD.deleted_by OR NEW.deleted_at <> OLD.deleted_at THEN
    RAISE EXCEPTION 'a person deletion can only be restored, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_deletions_guard BEFORE UPDATE ON person_deletions
  FOR EACH ROW EXECUTE FUNCTION person_deletions_guard();
CREATE TRIGGER person_deletions_no_delete BEFORE DELETE ON person_deletions
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION person_deletions_guard();
