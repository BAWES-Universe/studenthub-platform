-- Comms C-6/A-23 slice 2: webhook delivery (legacy Webhook::callWebhook, called inline by
-- EventManager::track with no retry and no record). Here each call is a row: queued once per
-- webhook and source event (`event_key`), sent by the worker's email delivery job (after its email), retried with
-- backoff and given up ("dead") after the last attempt. The JSON body is kept only while the call
-- is pending and cleared when it finishes, so the log keeps what happened, never what was sent.
-- Each call is bound to the webhook's version when it was queued: if an admin edits or removes the
-- webhook before it is sent, it is given up unsent (webhook_changed, webhook_removed), so an older
-- payload never goes to a newly configured destination.
CREATE TABLE comms_webhook_deliveries (
 id uuid PRIMARY KEY,
 webhook_id uuid NOT NULL REFERENCES comms_webhooks(id),
 webhook_version integer NOT NULL CHECK (webhook_version >= 1),
 event text NOT NULL CHECK (event = btrim(event) AND char_length(event) BETWEEN 1 AND 50),
 event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 200),
 body text CHECK (body IS NULL OR octet_length(body) <= 65536),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
 next_attempt_at timestamptz,
 -- Set each time a worker claims the call; only that claim can record the attempt's outcome.
 claim uuid,
 last_attempt_at timestamptz,
 -- What the last attempt got back: an HTTP status class and code, or why no response came.
 last_result text CHECK (last_result ~ '^(http_[1-5][0-9][0-9]|timeout|refused_address|network|webhook_removed|webhook_changed)$'),
 -- Set for a test call an admin sent from the page.
 queued_by_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 finished_at timestamptz,
 UNIQUE (webhook_id, event_key),
 CHECK ((status = 'pending') = (body IS NOT NULL)),
 CHECK ((status = 'pending') = (next_attempt_at IS NOT NULL)),
 CHECK ((status = 'pending') = (finished_at IS NULL)),
 CHECK (status <> 'delivered' OR last_result ~ '^http_2')
);
CREATE INDEX comms_webhook_deliveries_due_idx ON comms_webhook_deliveries(next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX comms_webhook_deliveries_log_idx ON comms_webhook_deliveries(webhook_id, created_at DESC, id);

CREATE FUNCTION enforce_comms_webhook_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kept comms_webhook_deliveries;
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'webhook deliveries are kept' USING ERRCODE = '23514'; END IF;
 IF NEW.webhook_id <> OLD.webhook_id OR NEW.webhook_version <> OLD.webhook_version OR NEW.event <> OLD.event OR NEW.event_key <> OLD.event_key OR NEW.created_at <> OLD.created_at
    OR (NEW.queued_by_principal_id IS NOT NULL AND NEW.queued_by_principal_id IS DISTINCT FROM OLD.queued_by_principal_id) THEN
  RAISE EXCEPTION 'a delivery cannot change what it is for' USING ERRCODE = '23514';
 END IF;
 -- A finished delivery is the record of what happened: it never changes, except losing who queued it.
 kept := NEW; kept.queued_by_principal_id := OLD.queued_by_principal_id;
 IF OLD.status <> 'pending' AND ROW(kept.*) IS DISTINCT FROM ROW(OLD.*) THEN
  RAISE EXCEPTION 'a finished delivery cannot change' USING ERRCODE = '23514';
 END IF;
 IF NEW.attempts < OLD.attempts OR NEW.attempts > OLD.attempts + 1 THEN
  RAISE EXCEPTION 'a delivery''s attempts only go up, one at a time' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER comms_webhook_deliveries_rules BEFORE UPDATE OR DELETE ON comms_webhook_deliveries FOR EACH ROW EXECUTE FUNCTION enforce_comms_webhook_delivery();
