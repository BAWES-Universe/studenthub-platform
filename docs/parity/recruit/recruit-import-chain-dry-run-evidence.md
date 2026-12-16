# Recruit import chain: synthetic dry-run evidence

This is synthetic dry-run evidence for the recruit import, run end to end on fixtures. It is **not a rehearsal on staging and not release verification**. No legacy copy is read. The import lane's activation gates stay where they are until the importer lane and the release check sign them off.

## What runs

1. **Chain:** requests, full-timers, suggestions and the stories on them (S1, #995, migration 0711), invitations, applications, interviews, jobs and job interests, checklist steps and checklist ticks. Stories were added once #995 landed (train #1023).
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real code paths:** each slice is planned by its own read-only planner in `tools/legacy-import/src/recruit-*.ts` from synthetic legacy rows. It is written through `PostgresRecruitImportStore.import*` and reconciled with the matching `reconcile*` method. The test changes no planner, no store and no migration.
   - **Parents:** each slice after the first gets only the parents the run accepted. A parent is accepted when it was planned and the store neither refused it nor held it as a conflict. The parents are handed over exactly as the planners take them: `suggestionParents`, `storyParents` (with the accepted request map), `invitationParents`, `applicationParents`, `interviewParents`, the request map for `planJobs` and `planChecklistTicks`, `jobInterestParents` and `checklistParents`. Plan issues are passed to reconciliation as reported uuids; for stories, `storyHeldUuids`.
   - **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `import_dry_run_`). The database is created on the `DATABASE_URL` server and proven new and empty. It is then migrated and proven fresh: no marker, nothing staged, nothing mapped. The journey checks that `own(url)` accepts the database's URL and that `current_database()` is that database. The import store and every fixture write use that database's pool only. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Cleanup:** the drop is registered with the test the moment the database exists, so a failed setup cannot leave it behind. Teardown ends the pool and drops only that database.
   - **Fixtures:** an operator organization and one company under it, three candidates (legacy ids 41, 42 and 43), one recruiter with an operator staff grant (legacy staff id 9, handed to the story planner as a seeded staff map; the M-5 staff resolver, the operator CLI and any delivery are not exercised here), one area in the catalogue, and a native request (`open`) with a native card (`contacted`) on that company. Organizations and people are made through `PostgresAuthzStore`; the area, the store, the native request and the native card are fixture SQL. Every uuid is unique to its run. Every name, phone and text is invented.
   - **Legacy rows:** two requests (R1 and R2) and one full-timer. Each request has children in every child slice: three suggestions (one of them for the full-timer), two invitations, two applications, an interview on each application, a job on each request with one interest each, and a tick on each of the two checklist steps. There is one story on each of the three cards: one names recruiter 9 as a number and one as digits, one names none, and their raw values come as numbers, as digits and as null.

## Journeys

5. **Clean run and replay** (`RECRUIT_CHAIN_DRY_RUN`):
   - Every slice plans with no issue, at its full size: 2 requests, 1 full-timer, 3 suggestions, 3 stories, 2 invitations, 2 applications, 2 interviews, 2 jobs, 2 interests, 2 steps, 2 ticks. Every slice writes exactly that many rows, with no conflict and no refusal.
   - Every slice reconciles clean: nothing missing, changed, extra, held, edited or archived; the receipt matches the plan and the live rows hold the planned fields. No recruiter is forgotten. Two stories carry the seeded recruiter and one none. The story receipt (`storyReceipt`) has 3 source rows, all planned, none held or unaccounted, raw statuses counted as they are (0, 2 and 5), the store holding exactly the plan, and it is `complete` and `clean`.
   - Every enumerated public table's rows, before and after (row count and an order-independent hash of every row's text; not schema or sequences):
     - no table whose name says outbox, event, notice or notification changes (`recruit_outbox` is among them);
     - the changed tables are exactly the eleven the import store writes, and each gains exactly the planned rows: `recruit_legacy_stories` 3, `recruit_requests` 2, `recruit_fulltimers` 1, `recruit_pipeline_cards` 3, `recruit_invitations` 2, `recruit_request_applications` 2, `recruit_interviews` 2, `recruit_jobs` 2, `recruit_job_applications` 2, `recruit_checklist_items` 2, `recruit_legacy_checklist_ticks` 2;
     - the native request's row and the native card's row are byte for byte the same (status `open`, stage `contacted`).
   - A replay of the same legacy rows writes nothing: every row in every slice is unchanged, reconciliation reads the same, and every table is identical row for row (`row::text`).
