-- Legacy access offers expire: an open offer unclaimed 30 days after it was written is withdrawn by the
-- next M-4 write (withdrawn_reason 'expired') and replaced by a staff review item ('access.offerExpired').
-- A pending invitation that never lapses lets a reassigned mailbox claim years later (Opus review, 5.1).
ALTER TABLE legacy_access_offers
  ADD COLUMN expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  DROP CONSTRAINT legacy_access_offers_withdrawn_reason_check,
  ADD CONSTRAINT legacy_access_offers_withdrawn_reason_check
    CHECK (withdrawn_reason IN ('changed','group','policy','revoked','expired'));
-- Offers written before this migration count from when they were written, not from the migration: the column
-- default above gave every existing row the migration time. Only open offers can lapse (claimed, declined and
-- withdrawn rows are frozen by the history guard and never expire).
UPDATE legacy_access_offers SET expires_at = created_at + interval '30 days' WHERE state = 'open';
ALTER TABLE legacy_access_review DROP CONSTRAINT legacy_access_review_reason_check,
  ADD CONSTRAINT legacy_access_review_reason_check CHECK (reason IN
    ('access.unverified','access.unnormalisable','access.emailDuplicate','access.staffOnlyPolicy','access.pointerOnly','access.offerExpired'));
-- The expiry is a recorded fact about the source row it was offered from, not a property of whichever item is
-- current: a later change of queue reason (policy, duplicate group) must not let the same source become an offer
-- again. One row per expired offer, written in the M-4 write that saw it expire, append-only. Only a different
-- source (digest, company or store) is new evidence.
CREATE TABLE legacy_access_expiries (
  offer_id uuid PRIMARY KEY REFERENCES legacy_access_offers(id),
  legacy_table text NOT NULL,
  legacy_id text NOT NULL,
  org_id text NOT NULL,
  store_id uuid,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  invocation text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX legacy_access_expiries_source ON legacy_access_expiries(legacy_table, legacy_id);
CREATE TRIGGER legacy_access_expiries_append_only BEFORE UPDATE OR DELETE ON legacy_access_expiries
  FOR EACH ROW EXECUTE FUNCTION reject_authorization_audit_mutation();

-- Mixed versions (rollout and rollback). The rules hold in the database, not only in the code that reads it, so an
-- older gateway or importer cannot undo them:
--   * a lapsed open offer can be neither claimed nor declined (an older gateway does not read expires_at);
--   * an open offer retired at or after its deadline must have its lapse recorded by commit (an older importer does
--     not write the ledger);
--   * no offer may be written for a source whose lapse is recorded (an older importer never reads the ledger).
CREATE FUNCTION guard_legacy_offer_lapse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM legacy_access_expiries e WHERE e.legacy_table = NEW.legacy_table AND e.legacy_id = NEW.legacy_id
        AND e.digest = NEW.digest AND e.org_id = NEW.org_id AND e.store_id IS NOT DISTINCT FROM NEW.store_id) THEN
      RAISE EXCEPTION 'legacy access offer source lapsed';
    END IF;
  ELSIF OLD.state = 'open' AND NEW.state IN ('claimed','declined') AND OLD.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'legacy access offer lapsed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER legacy_offer_lapse_guard BEFORE INSERT OR UPDATE ON legacy_access_offers
  FOR EACH ROW EXECUTE FUNCTION guard_legacy_offer_lapse();
CREATE FUNCTION check_legacy_offer_lapse_recorded() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM legacy_access_expiries e WHERE e.offer_id = NEW.id) THEN
    RAISE EXCEPTION 'legacy access offer retired lapsed without its lapse recorded';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER legacy_offer_lapse_recorded AFTER UPDATE ON legacy_access_offers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.state = 'open' AND NEW.state = 'withdrawn' AND NEW.withdrawn_at >= OLD.expires_at)
  EXECUTE FUNCTION check_legacy_offer_lapse_recorded();
