-- Recruit import, R4 (cutover lane, lease extension in docs/lanes/recruit/LEASE.md): legacy invitations become
-- invitation history keyed by legacy_invitation_uuid (0460), on an imported request only, and read-only (0462 already
-- keeps a native invitation off an imported request and fixes provenance). Each keeps legacy's own status beside the
-- status it is shown with:
--   1 invited      -> sent, or seen once legacy recorded it was seen
--   2 rejected     -> declined
--   3 accepted     -> accepted
-- Any other value is not imported. Only imported invitations carry these columns, and an imported invitation always
-- carries the digest and the status. The digest is compared on a re-run: the same digest is unchanged, another is held
-- and never overwritten. Importing writes no outbox row: history sends nothing.
ALTER TABLE recruit_invitations ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_invitations ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_invitations ADD CONSTRAINT recruit_invitations_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_invitation_uuid IS NULL));
ALTER TABLE recruit_invitations ADD CONSTRAINT recruit_invitations_legacy_status CHECK (
 (legacy_status IS NULL) = (legacy_invitation_uuid IS NULL)
 AND (legacy_status IS NULL OR (legacy_status, status) IN ((1::smallint, 'sent'), (1::smallint, 'seen'), (2::smallint, 'declined'), (3::smallint, 'accepted'))));

-- An imported invitation sits only on an imported request: history never joins live work.
CREATE FUNCTION refuse_imported_invitation_on_native_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.legacy_invitation_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM recruit_requests WHERE id = NEW.request_id AND legacy_request_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'an imported invitation sits only on an imported request' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_invitations_imported_on_imported BEFORE INSERT ON recruit_invitations
 FOR EACH ROW EXECUTE FUNCTION refuse_imported_invitation_on_native_request();

-- An imported invitation records what happened in legacy: no writer changes it, by any column.
CREATE FUNCTION refuse_imported_invitation_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'imported invitation is read-only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_invitations_imported_read_only BEFORE UPDATE ON recruit_invitations
 FOR EACH ROW WHEN (OLD.legacy_invitation_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_invitation_change();
