# A3 company contacts and switching between companies: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A3 (SHU-162, O4). A company's owners keep extra contacts (name, role title, phone numbers, email addresses) at `/workspace/companies/:orgId/contacts`; contacts never get access. A person with roles in several companies switches between them from the workspace (`/workspace?org_id=…&role=…`, OR-18).
   - **Rows covered:** U-08 (the context chooser at `/workspace`): `A3_ACCEPT_SWITCH`, a person with roles in two companies sees both in the chooser, switches between them, is refused a workspace they do not hold, and loses a role from the chooser on the next request after it ends.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Nothing outside it is read or written. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to.
5. **Contacts** (`A3_ACCEPT_CONTACTS`):
   - The owner opens the contacts page (empty, with the add form), adds a contact with a labelled phone number and an email address, and is sent back to the list, which shows it and says contacts have no access.
   - Adding a contact creates no person who can sign in and no grant.
   - The owner opens the contact and its edit form (holding the current values), and changes the role title.
   - The company's recruiter reads the list with no add form and no edit link. Their edit form, add, update and remove each get 404 with the signed-out bytes, and nothing is written.
   - Removing redirects to the list, which no longer shows the contact; the row is kept, marked removed, and no longer opens (404 "This contact was removed or doesn’t exist.").
6. **Switching** (`A3_ACCEPT_SWITCH`):
   - A person who owns Acme and recruits at Beta sees both on the workspace chooser, and not a third company.
   - Choosing Acme selects "Acme · Organization owner", and the header offers "Beta · Recruiter"; following it selects Beta.
   - A role not held at a held company, and a company without a role, answer 403 "This workspace isn’t available." without naming the other company.
   - When the Beta role is revoked, Beta no longer opens and is no longer offered on the next request.
7. **Denied paths** (`A3_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted), separate from every target.
   - The zero-grant caller, an owner of another company and an unknown session each get 404 with the signed-out bytes on the list, one contact, its edit form, add, update and remove.
   - A cross-site add and a cross-site remove by the owner answer 400.
   - `company_contacts`, `company_contact_channels`, `grants`, `principals` and `access_grant_events` hash the same before and after, and the target contact is still live.
8. **Still needed:**
   - a real identity provider sign-in (here the session is written directly);
   - the migration of legacy company contacts without access (O4);
   - a real browser check of the workspace header;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-contacts-acceptance.test.ts` (tokens `A3_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone. The store-level suite `postgres-access-contacts.test.ts` is unchanged.
- Mutations: `packages/db/test/access-contacts-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Seven mutants, all killed (author-run, locally):
  - a recruiter may change contacts;
  - anyone signed in may read a company's contacts;
  - a reader opens the edit form;
  - a cross-site change is applied;
  - a removed contact is still listed;
  - the header offers no other workspace;
  - a workspace the person does not hold is selected.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-contacts-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/access-contacts-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
