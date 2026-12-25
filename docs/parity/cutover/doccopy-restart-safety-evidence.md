# m4 doccopy: synthetic restart-safety evidence

This is synthetic evidence that M-2 document staging through the operator CLI (`m4 doccopy`) can be run again after it stops part way. It is **not a host or process restart, not a rehearsal on staging and not release verification**. No legacy copy or bucket is read and nothing is staged from real data. With it, every operator write mode has a restart suite: `payhistory` and `candidatework` (`postgres-import-restart-safety.test.ts`), `write` and `staffwork` (`postgres-import-write-restart-safety.test.ts`), `recruit` (`postgres-import-recruit-cli-restart.test.ts`), `promote` (`postgres-import-promote-restart.test.ts`), `docpromote` (`postgres-import-docpromote-restart.test.ts`) and `doccopy` (this suite).

## Finding and the one code change

Every staged row and checkpoint of a copy is written on the CLI's writer session (`postgresDocumentStaging(writer)`, `postgresCopyCheckpoints(writer)`), so a lost writer session stops the copy at its next row or checkpoint write, and nothing after it is recorded. But the copy core folds every failed store call into `m2.copy.staging`, so a lost writer was reported as a staging failure. `tools/legacy-import/src/m4-cli.ts` now reports it as `m4.writerLost` (`target.lost()`), as every other write mode does. `m2.copy.unsettled` keeps its own code and still ends the process without releasing locks. No store, copy core or migration changed. The mutant that drops the mapping is the code on `main` before this change, and the `KILLED` journey kills it.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: a synthetic legacy reader over synthetic candidate rows, in-memory legacy and staging buckets, and `postgresTarget(db.own(url), ...)`. The copy core (`m2-copy`) and its PostgreSQL stores are the real ones. The interruption is a staging write that throws, or the termination of the one session that holds the writer lock inside an awaited legacy object read.
4. **What PLAN says** (`docs/lanes/cutover/PLAN.md`, "Run (`m4 doccopy`)" and operator step 10), and what the suite holds the CLI to:
   - The checkpoint lives in `legacy_document_copy_checkpoints`, saved after each document, and the next run with the same accepted doccheck, build, target, bucket and generation resumes from it.
   - A run that fails exits 1 with a `failed` receipt and a fixed code; a lost writer session is `m4.writerLost` (new). If the loss fell before the document's row committed, an object put before it is adopted by the next run, never written twice. If it fell after the row committed but before the checkpoint save, the next run verifies the row's object without reading legacy and records it `unchanged` (CodeRabbit 4988437509); that case is not driven by a journey here.
   - It takes the one-writer lock (`writerBusy`, exit 2) before the refresh lock and before any object read.
   - Each run uses a fresh `M4_INVOCATION`; a reused invocation name is refused (exit 2).
   - The receipt holds counts per outcome over the checkpoint, never a legacy id or object name.
5. **Database scope:** every database, interrupted or twin, is its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated, and proven fresh. The CLI connects only through `own(url)`, which refuses any other database. The drop is registered the moment the database exists. Both databases in a journey are seeded the same way: the staging marker with a fixed target id and its document identity, four synthetic candidates with nine admitted documents (0: photo, CV and civil ID front; 1 to 3: photo and CV), and one doccheck through the CLI with a fixed invocation name and mirror generation, so the checkpoint key is the same in both.
6. **Twin comparison:**
   - Every enumerated public table (`pg_tables`, schema `public`) is compared row for row as text, and the staging bucket object for object (key and SHA-256).
   - Columns the database fills from its clock or a sequence are left out on every row of every public table.
   - Also left out: the copy run that staged a row (`legacy_candidate_documents.copy_invocation`; the accepted doccheck it names is fixed and compared) and the checkpoint document (`legacy_document_copy_checkpoints.checkpoint`), which is compared on its own: its key and version whole, each entry whole except the run that handled it, and the run asserted separately (the interrupted run's entries name it, the re-run's name the re-run). The checkpoint's revision is compared too: one save per document, as in the twin.
   - The one difference a restart may make is named and asserted: in `KILLED`, the third document's entry is `adopted` where the twin's is `staged`, because the interrupted run had already put its object.
   - The left-out names in the two tables a copy writes are asserted: `legacy_candidate_documents.copy_invocation`, `staged_at`; `legacy_document_copy_checkpoints.checkpoint`, `updated_at`.
