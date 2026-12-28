-- A store pointer (store.store_manager_uuid) with no store_manager row is never an offer: the legacy
-- manager app signed in only as a store_manager row, so the pointer alone goes to staff review.
ALTER TABLE legacy_access_review DROP CONSTRAINT legacy_access_review_reason_check,
  ADD CONSTRAINT legacy_access_review_reason_check CHECK (reason IN
    ('access.unverified','access.unnormalisable','access.emailDuplicate','access.staffOnlyPolicy','access.pointerOnly'));
