# O-09 a request's matches, as its company sees them: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** O-09, served at `GET /recruit/requests/:requestId/matches`: the people suggested for a company's request and the people invited to it, newest first, for readers of the request through the company's own grants. Anyone else gets the shared unknown-path answer.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no request), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; the recruitment lead (`admin`, subtree, on `root`); eight candidates (`candidate`, self, on `root`); for each test a company of its own under `root`, owned (`org-owner`, self) by the owner, with one store and one open request created through `PostgresOrganizationStoresStore` and `PostgresRecruitRequestsStore.create`; for the denied test a second company owned by a rival owner; a fresh signed-in caller with no grant. Suggestions go through the lead's real `POST /recruit/staff/requests/:id/cards` form, invitations through `POST /recruit/staff/requests/:id/invitations`, withdrawals through `POST /recruit/staff/invitations/:id/withdraw`, and answers through the candidate's own `POST /recruit/invitations/:id/(seen|accept|decline)`. One person is paused through `PostgresAccessPausesStore.apply`, the store behind the pause form (row A6).
5. **List** (`O09_ACCEPT_LIST`):
   - The owner's request page links to Matches. Before anyone is suggested, the matches page answers 200 with the role, company, store and "Open", and "No one has been suggested or invited yet."
   - The lead suggests two people, invites one of them, invites a third and a fourth; the fourth marks the invitation seen.
   - The matches page lists, newest first: the fourth as "Invited, seen", the third and the suggested-then-invited person as "Invited, not seen yet", and the other suggested person as "Suggested". The suggested-then-invited person is listed once. Each name links to that person's page for this request.
   - The six recruit and pause tables hash the same before and after reading the page.
6. **Answers** (`O09_ACCEPT_ANSWERS`):
   - The page lists, newest first, a suggested person as "Suggested", a pending invitation as "Invited, not seen yet", a declined one as "Invited, declined" and an accepted one as "Invited, accepted".
   - After the lead withdraws the pending invitation and the suggested person is paused, the page lists only the declined and the accepted person.
7. **Denied paths** (`O09_ACCEPT_DENIED`):
   - The rival owner sees their own request's matches (200).
   - The lead (an operator admin, who reads the request itself), the rival owner, an invited candidate and a fresh signed-in caller with no grant (starting state asserted, separate from every target) each get 404 on the company's matches with the same bytes as an unknown path for that person. An unknown request id gives the owner the same unknown-path bytes, and a post to the matches answers 404.
   - Signed out, the matches answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - `recruit_requests`, `recruit_request_events`, `recruit_pipeline_cards`, `recruit_invitations`, `recruit_outbox` and `account_pauses` hash the same before and after.
8. **Still needed:**
   - a real browser check of the matches page and the person links (the person pages themselves are a separate row);
   - suggested full-timers (no person account), and the "only the newest matches are shown" cap;
   - recruiters, staff and admin of the company (this suite samples the owner only);
   - imported legacy requests;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-request-matches-acceptance.test.ts` (tokens `O09_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-request-matches-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - the request page has no Matches link;
  - an invited suggestion is listed twice;
  - matches are oldest first;
  - an invitation's answer is not shown;
  - withdrawn invitations are listed;
  - paused people are listed;
  - operator grants count as the company;
  - anyone signed in sees a request's matches;
  - a refusal has a page of its own.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-request-matches-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-request-matches-acceptance-mutations.mjs`: 9/9 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
