-- Access lane, B-1 option C1 (Opus review PASS with conditions, after desk comment 8208355612): with one root admin
-- (0002) and root the only operator organization, no second operator admin can exist to sign off. So:
-- - D1 and D2 may be recorded by an operator member: an OIDC-verified address and an admin grant, or a staff grant at
--   subtree scope (who already opens the Access pages), on the operator organization;
-- - D3 (the sign-off) stays operator-admin only, and still by someone other than the D1 recorder;
-- - the operator organization must be root;
-- - D3 names the latest D2 too (claim_revision), so a D2 recorded after a sign-off voids it.
-- No grant constraint, role or operator organization list changes. The function is 0419's, replaced in place.

-- No D3 has been recorded (the recorder is pinned off), so the decisions CHECK holds for every row. An authorization
-- issued before this migration is not revalidated: a D3 one has no claim revision, so it can never be used.
ALTER TABLE legacy_access_decision_authorizations ADD COLUMN claim_revision bigint REFERENCES legacy_access_decisions(revision);
ALTER TABLE legacy_access_decision_authorizations ADD CONSTRAINT legacy_access_decision_authorizations_claim_check
  CHECK ((decision = 'D3') = (claim_revision IS NOT NULL)) NOT VALID;
ALTER TABLE legacy_access_decisions ADD COLUMN claim_revision bigint REFERENCES legacy_access_decisions(revision);
ALTER TABLE legacy_access_decisions ADD CONSTRAINT legacy_access_decisions_claim_check
  CHECK ((decision = 'D3') = (claim_revision IS NOT NULL));

CREATE OR REPLACE FUNCTION legacy_access_decision_from_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a legacy_access_decision_authorizations%ROWTYPE; member_by text; member_value text; latest bigint; latest_claim bigint;
BEGIN
  SELECT * INTO a FROM legacy_access_decision_authorizations WHERE id = NEW.authorization_id FOR UPDATE;
  IF NOT FOUND OR a.used_at IS NOT NULL OR a.expires_at <= clock_timestamp()
     OR a.target_id IS DISTINCT FROM (SELECT target_id FROM legacy_import_target) THEN
    RAISE EXCEPTION 'legacy access decision needs an unused authorization for this target'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_authorized';
  END IF;
  IF NEW.recorded_by IS DISTINCT FROM a.principal_id OR NEW.decision IS DISTINCT FROM a.decision
     OR NEW.value IS DISTINCT FROM a.value OR NEW.desk_url IS DISTINCT FROM a.desk_url
     OR NEW.linear_id IS DISTINCT FROM a.linear_id OR NEW.member_revision IS DISTINCT FROM a.member_revision
     OR NEW.claim_revision IS DISTINCT FROM a.claim_revision THEN
    RAISE EXCEPTION 'legacy access decision does not match its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_authorized';
  END IF;
  -- The operator organization is root, and nothing else (the platform's operator organization list).
  IF a.operator_org_id IS DISTINCT FROM 'root' THEN
    RAISE EXCEPTION 'legacy access decision must be authorized on the root operator organization'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_access_decisions_operator';
  END IF;
  -- D1 and D2: an operator member (an admin grant, or a staff grant at subtree scope). D3: an operator admin only.
  IF NOT EXISTS (SELECT 1 FROM principals p
      WHERE p.id = a.principal_id
        AND EXISTS (SELECT 1 FROM principal_email_verifications v
          WHERE v.principal_id = p.id AND v.email = principal_email_key(p.email) AND v.verified AND v.source = 'oidc')
        AND EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = p.id AND g.org_id = a.operator_org_id
          AND (g.role = 'admin' OR (NEW.decision <> 'D3' AND g.role = 'staff' AND g.scope = 'subtree')))) THEN
    RAISE EXCEPTION 'legacy access decision recorder is not an operator member (an operator admin for a sign-off)'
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
    -- The sign-off also names the latest claim policy (D2): a D2 recorded after it voids it, as a new D1 does.
    SELECT revision INTO latest_claim FROM legacy_access_decisions WHERE decision = 'D2' ORDER BY revision DESC LIMIT 1;
    IF latest_claim IS NULL OR latest_claim IS DISTINCT FROM NEW.claim_revision THEN
      RAISE EXCEPTION 'legacy access sign-off must name the latest claim policy'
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
