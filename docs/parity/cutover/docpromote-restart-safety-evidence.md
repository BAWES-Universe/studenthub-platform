# m4 docpromote: synthetic restart-safety evidence

This is synthetic evidence that M-2 document promotion through the operator CLI (`m4 docpromote`) can be run again after it stops part way. It is **not a host or process restart, not a rehearsal on staging and not release verification**. No legacy copy or bucket is read and nothing is promoted on real data. The other restart suites cover `payhistory` and `candidatework` (`postgres-import-restart-safety.test.ts`), `write` and `staffwork` (`postgres-import-write-restart-safety.test.ts`), `recruit` (`postgres-import-recruit-cli-restart.test.ts`) and `promote` (`postgres-import-promote-restart.test.ts`); this suite covers `docpromote`.

## Finding and the one code change

The promotion step (`packages/private-documents/src/legacy-promotion.ts`) commits on the document store's own sessions (`PostgresDocumentPartitions`), not on the CLI's writer session. Unlike `promote`, where a lost writer session kills the promotion in flight, a `docpromote` whose writer session was terminated went on promoting every remaining pair of its batch, with no writer lock held, and then failed with the generic `m2.promote`. Another writer could have claimed the lock in that time. Each person's promotion still rechecks its ledger row under the person's lock, so nothing was promoted twice, but the one-writer rule did not hold.

`tools/legacy-import/src/m4-cli.ts` now checks the writer lock (`target.stillHeld()`) before each pair and again after that pair's staged read (which can take up to 60 s), just before the pair goes to the promotion (the second check after GPT review 6422622080). Once it is lost, no further pair is handed to the promotion, and the run fails `m4.writerLost` whatever error the walk then meets (the same code as every other write mode).

**Remaining window.** The lock is not fenced inside the promotion's own transaction (it runs on the document store's sessions). A lock lost between the last check and that transaction's commit lets that one pair commit. It is one person's own transaction, rechecked under the person's lock against the ledger (`legacy_document_promotions`) and recorded, so it is never promoted twice, and the re-run skips it. Fencing inside the transaction would need the promotion to hold or check the advisory lock on its own session, which it cannot: the lock belongs to the writer session. The mutant that removes the check is the code on `main` before this change, and the `KILLED` journey kills it. No store, migration or other mode changed.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: a synthetic legacy reader and in-memory legacy, staging and live buckets for the doccheck and doccopy that come first, `postgresTarget(db.own(url), ...)`, and the real `LegacyDocumentPromotion` over `PostgresDocumentPartitions(db.own(url))`. The interruption is a wrapped promoter that throws, or the termination of the one session that holds the writer lock (after a promotion, or inside an awaited staged read).
4. **What PLAN says** (`docs/lanes/cutover/PLAN.md`, "Run (`m4 docpromote`)" and operator step 11), and what the suite holds the CLI to:
   - Each person commits on their own, so a re-run takes only the rest. While it exits 3, or after it fails, it is run again with a fresh `M4_INVOCATION` and the same accepted copy.
   - It takes the one-writer lock (`writerBusy`, exit 2, before any promotion), and (new) stops with `m4.writerLost` once that lock is lost, before the next pair and before a pair whose staged read outlived the lock.
   - A reused invocation name is refused (exit 2).
   - The receipt holds counts per outcome only, never a principal or legacy id.
