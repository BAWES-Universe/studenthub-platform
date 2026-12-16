# Operator Access read pages: synthetic acceptance evidence

This is synthetic acceptance evidence for built journeys, against fixtures. It is **not release verification**. The rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journeys and rows:**
   - G-01: the grant catalogue (`GET /admin/access/catalogue`, `GET /admin/access/catalogue/:role`).
   - A-15: the people search (`GET /admin/access?q=`).
   - G-03: a person's grant audit (`GET /admin/access/people/:id/audit`).
   - G-02: the store manager review step (`POST /admin/access/store-preview`). The confirm step is not part of this suite. It is asserted through the gateway in `postgres-access-store-confirm-acceptance.test.ts` (`access/store-confirm-acceptance-evidence.md`), and the store manager suite, A4, covers store manager access from the company's side.
   - U-03: the account page (`GET /account`).

   The grants suite (A1, `postgres-access-grants-acceptance`) checks these pages only as open or refused. This suite asserts what they show.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY`, over a migrated PostgreSQL fixture.
   - **The fixture database:** a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`). It is created on the `DATABASE_URL` server, proven new and empty (no person, grant or session), migrated, and used by every fixture write, the login store and the gateway. Each teardown step is registered the moment its resource exists: the database drop when the database is created, the login store's close right after the store is opened (before any fixture write or gateway), and each gateway runtime's close before its server is built. Teardown runs them last-first, every one even if another fails, so it drops only that database after closing every pool. Every write the suite causes lands in that database; this is not a claim about anything else on the server.
   - **Fixtures:**
     - organizations: StudentHub (`root`), a company under it, and a child company under the company;
     - one store of the company;
     - an operator admin and operator staff, both at sub-company scope;
     - a company admin, and an organization owner at sub-company scope on the company;
     - a store manager of the store;
     - people with no role.

     Sessions are written with `PostgresLoginStore.sessions.put`.
5. **Grant catalogue** (`PAGES_ACCEPT_CATALOGUE`):
   - The catalogue opens for the operator admin, with catalogue version 1, a link for each role, and both scopes named.
   - It has 12 rows on StudentHub and 12 on a company. The test pins five rows with all their cells (role, scope, who gives it, what it opens), and the "given by" cell of a sixth.
   - The Finance role page shows its two StudentHub rows in full and its two company rows' scope and giver.
   - Operator staff get the same page, byte for byte.
   - `store-manager`, `operator-reader` and an unknown role have no role page (404).
   - Both pages are the unknown-path 404, byte for byte, for a company admin, a person with no role, a signed-out request and an unknown session.
6. **People search** (`PAGES_ACCEPT_SEARCH`):
   - A name prefix in any case finds both matching people, sorted by name without case, each as name and email linked to their Access page. The query stays in the box.
   - A full email address in any case finds one person.
   - These say "No one matches": an address cut short inside its domain, part of an address, the middle of a name, and a `%` in the query (it is a letter, not a wildcard).
   - Two letters do not search. No query shows the form and the hint only.
   - With 26 people sharing a prefix, the first 25 by name are listed and the caption says "first 25".
   - Operator staff find the same people.
   - The search is the unknown-path 404 for the same four callers as the catalogue.
7. **Grant audit** (`PAGES_ACCEPT_AUDIT`):
   - **The organization owner's audit:**
     - names them and links back to their Access page;
     - lists three abilities on the company and the same three in the companies below it, each "because of" their owner role at sub-company scope;
     - shows nothing everywhere.
   - **Operator staff's audit:** four abilities everywhere on StudentHub and four in the companies below StudentHub, each from their staff role.
   - A person with no role is told so.
   - Operator staff can read a company admin's audit.
   - An unknown person has no audit page (404).
   - The audit is the unknown-path 404 for the same four callers.
8. **Store manager review** (`PAGES_ACCEPT_STORE_PREVIEW`):
   - **The operator admin's review** shows:
     - person, store, company, "Store manager, this store only" and the reason;
     - what changes for the person;
     - "Nothing changes until you confirm";
     - a confirm form carrying the request and its single-use token.
   - Operator staff may review it too.
   - **Reviews that answer 200:**
     - For the existing store manager, a grant is "Nothing to change" with no confirm form.
     - Taking it away from them is reviewed.
   - **Refused:**
     - taking away access the person does not have (409);
     - an unknown store (404);
     - the caller's own access (403);
     - a cross-site post (403);
     - a reason under 3 characters (400).
   - The review is the unknown-path 404 for a company admin, a person with no role and a signed-out request.
   - **Writes:** across the whole test, the only public table whose row count and hash changed is `person_request_counts`, the abuse gate's per-person request counter (A8). `store_manager_access`, `grants`, `access_grant_events` and every other public table hash the same before and after.
9. **Account page** (`PAGES_ACCEPT_ACCOUNT`):
   - **What the page shows:**
     - name and email under "Signed in as";
     - where to change them, and a link to their roles;
     - "this browser and 2 others" for a person with three sessions, with this browser listed first;
     - sign-in and end times in Kuwait time.
   - Another person sees only their own session.
   - With 53 sessions the list shows 50 and says "Showing the latest 50 of your 53 sign-ins. Signing out everywhere ends all 53.", and the count says 52 others.
   - The page is the unknown-path 404 for a signed-out request and an unknown session.
   - **Writes:** the only table that changed is `login_sessions`, from the 50 sessions the test added.
10. **How tables are compared:** each snapshot holds the row count and an order-independent md5 of every table `pg_tables` lists in schema `public` at that moment; a table counts as changed when its count or hash differs, over the union of both snapshots' table names, so a table that appears or disappears also counts.
11. **Read-only pages:** the catalogue and audit tests leave every public table's row count and hash unchanged. The search test changes only `principals` and `authorization_mutation_audit`, from the 26 people it adds.
12. **Still needed:**
    - a real browser check;
    - the operator's sign-off for the release rows.

## Output and run

- **Test:** `packages/db/test/postgres-access-pages-acceptance.test.ts` (tokens `PAGES_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- **Mutations:** `packages/db/test/access-pages-acceptance-mutations.mjs`, discovered as a DB mutation script.
  - **Classifier:** the exact failure classifier from #934. A mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets.
  - **Not kills:** a setup or hook failure, a timeout, a signal, a spawn error or another test's failure. A control run with a failing setup checks this. Before any mutant is scored, each journey runs alone, unmutated, and must pass as exactly one test.
  - **Results:** fourteen mutants, all killed (author-run, locally):
  - the catalogue misnames who gives a role;
  - the catalogue opens for a company admin;
  - a role outside the catalogue gets a page;
  - an email address matches as a prefix;
  - a name matches anywhere, not from its start;
  - a capped list does not say so;
  - the audit leaves out the companies below;
  - the audit does not say a person holds no roles;
  - the store review leaves out the company;
  - a cross-site store review is answered;
  - the account page counts other people's sign-ins;
  - the account page does not list this browser first;
  - the account page does not say who is signed in;
  - the account page hides the cap.
- **Commands**, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npx tsc -p tsconfig.build.json`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-pages-acceptance.test.js`: 5/5
  - `DATABASE_URL=… node packages/db/test/access-pages-acceptance-mutations.mjs`: 14/14 killed
- **Scope:** no product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
