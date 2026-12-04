-- Recruit import, R2 (cutover lane, lease extension 2026-12-03d in docs/lanes/recruit/LEASE.md): legacy
-- suggestions become pipeline cards that record what happened, keyed by legacy_suggestion_uuid (0460) and
-- read-only (0462). Each card keeps legacy's own status, and the time legacy created the suggestion (legacy kept
-- no time for the company's decision), beside the stage it is shown in:
--   1 suggested to the company     -> suggested
--   2 rejected by the company      -> withdrawn
--   3 accepted by the company      -> offered   (a company's acceptance, not an offer or a hire)
-- Legacy 0 (pending, never sent) and any other value are not imported. Only imported cards carry these
-- columns, and an imported card always carries the digest and the status. The digest is compared on a re-run:
-- the same digest is unchanged, another is held and never overwritten.
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_at timestamptz;
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_suggestion_uuid IS NULL));
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_status CHECK (
 (legacy_status IS NULL) = (legacy_suggestion_uuid IS NULL)
 AND (legacy_status IS NULL OR (legacy_status, stage) IN ((1::smallint, 'suggested'), (2::smallint, 'withdrawn'), (3::smallint, 'offered'))));
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_at CHECK (legacy_at IS NULL OR legacy_suggestion_uuid IS NOT NULL);

-- The recruiter legacy recorded on a request is history, kept apart from the live assignee: it grants no read or
-- write on the request, its cards or the people on them (every live check reads assigned_recruiter_principal_id),
-- and it never outlives the person's own deletion (ON DELETE SET NULL). An imported request has no live assignee:
-- assigning one is part of opening imported history to new work, which needs its own migration (0462).
ALTER TABLE recruit_requests ADD COLUMN legacy_recruiter_principal_id text REFERENCES principals(id) ON DELETE SET NULL;
ALTER TABLE recruit_requests ADD COLUMN legacy_recruiter_at timestamptz;
ALTER TABLE recruit_requests ADD CONSTRAINT recruit_requests_legacy_recruiter CHECK (
 (legacy_recruiter_principal_id IS NULL AND legacy_recruiter_at IS NULL OR legacy_request_uuid IS NOT NULL)
 AND (legacy_request_uuid IS NULL OR assigned_recruiter_principal_id IS NULL));

-- 0462's rule again, with the legacy recruiter forgotten like the creator and the live assignee, and only then:
-- while that person still exists, the history is not cleared (ON DELETE SET NULL runs after the row is gone).
CREATE OR REPLACE FUNCTION enforce_recruit_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 forgettable constant text[] := ARRAY['created_by_principal_id', 'assigned_recruiter_principal_id', 'legacy_recruiter_principal_id'];
 untouched boolean;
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
  IF OLD.legacy_recruiter_principal_id IS NOT NULL AND NEW.legacy_recruiter_principal_id IS NULL
    AND EXISTS (SELECT 1 FROM principals WHERE id = OLD.legacy_recruiter_principal_id) THEN
   RAISE EXCEPTION 'a legacy recruiter is forgotten only when that person is deleted' USING ERRCODE = '23514';
  END IF;
  -- Untouched: nothing moved but a person forgotten (set to NULL).
  untouched := to_jsonb(NEW) - forgettable IS NOT DISTINCT FROM to_jsonb(OLD) - forgettable
    AND NOT (NEW.created_by_principal_id IS NOT NULL AND NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id)
    AND NOT (NEW.assigned_recruiter_principal_id IS NOT NULL AND NEW.assigned_recruiter_principal_id IS DISTINCT FROM OLD.assigned_recruiter_principal_id)
    AND NOT (NEW.legacy_recruiter_principal_id IS NOT NULL AND NEW.legacy_recruiter_principal_id IS DISTINCT FROM OLD.legacy_recruiter_principal_id);
  IF OLD.legacy_request_uuid IS NOT NULL AND NOT untouched THEN
   RAISE EXCEPTION 'imported recruit request is read-only' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status, NEW.status) IN (
   ('draft','open'),('draft','closed'),('open','filling'),('open','closed'),
   ('filling','filled'),('filling','closed'),('filled','filling'),('filled','closed')) THEN
   RAISE EXCEPTION 'recruit request transition % to % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  -- A deleted creator or recruiter is forgotten (ON DELETE SET NULL); nothing else on a closed request moves.
  IF OLD.status = 'closed' AND NOT untouched THEN
   RAISE EXCEPTION 'closed recruit request is read-only' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
