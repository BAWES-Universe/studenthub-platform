-- Recruit import C1: legacy request_checklist steps as inert history references (GPT design agreement on #393 7469765789).
--
-- Legacy keeps one admin-managed list of steps; a step is done on a request once a note names it. The legacy labels
-- (status_name, status_name_ar) are SensitiveText in the data map, so they are never read: an imported step carries a
-- deterministic bilingual placeholder keyed by its source uuid. An imported step is history, not configuration:
--   - status 'history', never 'active', so the native catalogue, progress, required counts and note forms never see it;
--   - required false and sort order 0 (legacy's own required flag is kept apart, in legacy_required);
--   - read-only: no rename, reorder, removal or activation, by any writer;
--   - only an imported note (a later slice) may name it.
-- Real staff-facing labels need an owner-approved uuid-to-label mapping before any adoption.
ALTER TABLE recruit_checklist_items DROP CONSTRAINT recruit_checklist_items_status_check;
ALTER TABLE recruit_checklist_items ADD CONSTRAINT recruit_checklist_items_status_check CHECK (status IN ('active','deleted','history'));
ALTER TABLE recruit_checklist_items ADD COLUMN legacy_digest text, ADD COLUMN legacy_required boolean;
-- Every term of the history branch is non-NULL on its own: a CHECK passes on UNKNOWN, so a NULL digest must be refused by
-- IS NOT NULL, never left to the regex.
ALTER TABLE recruit_checklist_items ADD CONSTRAINT recruit_checklist_items_legacy_shape CHECK (
 (legacy_uuid IS NULL AND legacy_digest IS NULL AND legacy_required IS NULL AND status <> 'history')
 OR (legacy_uuid IS NOT NULL AND legacy_digest IS NOT NULL AND legacy_digest ~ '^[0-9a-f]{64}$' AND legacy_required IS NOT NULL AND name_ar IS NOT NULL
     AND status = 'history' AND NOT required AND sort_order = 0));

CREATE TRIGGER recruit_checklist_items_provenance BEFORE UPDATE ON recruit_checklist_items
 FOR EACH ROW EXECUTE FUNCTION refuse_recruit_provenance_change('legacy_uuid');

CREATE FUNCTION refuse_imported_checklist_step_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'an imported legacy checklist step is read-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER recruit_checklist_items_imported_read_only BEFORE UPDATE OR DELETE ON recruit_checklist_items
 FOR EACH ROW WHEN (OLD.legacy_uuid IS NOT NULL) EXECUTE FUNCTION refuse_imported_checklist_step_change();

-- A native note never ticks a history step: only an imported note may name one.
CREATE FUNCTION refuse_native_note_on_history_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.checklist_item_id IS NOT NULL AND NEW.legacy_note_uuid IS NULL
   AND EXISTS (SELECT 1 FROM recruit_checklist_items WHERE id = NEW.checklist_item_id AND status = 'history') THEN
  RAISE EXCEPTION 'a native note cannot tick an imported legacy checklist step' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recruit_request_notes_history_step BEFORE INSERT ON recruit_request_notes
 FOR EACH ROW EXECUTE FUNCTION refuse_native_note_on_history_step();
