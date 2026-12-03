-- Recruit import, R2 (cutover lane, lease extension 2026-12-03d in docs/lanes/recruit/LEASE.md): legacy
-- suggestions become pipeline cards that record what happened, keyed by legacy_suggestion_uuid (0460) and
-- read-only (0462). Each card keeps legacy's own status and time beside the stage it is shown in:
--   1 suggested to the company     -> suggested
--   2 rejected by the company      -> withdrawn
--   3 accepted by the company      -> offered   (a company's acceptance, not an offer or a hire)
-- Legacy 0 (pending, never sent) and any other value are not imported. Only imported cards carry these
-- columns, and an imported card always carries the digest and the status. The digest is compared on a re-run:
-- the same digest is unchanged, another is held and never overwritten.
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_status smallint;
ALTER TABLE recruit_pipeline_cards ADD COLUMN legacy_at timestamptz;
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_suggestion_uuid IS NULL));
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_status CHECK (
 (legacy_status IS NULL) = (legacy_suggestion_uuid IS NULL)
 AND (legacy_status IS NULL OR (legacy_status, stage) IN ((1::smallint, 'suggested'), (2::smallint, 'withdrawn'), (3::smallint, 'offered'))));
ALTER TABLE recruit_pipeline_cards ADD CONSTRAINT recruit_pipeline_cards_legacy_at CHECK (legacy_at IS NULL OR legacy_suggestion_uuid IS NOT NULL);
