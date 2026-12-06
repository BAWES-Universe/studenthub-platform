-- Comms C-6/A-23 (legacy `webhook` table, staff WebhookController "Manage Webhook as Admin"):
-- operator admins register an HTTPS endpoint to be called when one of legacy's named events
-- happens. Kept only if the staging copy's `webhook` table has rows (SHU-210, D-CM4).
--
-- Changes from legacy:
-- - The event is one of a fixed list (checked in the service); legacy took any string, so a typo
--   never fired. The column still only checks shape, so the list can grow without a migration.
-- - The endpoint is HTTPS (checked here and, in full, in the service); legacy took any string.
-- - The method is POST or PUT: the call carries a JSON body. Legacy took any string.
-- - One live webhook per event and endpoint, so an event is never sent twice to the same place.
-- - A webhook is removed (removed_at set), never deleted, so who set it up stays on record.
-- - Each change bumps `version`; an edit or removal names the version it was made from, so two
--   admins cannot silently overwrite each other.
-- No signing secret is stored here: delivery (slice 2) derives each webhook's key from a key in
-- the environment and the webhook's id.
CREATE TABLE comms_webhooks (
 id uuid PRIMARY KEY,
 event text NOT NULL CHECK (event = btrim(event) AND char_length(event) BETWEEN 1 AND 50),
 endpoint text NOT NULL CHECK (endpoint ~ '^https://[^/?#@[:space:]]+([/?][^[:space:]]*)?$' AND char_length(endpoint) <= 2048),
 method text NOT NULL CHECK (method IN ('POST', 'PUT')),
 version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
 legacy_webhook_id bigint UNIQUE,
 created_by_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 updated_by_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 removed_by_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 removed_at timestamptz,
 CHECK (removed_by_principal_id IS NULL OR removed_at IS NOT NULL)
);
CREATE UNIQUE INDEX comms_webhooks_live_idx ON comms_webhooks(event, endpoint) WHERE removed_at IS NULL;

CREATE FUNCTION enforce_comms_webhook() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kept comms_webhooks;
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'webhooks are kept; remove it instead' USING ERRCODE = '23514'; END IF;
 IF NEW.created_at <> OLD.created_at OR NEW.legacy_webhook_id IS DISTINCT FROM OLD.legacy_webhook_id THEN
  RAISE EXCEPTION 'a webhook cannot change when it was created or which legacy webhook it is' USING ERRCODE = '23514';
 END IF;
 -- A creator only ever goes away (the principal is removed: ON DELETE SET NULL), never changes to someone else.
 IF NEW.created_by_principal_id IS NOT NULL AND NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id THEN
  RAISE EXCEPTION 'a webhook''s creator cannot change' USING ERRCODE = '23514';
 END IF;
 -- A removed webhook cannot change, except losing a principal when that principal is removed.
 -- Only a principal going away (to NULL) is exempt; naming someone else is a change like any other.
 kept := NEW; kept.created_by_principal_id := OLD.created_by_principal_id;
 IF NEW.updated_by_principal_id IS NULL THEN kept.updated_by_principal_id := OLD.updated_by_principal_id; END IF;
 IF NEW.removed_by_principal_id IS NULL THEN kept.removed_by_principal_id := OLD.removed_by_principal_id; END IF;
 IF OLD.removed_at IS NOT NULL AND ROW(kept.*) IS DISTINCT FROM ROW(OLD.*) THEN
  RAISE EXCEPTION 'a removed webhook cannot change' USING ERRCODE = '23514';
 END IF;
 -- Any other change moves the version on by exactly one.
 IF OLD.removed_at IS NULL AND ROW(kept.*) IS DISTINCT FROM ROW(OLD.*) AND NEW.version <> OLD.version + 1 THEN
  RAISE EXCEPTION 'a webhook change must move its version on by one' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER comms_webhooks_rules BEFORE UPDATE OR DELETE ON comms_webhooks FOR EACH ROW EXECUTE FUNCTION enforce_comms_webhook();
