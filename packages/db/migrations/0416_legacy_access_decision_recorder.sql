-- Who may record a legacy access decision (docs/parity/access/legacy-access-recorder-design.md, GPT PASS 6521915304).
-- A decision row is written only from a one-time authorization that the gateway issues to an operator admin right
-- after a fresh sign-in. The authorization binds the target, the decision and its value, the desk and Linear links and,
-- for a sign-off, the exact D1 row. Its use, the recorder's attribution and the D3 separation are all enforced here,
-- so neither the CLI nor any later caller can skip them. `m4 accessdecision` stays pinned off in code.

-- Fresh sign-in: a login started with max_age keeps it in its state, and the session it creates keeps the ID token's
-- auth_time. Ordinary logins leave both empty.
ALTER TABLE login_states ADD COLUMN max_age integer CHECK (max_age BETWEEN 60 AND 3600);
ALTER TABLE login_sessions ADD COLUMN auth_time timestamptz;

CREATE TABLE legacy_access_decision_authorizations (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  principal_id text NOT NULL REFERENCES principals(id),
  operator_org_id text NOT NULL REFERENCES organizations(id),
  auth_time timestamptz NOT NULL,
  target_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('D1','D2','D3')),
  value text NOT NULL,
  member_revision bigint REFERENCES legacy_access_decisions(revision),
  desk_url text NOT NULL CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-[1-9][0-9]*$'),
  linear_id text NOT NULL CHECK (linear_id ~ '^([A-Z]+-[1-9][0-9]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (CASE WHEN decision = 'D2' THEN value IN ('staffOnly','offer') ELSE value IN ('org-owner/subtree','recruiter/self') END),
  CHECK ((decision = 'D3') = (member_revision IS NOT NULL)),
  CHECK (expires_at = issued_at + interval '10 minutes'),
  CHECK (auth_time <= issued_at AND issued_at - auth_time <= interval '300 seconds'),
  CHECK (used_at IS NULL OR (used_at >= issued_at AND used_at < expires_at))
);

-- Issued rows never change, except that used_at is set once; none is deleted.
CREATE FUNCTION legacy_access_authorization_use_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR OLD.used_at IS NOT NULL OR NEW.used_at IS NULL
     OR (to_jsonb(NEW) - 'used_at') <> (to_jsonb(OLD) - 'used_at') THEN
    RAISE EXCEPTION 'a legacy access authorization is used once and otherwise never changes'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_authorization_use_once';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER legacy_access_authorization_use_once BEFORE UPDATE OR DELETE ON legacy_access_decision_authorizations
  FOR EACH ROW EXECUTE FUNCTION legacy_access_authorization_use_once();

-- No decision has ever been recorded (the recorder was pinned off), so NOT NULL needs no backfill. On a database that
-- somehow holds a row, this fails loudly instead of inventing a recorder.
ALTER TABLE legacy_access_decisions
  ADD COLUMN recorded_by text NOT NULL REFERENCES principals(id),
  ADD COLUMN authorization_id uuid NOT NULL UNIQUE REFERENCES legacy_access_decision_authorizations(id);

-- Every decision row comes from its authorization, used here and now:
-- - it is unused and unexpired, and was issued for this database's import target;
-- - the recorder, decision, value, links and D1 revision are the authorization's;
-- - its principal is still an operator admin (an OIDC-verified current address and an admin grant on its operator
--   organization), read in this statement;
-- - a sign-off (D3) names the latest D1, carries its value, and was recorded by someone else.
-- The authorization is marked used in the same statement, so a token records at most one row.
CREATE FUNCTION legacy_access_decision_from_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a legacy_access_decision_authorizations%ROWTYPE; member_by text; member_value text; latest bigint;
BEGIN
  SELECT * INTO a FROM legacy_access_decision_authorizations WHERE id = NEW.authorization_id FOR UPDATE;
  IF NOT FOUND OR a.used_at IS NOT NULL OR a.expires_at <= clock_timestamp()
     OR a.target_id IS DISTINCT FROM (SELECT target_id FROM legacy_import_target) THEN
    RAISE EXCEPTION 'legacy access decision needs an unused authorization for this target'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_authorized';
  END IF;
  IF NEW.recorded_by IS DISTINCT FROM a.principal_id OR NEW.decision IS DISTINCT FROM a.decision
     OR NEW.value IS DISTINCT FROM a.value OR NEW.desk_url IS DISTINCT FROM a.desk_url
     OR NEW.linear_id IS DISTINCT FROM a.linear_id OR NEW.member_revision IS DISTINCT FROM a.member_revision THEN
    RAISE EXCEPTION 'legacy access decision does not match its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_authorized';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM principals p
      WHERE p.id = a.principal_id
        AND EXISTS (SELECT 1 FROM principal_email_verifications v
          WHERE v.principal_id = p.id AND v.email = principal_email_key(p.email) AND v.verified AND v.source = 'oidc')
        AND EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = p.id AND g.org_id = a.operator_org_id AND g.role = 'admin')) THEN
    RAISE EXCEPTION 'legacy access decision recorder is not an operator admin'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_operator';
  END IF;
  IF NEW.decision = 'D3' THEN
    SELECT revision, recorded_by, value INTO latest, member_by, member_value FROM legacy_access_decisions WHERE decision = 'D1' ORDER BY revision DESC LIMIT 1;
    IF latest IS DISTINCT FROM NEW.member_revision OR member_value IS DISTINCT FROM NEW.value THEN
      RAISE EXCEPTION 'legacy access sign-off must name the latest member decision'
        USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_signoff_latest';
    END IF;
    IF member_by = NEW.recorded_by THEN
      RAISE EXCEPTION 'legacy access sign-off needs a second operator'
        USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_signoff_separate';
    END IF;
  END IF;
  UPDATE legacy_access_decision_authorizations SET used_at = clock_timestamp() WHERE id = a.id;
  RETURN NEW;
END $$;
CREATE TRIGGER legacy_access_decision_from_authorization BEFORE INSERT ON legacy_access_decisions
  FOR EACH ROW EXECUTE FUNCTION legacy_access_decision_from_authorization();
