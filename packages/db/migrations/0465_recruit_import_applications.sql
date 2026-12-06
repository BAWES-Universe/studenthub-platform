-- Recruit import, R7b (cutover lane, lease extension in docs/lanes/recruit/LEASE.md): legacy request applications
-- become application history keyed by legacy_application_uuid (0458), on an imported request only, and read-only (0462
-- already keeps a native application off an imported request and fixes provenance). Each keeps legacy's own status
-- beside the status it is shown with:
--   0 applied              -> applied
--   1 interview scheduled  -> accepted
--   2 accepted             -> accepted
--   3 rejected             -> rejected
-- Any other value is not imported. Only imported applications carry these columns, and an imported application always
-- carries the digest and the status. The digest is compared on a re-run: the same digest is unchanged, another is held
-- and never overwritten. Importing writes no outbox row and makes no pipeline card: history sends nothing.
ALTER TABLE recruit_request_applications ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_request_applications ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_request_applications ADD CONSTRAINT recruit_request_applications_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_application_uuid IS NULL));
ALTER TABLE recruit_request_applications ADD CONSTRAINT recruit_request_applications_legacy_status CHECK (
 (legacy_status IS NULL) = (legacy_application_uuid IS NULL)
 AND (legacy_status IS NULL OR (legacy_status, status) IN ((0::smallint, 'applied'), (1::smallint, 'accepted'), (2::smallint, 'accepted'), (3::smallint, 'rejected'))));

-- An imported application sits only on an imported request: history never joins live work.
CREATE FUNCTION refuse_imported_application_on_native_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_application_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM recruit_requests WHERE id = NEW.request_id AND legacy_request_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'an imported application sits only on an imported request' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_request_applications_imported_on_imported BEFORE INSERT ON recruit_request_applications
 FOR EACH ROW EXECUTE FUNCTION refuse_imported_application_on_native_request();

-- An imported application records what happened in legacy: no writer changes it, by any column.
CREATE FUNCTION refuse_imported_application_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'imported application is read-only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_request_applications_imported_read_only BEFORE UPDATE ON recruit_request_applications
 FOR EACH ROW WHEN (OLD.legacy_application_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_application_change();
