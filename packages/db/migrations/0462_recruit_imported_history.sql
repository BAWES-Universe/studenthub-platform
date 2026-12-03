-- Recruit import: imported history is read-only (cutover lane, lease extension 2026-12-03 in
-- docs/lanes/recruit/LEASE.md). A request or pipeline card the importer wrote (a legacy key from
-- 0460) records what happened in legacy. It takes no new move, card, application, invitation,
-- interview or job here, and nothing on it changes, until a later migration explicitly opens it.
-- The stores refuse first with their usual answers; these triggers hold the rule for every writer.
-- Native requests and cards are untouched.

-- Requests: an imported request is read-only like a closed one. A deleted creator or recruiter is
-- still forgotten (ON DELETE SET NULL); nothing else moves, status and assignment included.
CREATE OR REPLACE FUNCTION enforce_recruit_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.store_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM organization_stores WHERE id = NEW.store_id AND org_id = NEW.org_id) THEN
  RAISE EXCEPTION 'recruit request store must belong to its company' USING ERRCODE = '23514';
 END IF;
 IF TG_OP = 'UPDATE' THEN
  -- Null-safe: a storeless request never gains a store here, and a stored one never loses it.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.store_id IS DISTINCT FROM OLD.store_id
    OR NEW.legacy_request_uuid IS DISTINCT FROM OLD.legacy_request_uuid THEN
   RAISE EXCEPTION 'recruit request cannot move company or store' USING ERRCODE = '23514';
  END IF;
  IF OLD.legacy_request_uuid IS NOT NULL AND (
    to_jsonb(NEW) - 'created_by_principal_id' - 'assigned_recruiter_principal_id' IS DISTINCT FROM to_jsonb(OLD) - 'created_by_principal_id' - 'assigned_recruiter_principal_id'
    OR (NEW.created_by_principal_id IS NOT NULL AND NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id)
    OR (NEW.assigned_recruiter_principal_id IS NOT NULL AND NEW.assigned_recruiter_principal_id IS DISTINCT FROM OLD.assigned_recruiter_principal_id)) THEN
   RAISE EXCEPTION 'imported recruit request is read-only' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status, NEW.status) IN (
   ('draft','open'),('draft','closed'),('open','filling'),('open','closed'),
   ('filling','filled'),('filling','closed'),('filled','filling'),('filled','closed')) THEN
   RAISE EXCEPTION 'recruit request transition % to % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  -- A deleted creator or recruiter is forgotten (ON DELETE SET NULL); nothing else on a closed request moves.
  IF OLD.status = 'closed' AND (
    to_jsonb(NEW) - 'created_by_principal_id' - 'assigned_recruiter_principal_id' IS DISTINCT FROM to_jsonb(OLD) - 'created_by_principal_id' - 'assigned_recruiter_principal_id'
    OR (NEW.created_by_principal_id IS NOT NULL AND NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id)
    OR (NEW.assigned_recruiter_principal_id IS NOT NULL AND NEW.assigned_recruiter_principal_id IS DISTINCT FROM OLD.assigned_recruiter_principal_id)) THEN
   RAISE EXCEPTION 'closed recruit request is read-only' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;

-- Rows hung on a request (cards, applications, invitations, jobs): a native row never joins an
-- imported request, and an imported card only ever sits on an imported request. TG_ARGV[0] names
-- the row's own legacy key, which only the importer sets.
CREATE FUNCTION refuse_native_row_on_imported_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 imported_request boolean;
BEGIN
 SELECT legacy_request_uuid IS NOT NULL INTO imported_request FROM recruit_requests WHERE id = NEW.request_id;
 IF imported_request AND to_jsonb(NEW) ->> TG_ARGV[0] IS NULL THEN
  RAISE EXCEPTION 'imported recruit request takes no new % row', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 IF TG_TABLE_NAME = 'recruit_pipeline_cards' AND NOT imported_request AND to_jsonb(NEW) ->> 'legacy_suggestion_uuid' IS NOT NULL THEN
  RAISE EXCEPTION 'an imported pipeline card belongs to an imported request' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_pipeline_cards_imported_request BEFORE INSERT ON recruit_pipeline_cards
 FOR EACH ROW EXECUTE FUNCTION refuse_native_row_on_imported_request('legacy_suggestion_uuid');
CREATE TRIGGER recruit_request_applications_imported_request BEFORE INSERT ON recruit_request_applications
 FOR EACH ROW EXECUTE FUNCTION refuse_native_row_on_imported_request('legacy_application_uuid');
CREATE TRIGGER recruit_invitations_imported_request BEFORE INSERT ON recruit_invitations
 FOR EACH ROW EXECUTE FUNCTION refuse_native_row_on_imported_request('legacy_invitation_uuid');
-- A job can be moved to another request, so the rule holds on that change too.
CREATE TRIGGER recruit_jobs_imported_request BEFORE INSERT OR UPDATE OF request_id ON recruit_jobs
 FOR EACH ROW EXECUTE FUNCTION refuse_native_row_on_imported_request('legacy_job_uuid');

-- An imported card is history: no stage move, no placement, no change at all.
CREATE FUNCTION refuse_imported_recruit_card_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'imported pipeline card is read-only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_pipeline_cards_imported_read_only BEFORE UPDATE ON recruit_pipeline_cards
 FOR EACH ROW WHEN (OLD.legacy_suggestion_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_recruit_card_change();

-- Interviews hang on a card: a native interview never joins an imported card.
CREATE FUNCTION refuse_native_interview_on_imported_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_interview_uuid IS NULL AND EXISTS (SELECT 1 FROM recruit_pipeline_cards WHERE id = NEW.card_id AND legacy_suggestion_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'imported pipeline card takes no new interview' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_interviews_imported_card BEFORE INSERT OR UPDATE OF card_id ON recruit_interviews
 FOR EACH ROW EXECUTE FUNCTION refuse_native_interview_on_imported_card();
