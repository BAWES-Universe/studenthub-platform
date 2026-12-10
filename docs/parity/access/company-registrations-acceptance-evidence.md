# A7 a company signs up and staff approve it: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A7 (SHU-161, decision D-OR1). A signed-in person sends "Register a company" at `/companies/register`. Operator staff review it on `/admin/access/registrations` (and its details at `/admin/access/registrations/:id`) and approve or reject it with a reason. Approval creates the company under the operator organization as active and approved to hire, and makes the person who sent it its owner, in one transaction.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Nothing outside it is read or written. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to.
5. **Approve** (`A7_ACCEPT_APPROVE`):
   - A person with no role (starting state asserted) opens the form and sends a registration. They are redirected to the form's "sent" notice, see it waiting, and get no second form; a second registration while one waits answers 409 and writes nothing.
   - Before approval the person holds no role and no company of that name exists.
   - Staff open the queue, which offers the review form and a Details link for this registration; the details page shows it waiting.
   - Approving redirects to the queue's "approved" notice. One company of that name exists under the operator organization, active and approved to hire. The person holds Organization owner at that company only (`self`), with one grant event by the reviewer. The registration records the reviewer, the reason and the company.
   - The person sees "Approved" with a link to their workspace, and opens the new company's Team page.
   - Another member of staff approving it again gets 409 "Someone already decided this registration." and nothing is written.
6. **Reject** (`A7_ACCEPT_REJECT`):
   - Rejecting with a reason redirects to the queue's "rejected" notice. No company is created and the person holds no role. The registration records the reviewer and the reason.
   - The person sees "Not approved" with the reason, and is offered the form again. The details page keeps the reason.
7. **Refused** (`A7_ACCEPT_REFUSED`):
   - A member of staff who sent a registration themselves cannot decide it: 409 "You can’t review a registration you sent."
   - A registration whose company name matches a live company under the operator organization (in another case) cannot be approved: 409 "A company with this name already exists."
   - A registration from a person whose access was paused after sending it cannot be approved: 409 "The person who sent this has their access paused."
   - A blank reason, or a form naming another registration than its path, answers 400.
   - Every table a registration or review could write hashes the same before and after, and each registration is still waiting.
8. **Denied paths** (`A7_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted), separate from every target.
   - The zero-grant caller, an owner of another company and an unknown session each get 404 with the signed-out bytes on the queue, the details page, and an approve and a reject post.
   - Signed out, the register page asks the person to sign in, and a posted registration is not taken.
   - A cross-site approve by staff and a cross-site registration answer 400.
   - `company_registrations`, `organizations`, `grants`, `access_grant_events`, `organization_status_overrides`, `organization_status_events`, `organization_approved_to_hire` and `authorization_mutation_audit` hash the same before and after.
9. **Still needed:**
   - a real identity provider sign-in (here the session is written directly), including the signed-out person's return to the form;
   - the licence document, which is asked for when the company is activated, not at sign-up;
   - the migration of legacy company requests;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-registrations-acceptance.test.ts` (tokens `A7_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone. The store-level suite `postgres-access-registrations.test.ts` (one-transaction rollback, triggers) is unchanged.
- Mutations: `packages/db/test/access-registrations-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - anyone signed in may review company sign-ups;
  - a decided registration can be decided again;
  - staff may decide their own registration;
  - a taken company name is approved;
  - a paused person's registration is approved;
  - the new owner's grant reaches sub-companies;
  - a rejection creates the company;
  - a cross-site review is applied;
  - a cross-site registration is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-registrations-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-registrations-acceptance-mutations.mjs`: 9/9 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
