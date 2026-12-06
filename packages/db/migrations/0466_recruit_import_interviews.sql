-- Recruit import, R6 (cutover lane, lease extension in docs/lanes/recruit/LEASE.md): legacy request interviews become
-- interview history keyed by legacy_interview_uuid (0460). Legacy hangs every interview on a request application
-- (request_interview.application_uuid is NOT NULL), not on a pipeline card, so an imported interview hangs on its
-- imported application and has no card. Legacy records no duration or mode either, and none is invented here: an
-- imported interview carries no card, duration, mode, location or scheduler. Each keeps legacy's own status beside the
-- status it is shown with:
--   0 requested by the company -> scheduled
--   1 scheduled                -> scheduled
--   2 rejected by staff        -> cancelled
--   3 cancelled                -> cancelled
-- Any other value is not imported, and no imported interview is completed: legacy evaluations carry no interview key,
-- so no outcome is joined to one. Native readers all join the card, so imported history stays out of every calendar.
-- The digest is compared on a re-run: the same digest is unchanged, another is held and never overwritten. Importing
-- writes no outbox row: history sends nothing.
ALTER TABLE recruit_interviews ADD COLUMN application_id uuid REFERENCES recruit_request_applications(id);
ALTER TABLE recruit_interviews ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_interviews ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_interviews ALTER COLUMN card_id DROP NOT NULL;
ALTER TABLE recruit_interviews ALTER COLUMN duration_minutes DROP NOT NULL;
ALTER TABLE recruit_interviews ALTER COLUMN mode DROP NOT NULL;
CREATE INDEX recruit_interviews_application_idx ON recruit_interviews(application_id, scheduled_at, id) WHERE application_id IS NOT NULL;
-- A native interview is exactly what it was before this migration; an imported one is history with legacy keys only.
ALTER TABLE recruit_interviews ADD CONSTRAINT recruit_interviews_provenance_shape CHECK (
 (legacy_interview_uuid IS NULL
   AND card_id IS NOT NULL AND duration_minutes IS NOT NULL AND mode IS NOT NULL
   AND application_id IS NULL AND legacy_digest IS NULL AND legacy_status IS NULL)
 OR
 (legacy_interview_uuid IS NOT NULL
   AND application_id IS NOT NULL AND legacy_digest IS NOT NULL AND legacy_status IS NOT NULL
   AND card_id IS NULL AND duration_minutes IS NULL AND mode IS NULL AND location IS NULL
   AND scheduled_by_principal_id IS NULL AND closed_by_principal_id IS NULL AND legacy_interview_id IS NULL));
ALTER TABLE recruit_interviews ADD CONSTRAINT recruit_interviews_legacy_status CHECK (
 legacy_status IS NULL OR (legacy_status, status) IN ((0::smallint, 'scheduled'), (1::smallint, 'scheduled'), (2::smallint, 'cancelled'), (3::smallint, 'cancelled')));

-- An imported interview hangs only on an imported application: history never joins live work.
CREATE FUNCTION refuse_imported_interview_on_native_application() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_interview_uuid IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM recruit_request_applications WHERE id = NEW.application_id AND legacy_application_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'an imported interview hangs only on an imported application' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_interviews_imported_on_imported BEFORE INSERT ON recruit_interviews
 FOR EACH ROW EXECUTE FUNCTION refuse_imported_interview_on_native_application();

-- An imported interview records what happened in legacy: no writer changes it, by any column.
CREATE FUNCTION refuse_imported_interview_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'imported interview is read-only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_interviews_imported_read_only BEFORE UPDATE ON recruit_interviews
 FOR EACH ROW WHEN (OLD.legacy_interview_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_interview_change();

-- No evaluation is written on an imported interview: legacy outcomes are counted evidence only in this phase.
CREATE FUNCTION refuse_evaluation_on_imported_interview() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM recruit_interviews WHERE id = NEW.interview_id AND legacy_interview_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'imported interview takes no evaluation' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_interview_evaluations_imported_interview BEFORE INSERT ON recruit_interview_evaluations
 FOR EACH ROW EXECUTE FUNCTION refuse_evaluation_on_imported_interview();
