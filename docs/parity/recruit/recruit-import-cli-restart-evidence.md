# m4 recruit: synthetic restart-safety evidence

This is synthetic evidence that the recruit import through the operator CLI (`m4 recruit`) can be run again after it stops part way. It is **not a host or process restart, not a rehearsal on staging and not release verification**. No legacy copy is read, and the mode stays dormant until the recruit activation gates are met. The chain restart suite (`postgres-import-recruit-chain-restart.test.ts`) stops the chain at the store; this suite stops the CLI run, as `postgres-import-write-restart-safety.test.ts` does for `m4 write` and `staffwork`.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: a synthetic legacy reader that answers only the CLI's own statements, and `postgresTarget(db.own(url), ...)`. The interruption is either a wrapped recruit store method or the termination of the one session that holds the writer lock. The test changes no CLI code, no store and no migration.
4. **What PLAN says** (`docs/lanes/cutover/PLAN.md`), and what the suite holds the CLI to:
   - With no `ok` receipt, the operator runs again with a fresh `M4_INVOCATION`, and the slices are idempotent.
   - A reused invocation name is refused (exit 2).
   - A second writer is refused (`writerBusy`, exit 2).
   - A run whose writer session is lost ends `failed` with `m4.writerLost`; any other write failure ends `failed` with `recruit.write`.
   - A failed run lists every slice as unconfirmed, in write order, and reports no counts.
   PLAN covers every case the suite exercises, so no new behaviour was chosen here.
5. **Database scope:** every database, interrupted or twin, is its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated, and proven fresh. The CLI connects only through `own(url)`, which refuses any other database. The drop is registered the moment the database exists. Both databases in a journey are seeded with the same fixed ids (operator, company 7, area 77, people 41 to 43 with their id maps, the recruiter legacy staff 9 resolves to, the staging marker), and the legacy rows are fixed too. The world has no native recruit row; the dry run (`postgres-import-recruit-cli-dry-run.test.ts`) proves native rows are left alone.
6. **Twin comparison:**
   - Every enumerated public table (`pg_tables`, schema `public`) is compared row for row as text.
   - Each recruit row's own id, which the store draws at random, is written as the legacy uuid it stands for (the table's `legacy_*_uuid` column), wherever it appears. The test asserts that every row of the eleven recruit tables carries its legacy uuid.
   - Columns the database fills from its clock or a sequence are left out on every row of every public table. Their names are asserted for the eleven recruit tables: only `imported_at` of `recruit_legacy_stories` and `recruit_legacy_checklist_ticks`. In other tables, such as `legacy_import_target.created_at`, they are left out without a name check; the run does not write those tables.
   - A clock-default column that the import writes itself from a legacy time stays in the comparison: `created_at` and `updated_at` of requests, full-timers, pipeline cards, invitations, jobs and checklist items, and `created_at` of request applications, interviews and job applications. The test asserts each of these really has a clock default, so the list cannot go stale silently.
   - Every other column is compared.
7. **Writer lock after a run:** the CLI ends its writer session by destroying it, and pg-pool does not wait for the socket to close, so for a moment after `main` returns the server may still list the ending backend as the lock holder. The suite therefore checks that no session holds the writer lock within two seconds of the run's end.

## Journeys

Every journey runs a twin first: the same command once, without interruption, on a database of its own. The interrupted database must then match that twin after the plain re-run. Every journey then holds all of the following:
- the re-run uses a fresh invocation, exits 0, and every slice is planned whole with nothing conflicting, refused, missing, changed, extra, held or edited; the run is complete and clean;
- no session in the fixture database holds the writer lock after any run;
- a third run finds every row unchanged and changes no byte of any row, clock columns included;
- every receipt carries counts and codes only, with no legacy uuid, person, organization, address, name, text or legacy month.

1. **`RECRUIT_RESTART_PARTIAL`:**
   - Requests, full-timers, suggestions and stories commit. The invitations store commits its first invitation as its own call, then throws an error the CLI does not map.
   - Run 1 exits 1 with `failed` and code `recruit.write`. All eleven slices are unconfirmed, in write order, and the run reports no counts.
   - The database holds the slices before invitations and the one invitation. Only those five recruit tables changed.
   - The re-run finds the earlier slices and that invitation unchanged, inserts the other invitation and every later slice, and converges.
2. **`RECRUIT_RESTART_KILLED`:**
   - Everything up to request applications commits. A second session holds the first application's row (`FOR UPDATE`). The interviews write share-locks each interview's application before inserting it, so it waits inside its transaction, and the writer session is terminated there.
   - Run 1 exits 1 with `failed` and `m4.writerLost`, with every slice unconfirmed.
   - No interview exists: the whole interviews transaction died with the session. Only the six recruit tables before it changed.
   - The re-run converges.
   - The left-out clock columns of the eleven recruit tables are asserted by name.