7. **Writer lock after a run:** the CLI ends its writer session by destroying it, and pg-pool does not wait for the socket to close, so the suite checks that no session holds the writer lock within two seconds of the run's end.

## Journeys

Every journey runs a twin first: the same doccheck and one uninterrupted `doccopy` on a database of its own, which stages all nine documents. The interrupted database must then match that twin after the plain re-run. Every journey then holds all of the following:
- the re-run uses a fresh invocation, exits 0 with `ok`, resumes from the first unfinished document (`resumed`, or `none` when nothing was checkpointed), handles only the documents still to stage and reads only those from legacy;
- the staged set equals the accepted set, the checkpoint is complete and the orphan scan finds nothing;
- no session in the fixture database holds the writer lock after any run;
- a third `doccopy` resumes at the end, reads no legacy object, writes no staging object and changes no byte of any row, clock columns included;
- no file carries a name, value, object name, bucket key or byte, and no receipt carries a legacy id.

1. **`DOCCOPY_RESTART_PARTIAL`:**
   - Two documents are staged and checkpointed. The staging bucket refuses the third object's write.
   - Run 1 exits 1 with `failed` and code `m2.copy.staging`. Exactly two rows are staged, the checkpoint holds two entries (revision 2), both naming run 1, and the refused object was not written. Only the two copy tables changed.
   - The re-run resumes from 2, stages the other seven and converges.
2. **`DOCCOPY_RESTART_KILLED`:**
   - Two documents are staged and checkpointed. While the third document's legacy object is read, the session holding the writer lock is terminated (and is gone before the read returns).
   - Run 1 exits 1 with `failed` and `m4.writerLost`. Exactly two rows are staged and checkpointed by run 1; the third object reached staging with no row or entry. Only the two copy tables changed.
   - The re-run resumes from 2, reads the third document again, adopts its object (`adopted`, no second write), stages the other six and converges, the adopted entry being the one named difference.
   - The left-out columns of the two copy tables are asserted by name.
3. **`DOCCOPY_RESTART_STALE`:**
   - Another session of the fixture database holds the writer lock, as a stuck writer would.
   - The next `doccopy` is refused `writerBusy` (exit 2): it reads no legacy object, and no row or staging object changes.
   - That session then ends, which releases the advisory lock. Retrying with the refused run's invocation name is refused (exit 2). The earlier receipt is left byte for byte, and nothing is written.
   - A fresh name stages all nine documents (`none`, from 0) and converges.

## Mutation check

`packages/db/test/doccopy-restart-mutations.mjs` rewrites one built module at a time (the CLI, or the copy core `m2-copy` it imports from beside it). It uses the #934 classifier with the expected message pinned. Before scoring it checks that each journey passes alone, unmutated, as exactly one passing test, and that a failing setup is never counted as a kill.

Each child run gets a name of its own (`DOCCOPY_RESTART_RUN`), and the suite names every database it makes `dcrs_<run name>_...`. The child is the suite file itself, not a `--test` runner, and is killed with SIGKILL at its 300 s timeout. After every child, the harness first ends any backend still running a `CREATE DATABASE` under that run name and waits until none is left, then drops whatever is left under that run name, and nothing else.

The signal, timeout and cleanup handling is the promote harness's (`promote-restart-mutations.mjs`, as landed with #1090), with this suite's names and controls:

