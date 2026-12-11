-- Recruit import S1: legacy stories (a recruiter's work record on a suggestion) as read-only history on the exact imported
-- card (GPT design agreement on #393 7608575872: read-only history keyed to the accepted request and the exact imported
-- card; raw values kept opaque; no native stage or request state changed, no meaning inferred for is_old).
--
-- A legacy story names a suggestion (an imported card, 0460/0463) and that card's request. Kept here, and nothing else:
--   - the card and its request, both imported, and the request is the card's own;
--   - legacy's story_status and is_old as raw values, never mapped: legacy Story.php defines status 0 to 7; it types is_old
--     as an integer and defines no constants for it, so only 0 and 1 are admitted, as a conservative rule pending export
--     provenance, with no meaning given; neither moves a card's stage or a request's status;
--   - legacy's time spent and number of employees as integers, and its two times;
--   - the recruiter legacy named, resolved through the M-5 staff rule, as history only: it grants no read or write on the
--     request, the card or the person on it, and it is forgotten when that person is deleted (ON DELETE SET NULL).
-- A story is read-only: no writer updates, deletes or truncates it, except that a deleted recruiter is forgotten. It is
-- never a native pipeline event, note or stage change, and no outbox row, event or notice is written for it.
CREATE TABLE recruit_legacy_stories (
 id uuid PRIMARY KEY,
 card_id uuid NOT NULL REFERENCES recruit_pipeline_cards(id),
 request_id uuid NOT NULL REFERENCES recruit_requests(id),
 legacy_story_uuid text NOT NULL UNIQUE,
 legacy_digest text NOT NULL CHECK (legacy_digest ~ '^[0-9a-f]{64}$'),
 legacy_status smallint NOT NULL CHECK (legacy_status BETWEEN 0 AND 7),
 legacy_is_old smallint CHECK (legacy_is_old IN (0, 1)),
 legacy_time_spent integer CHECK (legacy_time_spent >= 0),
 legacy_number_of_employees integer CHECK (legacy_number_of_employees >= 0),
 legacy_recruiter_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 legacy_created_at timestamptz,
 legacy_updated_at timestamptz,
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX recruit_legacy_stories_card_idx ON recruit_legacy_stories(card_id);
CREATE INDEX recruit_legacy_stories_request_idx ON recruit_legacy_stories(request_id);
CREATE INDEX recruit_legacy_stories_recruiter_idx ON recruit_legacy_stories(legacy_recruiter_principal_id) WHERE legacy_recruiter_principal_id IS NOT NULL;

CREATE FUNCTION check_legacy_story() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM recruit_pipeline_cards c JOIN recruit_requests r ON r.id = c.request_id
   WHERE c.id = NEW.card_id AND c.legacy_suggestion_uuid IS NOT NULL AND r.id = NEW.request_id AND r.legacy_request_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'a legacy story names an imported card and that card''s imported request only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_legacy_stories_shape BEFORE INSERT ON recruit_legacy_stories
 FOR EACH ROW EXECUTE FUNCTION check_legacy_story();

-- Read-only. The one change allowed is the recruiter forgotten by ON DELETE SET NULL, which runs after that person's
-- row is gone: while the person still exists, the history is not cleared, and nothing else on the row moves.
CREATE FUNCTION refuse_legacy_story_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF OLD.legacy_recruiter_principal_id IS NOT NULL AND NEW.legacy_recruiter_principal_id IS NULL
    AND to_jsonb(NEW) - 'legacy_recruiter_principal_id' = to_jsonb(OLD) - 'legacy_recruiter_principal_id'
    AND NOT EXISTS (SELECT 1 FROM principals WHERE id = OLD.legacy_recruiter_principal_id) THEN
   RETURN NEW;
  END IF;
 END IF;
 RAISE EXCEPTION 'a legacy story is read-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER recruit_legacy_stories_read_only BEFORE UPDATE OR DELETE ON recruit_legacy_stories
 FOR EACH ROW EXECUTE FUNCTION refuse_legacy_story_change();
-- Row triggers do not see TRUNCATE (direct or cascaded from cards, requests or principals): a statement guard refuses it.
CREATE TRIGGER recruit_legacy_stories_no_truncate BEFORE TRUNCATE ON recruit_legacy_stories
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_legacy_story_change();
