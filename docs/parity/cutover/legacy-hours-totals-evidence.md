# M-5 candidate hours: legacy totals, checked independently

This evidence is synthetic only. No run reads a legacy copy or touches staging.

## What it checks

The importer plans legacy `candidate_working_hour` rows into the work store using the work lane's mapper and `planCandidateWork`. This change adds a second, independent reading of those rows, plus a reader over the imported sessions. The two are compared per legacy candidate, legacy store, month and status.

- **Legacy's side.** `readLegacyHours` in `packages/work/src/legacy-hours-totals.ts` uses neither the mapper nor the planner. It reads each raw row as legacy's own readers total them, with `SUM(total_time)` in seconds, where a null adds nothing.
  - A row belongs to the Kuwait month of its start. Status 0 is pending, 1 approved and 2 rejected.
  - The candidate resolves only through the account links it is given, and the store only through the M-4 store map it is given.
- **The work store's side.** `PostgresWorkLegacyHoursTotals.totals()` in `packages/db/src/postgres-work-legacy-hours-totals.ts` totals imported sessions only (`source = 'import'`, not deleted), in one read-only snapshot. It reads their stored seconds from start to end.
  - The person reads back through `legacy_account_links`, and the store through `legacy_id_maps` (legacy table `store`).
  - A store mapped from several legacy stores, or a person or store with no mapping, reads as a null id.
- **The comparison.** `compareLegacyHours` names every row the store does not hold as a gap:
  - with the oracle's own code when legacy's row shows it: `no_person`, `no_store`, `open_session`, `bad_row` or `duplicate_ref`;
  - otherwise with the importer's code, as `held:<code>`.

  For rows the store does hold, where legacy's `total_time` differs from the time between start and end, the difference is a named adjustment, `total_time_differs`. Any key still unequal after that is unexplained, and the comparison is not clean. A legacy row whose key cannot be read also keeps the comparison from being clean. Clean means the grouped totals agree per key. Two rows with equal seconds could stand in for each other, so this check adds to the importer's per-reference reconciliation and does not replace it.

## Fixture

The suite is `packages/db/test/postgres-legacy-hours-totals-acceptance.test.ts`. It runs in a database of its own, which is dropped afterwards. It writes through the importer's own `planCandidateWork` and `runCandidateWork` and the work lane's import store, all unchanged.

The fixture has candidates 1 and 2 linked and candidate 3 never linked. Stores 10 and 20 are mapped and store 30 is not. Its rows cover:

- clean approved, pending and rejected sessions;
- a null `total_time`, and a `total_time` 10 minutes short;
- a session that runs past midnight into the next month;
- an unlinked candidate and an unmapped store;
- an open session, two rows sharing one id, and a row that ends before it starts;
- hours at two stores on one day, which the importer holds;
- a row with no candidate at all;
- one hour logged natively in StudentHub after the import.

## Tests

- **`HOURS_MATCH`** checks the importer, the store and legacy separately, then together:
  - the importer writes exactly the seven sessions it can;
  - the stored totals, read alone, are the expected literals, with the native hour left out;
  - legacy's rows follow the month, null and unusable rules;
  - with no unexplained key, the row without a candidate still keeps the comparison from being clean; set aside, as an operator disposition would, the comparison is clean, and two keys show legacy, the adjustment, expected and stored exactly.
- **`HOURS_GAPS_NAMED`** checks the gaps:
  - the gaps by reason are `bad_row`, `duplicate_ref`, `held:two_stores_one_day`, `no_person`, `no_store`, `open_session` and `total_time_differs`, each with its rows and seconds;
  - without the importer's held list, the two keys the importer alone can explain are unexplained;
  - a row without a readable key keeps an otherwise agreeing comparison from being clean.
- **`HOURS_DRIFT`** checks that two kinds of drift are reported:
  - a start in year 0000 is unusable, year 0050 is read as written (never 1950), and a `total_time` outside legacy's 32-bit column is a bad row;
  - a minute missing from the stored seconds alone is unexplained;
  - a store mapped from two legacy stores reads as no store and is never clean.

## Mutations

The harness is `packages/db/test/legacy-hours-totals-acceptance-mutations.mjs`, in the owned-run shape. A mutant counts as killed only when the named test fails by its pinned assertion. On local PostgreSQL 17, 15 of 15 mutants are killed:

- **Oracle:**
  - reading a null `total_time` as the session's time;
  - reading Kuwait times as UTC;
  - ignoring the importer's held list;
  - dropping the `total_time` adjustment;
  - failing to name an open session, an unlinked candidate, an unmapped store, or a shared id;
  - accepting year 0000, reading year 0050 as 1950, and accepting any safe `total_time`;
  - comparing session counts only;
  - reporting clean with a row whose key cannot be read.
- **Reader:**
  - counting hours logged in StudentHub as legacy's;
  - reading a store mapped from two legacy stores as one.

The hookFailed, hang and neighbour controls pass. The harness rewrites build output that the suite also loads, so it needs the workspace to itself: don't run the suite alongside it. Afterwards, no `hour_totals_acceptance_%` database is left.

## Not in this change

The importer lane wires this comparison into the candidatework receipt and owns the plan line.

## Wired into `m4 candidatework`

The operator CLI (`tools/legacy-import/src/m4-cli.ts`) now runs this comparison on every `candidatework` run, on the writer session and only while the run still holds the writer lock, after its own read-back. The importer's reasons passed in are the run's own, each only for a session this run did not accept (the importer also reports codes on rows it writes): the plan's issues, sessions held back because their placement was not accepted (`placement_not_accepted`), and sessions the store refused. A stored conflict stays unexplained. A journey with a paused candidate, whose placement the store refuses, shows the held hours as `held:placement_not_accepted` with nothing unexplained.

- The receipt's `legacyTotals` holds counts only, never a key, id, amount or time. The private report on the staging host holds the whole comparison.
- A key unexplained or unreadable makes the run not `complete` (exit 3). `clean` also needs the comparison clean.
- A failed totals read fails the run `m5.candidate.totals`, or `m4.writerLost` if the writer was lost.
- Tests: the operator CLI unit tests (`tools/legacy-import/test/m4-cli.test.ts`) cover a matching run, an unexplained difference and a failed read. The isolated dry run through the CLI asserts the totals match on the first run and stay unexplained after a changed legacy row is held as a conflict. The M-7 restart-safety suite still converges.
- A read error that the reader rolls back keeps the connection: on the writer session, only a connection the rollback cannot reach is released as broken, which marks the writer lost. The isolated dry run covers both cases with the real reader and writer session. In the first, another session holds the read table locked and the writer session's lock timeout ends the read: the run fails with the totals code while the writer is still held. In the second, the writer session is terminated while it waits: the run fails `m4.writerLost`. In both, no writer lock is left, and a plain re-run then completes (`packages/db/test/helpers/totals-read-under-lock.ts`).
