# m4 promote: synthetic restart-safety evidence

This is synthetic evidence that M-1 contact promotion through the operator CLI (`m4 promote`) can be run again after it stops part way. It is **not a host or process restart, not a rehearsal on staging and not release verification**. No legacy copy is read and nothing is promoted on real data. The other restart suites cover `payhistory` and `candidatework` (`postgres-import-restart-safety.test.ts`), `write` and `staffwork` (`postgres-import-write-restart-safety.test.ts`) and `recruit` (`postgres-import-recruit-cli-restart.test.ts`); this suite covers `promote`, the one operator write they left out.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: a synthetic legacy reader for the plan, keycheck and write that come first, and `postgresTarget(db.own(url), ...)`. The interruption is either a wrapped `promoter()` on the target or the termination of the one session that holds the writer lock. The test changes no CLI code, no store and no migration.
4. **What PLAN says** (`docs/lanes/cutover/PLAN.md`, "Promote run" and operator step 7), and what the suite holds the CLI to:
   - Each principal commits on its own, so a re-run promotes only the rest.
   - A run that fails part way exits 1 with a `failed` receipt that carries the counts so far and a fixed code; a lost writer session is `m4.writerLost` (as for every write mode).
   - It takes the one-writer lock (`writerBusy`, exit 2, before any promotion).
   - A `failed` receipt is retried with a fresh `M4_INVOCATION`; a reused invocation name is refused (exit 2).
   - The receipt holds counts per outcome only, never a principal or legacy id.
   PLAN covers every case the suite exercises, so no new behaviour was chosen here.
5. **Database scope:** every database, interrupted or twin, is its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated, and proven fresh. The CLI connects only through `own(url)`, which refuses any other database. The drop is registered the moment the database exists. Both databases in a journey are seeded the same way: the operator org, the staging marker with a fixed target id, four synthetic candidates (each with a phone, handle, civil ID and verified address) and their lookups, then plan, keycheck and write through the CLI, then four fixed principals linked in `legacy_account_links`. The keys are fixed too.
6. **Twin comparison:**
   - Every enumerated public table (`pg_tables`, schema `public`) is compared row for row as text.
   - Each platform id the import draws at random (every UUID `platform_id` in `legacy_id_maps`) is written as the legacy row it stands for, wherever it appears.
   - Columns the database fills from its clock or a sequence are left out on every row of every public table.
   - Also left out, because two databases never agree on them although no default fills them: the values sealed with a fresh nonce (`legacy_candidate_contacts.civil_number_ciphertext`, `person_civil_ids.number_ciphertext`, `legacy_import_target.civil_key_check`), the keycheck's clock stamp (`legacy_import_target.civil_key_check_set_at`), the latest write's invocation (`legacy_import_last_write.invocation`, 0665: each database runs its own accepted write; its status stays in), and the profile write times the promotion stamps from the clock (`person_profiles.phone_written_at`, `person_profiles.profile_handle_written_at`).
   - The left-out names in the four tables a promotion writes are asserted: `legacy_contact_promotions.promoted_at`; `person_civil_ids.number_ciphertext`, `updated_at`, `written_at`; `person_profiles.phone_written_at`, `profile_handle_written_at`; `principal_email_verifications.recorded_at`.
   - Every other column is compared, including each promotion record's per-value outcomes and the promoted phone, handle, civil country and address.
7. **Writer lock after a run:** the CLI ends its writer session by destroying it, and pg-pool does not wait for the socket to close, so the suite checks that no session holds the writer lock within two seconds of the run's end.

## Journeys

Every journey runs a twin first: the same plan, keycheck, write, links and one uninterrupted `promote` on a database of its own, which promotes all four people. The interrupted database must then match that twin after the plain re-run. Every journey then holds all of the following:
- the re-run uses a fresh invocation, exits 0 with `ok`, promotes only the people still pending and skips nobody;
- every linked person has exactly one promotion record;
- no session in the fixture database holds the writer lock after any run;
- a third `promote` finds nobody pending and changes no byte of any row, clock columns included;
- every receipt carries counts and codes only, with no legacy id, name, phone, handle, civil number, address, birth date or principal id.

1. **`PROMOTE_RESTART_PARTIAL`:**
   - Two people are promoted, each in their own transaction. The third call to the promoter throws an error the CLI does not map.
   - Run 1 exits 1 with `failed` and code `m4.failed`, and its receipt counts the two people promoted.
   - Exactly those two people are promoted. Only the four promotion tables changed.
   - The re-run promotes the other two and converges.
