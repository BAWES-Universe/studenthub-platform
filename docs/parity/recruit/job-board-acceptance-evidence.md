# C-06 job board: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-06 (legacy `/discover`, `/discover/:jobId`, decision SHU-207), served at `GET /recruit/jobs` (the board, `?q=` search, `?applied=1` "My applications") and `GET /recruit/jobs/:jobId` (one job), with `POST /recruit/jobs/:jobId/apply`. Operator staff publish jobs through `/recruit/staff/jobs`; a person with the candidate role browses active jobs and applies once while a job is active.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no job), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root` (the gateway's default operator id); one operator staff member (`staff`, subtree); two candidates (`candidate`, self, on `root`); a company under `root` with its owner, one store and one open request, created through `PostgresOrganizationStoresStore` and `PostgresRecruitRequestsStore`; a fresh signed-in caller with no grant. Jobs are published by the staff member through the real `POST /recruit/staff/jobs` form, as the staff page sends it.
5. **Board** (`C06_ACCEPT_BOARD`):
   - Staff publish one active job and save one draft.
   - The candidate's board (`GET /recruit/jobs`) links the active job with its company and store, and does not link the draft.
   - `?q=weekend` (a word of the position) finds the job; a search for other words lists nothing and says "No jobs match right now."
   - The job page shows the position, pay, schedule and skills, and the apply form; it has no staff link for a candidate.
   - The draft's job page answers 404 to the candidate.
6. **Apply** (`C06_ACCEPT_APPLY`):
   - The candidate applies with a note: 303 back to the job, and one `recruit_job_applications` row for them, `interested`, with the note.
   - The job page then shows "Applied" and no form; the job leaves their board and is listed under `?applied=1` ("My applications"); another candidate still sees it on the board.
   - Applying again answers 303 and the application rows are unchanged (same id, status and note).
   - Staff close the job through the staff form. The applicant still opens it (with "Applied") and still finds it under My applications; another candidate no longer sees it on the board, gets 404 on its page, and gets 409 when applying, and the three recruit tables hash the same before and after that refusal.
7. **Denied paths** (`C06_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted, separate from every target) and the company's owner (no candidate role) each get 404 on the board, on the job page and on applying.
   - Signed out, the board, the job page and applying answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - A candidate's application to a draft job answers 404; a cross-site application answers 403.
   - `recruit_jobs`, `recruit_job_applications` and `recruit_outbox` hash the same before and after, and the job has no application.
8. **Still needed:**
   - a real browser check of the board, the job page and the apply form;
   - paging (25 a page) and Arabic search with real data;
   - imported legacy jobs on the board (covered by the import suites, not here);
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-job-board-acceptance.test.ts` (tokens `C06_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-job-board-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - the board lists drafts;
  - the search words are ignored;
  - a candidate opens a draft job;
  - an applied job stays on the board;
  - a closed job opens for anyone;
  - a closed job takes applications;
  - anyone signed in browses the board;
  - a draft job takes applications;
  - a cross-site application is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-job-board-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-job-board-acceptance-mutations.mjs`: 9/9 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