5. **Database scope:** every database, interrupted or twin, is its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated, and proven fresh. The CLI and the promotion's document store connect only through `own(url)`, which refuses any other database. The drop is registered the moment the database exists. Both databases in a journey are seeded the same way: the staging marker with a fixed target id and both document destinations, four synthetic candidates with nine admitted documents (0: photo, CV and civil ID front; 1 to 3: photo and CV), doccheck and doccopy through the CLI with fixed invocation names and a fixed mirror generation, then four fixed principals linked in `legacy_account_links`.
6. **Twin comparison:**
   - Every enumerated public table (`pg_tables`, schema `public`) is compared row for row as text, and the live and staging buckets object for object (key and SHA-256).
   - Document ids and versions are derived from the person and the staged row (`promotionIds`), so no id needs renaming.
   - Columns the database fills from its clock or a sequence are left out on every row of every public table.
   - Also left out, because two databases never agree on them although no default fills them: the run that recorded a promotion (`legacy_document_promotions.invocation`; each run has a fresh name, while the accepted copy it names is fixed and compared), the noted OCR job's random id and clock times (`civil_id_ocr_jobs.id`, `created_at`, `not_before`, `updated_at`), and the document store's first-write stamp (`candidate_document_store_authority.first_write_at`).
   - The left-out names in the seven tables a promotion writes are asserted: `candidate_document_ids` none; `candidate_document_object_reservations.reserved_at`; `candidate_document_partitions` none; `candidate_document_slots.first_held_at`, `updated_at`; `candidate_document_store_authority.first_write_at`, `switched_at`; `civil_id_ocr_jobs.created_at`, `id`, `not_before`, `updated_at`; `legacy_document_promotions.invocation`, `promoted_at`.
   - Every other column is compared, including each document partition's whole state, each slot and each promotion record's outcome, digest, document id and version.
7. **Writer lock after a run:** the CLI ends its writer session by destroying it, and pg-pool does not wait for the socket to close, so the suite checks that no session holds the writer lock within two seconds of the run's end.

## Journeys

Every journey runs a twin first: the same doccheck, doccopy, links and one uninterrupted `docpromote` on a database of its own, which promotes all nine pairs. The interrupted database must then match that twin after the plain re-run. Every journey then holds all of the following:
- the re-run uses a fresh invocation, exits 0 with `ok`, handles and promotes only the pairs still pending and meets no other outcome;
- every pair has exactly one promotion record;
- no session in the fixture database holds the writer lock after any run;
- a third `docpromote` handles nothing and changes no byte of any row (clock columns included) and no live object;
- no file carries a name, value, object name or bucket key, and no receipt carries a legacy id or principal id.

1. **`DOCPROMOTE_RESTART_PARTIAL`:**
   - Person 0's three pairs are promoted. The fourth call to the promotion throws an error the CLI does not map.
   - Run 1 exits 1 with `failed` and code `m2.promote`; its receipt counts four pairs handled and three promoted, and is not complete.
   - Exactly person 0's pairs are promoted. Only the seven promotion tables changed.
   - The re-run promotes the other six and converges.
2. **`DOCPROMOTE_RESTART_KILLED`:**
   - Once the third pair is promoted, the session holding the writer lock is terminated (and is gone before the walk goes on).
   - Run 1 exits 1 with `failed` and `m4.writerLost`. The promotion was called three times, and the receipt counts three handled and three promoted: no pair was handed over after the loss.
   - Exactly those three pairs are promoted. Only the seven promotion tables changed.
   - The re-run promotes the other six and converges.
   - The left-out columns of the seven promotion tables are asserted by name.
3. **`DOCPROMOTE_RESTART_READLOST`:**
   - Three pairs are promoted. The fourth pair passes the writer check; then, while its staged read is awaited, the session holding the writer lock is terminated (and is gone before the read returns the right bytes).
   - Run 1 exits 1 with `failed` and `m4.writerLost`. Four reads, three promotion calls: the receipt counts four handled and three promoted. The pair whose read outlived the writer is never handed to the promotion.
   - Exactly the three earlier pairs are promoted. Only the seven promotion tables changed.
   - The re-run promotes the other six and converges.
4. **`DOCPROMOTE_RESTART_STALE`:**
   - Another session of the fixture database holds the writer lock, as a stuck writer would.
   - The next `docpromote` is refused `writerBusy` (exit 2), and no row and no live object changes.
   - That session then ends, which releases the advisory lock. Retrying with the refused run's invocation name is refused (exit 2). The earlier receipt is left byte for byte, and nothing is written.
   - A fresh name promotes all nine pairs and converges.

## Mutation check

