-- Recruit import, R1 (cutover lane, lease extension 2026-12-03): the digest a legacy request was
-- imported with. The import store keys a legacy request by legacy_request_uuid (0460) and compares
-- this digest on a re-run: the same digest is unchanged, another is held and never overwritten.
-- Only imported requests carry one, and an imported request always does. The request trigger
-- (0460) already refuses a change of the legacy key; the digest is fixed with it.
ALTER TABLE recruit_requests ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_requests ADD CONSTRAINT recruit_requests_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_request_uuid IS NULL));

CREATE FUNCTION refuse_recruit_request_digest_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_digest IS DISTINCT FROM OLD.legacy_digest THEN
  RAISE EXCEPTION 'recruit request import digest is fixed' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_requests_legacy_digest_fixed BEFORE UPDATE OF legacy_digest ON recruit_requests
 FOR EACH ROW EXECUTE FUNCTION refuse_recruit_request_digest_change();
