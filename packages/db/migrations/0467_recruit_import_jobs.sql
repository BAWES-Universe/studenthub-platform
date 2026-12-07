-- Recruit import, R7 (cutover lane, lease extension in docs/lanes/recruit/LEASE.md): the legacy job board becomes
-- read-only history. Legacy jobs are keyed by legacy_job_uuid and legacy job interests by legacy_job_interest_uuid (both
-- 0456). An imported job sits only on an imported request and is never live: legacy's own status is kept beside the
-- status it is stored with, and only a draft stays a draft:
--   10 or 0 draft -> draft
--   1 active      -> closed (the native board lists only active jobs, so history is never advertised or applied to)
--   2 closed      -> closed
-- An imported job carries no free text (description, pay description) and no author. An imported interest sits only on
-- an imported job, keeps legacy's status word beside the status it is shown with, and its decision time is legacy's last
-- update, never a proven decision time. The digest is compared on a re-run: the same digest is unchanged, another is held
-- and never overwritten. Importing writes no outbox row: history sends nothing.
ALTER TABLE recruit_jobs ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_jobs ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_jobs ADD CONSTRAINT recruit_jobs_legacy_shape CHECK (
 (legacy_job_uuid IS NULL AND legacy_digest IS NULL AND legacy_status IS NULL)
 OR (legacy_job_uuid IS NOT NULL AND legacy_digest IS NOT NULL AND legacy_status IS NOT NULL
   AND (legacy_status, status) IN ((10::smallint, 'draft'), (0::smallint, 'draft'), (1::smallint, 'closed'), (2::smallint, 'closed'))
   AND description IS NULL AND description_ar IS NULL AND compensation_description IS NULL AND compensation_description_ar IS NULL
   AND created_by_principal_id IS NULL AND updated_by_principal_id IS NULL));

ALTER TABLE recruit_job_applications ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_job_applications ADD COLUMN legacy_status text;
ALTER TABLE recruit_job_applications ADD CONSTRAINT recruit_job_applications_legacy_shape CHECK (
 (legacy_job_interest_uuid IS NULL AND legacy_digest IS NULL AND legacy_status IS NULL)
 OR (legacy_job_interest_uuid IS NOT NULL AND legacy_digest IS NOT NULL AND legacy_status IS NOT NULL
   AND (legacy_status, status) IN (('INTERESTED', 'interested'), ('SHORTLISTED', 'shortlisted'), ('REJECTED', 'rejected'))
   AND note IS NULL AND decided_by_principal_id IS NULL));

-- An imported job sits only on an imported request (0462 already keeps a native job off one).
CREATE FUNCTION refuse_imported_job_on_native_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM recruit_requests WHERE id = NEW.request_id AND legacy_request_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'an imported job sits only on an imported request' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_jobs_imported_on_imported BEFORE INSERT ON recruit_jobs
 FOR EACH ROW EXECUTE FUNCTION refuse_imported_job_on_native_request();

-- An application and its job agree on provenance: a native application never joins an imported job, and an imported
-- one only ever sits on an imported job.
CREATE FUNCTION refuse_mixed_job_application() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 imported_job boolean;
BEGIN
 SELECT legacy_job_uuid IS NOT NULL INTO imported_job FROM recruit_jobs WHERE id = NEW.job_id;
 IF imported_job AND NEW.legacy_job_interest_uuid IS NULL THEN
  RAISE EXCEPTION 'imported job takes no new application' USING ERRCODE = '23514';
 END IF;
 IF NOT imported_job AND NEW.legacy_job_interest_uuid IS NOT NULL THEN
  RAISE EXCEPTION 'an imported application sits only on an imported job' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_job_applications_imported_job BEFORE INSERT ON recruit_job_applications
 FOR EACH ROW EXECUTE FUNCTION refuse_mixed_job_application();
CREATE TRIGGER recruit_job_applications_provenance BEFORE UPDATE ON recruit_job_applications
 FOR EACH ROW EXECUTE FUNCTION refuse_recruit_provenance_change('legacy_job_interest_uuid');

-- Imported jobs and applications record what happened in legacy: no writer changes them, by any column. A deleted
-- person behind an imported application is not forgotten here: person_principal_id has no ON DELETE action.
CREATE FUNCTION refuse_imported_job_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'imported % row is read-only', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_jobs_imported_read_only BEFORE UPDATE ON recruit_jobs
 FOR EACH ROW WHEN (OLD.legacy_job_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_job_row_change();
CREATE TRIGGER recruit_job_applications_imported_read_only BEFORE UPDATE ON recruit_job_applications
 FOR EACH ROW WHEN (OLD.legacy_job_interest_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_job_row_change();
