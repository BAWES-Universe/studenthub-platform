# A-11 every company's interviews for StudentHub staff: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A-11, served at `GET /recruit/staff/interviews` (`?page=N`): every company's interviews, latest first, for StudentHub staff and admins (a subtree grant on the operator organization). Notes stay on the request's interviews page.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no interview), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; the recruitment lead (`admin`, subtree); staff (`staff`, subtree); a recruiter (`recruiter`, subtree); staff with a self-scoped grant; two candidates; a company owner; a fresh signed-in caller with no grant. Each test has a company of its own under `root`, with a store and one open request created through `PostgresOrganizationStoresStore` and `PostgresRecruitRequestsStore.create`. People join the request through the lead's invitation form and their own accept form; the lead schedules, evaluates and cancels through the real interview forms. One person is paused through `PostgresAccessPausesStore.apply`, the store behind the pause form (row A6). The staff list shows every interview in the database, so each test reads only the rows of its own request.
5. **List** (`A11_ACCEPT_LIST`):
   - The lead schedules three interviews six, seven and eight days ahead (phone, in person, video; 45 minutes), evaluates the seven-day one as passed with rating 4, a shared note and an internal note, and cancels the six-day one.
   - Staff get 200 and, for this request, latest first: the video interview "Scheduled"; the in-person one "Completed" with "Passed · 4/5"; the phone one "Cancelled". Each row has the person's name, the company (linked to its organization page), the position (linked to the request's interviews page), the store, and the Kuwait time, length and mode. Neither note is on the page.
   - The lead (an admin) sees the same rows. `recruit_interviews`, `recruit_interview_evaluations`, `recruit_pipeline_cards`, `recruit_outbox` and `account_pauses` hash the same before and after the reads.
   - After one interviewed person is paused, staff still see the same three rows.
6. **Pages** (`A11_ACCEPT_PAGES`):
   - With fewer interviews in the database than a page holds, page 1 has the test's interview and no pager; `?page=2` answers 200 with "No more interviews." and a "Later interviews" link back to the first page.
   - `?page=0`, `?page=abc`, two `page` values and an unknown parameter each answer 400.
7. **Denied paths** (`A11_ACCEPT_DENIED`):
   - The recruiter, staff with a self-scoped grant, the company owner, the interviewed person and a fresh signed-in caller with no grant (starting state asserted, separate from every target) each get 404 with "This isn’t available to you." and neither the position nor the person on the page.
   - Signed out, the list answers 401 (the sign-in page); an unknown session gets the same status and the same bytes. A post answers 404.
   - The five tables hash the same before and after.
8. **Still needed:**
   - a real browser check of the table and the pager;
   - more than one full page of interviews;
   - full-timers' interviews (no person account) and imported legacy interviews;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-staff-interviews-acceptance.test.ts` (tokens `A11_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-staff-interviews-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eight mutants, all killed (author-run, locally):
  - interviews are earliest first;
  - the rating is not shown;
  - paused people are hidden from staff;
  - every page is the first page;
  - malformed page parameters are taken;
  - recruiters see every interview;
  - a self-scoped staff grant sees every interview;
  - anyone signed in sees every interview.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-staff-interviews-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-staff-interviews-acceptance-mutations.mjs`: 8/8 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
