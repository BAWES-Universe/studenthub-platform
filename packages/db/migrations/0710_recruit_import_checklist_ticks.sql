-- Recruit import C2: which legacy checklist steps were ticked on which imported request (GPT design agreement on #393
-- 7469765789: immutable historical ticks kept apart from native notes, in a separate history record; unknown references
-- stay unresolved).
--
-- Legacy marks a step done on a request with a note that names it (note.request_checklist_uuid). Only the two references
-- are kept here. The note's text, type, times and authors are SensitiveText or identity in the data map, so none of them
-- is read or stored: a tick says only "this legacy step was ticked on this legacy request, by this legacy note".
--   - the request must be an imported request and the step an imported history step (0468);
--   - a tick is read-only: no update or delete by any writer;
--   - it is never a native note, so native progress, required counts and forms never count it.
-- Two legacy notes ticking the same step on the same request stay two ticks: nothing is merged.
CREATE TABLE recruit_legacy_checklist_ticks (
 id uuid PRIMARY KEY,
 request_id uuid NOT NULL REFERENCES recruit_requests(id),
 checklist_item_id uuid NOT NULL REFERENCES recruit_checklist_items(id),
 legacy_note_uuid text NOT NULL UNIQUE,
 legacy_digest text NOT NULL CHECK (legacy_digest ~ '^[0-9a-f]{64}$'),
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX recruit_legacy_checklist_ticks_request_idx ON recruit_legacy_checklist_ticks(request_id, checklist_item_id);

CREATE FUNCTION check_legacy_checklist_tick() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM recruit_requests WHERE id = NEW.request_id AND legacy_request_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'a legacy checklist tick names an imported request only' USING ERRCODE = '23514';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM recruit_checklist_items WHERE id = NEW.checklist_item_id AND status = 'history' AND legacy_uuid IS NOT NULL) THEN
  RAISE EXCEPTION 'a legacy checklist tick names an imported history step only' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_legacy_checklist_ticks_shape BEFORE INSERT ON recruit_legacy_checklist_ticks
 FOR EACH ROW EXECUTE FUNCTION check_legacy_checklist_tick();

CREATE FUNCTION refuse_legacy_checklist_tick_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'a legacy checklist tick is read-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER recruit_legacy_checklist_ticks_read_only BEFORE UPDATE OR DELETE ON recruit_legacy_checklist_ticks
 FOR EACH ROW EXECUTE FUNCTION refuse_legacy_checklist_tick_change();
-- Row triggers do not see TRUNCATE (direct or cascaded from requests, steps or their owners): a statement guard refuses it.
CREATE TRIGGER recruit_legacy_checklist_ticks_no_truncate BEFORE TRUNCATE ON recruit_legacy_checklist_ticks
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_legacy_checklist_tick_change();
