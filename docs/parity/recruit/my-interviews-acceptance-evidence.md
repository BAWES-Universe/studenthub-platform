# C-09 a person's interviews: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-09 (legacy `/interviews`, `/interviews/:id`), served at `GET /recruit/my-interviews` (the person's own interviews: time, place and outcome only) and `GET /recruit/interviews/:id` (one interview). Interviews are scheduled, evaluated and cancelled on the request's pipeline (`POST /recruit/requests/:id/interviews`, `POST /recruit/interviews/:id/(evaluate|cancel)`) by its assigned recruiter or a lead.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no interview), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; a recruitment lead (`admin`, subtree, on `root`); two candidates (`candidate`, self, on `root`); a company under `root` with its owner and one store, created through `PostgresOrganizationStoresStore`; a fresh signed-in caller with no grant. Each test's open request is created by the company's owner through `PostgresRecruitRequestsStore.create`. The person joins the pipeline through the real invitation forms (the lead invites, the person accepts, as in C-08), and the lead schedules, evaluates and cancels through the real interview forms. The interview time is a week from the run at 10:30 Kuwait time, fixed once per run.
5. **Schedule** (`C09_ACCEPT_SCHEDULE`):
   - The lead schedules a 45-minute in-person interview at "Avenues, gate 3": 303 back to the request's interviews, the interview is `scheduled`, and an `interview.scheduled` notice for the person is in `recruit_outbox`.
   - The person's list links the position to the interview and shows the company, store, "Scheduled", and "`<date>` 10:30 (Kuwait) · 45 min · In person · Avenues, gate 3"; the interview's page shows the same.
6. **Outcome and cancel** (`C09_ACCEPT_OUTCOME`):
   - The lead records "passed" with rating 4, a shared note and an internal note: the interview is `completed`, and the person's page shows "Completed" and "Passed" but neither note nor the rating; their list does not show the internal note either. The evaluation queues no notice.
   - The lead cancels a second interview: it is `cancelled`, the person's page shows "Cancelled", and an `interview.cancelled` notice for the person is queued. Cancelling it again answers 409 and the four tables hash the same before and after.
7. **Denied paths** (`C09_ACCEPT_DENIED`):
   - Another candidate, a fresh signed-in caller with no grant (starting state asserted, separate from every target), the company's owner and the lead each get 404 on the person's interview page, and their own lists do not show it; the caller's list says "You have no interviews yet."
   - The person can neither cancel nor evaluate their interview (404), and another candidate cannot cancel it (404).
   - Signed out, the list, the interview page and cancelling answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - A cross-site cancel by the lead answers 403.
   - `recruit_interviews`, `recruit_interview_evaluations`, `recruit_pipeline_cards` and `recruit_outbox` hash the same before and after, and the interview is still `scheduled`.
8. **Still needed:**
   - a real browser check of the list and the interview page;
   - an assigned recruiter (not only the lead) scheduling;
   - the company's view of the same interview (row O-10) and the staff list (row A-11, a later suite);
   - delivery of the queued notices (the comms lane);
   - imported legacy interviews;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-my-interviews-acceptance.test.ts` (tokens `C09_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-my-interviews-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eight mutants, all killed (author-run, locally):
  - scheduling queues no notice;
  - the time is shown in UTC;
  - the person never sees the outcome;
  - cancelling queues no notice;
  - a cancelled interview is cancelled again;
  - anyone sees every interview;
  - anyone cancels an interview;
  - a cross-site change is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-my-interviews-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-my-interviews-acceptance-mutations.mjs`: 8/8 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
