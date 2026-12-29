-- Access lane, before enablement (CodeRabbit review 6522866620 on train 84): the one M-4 handoff the legacy access
-- pages trust. `legacy_import_last_write` alone is not enough:
-- - an importer that never reconciles legacy access (an older build, rolled back) still stamps a write `ok`, which
--   would leave a stale pending record current and claimable;
-- - `ok` is committed before the write's terminal receipt, so an interrupted write could enable access the operator
--   was never shown as passing.
-- So the access import stamps `reconciled_invocation` in its own transaction (clearing any activation), and only
-- after the `ok` receipt is published does M-4 set `activated_invocation` to that same invocation. Offers, claims and
-- staff assignment proceed only while the latest write is `ok` and was both reconciled and activated. A new write
-- replaces the latest-write row, so an earlier activation never counts for it.
CREATE TABLE legacy_access_handoff (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  reconciled_invocation uuid NOT NULL,
  reconciled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  activated_invocation uuid,
  activated_at timestamptz,
  CHECK ((activated_invocation IS NULL) = (activated_at IS NULL)),
  CHECK (activated_invocation IS NULL OR activated_invocation = reconciled_invocation)
);
