-- Recruit import keys (cutover lane, lease extension 2026-12-03b in docs/lanes/recruit/LEASE.md).
-- Legacy keys requests, suggestions, invitations, interviews and evaluations by uuid text, while
-- 0450 to 0455 gave them bigint columns. The bigint columns stay; these text columns hold the
-- legacy uuid exactly as legacy wrote it (trimmed, case kept), scoped to one legacy table each.
-- Each is set only by the importer and is unique.
ALTER TABLE recruit_requests ADD COLUMN legacy_request_uuid text UNIQUE CHECK (legacy_request_uuid IS NULL OR legacy_request_uuid ~ '^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$');
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_suggestion_uuid text UNIQUE CHECK (legacy_suggestion_uuid IS NULL OR legacy_suggestion_uuid ~ '^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$');
ALTER TABLE recruit_invitations ADD COLUMN legacy_invitation_uuid text UNIQUE CHECK (legacy_invitation_uuid IS NULL OR legacy_invitation_uuid ~ '^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$');
ALTER TABLE recruit_interviews ADD COLUMN legacy_interview_uuid text UNIQUE CHECK (legacy_interview_uuid IS NULL OR legacy_interview_uuid ~ '^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$');
ALTER TABLE recruit_interview_evaluations ADD COLUMN legacy_evaluation_uuid text UNIQUE CHECK (legacy_evaluation_uuid IS NULL OR legacy_evaluation_uuid ~ '^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$');

-- Legacy `request` names a company and no store. An imported request may keep no store and is
-- then company-level: company readers see it, store managers do not, and nothing that needs a
-- store (placement into work) can run on it. A request raised here always names a store.
ALTER TABLE recruit_requests ALTER COLUMN store_id DROP NOT NULL;
ALTER TABLE recruit_requests ADD CONSTRAINT recruit_requests_store_or_imported CHECK (store_id IS NOT NULL OR legacy_request_uuid IS NOT NULL);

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
