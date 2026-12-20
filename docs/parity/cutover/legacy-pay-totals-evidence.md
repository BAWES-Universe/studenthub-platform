# M-5 finance history: legacy pay totals, checked independently

Synthetic evidence only. No run reads a legacy copy or touches staging.

## What it checks

The importer plans legacy transfers into the legacy-history read model (migration 0664) with `planPayHistory`. This
change adds a second, independent reading of the same legacy rows and a reader over the stored read model, so the two
can be set side by side per legacy company, period and legacy status.

- **Legacy's side.** `readLegacyPayTotals` in `packages/billing/src/legacy-pay-totals.ts` shares no code with the
  importer's planner. It totals raw `transfer` and `transfer_candidate` rows by legacy's own reader rules:
  - a deleted transfer and a deleted line are not history;
  - each line counts once, on the transfer it names, and a line that names a sub-company's child counts on that
    child's parent;
  - a line is settled only when legacy marked it paid and every transfer that governs it is complete: the parent, and
    for a sub-company's line, that company's child as well;
  - amounts are legacy's stored decimals, summed exactly in thousandths.
- **The read model's side.** `PostgresLegacyPayTotalsReads.totals()` in
  `packages/db/src/billing/postgres-legacy-pay-totals.ts` totals the stored transfers and lines in one read-only
  snapshot. Each key maps back to the legacy company through the M-4 organization map. An organization mapped to no
  legacy company, or to several, reads as no company, so it can never match a legacy key by chance.
- **The comparison.** `compareLegacyPayTotals` takes legacy's totals, the stored totals and the importer's held list.
  - A transfer the read model does not hold is a named gap only when there is a reason for it. When the reason is
    visible in legacy's own rows, it is named with the oracle's code: `draft`, `cancelled`, `unknown_status`,
    `currency_not_kwd`, `totals_differ`, `bad_amount` or `bad_row`.
  - Otherwise it is named with the importer's own code, as `held:<code>`, when the importer's held list names it.
  - A missing transfer with neither reason is not a gap. Its key is unexplained, as `PAY_TOTALS_GAPS_NAMED` shows by
    comparing without the held list.
  - Per key, what the read model should hold is legacy's total minus the gaps. Any key where the stored totals differ
    from that is unexplained, and then the comparison is not clean.
  - The comparison is also not clean when a stored row cannot be read, or when a legacy transfer or line has no
    usable id.
  - Clean means the grouped totals agree per key. Two transfers with equal totals could stand in for each other, so
    this check adds to the importer's per-reference reconciliation and does not replace it.

## Fixture

The suite is `packages/db/test/postgres-legacy-pay-totals-acceptance.test.ts`. It runs in a database of its own
(`helpers/isolated-import-database`), dropped afterwards. It plans and imports the rows with the importer's own
`planPayHistory` and `importTransfers`, unchanged.

The fixture has three legacy companies: 7, its sub-company 8, and 9. The importer plans four clean transfers. The rows
also include:

- a draft;
- a cancelled transfer;
- a USD transfer;
- a transfer whose stored totals are not the sum of its lines;
- a line whose candidate never linked;
- a line that names a sub-company's child;
- a deleted transfer;
- a deleted line;
- a line that names no transfer;
- a sub-company whose child is still distributing;
- legacy amounts given as numbers.

## Tests

- `PAY_TOTALS_MATCH`:
  - the importer plans exactly the four clean transfers and holds the other parents with its own codes;
  - the read model's totals, read alone, are the expected literals;
  - legacy's per-transfer totals follow the deleted, sub-company and settled rules;
  - the comparison is clean, and company 7's and company 9's October keys show legacy, gaps, expected and stored
    exactly.
- `PAY_TOTALS_GAPS_NAMED`:
  - the gaps by reason are `cancelled`, `currency_not_kwd`, `draft`, `held:child_held`, `held:lines_held` and
    `totals_differ`, each with its transfers, lines and amounts;
  - without the importer's held list, the two keys only the importer can explain are unexplained, never hidden.
- `PAY_TOTALS_DRIFT`:
  - an impossible date ("2026-00-01") is a bad row, not a crash;
  - a status named like an object property ("constructor") is unknown;
  - a transfer without a usable id keeps the comparison from being clean;
  - a deleted line without a usable id is excluded, not counted unusable;
  - a key whose only stored row is unreadable never matches;
  - a stored total of 10^15 or more still reads;
  - a stored settled sum that alone differs is unexplained;
  - a transfer written past the importer makes its key unexplained;
  - an organization mapped to two legacy companies reads as no company.

## Mutations

The harness is `packages/db/test/legacy-pay-totals-acceptance-mutations.mjs`, in the owned-run shape. For every run,
the harness names the run's database before it spawns. The runner gets its own process group, and that exact database
is dropped in finally.

A mutant counts as killed only when the run exits 1 with exactly the named test failing, by `testCodeFailure` and
`ERR_ASSERTION` carrying the pinned text. 20 of 20 are killed, on local PostgreSQL 17:

- **Oracle** (`packages/billing/dist`):
  - counting a deleted line;
  - reading 10.25 as 10.025;
  - settling a sub-company's line whatever its child's status;
  - settling on a transfer that is not complete;
  - losing a line that names a child;
  - ignoring the importer's held list;
  - failing to name a draft, a cancelled transfer, another currency, or totals that are not the sum of the lines;
  - comparing without the settled sum;
  - crashing on an impossible date;
  - reading a status named like an object property;
  - counting a deleted line without an id as unusable;
  - reporting clean with rows that have no usable id;
  - letting an unreadable stored row match;
  - capping a stored total at 15 digits.
- **Reader** (`packages/db/dist`):
  - settling every stored line;
  - putting the company side in the stored settled sum;
  - reading an organization mapped to two companies as one.

Three controls pass:

- **Broken fixture:** a fixture broken in setup reports `hookFailed`, and is never counted as a kill.
- **Hanging run:** a run that hangs is stopped at a 30 s timeout and reaped, and its database is dropped.
- **Exact drop:** the drop spares a neighbouring database and idle sessions that named the target.

Afterwards, no `pay_totals_acceptance_%` database is left.

## Not in this change

The importer lane wires this comparison into the CLI receipt and owns the plan line. Slice B, candidate hours, is
separate.

## Wired into `m4 payhistory`

The operator CLI (`tools/legacy-import/src/m4-cli.ts`) now runs this comparison on every `payhistory` run, on the writer session and only while the run still holds the writer lock, after its own read-back. The importer's reasons passed in are the plan's held transfers.

- The receipt's `legacyTotals` holds counts only, never a key, id, amount or time. The private report on the staging host holds the whole comparison.
- A key unexplained or unreadable makes the run not `complete` (exit 3). `clean` also needs the comparison clean.
- A failed totals read fails the run `m5pay.totals`, or `m4.writerLost` if the writer was lost.
- Tests: the operator CLI unit tests (`tools/legacy-import/test/m4-cli.test.ts`) cover a matching run, an unexplained difference and a failed read. The isolated dry run through the CLI asserts the totals match on the first run and stay unexplained after a changed legacy row is held as a conflict. The M-7 restart-safety suite still converges.
- A read error that the reader rolls back keeps the connection: on the writer session, only a connection the rollback cannot reach is released as broken, which marks the writer lost. The isolated dry run covers both cases with the real reader and writer session. In the first, another session holds the read table locked and the writer session's lock timeout ends the read: the run fails with the totals code while the writer is still held. In the second, the writer session is terminated while it waits: the run fails `m4.writerLost`. In both, no writer lock is left, and a plain re-run then completes (`packages/db/test/helpers/totals-read-under-lock.ts`).
