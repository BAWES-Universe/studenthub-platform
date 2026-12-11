# O-05 A company's stores: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-05 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the O-12 company contracts evidence (`docs/parity/payroll/company-contracts-acceptance-evidence.md`), including GPT's strict mutant verdict, with each mutant pinned to its expected assertion. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-05, `/organization/:orgId/stores` and `/organization/:orgId/stores/:storeId`. A company's owner, its recruiter or StudentHub staff open the company's Stores. They see:
   - the company's live stores by name, with location, brand and mall;
   - each store on its own page.
2. **Revision:** main at `d97b78e4`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET`/`HEAD /organization/<org>/stores[/<store>]` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. The pages are HTML only. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `org_stores_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. Each test's gateway registers its cleanup before the login runtime is acquired: the runtime's close is queued the moment it exists, before the gateway is built, so a later setup failure cannot leak it; resources close in reverse order and every step runs. The suite asserts it starts with no grant and no store.
   - **Organizations:**
     - root is StudentHub, the operator;
     - Sultan Co sits under root, with its sub-companies Sultan Kids and Sultan Empty (no stores);
     - Outside Co is another company under root;
     - Gone Co has a row in `organization_deletions`.
   - **Catalogue:** brands Zahra Brand (active) and Old Brand (deleted), both linked to Sultan Co. Malls Avenues Mall (active) and Closed Mall (deleted).
   - **Stores of Sultan Co:**
     - Marina: location "Salmiya, block 2", Zahra Brand, Avenues Mall;
     - Avenues: no location, brand or mall;
     - Bazaar: location "Souq Mubarakiya", the deleted brand and the deleted mall;
     - Old Shop: removed.
   - **Other stores:** Kids Corner (Sultan Kids), Elsewhere (Outside Co) and Ghost Shop (Gone Co).
   - **Readers:**
     - Sultan Co's owner, at subtree scope (also an owner of Gone Co);
     - Sultan Co's recruiter and a second owner, both scoped to Sultan Co itself;
     - StudentHub staff and admin (root, subtree);
     - Sultan Co's finance user;
     - Outside Co's owner;
     - a person holding a candidate grant at Sultan Co.
   - **Authorization under test** is only the real wiring: `organizationStoreReadDecision`, inside `PostgresOrganizationStoresStore.list`, after its `organizationLive` check.
6. **Normal path** (`ORG_STORES_ACCEPT_NORMAL`):
   - **List:** for the owner, the recruiter, the self-scoped owner, staff and admin, the page is matched whole from the breadcrumb to the end of the table: Avenues, Bazaar, Marina, by name. A missing value and a deleted brand or mall both read "None".
   - **Sub-companies:** Sultan Co's owner sees Sultan Kids' one store. Sultan Empty says "No stores yet."
   - **A store's page:** Marina's page is matched whole for the owner, the recruiter and staff. An upper-case store id opens the same page. Bazaar's page shows "None" for its deleted brand and mall.
   - **Not on Sultan Co's pages (404):** the removed store, Sultan Kids' and Outside Co's stores, an unknown id and a path that is not an id.
   - **HEAD** answers 200, `no-store`, with no body.
   - Every 200 page is `no-store` HTML. None of these appear on it: Kids Corner, Elsewhere, Ghost Shop, Old Shop, Old Brand, Closed Mall. Sultan Kids' own page is the one exception, where Kids Corner is expected.
   - Eight tables (`organizations`, `organization_deletions`, `organization_stores`, `organization_brands`, `catalogue_items`, `principals`, `grants`, `login_sessions`) are hashed before and after, and the hashes match.
7. **Denied paths** (`ORG_STORES_ACCEPT_DENIED`):
   - These get 404 with the same bytes as a company that does not exist, pinned once from staff's unknown-company answer:
     - the finance user, the person and Outside Co's owner, on Sultan Co's list and on Marina's page;
     - the recruiter and the self-scoped owner on Sultan Kids;
     - Sultan Co's owner on Outside Co;
     - the owner and staff on Gone Co (deleted);
     - staff and admin on the operator's own page;
     - an unknown company, and two malformed company ids.
   - Signed out and an unknown session get the same 401 page, with no store names, on the list and on a store's page.
   - A query string gets 400, with no store data.
   - POST, PUT and DELETE, same-origin or cross-site, are not the pages' methods. They get the same status and body as an unknown route.
   - The hashes of the eight snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/organization-stores-page.test.ts` and `apps/gateway/test/organization-store-detail.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's company store list on real rows;
   - the imported data shape;
   - an Arabic reader and a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-org-stores-acceptance.test.ts` (tokens `ORG_STORES_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/org-stores-acceptance-mutations.mjs`.
  - **What counts as killed:** all of these must hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the empty-database check in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list stores in reverse name order;
    - show a deleted brand;
    - show a deleted mall;
    - list every company's stores;
    - refuse the company's recruiter;
    - open another store on a store's page;
    - take an upper-case store id as written;
    - let finance read stores;
    - let a self-scoped grant reach a sub-company;
    - let the operator's own stores be read;
    - read a deleted company's stores;
    - accept a query string;
    - answer signed-out callers as not found;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-org-stores-acceptance.test.js`: 2/2, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/org-stores-acceptance-mutations.mjs`: 14/14 killed, control not counted
  - 0 leftover `org_stores_acceptance_%` databases
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
