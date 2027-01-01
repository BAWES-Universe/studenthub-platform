-- PD-29: a person deletes their own account, after signing in again.
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): candidate/modules/v1/controllers/AccountController.php
-- actionDeleteProfile (DELETE /account/remove-candidate-profile): deleted = 1, the email prefixed "deleted_<date>_",
-- phone and civil ID cleared, the search entry removed and every token deleted; no password asked.
-- Here it is the PD-36 deletion (0424) made by the person: the access pause ends their sessions, refuses sign-in and
-- hides them from employers, and staff can restore it. Stricter than legacy: it needs a sign-in from the last five
-- minutes (OIDC max_age, the ID token's auth_time), recorded here as self_auth_time. Nothing is erased.

ALTER TABLE person_deletions ADD COLUMN self_auth_time TIMESTAMPTZ;
-- A deletion by the person carries the fresh sign-in; a deletion by staff never does.
ALTER TABLE person_deletions ADD CONSTRAINT person_deletions_self_auth
  CHECK ((deleted_by = principal_id) = (self_auth_time IS NOT NULL));

-- The sign-in must be from the five minutes before the deletion (a minute of clock skew either way).
CREATE FUNCTION person_deletions_self_fresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.self_auth_time IS NOT NULL AND (NEW.self_auth_time > clock_timestamp() + interval '60 seconds'
     OR NEW.self_auth_time < clock_timestamp() - interval '360 seconds') THEN
    RAISE EXCEPTION 'deleting your own account needs a sign-in from the last five minutes' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_deletions_self_fresh BEFORE INSERT ON person_deletions
  FOR EACH ROW EXECUTE FUNCTION person_deletions_self_fresh();

-- The 0424 guard, now also keeping self_auth_time as written.
CREATE OR REPLACE FUNCTION person_deletions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'person deletions are restored, never deleted' USING ERRCODE = '55000';
  END IF;
  IF OLD.restored_at IS NOT NULL OR NEW.restored_at IS NULL OR NEW.id <> OLD.id OR NEW.principal_id <> OLD.principal_id
     OR NEW.pause_id <> OLD.pause_id OR NEW.deleted_by <> OLD.deleted_by OR NEW.deleted_at <> OLD.deleted_at
     OR NEW.self_auth_time IS DISTINCT FROM OLD.self_auth_time THEN
    RAISE EXCEPTION 'a person deletion can only be restored, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
