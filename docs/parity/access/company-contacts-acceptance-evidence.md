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
   - the migration of legacy company contacts without access (O4) on a real legacy copy: the synthetic import is shown below ("Legacy contacts on the page"); the staging rehearsal is still to come;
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

## Legacy contacts on the page

A separate suite, `packages/db/test/postgres-access-contacts-legacy-acceptance.test.ts` (tokens `A3LEG_ACCEPT_*`), for the O4 migration. Synthetic legacy rows, shaped like the four legacy tables M-4 reads for contacts (`company_contact`, `contact`, `contact_email`, `contact_phone`), and three companies, are imported through the M-4 operator CLI: plan, then keycheck, then write with the plan's hash. The real gateway's company contacts page then shows them. The CLI and the gateway run in a database of the suite's own (named `a3leg_<run>_<pid>_<random>`, where `<run>` is the harness's `A3LEG_RUN` or `a3leg`; it was `a3leg_acceptance_<run>_…` before the ownership sweep, renamed so that each run has one exact prefix for the ledger helper), created on the `DATABASE_URL` server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in that database; this is not a claim about anything else on the server. The rows are synthetic and no legacy copy is read. Each journey uses an owner of its own, granted on the imported company, and the edit journey has a company of its own, so each passes alone.

- **List** (`A3LEG_ACCEPT_LIST`):
  - The first company's owner sees exactly two contacts, by name. Sara shows her legacy position, two phone numbers (a third row repeating the first number is kept once) and two email addresses (her sign-in address, trimmed and lower-cased, then the extra one; a third address repeating the first in capitals is kept once). Omar shows his position and the one number the contacts screen accepts; the refused number is dropped, and he has no address ("—").
  - These are not listed: a contact deleted in legacy, a link with access (`allow_access = 1`), a link whose access value is unknown (null) and a contact whose name is blank.
  - The second company's owner sees Sara too, as a contact of that company, with no position ("—").
  - No table in the suite's database changes while the pages are read (snapshots of every enumerated public table).
- **Map** (`A3LEG_ACCEPT_MAP`):
  - Each listed contact (its edit link's id) is the row the id map names for its legacy link, with the outcome "imported". Sara's two links are two different contacts.
  - The contact deleted in legacy is mapped and kept on its company with its name, marked removed. Its page answers 404 "This contact was removed or doesn’t exist."
  - The member, unknown-access and blank-name links have no id map row. No contact row carries the member's name.
  - No person whose name carries the run's tag, or whose email is at the synthetic legacy domains, exists in `principals`. The imported companies' grants are only those this suite gave its owners.
- **Edit** (`A3LEG_ACCEPT_EDIT`):
  - The owner opens an imported contact's edit form. It holds the legacy name, position, phone number (no label) and email address, and empty second slots.
  - Posting that form back with a new role title answers 303 to the list, which shows the change.
  - Removing it from the list's remove form answers 303. The list is then empty, and the imported row is kept with the new role title, marked removed.
- **Mutations:** `packages/db/test/access-contacts-legacy-acceptance-mutations.mjs`. It is a copy of the A-07 legacy harness (`reference-data-legacy-acceptance-mutations.mjs`, as it stands on main after #1114), renamed for this suite (`A3LEG_*` environment names, `a3leg_` run tokens, application names and templates). It keeps that harness's mechanisms: the #934 classifier, the failing-setup control, each journey run alone first, the signal-safe stop, owned copies, and the cleanup and process controls. They are described under "Legacy catalogue rows on the pages" in `reference-data-acceptance-evidence.md`. It needs Linux with a readable procfs, like that harness. Its cleanup now takes positive ownership: the suite records each database in its run's ledger (`A3LEG_LEDGER`, `INTENT` before the CREATE, `CREATED` after the commit), the sweep drops only those exact names, and an ambiguous entry is left and named (see "Harness ownership" in `docs/parity/cutover/delta-deletion-evidence.md`, the same lifecycle). It runs only against a disposable target (`TEST_DISPOSABLE_DATABASE_URL`, or the hosted CI scratch service). A 24th control shows that an unrecorded `a3leg_<token>_…` database survives a sweep and is named, also when the rest of the ledger is valid. Nine mutants, all killed (author-run, locally):
  - M-4 imports a link with access as a contact;
  - M-4 guesses an unknown access value as a contact;
  - M-4 drops the extra email addresses;
  - M-4 keeps a repeated phone number twice;
  - M-4 drops the legacy position;
  - the page lists removed contacts (the contacts store's list query);
  - the page shows no role title;
  - M-4 imports a contact deleted in legacy as live (pinned to the map journey's removed-row assertion);
  - the edit form drops the imported phone numbers and addresses.
- **Not shown here:** a link with access importing as a grant (that goes through M-3, the account link migration, and is not part of this suite); the import's reconciliation report; a real legacy copy.
- **Commands** (local PostgreSQL 16, Node 22):
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-contacts-legacy-acceptance.test.js`: 3/3
  - `DATABASE_URL=… TEST_DISPOSABLE_DATABASE_URL=… node packages/db/test/access-contacts-legacy-acceptance-mutations.mjs`: 9/9 killed, 25 controls (the 25th stops a copy while the in-flight control holds its CREATE; the run's backends are ended and confirmed gone before the hold is released), each journey passes alone Since then every deliberate kill (a suite child's timeout or stop, an owner's kill of a copy and of what runs under its scope, by lineage) goes through `quiesceGroup` first, so a kill between a CREATE's commit and its record cannot leave a database the sweep must refuse. Five controls cover it, for 30 in all: record windows for the suite child and for an owned copy (`A3LEG_RECORD_DELAY_MS`), a late probe, and the helper's two deadline self-checks. Later still, a suite child is retired at its `exit` rather than its `close` (a process holding its pipes can delay `close`), and a copy's group, relayed or its own after the copy has exited, is signalled only when every live member carries the copy's token; two more controls (exit before close, owner token) bring it to 32.