`packages/db/test/docpromote-restart-mutations.mjs` rewrites the built CLI one mutant at a time (it also checks the built promotion module byte for byte). It uses the #934 classifier with the expected message pinned. Before scoring it checks that each journey passes alone, unmutated, as exactly one passing test, and that a failing setup is never counted as a kill.

Each child run gets a name of its own (`DOCPROMOTE_RESTART_RUN`), and the suite names every database it makes `dprs_<run name>_...`. The child is the suite file itself, not a `--test` runner, and is killed with SIGKILL at its 300 s timeout. After every child, the harness first ends any backend still running a `CREATE DATABASE` under that run name and waits until none is left, then drops whatever is left under that run name, and nothing else.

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
  - The copy reports each exact run name (`RUN <name>`, with `DOCPROMOTE_MUT_REPORT_RUNS`) before that run can make a database, and the owner drops what those runs' ledgers record as created, never a prefix that another run could share (CodeRabbit 4985310933).
- That ownership runs on every exit after the spawn (GPT review 6419848553): whatever the owner's own watch of the copy does, an error included, is caught first, then the kill, reap, restore and sweep run, and only then does the owner return or throw. Its error names the failed observation and adds any cleanup failure, never replacing it.
- Every database check and sweep uses a bounded client (10 s to connect, 30 s per query). Timeouts in the `DATABASE_URL` query string are removed first, so they cannot override those caps (CodeRabbit 4985796394). Every client is closed within 5 s (`closeBounded`); past that its socket is destroyed and a named teardown error is raised. A close failure after a failed step is added to that step's error, never put in its place (CodeRabbit 4985796411). The owner's mid-suite probe is also raced against a release that fires when the copy is killed or closes, or when the harness stops. So a stalled server cannot hold the owner away from its cleanup or verification (CodeRabbit 4985310948).
- Only the observation-failure control's own expected error, with a clean cleanup, is exempt from the harness's failure record. A real restore, process-group or sweep failure stays visible (CodeRabbit 4985310955). The stop handler checks every built module against its bytes at start, not only its own mutant.
- An observation-failure control makes the owner's watch throw once the copy's suite child is active (first mutant written). The error must name only that observation; the copy's group must be gone, its mutant put back and its scope empty.
- A stalled-probe control makes the owner's probe never answer while the copy runs the whole suite under its first mutant. Its deadline must still kill the group and reach the cleanup.
- In the owner's cleanup, the inventory before the sweep, each known run's sweep and the check after it are attempted independently. A failed inventory is recorded under its own name and the sweeps still run (CodeRabbit 4985796416). The stop handler's leftover check uses the same exact `dprs_<run>_` boundary as the sweep (CodeRabbit 4985796403, GPT nonblocking on #1090).
- Each control first asserts that its failure point was reached before it checks the outcome. The stalled-probe and observation controls see the copy's suite child start, and the stalled-probe control sees exactly one probe entered. The exact-name control sees both fixtures exist before the sweep. The URL control sees a plain client (bounded connect) with the same URL cut the query (CodeRabbit 6421101765).
- Group-state control: the `/proc` parser treats a zombie-only group as gone and a live member beside zombies as live. Members of other groups, or processes that have already ended, do not count. A task in state `X` has ended. A garbled or unreadable entry is uncertain.
- Bound controls: a client whose `end()` never settles must fail its teardown by name, with its socket destroyed. A `query_timeout=1` in the URL must not cut a 0.2 s query.
- The exact-name control below is tracked through its teardown, and the stop handler checks both of its fixture names. It checks for a stop before each fixture is created (CodeRabbit 4986285324). Its teardown attempts both drops and the close, and reports their failures as a cleanup error after the control's own failure (CodeRabbit 4985796420, 4985796424).
- An ownership control shows that a run's sweep drops only the database its ledger records as created. An unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, an injection-shaped line and another run's database all survive, and each ambiguous entry is reported. With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives.
- Cleanup takes positive ownership, never a prefix (the same rule and helper as the doccopy, promote and recruit restart harnesses, #1214/#1215). The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. Before each CREATE the suite appends `INTENT <name>` to its run's ledger (`DOCPROMOTE_RESTART_LEDGER`), and right after the commit `CREATED <name>`. A sweep drops exactly the recorded, well-formed names, quoted as identifiers (`helpers/run-database-ledger.mjs`). Anything else, including an unrecorded name under the run's own prefix, is left untouched and named; the prefix is listed only to report what it finds.
- A timeout-path control kills such a copy's whole group as soon as its suite child (first mutant written, no signal) has a database of its own. Afterwards the group must be gone, the mutated module must have been put back by the owner, and the databases the killed suite left must have been dropped.
- Kept in step with the doccopy harness as it landed in train 68 (#1215): a suite child is quiesced before any kill (`quiesceGroup`, bounded by `QUIESCE_MS`) until every database its run made is recorded, the admin connection is tagged so the sweep can end it, the ledger directory is kept unless the exit is 0, 130 or 143, a stop waits for an in-flight fixture CREATE (`fixture1`/`fixture2` interruption controls), and a kill-in-window control shows an uncommitted intent is never dropped.
- Signals go only to processes this harness started: every one carries its token (`DOCPROMOTE_MUT_OWNER_TOKENS`), a group is signalled only when all its live members carry it, a quiesce ends when its child exits (`until`), and a run reports its child closed only after a kill in flight has settled. Controls: a child exiting during a delayed probe, and foreign, gone and unknown groups (GPT FAIL 6506068872). 19 controls.
- Control cleanup is exit-aware: a control's child or group is signalled only while it is live and ours, never after it exited (its pid may be reused). The quiesce self-checks and the early-exit and foreign-group controls are tracked, so a stop waits for their sleepers to end, and none starts once the harness is stopping (CodeRabbit review 6506287121 on train 69 #1229).
- A suite child is retired at its exit, not at its output's close: a close that does not come within 30 s of the exit settles the run anyway, named `unclosed`, and fails it after the sweep. Control: a child whose detached grandchild holds its pipes 3 s after it exits settles at a 500 ms bound with nothing signalled (GPT FAIL 6507252013). A second control kills the child from outside during an in-flight quiesce with its pipes held: nothing is signalled after the exit and the output is still collected. 21 controls.
- Checked by hand on the promote harness: SIGINT during the baseline run exited 130, with the modules unchanged and no database left.

| Mutant | Journey | Assertion that kills it |
| --- | --- | --- |
| a lost writer is reported as a plain promotion failure | KILLED | run 1 ends failed with writerLost |
| the walk goes on promoting after the writer is lost (the code before this change) | KILLED | no pair is handed to the promotion after the writer is lost |
| a pair whose staged read outlived the writer still goes to the promotion (no recheck after the read) | READLOST | the pair whose read outlived the writer is never handed to the promotion |
| a failed run counts nothing | PARTIAL | the failed receipt counts the pairs handled before it |
| docpromote goes on when the writer lock is held elsewhere | STALE | a held writer lock refuses before any promotion |
| a used invocation name runs again | STALE | a reused invocation name is refused |
| pending lists pairs already promoted | PARTIAL | the re-run promotes only the pairs still pending |
| the receipt names the last person walked | STALE | carries no person, value, object name or bucket key |

## Output and run

- Test: `packages/db/test/postgres-import-docpromote-restart.test.ts` (tokens `DOCPROMOTE_RESTART_*`).
  - It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
  - Each journey stands alone: each one, filtered by name, exits 0 with `# pass 1`.
- Author-run results, locally (PostgreSQL 16 with the PG17 collation shim):
  - The whole file passed: 4 of 4.
  - The mutation harness killed 8 of 8, with every control passing.
  - No `import_dry_run_` or `dprs_` database was left on the server afterwards.
- The M-2 dry run (`postgres-import-m2-dry-run.test.ts`) still passes with the changed CLI.
- Baseline: one `dbTests` and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- Nothing for this mode's synthetic restart safety. `doccopy` has no restart suite yet. A real promotion still needs the staging rehearsal (PLAN step 11a) and its own authorization.
