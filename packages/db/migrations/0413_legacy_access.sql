-- Importing a source never grants access. No decision is seeded. The highest
-- revision per question wins, and a sign-off names the exact member decision.
CREATE TABLE legacy_access_decisions (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  decision text NOT NULL CHECK (decision IN ('D1','D2','D3')),
  value text NOT NULL,
  member_revision bigint REFERENCES legacy_access_decisions(revision),
  desk_url text NOT NULL CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-[1-9][0-9]*$'),
  linear_id text NOT NULL CHECK (linear_id ~ '^([A-Z]+-[1-9][0-9]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (CASE WHEN decision = 'D2' THEN value IN ('staffOnly','offer')
              ELSE value IN ('org-owner/subtree','recruiter/self') END),
  CHECK ((decision = 'D3') = (member_revision IS NOT NULL))
);
CREATE TRIGGER legacy_decisions_append_only BEFORE UPDATE OR DELETE ON legacy_access_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_authorization_audit_mutation();

CREATE TABLE legacy_access_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$')
);

-- Each current record needs a matching pointer, and each pointer needs a
-- matching live row. Both directions are deferred so replacement is atomic.
CREATE TABLE legacy_access_current (
  legacy_table text NOT NULL,
  legacy_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer','review')),
  record_id uuid NOT NULL UNIQUE,
  offer_id uuid GENERATED ALWAYS AS (CASE WHEN kind = 'offer' THEN record_id END) STORED,
  review_id uuid GENERATED ALWAYS AS (CASE WHEN kind = 'review' THEN record_id END) STORED,
  PRIMARY KEY (legacy_table, legacy_id),
  UNIQUE (legacy_table, legacy_id, offer_id),
  UNIQUE (legacy_table, legacy_id, review_id)
);

CREATE TABLE legacy_access_offers (
  id uuid PRIMARY KEY,
  legacy_table text NOT NULL CHECK (legacy_table IN ('company_contact','store_manager','store')),
  legacy_id text NOT NULL CHECK (legacy_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source text GENERATED ALWAYS AS (CASE legacy_table WHEN 'company_contact' THEN 'member'
    WHEN 'store' THEN 'store_pointer' ELSE 'store_manager' END) STORED,
  org_id text NOT NULL,
  store_id uuid,
  CHECK ((legacy_table = 'company_contact') = (store_id IS NULL)),
  invocation uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  -- Keyed over sorted source identities, never over an address.
  group_digest text CHECK (group_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL,
  live_id uuid GENERATED ALWAYS AS (CASE WHEN state <> 'withdrawn' THEN id END) STORED,
  withdrawn_at timestamptz,
  withdrawn_reason text CHECK (withdrawn_reason IN ('changed','group','policy','revoked')),
  replaced_by uuid CHECK (replaced_by <> id),
  grant_ref text,
  role text,
  scope text,
  CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)
     AND (state = 'withdrawn') = (withdrawn_reason IS NOT NULL)
     AND (state = 'withdrawn' OR replaced_by IS NULL)),
  CHECK ((grant_ref IS NULL) = (role IS NULL) AND (role IS NULL) = (scope IS NULL)
    AND (role IS NULL OR CASE WHEN store_id IS NULL THEN
      (role,scope) IN (('org-owner','subtree'),('recruiter','self'))
      ELSE role = 'store-manager' AND scope = 'self' END)),
  UNIQUE (legacy_table, legacy_id, live_id)
);
CREATE TABLE legacy_access_review (
  LIKE legacy_access_offers INCLUDING GENERATED INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES
);

