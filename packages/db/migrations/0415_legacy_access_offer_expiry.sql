-- Legacy access offers expire: an open offer unclaimed 30 days after it was written is withdrawn by the
-- next M-4 write (withdrawn_reason 'expired') and replaced by a staff review item ('access.offerExpired').
-- A pending invitation that never lapses lets a reassigned mailbox claim years later (Opus review, 5.1).
ALTER TABLE legacy_access_offers
  ADD COLUMN expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  DROP CONSTRAINT legacy_access_offers_withdrawn_reason_check,
  ADD CONSTRAINT legacy_access_offers_withdrawn_reason_check
    CHECK (withdrawn_reason IN ('changed','group','policy','revoked','expired'));
ALTER TABLE legacy_access_review DROP CONSTRAINT legacy_access_review_reason_check,
  ADD CONSTRAINT legacy_access_review_reason_check CHECK (reason IN
    ('access.unverified','access.unnormalisable','access.emailDuplicate','access.staffOnlyPolicy','access.pointerOnly','access.offerExpired'));
