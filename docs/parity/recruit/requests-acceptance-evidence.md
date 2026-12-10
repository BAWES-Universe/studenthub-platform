# O-08 a company's staff requests: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** O-08, served at `GET /recruit/requests?org=` (the company's requests, with `?status=` filters), `GET /recruit/requests/new?org=` (the new-request form), `POST /recruit/requests/create`, `GET /recruit/requests/:requestId` (one request with its facts and activity) and `POST /recruit/requests/:requestId/transition` (the status buttons on that page). A company's owners, recruiters, staff and admin raise and read its requests; owners, staff and admin change their status.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no request), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; for each test a company of its own under `root`, owned (`org-owner`, self) by the owner, with one store created through `PostgresOrganizationStoresStore`; for the denied test a second company owned by a rival owner, with its own store; a candidate (`candidate`, self, on `root`); a fresh signed-in caller with no grant. Requests in the create test go through the real form. The status and denied tests start from requests created by the owner through `PostgresRecruitRequestsStore.create`, the store behind the form.
5. **Create** (`O08_ACCEPT_CREATE`):
   - The company starts with no request. Its list answers 200 with "No requests yet." and a "New request" link to `/recruit/requests/new?org=`.
   - The form answers 200 with the company's id and its store as the only option.
   - Posting the form answers 303 to the new request's page. The `recruit_requests` row has the company, the store, the owner as creator and status `open`, with one `recruit_request_events` row (created as open, by the owner). With "Save as a draft" ticked, the row is a `draft`.
   - The list shows both; `?status=draft` shows only the draft and `?status=open` only the open request.
   - The request page shows the role, the company, store and "Open", the headcount, period and compensation, and "Created as Open by" the owner's name.
   - A form with the end date before the start date answers 400 with the form again and "Some details were missing or not valid. Check each field and try again."; a form without a role title answers 400. `recruit_requests`, `recruit_request_events` and `recruit_outbox` hash the same before and after both.
6. **Status changes** (`O08_ACCEPT_STATUS`):
   - A draft's page shows "Draft" and the "Move to Open" and "Close as cancelled" buttons.
   - Move to Open answers 303 back to the request and the row is `open`. A jump from open to filled answers 409 and the three tables hash the same.
   - Close as cancelled answers 303. The row is `closed` with reason `cancelled`, and the events are created as draft, draft to open, and open to closed (cancelled), each by the owner.
   - The closed page shows "Closed (cancelled)", the activity "Draft → Open by" and "Open → Closed (cancelled) by" the owner's name, and no status button. `?status=closed` lists it as "Closed (cancelled)".
   - Closing again answers 409 with "That status change isn’t allowed any more."; moving it back to open answers 409. The three tables hash the same before and after both.
7. **Denied paths** (`O08_ACCEPT_DENIED`):
   - The rival owner, the candidate and a fresh signed-in caller with no grant (starting state asserted, separate from every target) each get 404 on the company's list, its new-request form, its open request's page, its draft's page, the create form post, closing the open request and opening the draft.
   - Signed out, those seven requests answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - The rival owner posting their own store into the company answers 404. The owner posting the rival company's store into their own company answers 404.
   - Cross-site, the owner's create post and the owner's close post answer 403.
   - The three tables hash the same before and after, the open request is still `open`, the draft is still `draft`, and the rival company has no request.
8. **Still needed:**
   - a real browser check of the list, the form and the status buttons;
   - recruiters, staff and admin on these pages (this suite samples the owner only), and a recruiter being refused status changes;
   - the filling and filled statuses, which move with the pipeline (the C-08 suite covers open to filling);
   - paging, and imported legacy requests, which are read-only;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-requests-acceptance.test.ts` (tokens `O08_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-requests-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eleven mutants, all killed (author-run, locally):
  - the list ignores the status filter;
  - the form drops the draft box;
  - backwards dates are taken;
  - no status change is offered;
  - any status change is allowed;
  - status changes are not recorded;
  - the close reason is not shown;
  - anyone signed in reads a company's requests;
  - any role changes a request's status;
  - a store of another company is taken;
  - a cross-site post is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-requests-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-requests-acceptance-mutations.mjs`: 11/11 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
