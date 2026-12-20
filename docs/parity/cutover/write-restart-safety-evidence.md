# m4 write and m4 staffwork: synthetic restart-safety evidence

This is synthetic evidence that the M-4 write (`m4 write`, after `plan` and `keycheck`) and the M-5 staff time write (`m4 staffwork`) can be run again after they stop part way. It is **not a host or process restart, not a rehearsal on staging and not release verification**. No legacy copy is read. It covers the two operator writes that the M-7 suite (`postgres-import-restart-safety.test.ts`, payhistory and candidatework) leaves out.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: a synthetic legacy reader that answers only the CLI's own statements, and `postgresTarget(db.own(url), ...)`. The interruption is either a wrapped store method or the termination of the one session that holds the writer lock. The test changes no CLI code, no store and no migration.
4. **What PLAN says** (`docs/lanes/cutover/PLAN.md`), and what the suite holds the CLI to:
   - With no `ok` receipt, the operator runs again with a fresh `M4_INVOCATION`, and the steps are idempotent.
   - A reused invocation name is refused (`refused.invocationUsed`, exit 2).
   - A second writer is refused (`writerBusy`, exit 2).
   - A writer whose session is lost ends `failed` with `m4.writerLost`.
   - A failed write lists the steps it did not confirm. For staffwork, every staff table is listed.
   PLAN covers every case the suite exercises, so no new behaviour was chosen here.
5. **Database scope:** every database, interrupted or twin, is its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated, and proven fresh. The CLI connects only through `own(url)`, which refuses any other database. The drop is registered the moment the database exists. Both databases in a journey are seeded with the same fixed ids, so the comparison needs no id mapping for the seed.
6. **Twin comparison:**
   - Every enumerated public table (`pg_tables`, schema `public`) is compared row for row as text.
   - Platform ids the import draws at random are written as the legacy row they stand for. That covers every `legacy_id_maps.platform_id` that is a UUID, and the id of every row with its own `legacy_ref`.
   - Columns the database fills from its clock or a sequence are left out on every row of every public table, not only imported rows. Their names are asserted for the tables the test lists (see journeys 6 and 9); in other tables, such as `principal_email_verifications.recorded_at`, they are left out without a name check.
   - A clock-default column that the import writes itself stays in the comparison: `company_contacts` and `organization_stores` `created_at`/`updated_at` (a legacy time, or the run's fixed clock where legacy has none), and `work_standup_questions` `created_at`/`updated_at` and `work_standup_answers.created_at` (legacy times). The test asserts each of these really has a clock default, so the list cannot go stale silently. Checked by hand: an answer time taken from the database clock instead of legacy fails `STAFF_RESTART_PARTIAL` on `work_standup_answers`.
   - Three more columns are left out by name because two databases never agree on them: `legacy_candidate_contacts.civil_number_ciphertext` (sealed with a fresh nonce; the keyed `civil_number_hash` of the same number stays in), `legacy_import_target.civil_key_check` (the sealed check value) and `civil_key_check_set_at` (not sealed: the clock stamp `keycheck` writes in the same UPDATE). `keycheck` sets both once per database before any write. The latest write's invocation (`legacy_import_last_write.invocation`, 0665) is left out too, since each database stamps its own run; its status stays in. The third-run byte comparison leaves that one row out, because every write re-stamps it, and asserts instead that it names run 2 and then run 3 as `ok`.
   - Every other column is compared.

## Journeys

Every journey runs a twin first: the same command once, without interruption, on a database of its own. The interrupted database must then match that twin after the plain re-run. Every journey then holds all of the following:
- the re-run uses a fresh invocation, exits 0 and finds no conflict, refused, updated or held row;
- no session in the fixture database holds the writer lock after any run;
- a third run changes no byte of any row, clock columns included;
- every receipt carries counts and codes only, with no legacy id, value, person, address, text or legacy time.

M-4 (`m4 write`, after `plan` and `keycheck` on synthetic rows for every M-4 table):

6. **`WRITE_RESTART_PARTIAL`:**
   - The `stores` call commits its first store as its own call, then throws an error the CLI does not map.
   - Run 1 exits 1 with `failed` and code `m4.failed`. It confirms the ten steps before `store`. `store`, `company_contact`, `candidate` and `candidate_contact` are unconfirmed.
   - Exactly one store is mapped, and no later step wrote.
   - The re-run inserts the rest of the stores and every later step, and finds everything before `store` unchanged.
   - The id map has no duplicate legacy row.
7. **`WRITE_RESTART_KILLED`:**
   - A second session holds the branch organization's row (`FOR UPDATE`). The stores write waits inside its transaction, and the writer session is terminated there.
   - Run 1 exits 1 with `failed` and `m4.writerLost`, with the same unconfirmed steps.
   - No store and no store map row exist: the whole transaction died with the session.
   - The re-run converges.
   - The clock-filled columns left out in every table the write changed are asserted by name.
8. **`WRITE_RESTART_STALE`:**
   - Another session of the fixture database holds the writer lock, as a stuck writer would.
   - The next write is refused `writerBusy` (exit 2), and no row changes in any table.
   - That session then ends, which releases the advisory lock. Retrying with the refused run's invocation name is refused (exit 2). The earlier receipt is left byte for byte, and nothing is written.
   - A fresh name converges.

M-5 staff time (`m4 staffwork`: two resolved staff, one unresolved, three sessions with one open, two questions, three answers):

9. **`STAFF_RESTART_PARTIAL`:**
   - Questions commit. The sessions store commits its first session, then throws.
   - Run 1 exits 1 with `failed` and code `m5.staff.write`. All four staff tables are unconfirmed, in write order, and the run reports no counts.
   - The database holds the two questions and the one session. Only those two tables changed.
   - The re-run converges.
10. **`STAFF_RESTART_KILLED`:**
    - Questions and sessions commit. A second session holds the first question's row, so the answers write waits, and the writer session is terminated there.
    - Run 1 ends `failed` with `m4.writerLost`. The questions and sessions are kept, and there is no answer and no hours row.
    - The re-run converges.
    - The left-out clock columns of the four staff tables are asserted by name.
11. **`STAFF_RESTART_STALE`:** the same stuck-writer and reused-name checks as journey 8, for staffwork.

## Output and run

- Test: `packages/db/test/postgres-import-write-restart-safety.test.ts` (tokens `WRITE_RESTART_*`, `STAFF_RESTART_*`).
  - It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
  - Each journey stands alone: each one, filtered by name, exits 0 with `# pass 1`.
- Author-run results, locally:
  - The whole file passed twice: 6 of 6, about 29 s each.
  - Each journey passed alone.
  - No `import_dry_run_` database was left on the server afterwards.
- Baseline: one `dbTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- A mutation harness for this suite, if a reviewer asks for one.
- The same restart checks for the remaining operator writes (`promote`, `doccopy`, document promotion), which have their own resume rules in PLAN.
