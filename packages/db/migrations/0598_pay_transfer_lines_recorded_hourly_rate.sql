-- The wrong hourly list (Finance, legacy admin "Transfers with wrong hourly") compares every line's recorded candidate
-- hourly rate with the person's current contract rate, so at legacy volume it read the rate out of each line's
-- calculation JSON (and checked its pattern) for all 72,000 lines on every request: most of the page's time
-- (docs/parity/volume/wrong-hourly-evidence.md). This stores that rate once per line, computed by the same rule the list
-- used: the hourly rate written in the calculation when the line is hourly and the rate is a well-formed decimal (at
-- most 9 digits, at most 3 decimals), otherwise NULL. It is a generated column, so it is always the calculation's rate:
-- no writer sets it, and every insert or update of a line recomputes it. Depends on 0550. No data change.
-- Adding a stored generated column rewrites pay_transfer_lines under an ACCESS EXCLUSIVE lock (reads and writes of pay
-- lines wait). The migrator runs each migration in its own transaction (packages/db/src/migrate.ts), and there is no
-- concurrent form, so apply it before pay writers start, as at cutover, or in a quiet window. At legacy volume the
-- rewrite takes well under a second.
ALTER TABLE pay_transfer_lines ADD COLUMN recorded_hourly_rate numeric(12,3) GENERATED ALWAYS AS (
  CASE WHEN calculation #>> '{input,rate,payModel}' = 'hourly'
    AND calculation #>> '{input,rate,candidateHourlyRate}' ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'
  THEN (calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,3) END) STORED;