-- A UUIDv4 for an offer, a UUIDv8 with random payload for a review. Even a
-- historical id cannot become an actionable id of the opposite kind.
ALTER TABLE legacy_access_offers
  ADD CHECK (substr(id::text,15,1) = '4'),
  ADD COLUMN email_hmac text NOT NULL CHECK (email_hmac ~ '^[0-9a-f]{64}$'),
  ADD COLUMN claimed_by text, ADD COLUMN claimed_at timestamptz,
  ADD COLUMN declined_by text, ADD COLUMN declined_at timestamptz,
  ADD CHECK (state IN ('open','claimed','declined','withdrawn')),
  ADD CHECK ((state = 'claimed') = (claimed_by IS NOT NULL)
    AND (claimed_by IS NULL) = (claimed_at IS NULL)
    AND (claimed_by IS NULL) = (grant_ref IS NULL)),
  ADD CHECK ((state = 'declined' OR (state = 'withdrawn' AND declined_at IS NOT NULL)) = (declined_by IS NOT NULL)
    AND (declined_by IS NULL) = (declined_at IS NULL)),
  ADD FOREIGN KEY (legacy_table, legacy_id, live_id)
    REFERENCES legacy_access_current(legacy_table, legacy_id, offer_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE legacy_access_review
  ADD CHECK (substr(id::text,15,1) = '8'),
  ADD COLUMN reason text NOT NULL CHECK (reason IN ('access.unverified','access.unnormalisable','access.emailDuplicate','access.staffOnlyPolicy')),
  ADD COLUMN contact_display text NOT NULL,
  ADD COLUMN assigned_to text, ADD COLUMN assigned_by text, ADD COLUMN assigned_at timestamptz,
  ADD COLUMN evidence text, ADD COLUMN assignment_reason text,
  ADD COLUMN dismissed_by text, ADD COLUMN dismissed_at timestamptz,
  ADD COLUMN dismissal_reason text CHECK (dismissal_reason IN ('duplicate','notConfirmed','noLongerNeeded')),
  ADD CHECK (state IN ('open','assigned','dismissed','withdrawn')),
  ADD CHECK ((state = 'assigned') = (assigned_to IS NOT NULL)
    AND (assigned_to IS NULL) = (assigned_by IS NULL) AND (assigned_by IS NULL OR assigned_by <> assigned_to)),
  ADD CHECK ((state = 'assigned') = (grant_ref IS NOT NULL)
    AND (state = 'assigned') = (assigned_at IS NOT NULL)
    AND (state = 'assigned') = (evidence IS NOT NULL)
    AND (state = 'assigned') = (assignment_reason IS NOT NULL)
    AND btrim(evidence) <> '' AND btrim(assignment_reason) <> ''),
  ADD CHECK ((state = 'dismissed' OR (state = 'withdrawn' AND dismissed_at IS NOT NULL)) = (dismissed_by IS NOT NULL)
    AND (dismissed_by IS NULL) = (dismissed_at IS NULL)
    AND (dismissed_by IS NULL) = (dismissal_reason IS NULL)),
  ADD FOREIGN KEY (legacy_table, legacy_id, live_id)
    REFERENCES legacy_access_current(legacy_table, legacy_id, review_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE legacy_access_current
  ADD FOREIGN KEY (legacy_table, legacy_id, offer_id)
    REFERENCES legacy_access_offers(legacy_table, legacy_id, live_id) DEFERRABLE INITIALLY DEFERRED,
  ADD FOREIGN KEY (legacy_table, legacy_id, review_id)
    REFERENCES legacy_access_review(legacy_table, legacy_id, live_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX legacy_offer_lookup ON legacy_access_offers(email_hmac) WHERE state = 'open';
CREATE INDEX legacy_offer_history ON legacy_access_offers(legacy_table, legacy_id, created_at);
CREATE INDEX legacy_review_history ON legacy_access_review(legacy_table, legacy_id, created_at);

-- A staff confirmation also consumes its token on dismissal or a grant
-- already held. The evidence for assigning an offer stays off the offer.
CREATE TABLE legacy_access_actions (
  record_id uuid PRIMARY KEY,
  token_id text NOT NULL UNIQUE CHECK (token_id ~ '^[0-9a-f]{64}$'),
  actor text NOT NULL,
  target text CHECK (target <> actor),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  evidence text CHECK (btrim(evidence) <> ''),
  CHECK ((target IS NULL) = (evidence IS NULL)),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER legacy_actions_append_only BEFORE UPDATE OR DELETE ON legacy_access_actions
  FOR EACH ROW EXECUTE FUNCTION reject_authorization_audit_mutation();

CREATE FUNCTION guard_legacy_access_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'legacy access history is retained'; END IF;
  IF OLD.state IN ('claimed','assigned') OR
     (OLD.state IN ('declined','dismissed') AND NEW.state <> 'withdrawn') OR
     (OLD.state = 'withdrawn' AND (OLD.replaced_by IS NOT NULL OR NEW.replaced_by IS NULL
       OR (to_jsonb(OLD) - ARRAY['replaced_by','source','live_id']) IS DISTINCT FROM
          (to_jsonb(NEW) - ARRAY['replaced_by','source','live_id']))) OR
     (NEW.id,NEW.legacy_table,NEW.legacy_id,NEW.org_id,NEW.store_id,NEW.invocation,NEW.digest,NEW.group_digest,NEW.created_at)
       IS DISTINCT FROM
     (OLD.id,OLD.legacy_table,OLD.legacy_id,OLD.org_id,OLD.store_id,OLD.invocation,OLD.digest,OLD.group_digest,OLD.created_at)
  THEN RAISE EXCEPTION 'invalid legacy access transition'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER legacy_offer_history_guard BEFORE UPDATE OR DELETE ON legacy_access_offers
  FOR EACH ROW EXECUTE FUNCTION guard_legacy_access_history();
CREATE TRIGGER legacy_review_history_guard BEFORE UPDATE OR DELETE ON legacy_access_review
  FOR EACH ROW EXECUTE FUNCTION guard_legacy_access_history();
