-- Step 5a of the 1 February move: a held person for each payable legacy candidate who has not
-- signed in (design: access-lane/held-legacy-people/DESIGN.md, desk #1293 8249494479).
--
-- Imports resolve a legacy candidate to a platform person through legacy_account_links, which
-- only a sign-in claim or a staff link writes. A payable candidate who has not signed in by the
-- move would have no person, and so no contract, hours, pay or bank details. The import step
-- (m4 heldpeople, importer lane) creates a held person for each: principal
-- legacy-candidate-<id>, no email and no external identity, so nobody can sign in as it or claim
-- it by an email match. A later claim by the real person, under the unchanged rule, takes it
-- over (taken_over_by). Rows are kept; only the single takeover is ever written after the insert.

CREATE TABLE legacy_held_people (
  principal_id        TEXT PRIMARY KEY REFERENCES principals (id),
  legacy_candidate_id TEXT NOT NULL UNIQUE CHECK (legacy_candidate_id ~ '^[1-9][0-9]{0,17}$'),
  created_by_run      TEXT NOT NULL CHECK (char_length(created_by_run) BETWEEN 1 AND 200),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  taken_over_by       TEXT,
  taken_over_at       TIMESTAMPTZ,
  CHECK (principal_id = 'legacy-candidate-' || legacy_candidate_id),
  CHECK ((taken_over_by IS NULL) = (taken_over_at IS NULL))
);

CREATE FUNCTION legacy_held_people_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'held people are kept' USING ERRCODE = '55000';
  END IF;
  IF OLD.taken_over_by IS NOT NULL OR NEW.taken_over_by IS NULL
     OR NEW.principal_id <> OLD.principal_id OR NEW.legacy_candidate_id <> OLD.legacy_candidate_id
     OR NEW.created_by_run <> OLD.created_by_run OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a held person is only taken over, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER legacy_held_people_guard BEFORE UPDATE OR DELETE ON legacy_held_people
  FOR EACH ROW EXECUTE FUNCTION legacy_held_people_guard();

-- A held principal never gets an email or a sign-in identity while it is held.
CREATE FUNCTION legacy_held_principal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'principals' THEN
    IF NEW.email IS NOT NULL AND EXISTS (SELECT 1 FROM legacy_held_people h WHERE h.principal_id = NEW.id AND h.taken_over_by IS NULL) THEN
      RAISE EXCEPTION 'a held person has no email' USING ERRCODE = '55000';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM legacy_held_people h WHERE h.principal_id = NEW.person_id AND h.taken_over_by IS NULL) THEN
    RAISE EXCEPTION 'nobody signs in as a held person until it is taken over' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER legacy_held_principal_email BEFORE UPDATE OF email ON principals
  FOR EACH ROW EXECUTE FUNCTION legacy_held_principal_guard();
CREATE TRIGGER legacy_held_external_identity BEFORE INSERT OR UPDATE OF person_id ON external_identities
  FOR EACH ROW EXECUTE FUNCTION legacy_held_principal_guard();
CREATE TRIGGER legacy_held_login_session BEFORE INSERT OR UPDATE OF person_id ON login_sessions
  FOR EACH ROW EXECUTE FUNCTION legacy_held_principal_guard();
