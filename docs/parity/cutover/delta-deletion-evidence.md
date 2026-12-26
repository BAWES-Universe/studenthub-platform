# candidatework and payhistory: deltas and deletions between runs (M-7, synthetic characterization)

This is synthetic evidence of what the operator CLI does **today** when legacy changes between two runs: a row added, changed, hard-deleted, or (pay) soft-deleted. Hours and pay keep changing until the final sync, so these are the two modes it covers. It is a characterization of the current CLI, **not a change to it, not a rehearsal on staging and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` (`candidatework` or `payhistory`) with injected deps. A synthetic legacy reader answers only the CLI's own statements, and the target is `postgresTarget(db.own(url), ...)` with the real writer session limits. The test changes no CLI code, no store and no migration.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `dlta_<run>_`, where `<run>` is `DELTA_RUN` or `local`). It is created on the `DATABASE_URL` server, migrated and proven fresh before any write. The CLI connects only through `own(url)`. The drop is registered the moment the database exists. Writes land in that database only; this is no claim about the rest of the server. The run's temporary directory is named `dlta-<run>-`, so the harness can remove what a killed run leaves.
5. **Shape of every journey:**
   - The baseline run is complete (exit 0, `ok`, legacy totals clean).
   - Legacy then changes, and the second run is checked.
   - Every public table (`pg_tables`, schema `public`) is compared row for row as text (`row::text`) between the baseline and the second run.
   - A third run on the same legacy rows exits the same way, inserts nothing, reports the same counts otherwise, and changes no row in any table.
   - No receipt carries a legacy ref, person, organization, store, amount, place or legacy date.

## Fixtures

- **candidatework:** linked legacy candidate 1001 at mapped store 501, with three approved one-hour days in November 2026 (hours H1 to H3), feedback on H1 and H3, and legacy day totals for each day.
- **payhistory:** complete transfers 100 (October), 200 (November, two lines) and 300 (September), all for mapped company 7, with linked person 1 and mapped store 10.

## What the second run does today

| Journey | Legacy change | Second run |
| --- | --- | --- |
| `DELTA_CW_NEW` | new hour H4 (with its day total) | exit 0 `ok`, complete and clean. Sessions 4 legacy, 1 inserted, 3 unchanged. Only `work_sessions` changes, by one added row (H4); none is removed or changed. Days 4 compared, legacy totals 1 key matching. |
| `DELTA_CW_CHANGED` | H2's end time and total time | exit 3 `incomplete`. Sessions 2 unchanged, 1 conflict, 1 held. The report names `cwh:H2` as the conflict and the held row. Day drift `missing_here` 1. Legacy totals: the November key is unexplained. No row in any table changes. |
| `DELTA_CW_DELETED_HOUR` | H2 hard-deleted (its day row stays) | exit 3 `incomplete`. Sessions 2 legacy, 2 unchanged, **extra 1** (3 still imported). The report names `cwh:H2` as extra. Day drift `missing_here` 1. Legacy totals: the November key is unexplained (legacy 2 sessions, stored 3). No row in any table changes or is deleted. |
| `DELTA_CW_DELETED_FEEDBACK` | H3's feedback deleted | exit 3 `incomplete`. Decisions 1 legacy, 1 unchanged, **extra 1**. The report names `cwlf:F3` as extra. Days and legacy totals stay clean (feedback carries no hours), so only the extra decision keeps the run incomplete. No row changes; the session keeps its decision. |
| `DELTA_PAY_NEW` | new transfer 400 (August) with one line | exit 0 `ok`, complete and clean. Write 1 inserted, 3 unchanged. Only the read model's transfers and lines change, by one added row each; none is removed or changed. Legacy totals 4 keys matching. |
| `DELTA_PAY_CHANGED_LINE` | line 2001's bonus, and transfer 200's total | exit 3 `incomplete`. Write 2 unchanged, 1 conflict (`lht:200`). Reconciliation: transfer changed `lht:200`, line changed and `amountDiffers` `lhl:2001`. Legacy totals: the November key is unexplained. No row changes. |
| `DELTA_PAY_DELETED_TRANSFER` | transfer 300 and its line hard-deleted | exit 3 `incomplete`. Write 2 unchanged. Reconciliation: **extra** transfer `lht:300` and line `lhl:3000`. Legacy totals: the September key is unexplained (legacy 0, stored 1). No row changes or is deleted. |
| `DELTA_PAY_SOFT_DELETED_LINE` | line 2001 `deleted = 1`, transfer 200's totals lowered to match | exit 3 `incomplete`. Plan excludes 1 line (`lhl:2001`, `deleted`). Write 2 unchanged, 1 conflict (`lht:200`). Reconciliation: transfer changed `lht:200`, line **extra** `lhl:2001`. Legacy totals: the November key is unexplained, 1 line excluded. No row changes. |
| `DELTA_PAY_SOFT_DELETED_LINE_STALE_TOTAL` | line 2001 `deleted = 1`, transfer 200 keeps its old totals | exit 3 `incomplete`. Plan holds transfer 200 as `totals_differ` and excludes `lhl:2001`. Write 2 unchanged. Reconciliation: extra transfer `lht:200`, extra lines `lhl:2000` and `lhl:2001`; source not complete. Legacy totals: gap `totals_differ` 1, and the November key is still unexplained. No row changes. |

In every case a stored row is never deleted or changed by a later run. A row legacy no longer has (hard-deleted, or soft-deleted pay line) is reported as `extra` in the receipt count and named in the private report. A changed row is a conflict and is held. The run exits 3 whenever anything is unexplained. No case found a deleted row reported nowhere, or one a re-run could touch, so there is **no product finding** for the importer.

Two things to note for the final sync, as observed, not decided here:
- A deleted feedback leaves the hours totals clean, so only the extra decision count shows it.
- A soft-deleted pay line where legacy did not lower its transfer's totals holds that whole transfer as `totals_differ` and reports both of its stored lines as extra.

## Mutation script

`packages/db/test/import-delta-deletion-mutations.mjs` is a renamed copy of the signal-safe legacy-parity harness (the A-06/A3 copies). It keeps that harness's run tokens, sweeps, interruption and ownership controls, and the #934 classifier with pinned messages. Three later tightenings (from the brand delta harness review on #1186):
- A run token's sweep removes only `dlta-<token>-…` directories; only a scope's sweep matches by prefix.
- After the drops, the sweep reads `pg_database` again and fails, naming what is left (now: what the ledger records).
- A copy's own process group is signalled only until its leader's `exit` is seen. After that the record is dropped, in the stop handler too, and the copy's scope is ended by lineage.

### Harness ownership

Since the harness ownership sweep, cleanup takes positive ownership, never a prefix (`helpers/run-database-ledger.mjs`):
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`DELTA_LEDGER`, a file in a directory the outermost harness makes and hands to every copy as `DELTA_MUT_LEDGER_DIR`). Right after the commit, it appends `CREATED <name>`. The in-flight control's child records its intent the same way, and the control template (`dlta_inflight_template_<token>`) is recorded by the harness around its own CREATE.
- A run's sweep ends the backends that carry exactly the run's application name, then drops exactly the recorded, well-formed names of that run, quoted as identifiers, and checks that none of them is left. It passes the run's exact prefix (`<p>_<token>_`) to the helper, which lists it only to name every database under it that the ledger does not account for; nothing is dropped on a prefix match. A scope's sweep does this for each run under the scope that has a ledger. The owner's mid-suite kill waits for the same evidence: a database a ledger of the copy's runs records as created.
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. A new control shows this: under one run token, the recorded database is dropped, and an unrecorded `dlta_<token>_…` database, an uncommitted intent, a record with no intent, a malformed line and a neighbouring run's database all survive and are reported. Then, with an otherwise valid ledger, the recorded database is dropped and an unrecorded one under the run's exact prefix is still named and left in place.
- Temporary directories are still removed by the run's own name, as before.

A local run (with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL) printed 25 CONTROL lines (32 since the quiesce and the exit retirement below, 33 since the watch-failure control, 34 since the failed-spawn control) and killed 8 of 8 mutants. In the in-flight control, the run's backends are ended by their exact application name, and confirmed gone within 5 s, while the template hold is still open; only then is the hold closed and the ledger swept, on the normal path and in the cleanup path alike, and the control fails by name if the backends do not end in time (CodeRabbit 5049759927: the helper's exact-statement pass does not match a `CREATE ... TEMPLATE`). A 25th control stops a copy with SIGTERM while that CREATE is held (`INTERRUPT=inflight`): the copy exits 143 with its cleanup verified, and no database is left under its scope. The suite's admin connection carries the run's admin tag (`<prefix>admin`), which the helper ends first; the ownership control shows a busy tagged backend is ended by the sweep. Ledgers are kept, and their directory named, when the harness exits after a failed cleanup. Each journey first passes alone unmutated. The control replaces the suite's `before()` check and must fail as a hook failure, never as a kill. The mutants, each in the build only:

Every deliberate kill in this harness goes through `quiesceGroup` from `helpers/run-database-ledger.mjs`, as in the doc delta, doccopy and promote harnesses. That covers a suite child's timeout or stop, an owner's kill of a copy, and whatever still runs under the copy's scope, found by lineage. The kill first stops what it kills and waits until no `<prefix>admin` statement is running. While a database exists for an intent with no `CREATED` record, it lets the run go on for 25 ms so it can write the record. Without this, a kill between a CREATE's commit and its record leaves a database the sweep must refuse; the M-6 chain restart harness, a copy of this lineage, hit exactly that in CI (#1227). Five controls cover it (25 to 30 CONTROL lines):
- two record-window controls (`DELTA_RECORD_DELAY_MS` holds the suite between commit and record), one for the harness's own suite child and one for an owned copy;
- a late-probe control: a 300 ms deadline and a 1.5 s probe, which must settle at the deadline, send nothing once the kill starts, and still clean up;
- the helper's two deadline self-checks;
- exit before close: a suite child whose detached grandchild keeps its pipes open, ended before its timer fires, or by an outside SIGKILL while a quiesce's delayed probe is pending, must receive nothing after its exit;
- owner token: on a fake process table, a relayed group, and a copy's saved group after its leader's exit, are signalled only when every member carries the token; a foreign member, an unreadable one, or no known scope sends nothing.

A suite child is retired at its `exit`, not its `close`. Node reaps it at `exit`, and `close` can come much later while a process that inherited its stdio holds the pipes open. From `exit` on, its timer is cleared, a stop no longer reaches it, an in-flight quiesce finds no pid to signal, and no final SIGKILL is sent. A close that never comes is named and fails the run. A relayed nested copy's group is signalled only while its leader is the reported process and every live member carries that copy's token (its scope in the harness's `*_MUT_LINEAGE`). After a copy has exited, its own saved group is signalled only on that same check.

| Mutant | Module | Killed by |
| --- | --- | --- |
| a changed hour counts as unchanged | work import store | `DELTA_CW_CHANGED` |
| a conflict is not held | M-5 hours planner | `DELTA_CW_CHANGED` |
| a stored row legacy no longer has is not extra | work import store | `DELTA_CW_DELETED_HOUR` |
| candidatework exits 0 when incomplete | CLI | `DELTA_CW_DELETED_FEEDBACK` |
| a changed transfer counts as unchanged | legacy pay history store | `DELTA_PAY_CHANGED_LINE` |
| a transfer legacy no longer has is not extra | M-5 pay planner | `DELTA_PAY_DELETED_TRANSFER` |
| payhistory exits 0 when incomplete | CLI | `DELTA_PAY_DELETED_TRANSFER` |
| a soft-deleted line stays in history | M-5 pay planner | `DELTA_PAY_SOFT_DELETED_LINE` |

Not mutated:
- "a changed transfer overwrites the stored one": the read model's tables refuse every update and delete (migration 0664 triggers), so an overwriting store fails the run instead.
- "a changed hour overwrites the stored session": tried. The `work_sessions_enforce` trigger (migration 0501) refuses a change to an ended session's times, the store's guarded write turns that into a refused `invalid` row, and the journey fails on its refused-count check, not on the row-for-row check. The refusal is a layer below the store, so the mutant is left out rather than counted.
- The two new-row journeys: a mutant that stops inserts also breaks the baseline run, so it would never fail the targeted assertion.

A failed record-window watch fails its run. The watch is awaited before the run settles, and its failure is part of the run's result, raised by the run's own cleanup (before, it went only to the stop's failure list, so a normally completing run with a failed watch passed). A watch-failure control (`*_MUT_FAIL_WATCH`) makes the watch fail at once on a normally completing run, and checks that the run fails naming it, which brings the harness to 33 CONTROL lines. A suite child that cannot be spawned at all is terminal at once (its error with no pid, or its close with no exit), so the watch stops and closes its client and `suiteChild` settles with the original spawn error. A failed-spawn control shows that within a 10 s bound (34 CONTROL lines). It calls `suiteChild` directly, so it covers the child and its watch settling, not the run's sweep; a child that never started creates nothing to sweep. The watch-failure control also checks that the child itself completed normally (exit 0, no signal, no error).
