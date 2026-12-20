-- Cutover lane (M-7, promotion handoff): the latest `m4 write` on this target, so `promote` consumes
-- only a write that is still the latest. A write stamps its invocation here as 'started' under the
-- one-writer lock before its first step, and its final status ('ok', 'incomplete', 'refused_rows')
-- just before its terminal receipt. A write that fails or is killed stays 'started'. `promote` refuses
-- unless this row names its accepted write with status 'ok', so a later write (one that found rows
-- legacy no longer has, failed or was killed) can never be bypassed by an older accepted receipt,
-- whichever operator or receipt directory ran it. The row holds an invocation id and a status only.
CREATE TABLE legacy_import_last_write (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  invocation uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('started', 'ok', 'incomplete', 'refused_rows')),
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