6. **Held parents and children** (`RECRUIT_CHAIN_HELD`), on a database of its own:
   - A first run imports the chain clean. Legacy then renames R1 and changes the status of R2's interview and of R2's story. It also adds a new child on R1 in every child slice: a suggestion, a story on that new suggestion and another on R1's first-run card, an invitation, an application with an interview on it, a job with an interest on it, and a tick.
   - R1 is held as a conflict carrying both digests; R2 is unchanged.
   - Every R1 child is held by its planner, all the way down the chain: suggestions, invitations, applications and jobs as `no_request`; all four stories on R1's cards as `unresolved_card`; the interviews on R1's applications as `no_application`; the interests on R1's jobs as `no_job`; the ticks as `unresolved_request`.
   - R2's changed interview and R2's changed story are each held as a conflict, not overwritten. Every other R2 child, the full-timer and both steps are unchanged.
   - Reconciliation names R1, R2's interview and R2's story as changed. R1's first-run children are reported, kept and held (2 suggestions; 2 stories; 1 each of invitations, applications, interviews, jobs, interests and ticks). Each of those slices does not match its plan. The story receipt balances (5 source rows: 1 planned, 4 held) and is neither `complete` nor `clean`.
   - No table changes; every table is identical row for row.
   - **The store holds the line by itself too.** The journey also runs the children against the plan's own parents instead of the accepted ones. The new suggestion, invitation, application, job and tick on R1 are refused `request_not_accepted`. The interview on the refused application is refused `no_application`. The interest on the refused job is refused `no_job`. The new story on R1's first-run card is refused `card_not_accepted`, and the story on the refused suggestion `no_card`; R1's first-run stories and R2's changed story come back as conflicts. R1's first-run children come back as conflicts, and R2's are unchanged. Still nothing is written.
7. **Receipts:** every receipt (plan counts from the planners' own `*Counts` functions, write tallies, reconciliation tallies, the story receipt) holds only non-negative whole numbers, booleans and lowercase codes. The one key that is not a word is a raw story status (a single digit 0 to 7), and only under `byLegacyStatus`. It contains no legacy uuid, person, company, name, phone or text.

## Output and run

- Test: `packages/db/test/postgres-import-recruit-chain-dry-run.test.ts` (tokens `RECRUIT_CHAIN_*`). It is named `postgres-*`, so `npm run test:db` runs it in the serial lane. Each journey stands alone.
- Mutations: `packages/db/test/recruit-chain-dry-run-mutations.mjs` (discovered as a DB mutation script).
  - It uses the exact failure classifier from #934. A mutant counts as killed only when all of these hold: the child exits normally with status 1, exactly one test fails, that failure is the named journey's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run, whose setup throws before any write, checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name, and must exit 0 with exactly one passing test.
  - Twenty-two mutants, all killed (author-run, locally):
    - a replay counts an unchanged request as a conflict;
    - a full-timer suggestion loses its accepted full-timer;
    - ticks lose their accepted steps;
    - an imported invitation is sent (an outbox row);
    - importing suggestions moves native cards;
    - a changed request is taken as unchanged;
    - a changed interview is taken as unchanged;
    - the suggestion, job, interest and tick planners each plan past an unaccepted parent (four mutants);
    - suggestion reconciliation forgets reported children;
    - the store takes a suggestion, a job or a tick on a held request (three mutants);
    - a suggestion receipt names its refs;
    - an imported story is sent (an outbox row);
    - the story planner plans past an unaccepted card;
    - a changed story is taken as unchanged (its digest leaves out the raw status);
    - story reconciliation forgets reported stories;
    - the store takes a story on a card it holds;
    - a story receipt names its refs.
- Baseline: one `dbTests` entry and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- the operator CLI wiring for the recruit slices, and a run through it: `m4 recruit`, with its own synthetic dry run (`recruit-import-cli-dry-run-evidence.md`);
- the importer lane's rehearsal on a staging copy, and its activation gates.
