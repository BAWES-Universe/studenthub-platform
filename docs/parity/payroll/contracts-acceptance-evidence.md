# A-17 Finance contracts: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-17 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-20 and A-18 evidence (#934 `settled-acceptance-evidence.md`, #948 `transfers-acceptance-evidence.md`), including GPT's strict mutant verdict. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-17, `/finance/contracts`. StudentHub's own Finance (a finance grant at subtree on the operator organization) opens Contracts. They see:
   - every StudentHub company's contracts, latest start first, 100 a page, optionally of one status;
   - each contract on its own page.

   Both show the company's side of the contract only: what the company is billed, never the person's rate or total, the transfer cost or timestamps.
2. **Revision:** main at `60532cf1`, merged in for the shared disposable-database helper (#955). The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /finance/contracts[?status=…&page=…]` and `GET /finance/contracts/<id>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` (as the A2 journey, #955, does). The helper creates it on the `DATABASE_URL` server and registers its drop at once, before anything else can fail. It proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL (`own`). Teardown closes the login store and then drops the database in a `finally`, so a failed close cannot skip the drop. The suite also asserts that the database starts with no grant and no contract. Every figure is therefore exact.
   - Organizations: root is StudentHub; Sultan Co sits under it with its sub-company Sultan Kids; Outside Co is outside StudentHub. Shops: Avenues and Souq (Sultan Co), Elsewhere (Outside Co). Currency: a KWD catalogue item.
   - Contracts are created through the pay lane's own service (`PayContracts` over `PostgresPayContractStore`), each with a transfer cost of 0.777:
     - Amal, hourly at Avenues from 1 September 2026 (person 1.250, company 2.000);
     - Badr, monthly salary at Sultan Kids under an imported store key `legacy-store-7`, October 2026, inactive, payout generated automatically (person 300.000, company 350.000, day 25);
     - Chadi, fixed price at Sultan Co from 1 November 2026, naming Outside Co's shop (person 90.000, company 120.000, 40% complete);
     - a December contract at Souq, then removed (deleted);
     - Amal at Outside Co, December;
     - 98 older hourly contracts of Dana at Avenues, one a month back from August 2026 (person 0.100, company 0.500).
   - **Authorization under test** is only the real wiring: `operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, "finance")`, then the per-company settle decision.
6. **Normal path** (`CONTRACTS_ACCEPT_NORMAL`):
   - **List:** 101 contracts, 100 on page 1 (with `more`) and 1 on page 2, in exactly the expected order: Chadi, Badr, Amal, then Dana's older months. The deleted contract and Outside Co's contract appear nowhere.
   - **Exact entries:** Chadi's, Badr's and Amal's entries are matched whole (person, company, store, currency, and the company projection of the contract). Chadi's store, which belongs to another company, is shown only by its stored key, never that shop's name. Badr's imported store key is shown as stored. Every Dana entry is matched on person, store and terms.
   - **Company side only:** every contract's keys are within the company projection, and none of these appear anywhere in any JSON or HTML answer: `candidateHourlyRate`, `candidateTotal`, `transferCost`, `createdAt`, `updatedAt`, the person's amounts (1.250, 300.000, 90.000, 0.100), the transfer cost (0.777) and the name "Elsewhere".
   - **Filters:** `inactive` returns exactly Badr's; `active` returns exactly the other 100 on one page with no older page. These are 404: `?status=deleted`, page 0, a repeated parameter, an unknown parameter and two statuses.
   - **Detail:** each of the three contracts' pages equals its list entry.
   - **Not found (404):** the deleted contract, Outside Co's contract, an unknown id, an upper-case id, a query string on a contract page and a path that is not an id.
   - **HTML,** matched on whole cells:
     - the hourly, monthly and fixed-price list rows, including what the company is billed ("KWD 2.000 an hour", "KWD 350.000 a month, on day 25", "KWD 120.000 in total, 40% complete");
     - the Older link;
     - on Badr's page, "Billed to the company" and "Monthly payout generated automatically: Yes".
   - The nine tables the pages read (`pay_contracts`, `principals`, `person_profiles`, `organizations`, `organization_profiles`, `organization_stores`, `catalogue_items`, `grants`, `login_sessions`) are hashed before and after, and the hashes match. "Unchanged" in this note means those nine snapshotted tables, not the whole database.
7. **Denied paths** (`CONTRACTS_ACCEPT_DENIED`): on the list, a filtered list and a contract page, in HTML and JSON:
   - the operator admin without finance, operator staff, finance scoped to the operator organization only, a company's own finance user and a person with no grant get 404, with the same bytes as a contract that does not exist;
   - signed out and an unknown session get the same 401;
   - a POST from Finance, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The hashes of the nine snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-finance-contracts-http.test.ts` and `packages/db/test/postgres-billing-finance-contracts.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's contract list on real rows;
   - the imported data shape;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-finance-contracts-acceptance.test.ts` (tokens `CONTRACTS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/finance-contracts-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (the removal step's `before` assertion) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list the earliest start first;
    - ignore the status filter;
    - show a deleted contract;
    - show the candidate side of a contract;
    - name another company's store;
    - never offer an older page;
    - accept a query string on a contract;
    - show automatic payouts the wrong way round;
    - settle a company outside StudentHub;
    - let a self-scoped finance grant through the gate;
    - let anyone through the central gate;
    - gate on the operator admin role;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-contracts-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/finance-contracts-acceptance-mutations.mjs`: 13/13 killed, control not counted
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