2. **`PROMOTE_RESTART_KILLED`:**
   - Two people are promoted. A second session holds the third person's account row (`principals FOR UPDATE`); that person's promotion writes rows that reference the account, so it waits inside its transaction, and the writer session is terminated there.
   - Run 1 exits 1 with `failed` and `m4.writerLost`, and its receipt counts the two people promoted.
   - The third person has no promotion: their whole transaction died with the session. Only the four promotion tables changed.
   - The re-run promotes the other two and converges.
   - The left-out columns of the four promotion tables are asserted by name.
3. **`PROMOTE_RESTART_STALE`:**
   - Another session of the fixture database holds the writer lock, as a stuck writer would.
   - The next `promote` is refused `writerBusy` (exit 2), and no row changes in any table.
   - That session then ends, which releases the advisory lock. Retrying with the refused run's invocation name is refused (exit 2). The earlier receipt is left byte for byte, and nothing is written.
   - A fresh name promotes all four people and converges.

## Mutation check

`packages/db/test/promote-restart-mutations.mjs` rewrites one built module at a time (the CLI, or the contact promotion store as the CLI loads it from `packages/db/dist`). It uses the #934 classifier with the expected message pinned. Before scoring it checks that each journey passes alone, unmutated, as exactly one passing test, and that a failing setup is never counted as a kill.

Each child run gets a name of its own (`PROMOTE_RESTART_RUN`), and the suite names every database it makes `prrs_<run name>_...`. The child is the suite file itself, not a `--test` runner, and is killed with SIGKILL at its 300 s timeout. After every child, the harness first ends any backend still running a `CREATE DATABASE` under that run name and waits until none is left, then drops whatever is left under that run name, and nothing else (the same cleanup as `recruit-cli-restart-mutations.mjs`).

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
  - The copy reports each exact run name (`RUN <name>`, with `PROMOTE_MUT_REPORT_RUNS`) before that run can make a database, and the owner drops what those runs' ledgers record as created, never a prefix that another run could share (CodeRabbit 4985310933).
- That ownership runs on every exit after the spawn (GPT review 6419848553): whatever the owner's own watch of the copy does, an error included, is caught first, then the kill, reap, restore and sweep run, and only then does the owner return or throw. Its error names the failed observation and adds any cleanup failure, never replacing it.
- Every database check and sweep uses a bounded client (10 s to connect, 30 s per query). Timeouts in the `DATABASE_URL` query string are removed first, so they cannot override those caps (CodeRabbit 4985796394). Every client is closed within 5 s (`closeBounded`); past that its socket is destroyed and a named teardown error is raised. A close failure after a failed step is added to that step's error, never put in its place (CodeRabbit 4985796411). The owner's mid-suite probe is also raced against a release that fires when the copy is killed or closes, or when the harness stops. So a stalled server cannot hold the owner away from its cleanup or verification (CodeRabbit 4985310948).
- Only the observation-failure control's own expected error, with a clean cleanup, is exempt from the harness's failure record. A real restore, process-group or sweep failure stays visible (CodeRabbit 4985310955). The stop handler checks every built module against its bytes at start, not only its own mutant.
- An observation-failure control makes the owner's watch throw once the copy's suite child is active (first mutant written). The error must name only that observation; the copy's group must be gone, its mutant put back and its scope empty.
- A stalled-probe control makes the owner's probe never answer while the copy runs the whole suite under its first mutant. Its deadline must still kill the group and reach the cleanup.
- In the owner's cleanup, the inventory before the sweep, each known run's sweep and the check after it are attempted independently. A failed inventory is recorded under its own name and the sweeps still run (CodeRabbit 4985796416). The stop handler's leftover check uses the same exact `prrs_<run>_` boundary as the sweep (CodeRabbit 4985796403, GPT nonblocking on #1090).
- Each control first asserts that its failure point was reached before it checks the outcome. The stalled-probe and observation controls see the copy's suite child start, and the stalled-probe control sees exactly one probe entered. The exact-name control sees both fixtures exist before the sweep. The URL control sees a plain client (bounded connect) with the same URL cut the query (CodeRabbit 6421101765).
- Group-state control: the `/proc` parser treats a zombie-only group as gone and a live member beside zombies as live. Members of other groups, or processes that have already ended, do not count. A task in state `X` has ended. A garbled or unreadable entry is uncertain.
- Bound controls: a client whose `end()` never settles must fail its teardown by name, with its socket destroyed. A `query_timeout=1` in the URL must not cut a 0.2 s query.
- The exact-name control below is tracked through its teardown, and the stop handler checks both of its fixture names. It checks for a stop before each fixture is created (CodeRabbit 4986285324). Its teardown attempts both drops and the close, and reports their failures as a cleanup error after the control's own failure (CodeRabbit 4985796420, 4985796424).
- An ownership control shows that a run's sweep drops only the database its ledger records as created. An unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, an injection-shaped line and another run's database all survive, and each ambiguous entry is reported. With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives.
- Cleanup takes positive ownership, never a prefix (review rule from the document disposition and link churn PRs). The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL` (locally, `TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL"`), or the hosted Platform CI scratch service. Before each CREATE the suite appends `INTENT <name>` to its run's ledger (`PROMOTE_RESTART_LEDGER`), and right after the commit `CREATED <name>`. A sweep drops exactly the recorded, well-formed names, quoted as identifiers (`helpers/run-database-ledger.mjs`). A name with no record (even under the run's own prefix), a malformed line, a record with no intent and an intent whose database exists with no record that its CREATE committed are left untouched, and the sweep fails naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match.
- A timeout-path control kills such a copy's whole group as soon as its suite child (first mutant written, no signal) has a database of its own. Afterwards the group must be gone, the mutated module must have been put back by the owner, and the databases the killed suite left must have been dropped.
- Checked by hand: SIGINT during the baseline run exited 130, with the modules unchanged and no database left.

