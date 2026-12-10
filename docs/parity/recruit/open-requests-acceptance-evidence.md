# C-07 open positions and my applications: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-07 (legacy `/applications`, `/applications/:id`), served at `GET /recruit/open-requests` (open positions, `?type=`, `?q=`, `?applied=1` "My applications") and `GET /recruit/open-requests/:id` (one request with the person's application status), with `POST /recruit/open-requests/:id/apply`. A company's open requests are advertised to people with the candidate role, who apply once while the request takes applications.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no request), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; two candidates (`candidate`, self, on `root`); a company under `root` with its owner and one store, created through `PostgresOrganizationStoresStore`; a fresh signed-in caller with no grant. The company's requests (open or draft, part or full time) are created by its owner through `PostgresRecruitRequestsStore.create`, the store behind the company's request form (row O-08 covers that form). The close is the company's real `POST /recruit/requests/:id/transition` form.
5. **Board** (`C07_ACCEPT_BOARD`):
   - The candidate's board lists the company's open part-time and full-time requests with the company and store, and not its draft.
   - `?type=full_time` lists the full-time request and not the part-time one; `?q=` with the company's name finds both; other words list nothing and say "No open positions match right now."
   - The request page shows the position, "Pay: 3 KWD an hour (Hourly)", the type and period, and the apply form.
   - The draft's request page answers 404.
6. **Apply** (`C07_ACCEPT_APPLY`):
   - The candidate applies (the empty form, as the page sends it): 303 back to the request, one `recruit_request_applications` row for them, `applied`. No recruiter is assigned, so no `recruit_outbox` row is written for the request.
   - The request page then shows "Applied" and no form; the request leaves their board and is listed under `?applied=1`; another candidate still sees it.
   - Applying again answers 303 and the application rows are unchanged.
   - The company closes the request (`to=closed`, `closeReason=fulfilled`). The applicant still opens it with "Applied" and finds it under My applications; another candidate no longer sees it on the board, gets 404 on its page and 409 when applying, and the four recruit tables hash the same before and after that refusal.
7. **Denied paths** (`C07_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted, separate from every target) and the company's owner (no candidate role) each get 404 on the board, the request page and applying.
   - Signed out, the board, the request page and applying answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - A candidate's application to a draft request answers 404, an application carrying a field answers 400, and a cross-site application answers 403.
   - `recruit_requests`, `recruit_request_events`, `recruit_request_applications` and `recruit_outbox` hash the same before and after, and the request has no application.
8. **Still needed:**
   - a real browser check of the board, the request page and the apply button;
   - a company set inactive or being deleted (its requests are not advertised; covered by the db suite, not here);
   - an assigned recruiter's "application received" notice;
   - paging and imported legacy applications under My applications;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-open-requests-acceptance.test.ts` (tokens `C07_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-open-requests-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eleven mutants, all killed (author-run, locally):
  - the board lists drafts;
  - the type filter is ignored;
  - the search words are ignored;
  - a candidate opens a draft request;
  - an applied request stays on the board;
  - a closed request opens for anyone;
  - a closed request takes applications;
  - anyone signed in browses the board;
  - a draft request takes applications;
  - an application carries fields;
  - a cross-site application is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-open-requests-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-open-requests-acceptance-mutations.mjs`: 11/11 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
