# Recruit import through the operator CLI: synthetic dry-run evidence

This is synthetic dry-run evidence for `m4 recruit`, the recruit import chain run through the operator CLI. It is **not a rehearsal on staging and not release verification**. No legacy copy is read. The mode is dormant: the recruit activation gates (immutable source or snapshot proof, reconciliation, and its own authorization) stay where they are until the importer lane and the release check sign them off.

## What runs

1. **Mode:** `m4 recruit` (`main` in `tools/legacy-import/src/m4-cli.ts`, run `recruitRun`), with the chain in `tools/legacy-import/src/recruit-run.ts`.
2. **Chain:** requests, full-timers, suggestions and their stories, invitations, applications, interviews, jobs and job interests, checklist steps and checklist ticks, in that order. This is the same chain, planners and store as the recruit chain dry run (`recruit-import-chain-dry-run-evidence.md`). That run calls the planners directly; this one goes through the CLI.
3. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
4. **Named reviewer:** GPT Dot (#393).
5. **Real code paths:**
   - **Gates:** the same gates as `staffwork`, in the same order. The run needs the verified build, the destination and operator, and the staging marker and target. It needs migrations 0450 to 0468, 0650, 0658, 0710 and 0711 (`RECRUIT_READY_SQL`). It needs the one-writer lock, the refresh lock and an `ok` refresh with provenance, and the mirror bound to that refresh's generation.
   - **Read:** every recruit source table is read whole through its slice module's own read, each counted before and after. Then legacy `staff` (id, address, deleted flag, hours) is read the same way. A read whose row count differs refuses the run (`inputIncomplete`). Legacy `interview_evaluation` is only counted.
   - **Lookups:** organizations through the M-4 organization map (`REQUEST_COMPANY_MAP_SQL`), people through the sign-in link (`legacy_account_links`) (`APPLICATION_PERSON_MAP_SQL`), and catalogue items through the M-4 catalogue map (`CATALOGUE_MAP_SQL`). The catalogue lookup returns only the (table, id) pairs it was asked for. Legacy staff resolve only by the M-5 staff rule (`staffCandidates`, `resolveStaff` with the target's `staffMatcher` and the run's operator). Nothing is created to make a row fit.
   - **Writes:** each slice after the first is planned against only the parents this run accepted, meaning planned and neither refused nor held as a conflict by the store. Every slice is written through `PostgresRecruitImportStore` on the writer session (`WriterSessionPool`). Every slice is then reconciled from its persisted rows while the run still holds the writer: plan issues are passed as reported uuids, and for stories `storyHeldUuids` is passed.
   - **Outcome:** `complete` when every slice's receipt matches its plan, its live rows hold the planned fields, it met no conflict, the store refused none of its rows, and the story accounting balances. `clean` when, in addition, no source row was held or unaccounted and there are no evaluations. Exit 0 when complete, 3 when not, 2 refused, 1 failed. A failed write lists every slice, in write order, as unconfirmed.
   - **Receipt (`recruit`):** lookup counts, and for each slice its counts per code (planned, issues, inserted, unchanged, conflicts, refused, missing, changed, extra, held, edited) and its two match booleans. It also has unaccounted counts, held evaluations, story accounting, `complete` and `clean`. The private report (mode 600) holds legacy refs per slice and code, the unresolved staff ids by reason, and every planner revision.
6. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). It is created on the `DATABASE_URL` server, migrated and proven fresh before any write. Every CLI connection goes through `own(url)` (`postgresTarget(db.own(...))`), and the drop is registered the moment the database exists. This scopes the suite's own connections; it is not a claim about anything else on that server.
7. **Fixtures:**
   - an operator organization and one company under it, mapped from legacy company 7 in `legacy_id_maps`;
   - three people mapped from legacy candidates 41 to 43;
   - one area mapped from legacy area 77;
   - a recruiter with an issuer-verified address and a staff grant on the operator (legacy staff 9, address in other case with outer spaces), and legacy staff 10 with no address;
   - a native request (`open`) with a native card (`contacted`);
   - the legacy rows of the chain dry run: two requests (R1, R2) and one full-timer, with children in every child slice and a story on each of the three cards. Two of the stories name staff 9.
   
   Every uuid is unique to its run, and every name, phone and text is invented. The legacy reader answers only the CLI's own statements from these rows, and fails the run on any other table.

## Journeys

