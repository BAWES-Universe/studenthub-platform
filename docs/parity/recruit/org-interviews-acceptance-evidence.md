# O-10 a company's interviews: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** O-10, served at `GET /organization/:orgId/interviews` (and `HEAD`), with `?page=N` as its only parameter. The page is read only. Interviews are scheduled, evaluated and cancelled on the request's pipeline (`POST /recruit/requests/:id/interviews`, `POST /recruit/interviews/:id/(evaluate|cancel)`) by a lead, as in C-09.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - **Database scope:** the fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `orginterviews_acceptance_`). It is created on the `DATABASE_URL` server, proven new and empty (no grant, no interview), migrated, and used by every fixture write, the login store and the gateway. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Cleanup:** the database's drop is registered the moment it exists. Teardown closes the login store's pool and then drops only that database, even if closing fails. In each test, the gateway runtime's close is registered right after the runtime is created and the server's close right after the server is created. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Fixtures:**
     - the operator organization `root`, and a recruitment lead (`admin`, subtree, on `root`);
     - candidates (`candidate`, self, on `root`);
     - companies under `root`, each with its owner (`org-owner`) and one store created through `PostgresOrganizationStoresStore`;
     - a recruiter grantee of one company (`recruiter`, self, on that company), and a signed-in caller with no grant.
   - Each journey uses companies and people of its own, so it passes alone. Requests are created by the company's owner through `PostgresRecruitRequestsStore.create`. People join pipelines through the real invitation forms (the lead invites, the person accepts), and the lead schedules, evaluates and cancels through the real interview forms. Interview times are fixed days after the run, in Kuwait time.
   - Fixture SQL: pauses are rows inserted into `account_pauses`; the deleted company is a row in `organization_deletions`; the paging journey inserts 100 more interviews on one pipeline card, one a minute.
5. **Normal path** (`ORGINT_ACCEPT_NORMAL`):
   - Company Alpha (named `Sultan & Sons <Trading> …`) has three interviews on two requests: Noor's, completed with "passed", rating 4, a shared note and an internal note; Badr's, scheduled by video; and Noor's, cancelled by phone. A rival company has one interview of its own.
   - The owner gets 200 with the breadcrumb, the title, and the company's name escaped. The table rows equal, literally and in order (latest first), the three interviews, each with the person's escaped name, the position linking to `/recruit/requests/:id/interviews`, the store, "`<date> <time>` (Kuwait) · 45 min · `<mode>`", the status and the outcome ("Passed" or empty).
   - The page shows neither note, nor "4/5", nor the interview place, nor the rival's position or person. It has no pager.
   - The recruiter grantee and the lead get the same rows. `HEAD` answers 200 with no body. The rival's owner sees only the rival's row.
   - The compared tables (below) hash the same before and after these reads.
   - After Badr is paused, the owner and the recruiter see exactly Noor's two rows, and the lead still sees all three.
6. **Paging** (`ORGINT_ACCEPT_PAGES`):
   - One request carries 102 interviews: Huda's earliest (scheduled through the form), 100 more of Huda's (fixture SQL), and Yusuf's latest (through the form). Yusuf is then paused.
   - The owner's page 1 holds exactly the 100 bulk rows, latest first, and links only "Earlier interviews" (`?page=2`). Page 2 holds only Huda's earliest row and links only "Later interviews" (no query). Page 3 has no rows, says "No more interviews." and links "Later interviews" to `?page=2`.
   - The lead's page 1 is Yusuf's row and then 99 bulk rows; page 2 is the last bulk row and Huda's earliest. So the pause is applied before paging: the owner's pages are not short.
   - A company with no interviews says "No interviews have been scheduled for this company yet." with no table and no pager.
   - The compared tables hash the same before and after.
7. **Denied paths** (`ORGINT_ACCEPT_DENIED`):
   - Another company's owner, the interviewee and a caller with no grant (starting state asserted) each get 404 with the same bytes as an unknown company.
   - A deleted company's own owner gets 404 with the same bytes; the lead still reads its interview row.
   - Signed out, the page answers 401 (the sign-in page). An unknown session gets the same status and the same bytes.
   - `?page=0`, `?page=abc`, `?sort=asc`, `?page=1&page=2` and `?page=1&x=1` answer 400; a reserved company id (`stores`) answers 404; a refused page shows no interview.
   - The compared tables hash the same before and after.
8. **Compared tables:** `recruit_interviews`, `recruit_interview_evaluations`, `recruit_pipeline_cards`, `recruit_outbox`, `account_pauses`, `grants`, `login_sessions` and `organization_deletions`, each whole and unfiltered (row count and an order-independent hash of every row's text). The claims above about writes cover these tables only.
9. **Still needed:**
   - a real browser check of the page;
   - an assigned recruiter (not only the lead) scheduling;
   - fulltimer cards and people with profile names (only principal display names are used here);
   - imported legacy interviews on the company page;
   - the staff list (row A-11);
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-org-interviews-acceptance.test.ts` (tokens `ORGINT_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/org-interviews-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run with a failing fixture checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name, and must exit 0 with exactly one passing test.
  - Seventeen mutants, all killed (author-run, locally):
    - a deleted company stays open to its own readers;
    - anyone signed in reads a company;
    - a paused person is shown to the company;
    - a paused person is hidden from the lead too;
    - every company's interviews are listed;
    - the earliest interview comes first;
    - the outcome is never shown;
    - the time is shown in UTC;
    - the company's name is not escaped;
    - a recruiter of the company cannot read it;
    - the store never reports an earlier page;
    - page two overlaps page one;
    - the page drops the earlier link;
    - the page drops the later link;
    - the empty texts are swapped;
    - unknown parameters are taken;
    - signed out gets not found.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-org-interviews-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/org-interviews-acceptance-mutations.mjs`: 17/17 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
