# A-10 staff matches and staff jobs: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A-10, served at `GET /recruit/staff/matches` (open suggestions and unanswered invitations across open requests) and the staff jobs pages: `GET /recruit/staff/jobs` (`?status=`, `?request=`), `POST /recruit/staff/jobs`, `GET /recruit/staff/jobs/:id`, `GET /recruit/staff/jobs/:id/applications/:applicationId` and `POST /recruit/staff/applications/:id/(shortlist|reject)`. Matches are for staff, admins and recruiters with a subtree grant on the operator organization; jobs are for staff and admins only.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no request), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; the recruitment lead (`admin`, subtree); staff (`staff`, subtree); a recruiter (`recruiter`, subtree); staff with a self-scoped grant; seven candidates; a company owner; a fresh signed-in caller with no grant. Each test has companies of its own under `root`, each with a store and open requests created through `PostgresOrganizationStoresStore` and `PostgresRecruitRequestsStore.create`. Suggestions, invitations and withdrawals go through the lead's real staff forms, answers through the candidate's invitation forms, applications through `POST /recruit/jobs/:id/apply`, jobs through the staff job form, and the close through the company's request transition form. The matches page lists every open match in the database, so each test reads only the rows of its own requests.
5. **Matches** (`A10_ACCEPT_MATCHES`):
   - The lead suggests one person and invites another on one request; on a second request invites three people: one marks it seen, one accepts, and the lead withdraws the third. On a second company's request the lead invites one person, who is listed until the company closes that request as cancelled.
   - Staff then get 200 and, for these requests, newest first: "Invited, seen", "Invited, not seen yet" and "Suggested". The accepted and the withdrawn invitations and the closed request's invitation are not listed. Each row links the person's page for the request and the request's staff page, with the role, company and store.
   - A recruiter sees the same rows. `recruit_requests`, `recruit_pipeline_cards`, `recruit_invitations`, `recruit_jobs`, `recruit_job_applications` and `recruit_outbox` hash the same before and after the reads.
6. **Jobs** (`A10_ACCEPT_JOBS`):
   - Staff publish a job and save a draft for one request, and publish a job for a second request. The list shows the job with its company, store, "Published" and "0 applied", and the other two. `?status=draft` lists only the draft; `?request=` lists only that request's two jobs.
   - A candidate applies with a note. The staff job page shows the applicant, "Applied", the note, and Shortlist and Reject; the application page shows "Applied"; the list shows "1 applied".
   - Shortlist answers 303 back to the job; the application is `shortlisted`, decided by staff, and the job page offers Reject only. Reject answers 303; the application is `rejected` and nothing is offered. `recruit_outbox` holds `application.shortlisted` and `application.rejected` for the candidate.
   - Shortlisting the rejected application answers 409 and the six tables hash the same before and after.
7. **Denied paths** (`A10_ACCEPT_DENIED`):
   - The company owner, a candidate, staff with a self-scoped grant and a fresh signed-in caller with no grant (starting state asserted, separate from every target) get 404 on the matches with the same bytes as an unknown path for that person.
   - Those four and the recruiter get 404 on the jobs list, a job page, an application page, shortlisting and the new-job form post.
   - Signed out, the matches, the jobs list, a job page and rejecting answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - A cross-site shortlist answers 403 and a post to the matches answers 404.
   - The six tables hash the same before and after, and the application is still undecided.
8. **Still needed:**
   - a real browser check of the matches table, the jobs list, the job page and the decision buttons;
   - the "only the newest matches are shown" cap, and matches of suggested full-timers;
   - legacy jobs (`?source=legacy`) and imported applications, which are read-only;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-staff-matches-jobs-acceptance.test.ts` (tokens `A10_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-staff-matches-jobs-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Fourteen mutants, all killed (author-run, locally):
  - accepted invitations are listed;
  - withdrawn invitations are listed;
  - closed requests' matches are listed;
  - matches are oldest first;
  - recruiters see no matches;
  - the jobs status filter is ignored;
  - the jobs request filter is ignored;
  - a shortlisted application offers Shortlist again;
  - decisions queue no notice;
  - any decision is allowed;
  - a refusal on the matches has a page of its own;
  - recruiters manage jobs;
  - a self-scoped staff grant manages jobs;
  - a cross-site decision is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-staff-matches-jobs-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-staff-matches-jobs-acceptance-mutations.mjs`: 14/14 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
