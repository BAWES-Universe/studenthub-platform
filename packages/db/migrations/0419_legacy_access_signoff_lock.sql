-- Access lane, recorder build (CodeRabbit on #1299 at 247a4e93): the 0416 insert trigger read the latest D1 for a
-- sign-off without a lock, so a D1 still uncommitted at that read could commit after it and leave the sign-off naming
-- a replaced member decision. The same function, replaced in place (0416 is not edited), now locks the decisions
-- table first in the D3 branch. Everything else is 0416's text unchanged.
CREATE OR REPLACE FUNCTION legacy_access_decision_from_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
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
    -- Wait out any uncommitted D1 before reading the latest one, as recordAccessDecision does: SHARE ROW EXCLUSIVE
    -- conflicts with the ROW EXCLUSIVE lock a D1 insert holds until it commits. Two sign-offs inserted at once past
    -- the CLI can then deadlock, and PostgreSQL aborts one of them: it fails closed.
    LOCK TABLE legacy_access_decisions IN SHARE ROW EXCLUSIVE MODE;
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
