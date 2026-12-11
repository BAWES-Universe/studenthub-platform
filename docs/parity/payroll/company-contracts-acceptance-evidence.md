# O-12 A company's contracts, company view: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-12 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-17 Finance contracts evidence (`contracts-acceptance-evidence.md`), including GPT's strict mutant verdict, with each mutant pinned to its expected assertion. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-12, `/organization/:orgId/contracts`. A company's owner or finance user opens the company's Contracts. They see:
   - the company's own live contracts, latest start first;
   - each contract on its own page (`/organization/:orgId/contracts/:id`).

   The journey asserted is the **company view**. Both HTML pages, for every reader, and the JSON for the company's own readers show only what the company pays: never the person's rate or total, the transfer cost or timestamps. StudentHub staff and admin get the full view in the list JSON. The suite records that as observed and unresolved; it is not approved by this evidence.
2. **Revision:** main at `d97b78e4`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET`/`HEAD /organization/<org>/contracts` and `GET /organization/<org>/contracts/<id>`, in HTML and JSON, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `org_contracts_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. The suite asserts it starts with no grant and no contract.
   - Each test registers the login runtime's close as soon as the runtime is created, before the gateway is built, then the server's close. They run in reverse order, every step runs, and the first failure is rethrown.
   - Organizations: root is StudentHub (the operator). Sultan Co sits under it, with two sub-companies: Sultan Kids and Sultan Empty (no contracts). Outside Co is another company under root. Shops: Avenues and Souq (Sultan Co), Kids Corner (Sultan Kids), Elsewhere (Outside Co). Currency: a KWD catalogue item.
   - Contracts are created through the pay lane's own service (`PayContracts` over `PostgresPayContractStore`), each with a transfer cost of 0.777:
     - Amal, hourly at Avenues from 1 September 2026 (person 1.250, company 2.000);
     - Badr, monthly salary at Avenues, October 2026, inactive, payout generated automatically (person 300.000, company 350.000, day 25);
     - Chadi, fixed price at Souq from 1 November 2026 (person 90.000, company 120.000, 40% complete);
     - a December contract at Souq, then removed (deleted);
     - Kira, hourly at Sultan Kids (person 1.100, company 1.900);
     - Qasim, hourly at Outside Co (person 1.300, company 2.300).
   - Readers: Sultan Co's owner (subtree), Sultan Co's finance user (self), a second owner of Sultan Co scoped to itself only, StudentHub staff and admin (root, subtree), a recruiter at Sultan Co, Outside Co's owner, and a person with no grant.
   - **Authorization under test** is only the real wiring: `payContractReadAccess(rows, company, ancestors, DEFAULT_OPERATOR_ORG_IDS)` inside `PostgresPayContractSafeWriteStore.readAccess`.
6. **Normal path** (`ORG_CONTRACTS_ACCEPT_NORMAL`):
   - **JSON, company view:** the owner, the finance user and the self-scoped owner get exactly `{view: "company", contracts: [Chadi, Badr, Amal]}`, each matched whole as the company projection. The deleted contract, Sultan Kids' and Outside Co's appear nowhere. The page's JSON is byte for byte the company API's (`/pay-contracts/company/:orgId`).
   - **JSON, full view (observed, unresolved, not approved):** StudentHub staff and admin get `view: "full"` in the list JSON. Each contract carries the person's side and the 0.777 transfer cost. The suite pins this so a change is noticed; it does not claim it is the right policy.
   - **HTML:** for all five readers, staff included, the table body is exactly three whole rows, latest start first: "120.000 (40% complete)", "350.000 (salary day 25)", "2.000 per hour". The breadcrumb links back to the organization.
   - **Sub-companies:** Sultan Co's owner (subtree) sees Sultan Kids' one contract, in JSON and HTML. Sultan Empty says "No contracts yet."
   - **A contract's page:** for each of the three contracts, the owner, the finance user and staff get exactly `{contract: {id, startDate, endDate?, status, terms}}` with the company terms only. Badr's HTML page is matched whole, from the breadcrumb to the definition list.
   - **Not on Sultan Co's pages (404):** the deleted contract, Sultan Kids' and Outside Co's contracts, an unknown id, an upper-case id and a path that is not an id.
   - **HEAD** answers 200, `no-store`, with no body.
   - None of these appear on any company-side answer: `candidateHourlyRate`, `candidateTotal`, `transferCost`, `createdAt`, `updatedAt`, the person's amounts, the transfer cost, or another company's amounts.
   - The nine watched tables (`pay_contracts`, `principals`, `organizations`, `organization_profiles`, `organization_stores`, `catalogue_items`, `grants`, `login_sessions`, `authorization_mutation_audit`) are hashed before and after the reads, and the hashes match.
7. **Denied paths** (`ORG_CONTRACTS_ACCEPT_DENIED`), in HTML and JSON:
   - These all get 404, `no-store`, with the same bytes as a company that does not exist. That answer is pinned once and its format asserted: in HTML a `text/html` page with `<p>The page could not be found.</p>`, in JSON `application/json` exactly `{"error":"not_found"}`:
     - Outside Co's owner, the recruiter and the person, on Sultan Co's list and on a contract's page;
     - the self-scoped owner and the finance user (self) on Sultan Kids;
     - Sultan Co's owner on Outside Co;
     - staff and admin on the operator's own page (`root`);
     - an unknown company, and two malformed company ids.
   - Signed out gets 401, `no-store`, on the list and a contract's page: in HTML a `text/html` page with `<p>Sign in to see contracts.</p>`, in JSON exactly `{"error":"unauthorized"}`. An unknown session gets the same status and body as signed out; its headers are not checked separately.
   - A query string gets 400, `no-store`: in HTML a `text/html` page with `<p>The request is not valid.</p>`, in JSON exactly `{"error":"invalid_request"}`.
   - POST, PUT and DELETE, same-origin or cross-site, are not the pages' methods. Sent as JSON requests only (`accept: application/json`), they get the same status and body as an unknown route; that answer's format is the gateway's own and is compared, not described.
   - The nine watched tables named above hash unchanged across the denied test.
8. **Existing paths, run unchanged:** `apps/gateway/test/organization-contracts-page.test.ts`.
9. **Still needed:**
   - a product decision on whether StudentHub staff should see the person's side in this page's JSON (the HTML never shows it);
   - legacy parity against legacy's company contract list on real rows;
   - the imported data shape;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-org-contracts-acceptance.test.ts` (tokens `ORG_CONTRACTS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/org-contracts-acceptance-mutations.mjs`.
  - **What counts as killed:** the child exits normally with status 1, exactly one test fails, that test is the named one, its TAP record is `failureType: 'testCodeFailure'` with an assertion error, and the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the removal step's `before` assertion) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list the earliest start first;
    - show a deleted contract;
    - list every company's contracts;
    - refuse StudentHub staff;
    - show the person's rate on the page;
    - give a contract's page both sides;
    - open another contract on a contract's page;
    - let the operator's own contracts be read;
    - let a self-scoped owner read a sub-company;
    - let a recruiter read contracts;
    - accept a query string;
    - answer signed-out callers as not found;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-org-contracts-acceptance.test.js`: 2/2, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/org-contracts-acceptance-mutations.mjs`: 13/13 killed, control not counted
  - 0 leftover `org_contracts_acceptance_%` databases
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