8. **First run** (`RECRUIT_CLI_FIRST`):
   - The run exits 0 with an `ok` receipt bound to the Kuwait date.
   - Lookups: companies 1 of 1 mapped, people 3 of 3, catalogue 1 of 1; staff 2 rows, 1 resolved, 1 unresolved (no address), 1 referenced and resolved.
   - Every slice plans whole, with no issue, writes exactly its planned rows and reconciles clean: 2 requests, 1 full-timer, 3 suggestions, 3 stories, 2 invitations, 2 applications, 2 interviews, 2 jobs, 2 interests, 2 steps, 2 ticks.
   - Nothing is unaccounted, and no evaluation is held. The stories balance, and the run is `complete` and `clean`.
   - Imported requests belong to the mapped organization, cards name the mapped people, and both of staff 9's stories carry the recruiter it resolves to.
   - Every enumerated public table (row count and an order-independent hash of every row's text):
     - no table whose name says outbox, event, notice or notification changes;
     - the changed tables are exactly the eleven the import store writes, each by exactly the planned rows;
     - the native request and card are byte for byte the same.
   - The private report names staff 10 as unresolved and binds every planner revision.
   - Each source table is read whole exactly once.
9. **Replay** (`RECRUIT_CLI_REPLAY`): a second run over the same rows exits 0. Every slice is all unchanged with nothing inserted, and every table is identical row for row (`row::text`).
10. **Held** (`RECRUIT_CLI_HELD`):
    - After a clean first run, legacy renames R1. The second run exits 3 with an `incomplete` receipt.
    - R1 is held as a conflict (and reconciled as changed); R2 is unchanged.
    - Every R1 child is held by its planner, down the chain: 2 suggestions and 1 each of invitations, applications and jobs as `no_request`; 2 stories as `unresolved_card`; 1 interview as `no_application`; 1 interest as `no_job`; 1 tick as `unresolved_request`. The store refuses nothing and meets no other conflict.
    - R1's first-run children are kept and held.
    - The run is neither complete nor clean, and the private report names R1.
    - No table changes, and every table is identical row for row.
11. **Refused** (`RECRUIT_CLI_REFUSED`), each case on a database of its own:
    - A run naming another target is refused `target` and reads nothing from legacy.
    - A `story` read, or a `staff` read, that returns one row fewer than its count is refused `inputIncomplete`.
    - A refused run publishes no counts, and every public table keeps its count and digest.
12. **Receipts:** the `recruit` counts hold only non-negative whole numbers and booleans under word keys. No receipt contains a legacy uuid, person, organization, address, name, phone, text or legacy time, at any depth.

## Output and run

- Test: `packages/db/test/postgres-import-recruit-cli-dry-run.test.ts` (tokens `RECRUIT_CLI_*`). It is named `postgres-*`, so `npm run test:db` runs it in the serial lane. Each journey builds its own world and passes alone.
- Run: `npm run build`, then `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-import-recruit-cli-dry-run.test.js`. Result: 4 of 4 pass (author-run, locally).
- Unit tests: `tools/legacy-import/test/m4-cli.test.ts` still passes, 48 of 48. Its fake target answers `recruitReady` false and fakes no recruit store.
- Mutations: `packages/db/test/recruit-cli-dry-run-mutations.mjs` (discovered as a DB mutation script).
  - It uses the #934 classifier with the expected message pinned, a control run whose setup throws, and the rule that each journey runs alone, unmutated, first.
  - Thirteen mutants target the wiring, all killed (author-run, locally):
    - the person map is asked for no one;
    - people resolve through the old `('candidate', id, 'person')` map, which no import writes (the journey seeds only what M-1 writes and the sign-in link);
    - people resolve through M-1's `person_snapshot` map, a legacy id rather than a principal (the run fails);
    - staff resolve against another organization;
    - stories lose the resolved recruiter;
    - unchanged rows are not taken as accepted parents (replay);
    - a conflict is taken as an accepted parent;
    - suggestions get the planned requests, not the accepted ones;
    - story reconciliation is not told which stories were held;
    - a run with a conflict counts as complete;
    - the receipt names a held request;
    - recruit does not check the target it names;
    - a torn staff read is taken whole.
  - The planners and the store keep their own mutants in `recruit-chain-dry-run-mutations.mjs`.
- Baseline: one `dbTests` entry and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- The importer lane's rehearsal on a staging copy, and the recruit activation gates (GPT on #393, 12-06): immutable source or snapshot proof, the answer-time labelling, reconciliation, and a separate authorization. No live read or import until then.
- S2 (`story_activity`) once S1's ids are verified. RA1 stays deferred.
