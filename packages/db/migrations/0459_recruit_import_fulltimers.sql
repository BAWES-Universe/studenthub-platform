-- Recruit import (cutover lane, lease extension 2026-12-03): the digest a legacy
-- full-timer was imported with. The import store keys a legacy record by
-- legacy_fulltimer_uuid (0457) and compares this digest on a re-run: the same
-- digest is unchanged, another is held and never overwritten. Only imported
-- records carry one, and an imported record always does.
ALTER TABLE recruit_fulltimers ADD COLUMN legacy_digest text CHECK (legacy_digest IS NULL OR legacy_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE recruit_fulltimers ADD CONSTRAINT recruit_fulltimers_legacy_digest CHECK ((legacy_digest IS NULL) = (legacy_fulltimer_uuid IS NULL));