3. **`RECRUIT_RESTART_STALE`:**
   - Another session of the fixture database holds the writer lock, as a stuck writer would.
   - The next run is refused `writerBusy` (exit 2), and no row changes in any table.
   - That session then ends, which releases the advisory lock. Retrying with the refused run's invocation name is refused (exit 2). The earlier receipt is left byte for byte, and nothing is written.
   - A fresh name converges.

## Mutation check

`packages/db/test/recruit-cli-restart-mutations.mjs` rewrites one built module at a time (the CLI, or the recruit import store as the CLI loads it from `packages/db/dist`). It uses the #934 classifier with the expected message pinned. Before scoring it checks that each journey passes alone, unmutated, as exactly one passing test, and that a failing setup is never counted as a kill.

Each child run gets a name of its own (`RECRUIT_RESTART_RUN`), and the suite names every database it makes `rcrs_<run name>_...`. The child is the suite file itself, not a `--test` runner, so killing it leaves no grandchild that could still create a database. After every child, the harness drops exactly the databases that run's ledger records as created, and nothing else.

**Stops and kills.** The harness has the same owner as the promote, doccopy and document delta harnesses (see `docs/parity/cutover/promote-restart-safety-evidence.md` for the full design):
- On SIGINT or SIGTERM it stops starting new steps and puts any mutated module back. It ends each running suite child, waits for the run under way to sweep, and checks that no module is still mutated and no database is left under its run names. It then exits 130 or 143, or 1 when a cleanup step failed. A harness whose event loop drains while its work is still pending exits 1 (`HARNESS UNSETTLED`), never 0. A stop also waits for a fixture CREATE of the ownership control that is still in flight.
- Every deliberate kill goes through `quiesceGroup` first (`helpers/run-database-ledger.mjs`). This covers a suite child at its 300 s timeout or during a stop, and a copy of the harness killed by its owner. The helper pauses the target and waits for the run's tagged admin connection (`rcrs_<run>_admin`) to go idle. It then lets the target run in 25 ms steps until every committed CREATE has its record, and only then is SIGKILL sent. That guarantee holds only when the quiesce succeeds. The quiesce has its own deadline: it lets the target run only when it can stop it again before that deadline, and sends nothing after it. A kill after a quiesce that failed or expired can land between a CREATE's commit and its record. That database is left untouched and named, and the ledger directory is kept for an operator, who drops it by that exact name once no run can still be creating it.
- A suite child is retired at its `exit`, not at `close`: from then on its timer is cleared, a stop no longer reaches it, an in-flight quiesce reads no pid and ends at once, and no final SIGKILL is sent. `close` only collects the output, and one that does not come within 30 s of the exit fails the run, naming that a process holds the child's pipes.
- A quiesce that fails before a suite child's kill fails that run, after its sweep, so a run killed that way never passes. Once a child or a copy has closed and its group is gone, nothing more is sent to its pid: the quiesce ends at once (`until` in the helper) and the kill is skipped. The watch that waits for a closed copy's group to be gone stops once the owner's cleanup is over, whatever the process inventory says. Each copy carries an owner token in its environment (`RECRUIT_MUT_OWNER`), inherited by everything it starts. Once the copy's leader has exited, its group still goes through `quiesceGroup` before any SIGKILL, and both are sent only while every live member carries that token. A group that cannot be read for certain, or that holds any other process, is never signalled, even when the leader exits during a quiesce. Nothing is swept for it, and the cleanup reports it. A copy that never reports its close has an uncertain end: nothing is swept for it, and the owner's watch settles once the cleanup is over.
- The quiesce self-checks' sleepers are registered with the stop handler, which ends them and requires them gone. No sleeper starts once a stop has begun. A copy announces each sleeper (`SLEEPER <pid>`), and its owner adopts them: it ends each one that carries the copy's token and requires it gone.
- The ownership control's fixtures are announced by name (`FIXTURE <name>`) before each CREATE, and its connection's tag is announced too (`FIXTUREAPP <tag>`). An owner that kills such a copy, or stops while one runs, waits, within one absolute 30 s bound that each query shares, until no backend with that tag is left, then drops the announced names and checks that none is left. If the wait times out, the names are left untouched, the stop fails, and the ledgers are kept. If the copy's group is not known to be gone, nothing is dropped, and the failure names the exact fixtures for the operator.
- `RECRUIT_RESTART_RECORD_DELAY_MS` (set only by the record-window controls) holds the suite between a CREATE's commit and its `CREATED` record. This lets a control kill inside that window every time.

