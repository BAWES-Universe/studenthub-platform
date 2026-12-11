# Recruit import chain restart safety: synthetic evidence

This is synthetic restart-safety evidence for the recruit import, run on fixtures. It is the recruit twin of the M-7 suite for the operator CLI writes. It is **not an actual process or host restart, not a rehearsal on staging and not release verification**. It compares the rows of enumerated public tables only: no schema, sequence or catalog state. No legacy copy is read.

## What runs

1. **Chain:** the same chain as the dry run (`docs/parity/recruit/recruit-import-chain-dry-run-evidence.md`). The slices are requests, full-timers, suggestions, invitations, applications, interviews, jobs and job interests, and checklist steps and ticks. Each slice is planned by its own read-only planner, gets only the parents the run accepted, is written through `PostgresRecruitImportStore` and is reconciled with its `reconcile*` method. Story rows (S1) are not in this chain; the importer lane adds them.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **How a run is stopped:** inside this test process. The test changes no planner, store or migration.
   - **Between slices:** the test ends the run once suggestions are written.
   - **Inside a batch:** the store gets a pool whose connections fail one statement: the second interview's insert. The failure is an error the store does not map, raised after the first interview's insert ran in the same transaction.
5. **Database scope:** each run, stopped or twin, has a database of its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). Each database is created on the `DATABASE_URL` server, proven new and empty, migrated and proven fresh. Every connection uses it, and teardown drops it. Both databases of a journey are seeded with the same fixed ids: an operator, one company, three people and one area.
6. **Twin comparison:** the tables of the original ten slices (not S1 stories) are compared, row for row, with an uninterrupted twin that ran the chain once.
   - The store draws each imported row's id at random. The comparison writes each id as that row's legacy uuid wherever it appears, so the row's own id and every reference to it compare.
   - Only one column is left out: a tick's `imported_at`, which the database fills from its own clock. The test asserts it is clock-filled. Every other column is compared as text, including the legacy times the import writes into `created_at` and `updated_at`.
   - Every other public table (as `pg_tables` lists them) is compared by its rows, every column, after the re-run has converged: its rows must be what they were before the first run. The stopped state itself is not compared outside the import tables. Schema, sequences and catalog state are not compared.

## Journeys

7. **Stopped between slices** (`RECRUIT_RESTART_BETWEEN_SLICES`):
   - The stopped run holds exactly the finished slices: 2 requests, 1 full-timer and 3 cards, and nothing in any later table. Those three tables already match the twin.
   - The plain re-run plans every slice whole and finds the finished slices unchanged. It writes every other slice whole and meets no conflict and no refusal. Every slice then reconciles clean.
   - The import tables match the twin row for row, and the rows of every other public table are as they were before the first run.
   - A third run writes nothing and changes no row of any public table, clock columns included.
8. **Stopped inside a batch** (`RECRUIT_RESTART_INSIDE_BATCH`):
   - The first interview was inserted before the second one failed. The failed batch rolled back whole, so no interview is stored. Every slice before it (requests, full-timers, cards, invitations, applications) is whole, and nothing after it was written.
   - The plain re-run then behaves as in the first journey: earlier slices unchanged, the rest written, no conflict or refusal, clean reconciliation, twin match, the rows of other public tables unchanged, and a still third run.
9. **Receipts:** every receipt from the re-run and the third run holds only whole numbers, booleans and lowercase codes. It contains no legacy uuid, person, company, name or text.

## Output and run

- Test: `packages/db/test/postgres-import-recruit-chain-restart.test.ts` (tokens `RECRUIT_RESTART_*`). It is named `postgres-*`, so `npm run test:db` runs it in the serial lane. Each journey stands alone.
- Mutations: `packages/db/test/recruit-chain-restart-mutations.mjs` (discovered as a DB mutation script).
  - It uses the exact failure classifier from #934. A mutant counts as killed only when all of these hold: the child exits normally with status 1, exactly one test fails, that failure is the named journey's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run, whose seed throws, checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name, and must exit 0 with exactly one passing test.
  - Eight mutants, all killed (author-run, locally):
    - a re-run takes a finished request as a conflict;
    - a re-run takes a finished application as a conflict;
    - a suggestion's digest changes from run to run;
    - an imported request takes its creation time from the clock;
    - a failed interview batch keeps the rows before the failure;
    - an imported job takes its creation time from the clock;
    - a repeated history row counts as inserted;
    - a checklist receipt names a step.
- Baseline: one `dbTests` entry and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- story rows (S1) in the restart chain, once the importer lane's #1028 lands;
- a stop by terminating the writer's database session, as M-7 does for the CLI writes. The recruit chain has no CLI wiring or writer lock yet;
- the importer lane's rehearsal on a staging copy, and its activation gates.