An interrupted harness (SIGINT or SIGTERM) leaves no built module mutated and no database behind, using the pattern of `comms-webhooks-acceptance-mutations.mjs`:
- Each mutant's restore is armed before its bytes are written, and the write is synchronous.
- The handler sets a `stopping` flag that every step checks before starting anything new. It then puts the module back, waits for the run under way to sweep its databases, and verifies the cleanup: no cleanup step failed, the module holds its original bytes, and no database is left under any of the harness's run names.
- It then exits 130 (SIGINT) or 143 (SIGTERM). If any cleanup step failed, it prints what failed and exits 1.
- Interruption controls run a copy of the harness that signals itself just before a mutant is written, and again just before a suite child starts. Each copy must exit 143 with every built module byte-identical and no database left.
- A cleanup-failure control (a sweep that fails during an interruption) must exit 1 with a line naming the failed sweep, never 143.
- Every copy those controls run is owned whole by the outer harness (`ownedHarness`, after GPT review 6419217111 on #1090), because a copy killed at its timeout cannot clean up after itself:
  - The copy is started detached as the leader of its own process group, and its suite child stays in that group. At the timeout, or when the outer harness is stopping, the whole group gets SIGKILL and must be gone before cleanup.
  - Whether the group is gone is read from `/proc` on Linux: a member counts as live unless its state is `Z`, or `X` (a dead task the kernel is releasing, which reads process group -1). The wait after a kill is judged by its own last reading, so a later uncertain read of an unrelated entry cannot undo a group already found gone. Without the `X` rule, a teardown could read as uncertain and fail the cleanup on CI. A zombie-only group is therefore gone and gets swept, while anything that cannot be read for certain counts as live and fails closed. Signal 0 alone would report a zombie-only group as alive (CodeRabbit 4986285314). After any kill (the deadline, the mid-suite watch or a stop), the owner waits at most 10 s for the copy to exit, then reports a failed shutdown (CodeRabbit 4986285318).
  - The outer harness reads the built modules' original bytes before starting the copy, and puts back only those whose bytes differ afterwards. The harness needs exclusive use of the built workspace (`dist/` and `packages/db/dist`) while it runs: a build or another harness changing those files at the same time would be undone (CodeRabbit 6421101765).
  - The copy reports each exact run name (`RUN <name>`, with `DOCCOPY_MUT_REPORT_RUNS`) before that run can make a database, and the owner drops what those runs' ledgers record as created, never a prefix that another run could share (CodeRabbit 4985310933).
- That ownership runs on every exit after the spawn (GPT review 6419848553): whatever the owner's own watch of the copy does, an error included, is caught first, then the kill, reap, restore and sweep run, and only then does the owner return or throw. Its error names the failed observation and adds any cleanup failure, never replacing it.
- Every `DROP DATABASE` quotes the name as an identifier (`"` doubled), so the prefix filter bounds which databases are swept and a name's characters cannot change the statement (CodeRabbit 4988437512).
- Every database check and sweep uses a bounded client (10 s to connect, 30 s per query). Timeouts in the `DATABASE_URL` query string are removed first, so they cannot override those caps (CodeRabbit 4985796394). Every client is closed within 5 s (`closeBounded`); past that its socket is destroyed and a named teardown error is raised. A close failure after a failed step is added to that step's error, never put in its place (CodeRabbit 4985796411). The owner's mid-suite probe is also raced against a release that fires when the copy is killed or closes, or when the harness stops. So a stalled server cannot hold the owner away from its cleanup or verification (CodeRabbit 4985310948).
- Only the observation-failure control's own expected error, with a clean cleanup, is exempt from the harness's failure record. A real restore, process-group or sweep failure stays visible (CodeRabbit 4985310955). The stop handler checks every built module against its bytes at start, not only its own mutant.
- An observation-failure control makes the owner's watch throw once the copy's suite child is active (first mutant written). The error must name only that observation; the copy's group must be gone, its mutant put back and its scope empty.
- A stalled-probe control makes the owner's probe never answer. The copy runs its first mutant's journey and then holds, the mutant still written, until its owner kills it (`DOCCOPY_MUT_INTERRUPT=hold`). The control's 8 s deadline is armed only once the owner is inside the stalled probe, with a separate 120 s bound for startup, so the kill is always the deadline's however quickly the suite ends (CodeRabbit 4988437518). Its deadline must still kill the group and reach the cleanup.
- In the owner's cleanup, the inventory before the sweep, each known run's sweep and the check after it are attempted independently. A failed inventory is recorded under its own name and the sweeps still run (CodeRabbit 4985796416). The stop handler's leftover check uses the same exact `dcrs_<run>_` boundary as the sweep (CodeRabbit 4985796403, GPT nonblocking on #1090).
- Each control first asserts that its failure point was reached before it checks the outcome. The stalled-probe and observation controls see the copy's suite child start, and the stalled-probe control sees exactly one probe entered. The exact-name control sees both fixtures exist before the sweep. The URL control sees a plain client (bounded connect) with the same URL cut the query (CodeRabbit 6421101765).
- Group-state control: the `/proc` parser treats a zombie-only group as gone and a live member beside zombies as live. Members of other groups, or processes that have already ended, do not count. A task in state `X` has ended. A garbled or unreadable entry is uncertain.
- Bound controls: a client whose `end()` never settles must fail its teardown by name, with its socket destroyed. A `query_timeout=1` in the URL must not cut a 0.2 s query.
- The exact-name control below is tracked through its teardown, and the stop handler checks both of its fixture names. It checks for a stop before each fixture is created (CodeRabbit 4986285324). Its teardown attempts both drops and the close, and reports their failures as a cleanup error after the control's own failure (CodeRabbit 4985796420, 4985796424).
- An ownership control shows that a run's sweep drops only the database its ledger records as created. An unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, an injection-shaped line and another run's database all survive, and each ambiguous entry is reported. With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives.
- Cleanup takes positive ownership, never a prefix (review rule from the document disposition and link churn PRs). The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL` (locally, `TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL"`), or the hosted Platform CI scratch service. Before each CREATE the suite appends `INTENT <name>` to its run's ledger (`DOCCOPY_RESTART_LEDGER`), and right after the commit `CREATED <name>`. A sweep drops exactly the recorded, well-formed names, quoted as identifiers (`helpers/run-database-ledger.mjs`). A name with no record (even under the run's own prefix), a malformed line, a record with no intent and an intent whose database exists with no record that its CREATE committed are left untouched, and the sweep fails naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match.
- A timeout-path control kills such a copy's whole group as soon as its suite child (first mutant written, no signal) has a database of its own. Afterwards the group must be gone, the mutated module must have been put back by the owner, and the databases the killed suite left must have been dropped.
- Checked by hand on the promote harness: SIGINT during the baseline run exited 130, with the modules unchanged and no database left.

| Mutant | Journey | Assertion that kills it |
| --- | --- | --- |
| a lost writer is reported as a staging failure (the code before this change) | KILLED | run 1 ends failed with writerLost |
| no checkpoint is saved | PARTIAL | exactly one checkpoint |
| a re-run ignores its checkpoint | PARTIAL | the re-run resumes from the first unfinished document |
| an object already put counts as staged | KILLED | adopts any object already put |
| doccopy goes on when the writer lock is held elsewhere | STALE | a held writer lock refuses before any copy |
| a used invocation name runs again | STALE | a reused invocation name is refused |
| the receipt names the legacy candidates | STALE | carries no legacy id |

## Output and run

- Test: `packages/db/test/postgres-import-doccopy-restart.test.ts` (tokens `DOCCOPY_RESTART_*`).
  - It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
  - Each journey stands alone: each one, filtered by name, exits 0 with `# pass 1`.
- Author-run results, locally (PostgreSQL 16 with the PG17 collation shim):
  - The whole file passed: 3 of 3.
  - The mutation harness killed 7 of 7, with every control passing.
  - No `import_dry_run_` or `dcrs_` database was left on the server afterwards.
- The M-2 dry run (`postgres-import-m2-dry-run.test.ts`) and the CLI unit tests still pass with the changed CLI.
- Baseline: one `dbTests` and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- Nothing for this mode's synthetic restart safety. An unsettled storage call (`m2.copy.unsettled`) ends the process by design and is not exercised here: it is covered by the copy core's own tests. A real copy still needs the staging rehearsal and its own authorization.

## Process ownership (carried from the recruit CLI restart harness)

The harness's owner and stop handler follow the recruit CLI restart harness (`recruit-cli-restart-mutations.mjs`):

- **Retirement and identity.** A suite child is retired at its `exit`, and its `close` only collects output, bounded to 30 s. A copy carries an owner token in its environment (`DOCCOPY_MUT_OWNER`). Once its leader has exited, its group is signalled only while every live member carries that token.
- **Quiesce before every kill.** Every kill is preceded by a quiesce that really paused the group. A quiesce that could pause nothing is followed by a fresh one before any kill. The quiesce ends as soon as the group is gone (`until`), and a failed quiesce fails the run.
- **Self-check sleepers.** They are owned. A copy announces them (`SLEEPER`), and its owner adopts and ends them.
- **Fixtures.** Ownership fixtures are announced (`FIXTURE`, `FIXTUREAPP`). Every drop waits until no backend carries the fixtures' tag, and a drain that cannot be verified names the tag and every fixture.
- **Run registration.** A copy waits until its owner acknowledges each run (`ACK <run>` on its stdin, bounded) before the run starts, so no CREATE starts before the owner's quiesce and sweep know the run.
- **Bounded waits.** The owner's close watch, its readiness waits and its fixture waits are all bounded. A `beforeExit` guard fails a run that ends with work unsettled.
- **Expected failures.** Controls take their own expected failures off the stop record, and never once a stop is under way.

Each rule has a control. A full local run printed 32 CONTROL lines with every mutant killed.