Controls, each printed as a CONTROL line:
- interruptions at write and at child exit 143, with modules restored and no database left;
- a copy killed mid-suite, and an observation that throws mid-suite, are cleaned up by their owner;
- a copy killed by its owner, and a suite child killed by its run, each inside the record window, record the CREATE first, and the cleanup is clean;
- quiesceGroup self-checks: it sends nothing after its deadline, and near the deadline it never starts a resume it could not stop again in time;
- a self-check interrupted while it holds its sleeper exits 143 with the sleeper gone;
- a suite child whose quiesce fails before its kill: the run sweeps, then fails, naming the quiesce;
- a suite child that closes while its quiesce is under way: the kill ends at the close, and nothing more is sent to its pid;
- a suite child that exits long before its pipes close (a detached grandchild holds them), by its timer and during an in-flight quiesce: nothing is sent to its pid after the exit, and the close still collects the output;
- a copy killed with a committed fixture and no teardown: its owner drops the fixture by its announced name;
- a copy whose group cannot be read after its leader closes: the owner reports it, sweeps nothing, and its close watch stops;
- a fixture copy whose group cannot be read after its kill: nothing is dropped, and the failure names the exact fixtures;
- a control's expected failure taken off its record while a stop is under way (the stop's database check held): the stop keeps it and exits 1, never reporting a verified cleanup;
- a first quiesce that paused nothing (the group's identity read inconclusive after its leader's exit): the owner quiesces again once the group reads as the copy's, so a SIGSTOP comes before its SIGKILL;
- the ownership control's teardown waits until no backend carries its fixtures' tag before any drop; a backend still running holds every drop, and the failure names the tag and each fixture;
- run registration: a copy waits for its owner to acknowledge each run (`ACK <run>` on its stdin, bounded) before the run starts, so no CREATE starts before the owner's quiesce and sweep know the run; a run never acknowledged never starts, and the copy fails naming it;
- a copy that never reaches its owner's first stop: the readiness deadline kills it through its owner's path, and the failure is raised only after the owner has settled, with the copy's group gone;
- a copy killed while it holds a self-check sleeper: its owner adopts the sleeper and ends it; the owner keeps reading an adopted sleeper that reads foreign or unknown while it exits, up to the bound, and sends it nothing more;
- a copy whose leader exits during its quiesce, with its group unreadable afterwards: nothing is sent to the group after the close, and nothing is swept;
- a copy that never reports its close: its owner still finishes, sweeps nothing, and its watch settles;
- a probe that answers after the deadline, and a probe that never answers, still reach the cleanup;
- the ownership control, interrupted during its first or second fixture CREATE, settles that CREATE, drops every fixture and exits 143;
- group-state and bounded-client checks pass;
- a sweep that fails during an interruption exits 1, not 143.

Cleanup takes positive ownership, never a prefix (review rule from the document disposition and link churn PRs). The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL` (locally, `TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL"`), or the hosted Platform CI scratch service. Before each CREATE the suite appends `INTENT <name>` to its run's ledger (`RECRUIT_RESTART_LEDGER`), and right after the commit `CREATED <name>`. A sweep drops exactly the recorded, well-formed names, quoted as identifiers (`helpers/run-database-ledger.mjs`). A name with no record (even under the run's own prefix), a malformed line, a record with no intent and an intent whose database exists with no record that its CREATE committed are left untouched, and the sweep fails naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match. An ownership control checks exactly that, with a recorded database, an unrecorded one under the run's prefix, an uncommitted intent, a record with no intent and an injection-shaped line. A second case, with an otherwise valid ledger, shows the unrecorded database named in the error and surviving.

| Mutant | Journey | Assertion that kills it |
| --- | --- | --- |
| a lost writer is reported as a plain write failure | KILLED | run 1 ends failed with writerLost |
| a failed run lists no unconfirmed slice | PARTIAL | every slice listed as unconfirmed, in write order |
| recruit goes on when the writer lock is held elsewhere | STALE | a held writer lock refuses before any write |
| a used invocation name runs again | STALE | a reused invocation name is refused |
| a committed invitation is a conflict on the re-run | PARTIAL | the plain re-run with a fresh invocation completes |
| the receipt names the legacy invitations | STALE | carries no legacy uuid, person, text or legacy time |

Checked by hand and left out of the table: an invitation that takes the database clock instead of its legacy time fails the twin itself (the store's reconciliation finds the time changed and the run is incomplete) before the comparison is reached.

## Output and run

- Test: `packages/db/test/postgres-import-recruit-cli-restart.test.ts` (tokens `RECRUIT_RESTART_*`).
  - It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
  - Each journey stands alone: each one, filtered by name, exits 0 with `# pass 1`.
- Author-run results, locally (PostgreSQL 16 with the PG17 collation shim):
  - The whole file passed three times in a row: 3 of 3.
  - The mutation harness killed 6 of 6, with all 32 CONTROL lines.
  - No `import_dry_run_` or `rcrs_` database was left on the server afterwards.
- Baseline: one `dbTests` and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- Nothing for this mode's synthetic restart safety. Activation on real data still needs the recruit activation gates.