| Mutant | Journey | Assertion that kills it |
| --- | --- | --- |
| a lost writer is reported as a plain promotion failure | KILLED | run 1 ends failed with writerLost |
| a failed run counts nobody | PARTIAL | the failed receipt counts the two people promoted before it |
| promote goes on when the writer lock is held elsewhere | STALE | a held writer lock refuses before any promotion |
| a used invocation name runs again | STALE | a reused invocation name is refused |
| pending lists people already promoted | PARTIAL | the re-run takes up no person a promotion already holds |
| the receipt names the legacy candidates | STALE | carries no legacy id, person, value or address |

## Output and run

- Test: `packages/db/test/postgres-import-promote-restart.test.ts` (tokens `PROMOTE_RESTART_*`).
  - It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
  - Each journey stands alone: each one, filtered by name, exits 0 with `# pass 1`.
- Author-run results, locally (PostgreSQL 16 with the PG17 collation shim):
  - The whole file passed: 3 of 3.
  - The mutation harness killed 6 of 6.
  - No `import_dry_run_` or `prrs_` database was left on the server afterwards.
- Baseline: one `dbTests` and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- Nothing for this mode's synthetic restart safety. A real promotion still needs the staging rehearsal and its own authorization.

## Process ownership (carried from the recruit CLI restart harness)

The harness's owner and stop handler follow the recruit CLI restart harness (`recruit-cli-restart-mutations.mjs`):

- **Retirement and identity.** A suite child is retired at its `exit`, and its `close` only collects output, bounded to 30 s. A copy carries an owner token in its environment (`PROMOTE_MUT_OWNER`). Once its leader has exited, its group is signalled only while every live member carries that token.
- **Quiesce before every kill.** Every kill is preceded by a quiesce that really paused the group. A quiesce that could pause nothing is followed by a fresh one before any kill. The quiesce ends as soon as the group is gone (`until`), and a failed quiesce fails the run.
- **Self-check sleepers.** They are owned. A copy announces them (`SLEEPER`), and its owner adopts and ends them.
- **Fixtures.** Ownership fixtures are announced (`FIXTURE`, `FIXTUREAPP`). Every drop waits until no backend carries the fixtures' tag, and a drain that cannot be verified names the tag and every fixture.
- **Run registration.** A copy waits until its owner acknowledges each run (`ACK <run>` on its stdin, bounded) before the run starts, so no CREATE starts before the owner's quiesce and sweep know the run.
- **Bounded waits.** The owner's close watch, its readiness waits and its fixture waits are all bounded. A `beforeExit` guard fails a run that ends with work unsettled.
- **Expected failures.** Controls take their own expected failures off the stop record, and never once a stop is under way.

Each rule has a control. A full local run printed 32 CONTROL lines with every mutant killed.
