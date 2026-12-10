# O-13 a company's transfers: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-13 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-20, A-18 and A-17 evidence (#934, #948, #958), including GPT's strict mutant verdict and the shared disposable database. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-13, `/organization/<org>/transfers`. A company's own readers open Transfers. They see:
   - the salary transfers of the company and of each sub-company their grants also cover, newest period first;
   - each transfer, with a line per person: store, worked time, the company's amount and whether the salary was paid;
   - each line on its own page.

   The company sees what it pays. The person's own amount, hourly rate and id never leave.
2. **Revision:** main at `52ad5e97` when built. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /organization/<org>/transfers`, `GET /organization/<org>/transfers/<id>` and `GET /organization/<org>/transfers/<id>/lines/<line>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no transfer.
   - Organizations: root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids. Outside Co is another company. Shops: Avenues (Sultan Co), Marina (Sultan Kids), Elsewhere (Outside Co).
   - Transfers move through the pay lane's own lifecycle, with a fixture-only policy that lets the suite move its own transfers:
     - Sultan Co, September: payment received, two lines. Amal at Avenues worked 5 h 15 min and is already paid. Badr at Marina has no worked time.
     - Sultan Co: October locked, November draft, July deleted.
     - Sultan Kids, October: locked, Badr at Marina, 12 h worked. It shares its period with Sultan Co's October, so the id breaks the tie.
     - Outside Co: one locked transfer.
   - Every person's amount (0.111 to 0.666), the hourly rate 0.444 and the line note are distinct values, so the suite can prove none of them leaves.
   - **Readers:**
     - the owner of Sultan Co, at subtree;
     - Sultan Co's finance, on Sultan Co itself only;
     - Sultan Kids' finance;
     - StudentHub staff and admin, at subtree on root.
   - **Refused:** StudentHub finance (finance on root), a recruiter at Sultan Co, Outside Co's owner, and a person with no grant.
   - **Authorization under test** is only the real wiring: `transferInvoiceReadDecision`, decided for the company and again for each company below it.
6. **Normal path** (`COMPANY_TRANSFERS_ACCEPT_NORMAL`):
   - **List:**
     - The owner, staff and admin each see exactly November, the two Octobers (highest id first) and September. The deleted transfer and Outside Co's never appear.
     - Sultan Co's own finance sees only Sultan Co's three. Sultan Kids' finance, on Sultan Kids' page, sees only Sultan Kids' October.
     - Each entry's company, status, period, line and person counts, company total and currency are exact. The payment-received date is checked only for its format, and is absent where nothing was received.
   - **Detail:**
     - September equals its list entry plus both lines, by person name. The lines are exactly: store, worked time (5 h 15 min, and none for Badr), the company's amount and paid. This holds for the owner, Sultan Co's own finance and staff.
     - The owner opens Sultan Kids' October from Sultan Co's page; Sultan Kids' finance opens it from Sultan Kids' page.
     - Badr's line page returns the transfer's heading fields and that line.
   - **Not found (404):**
     - for the owner: the deleted transfer, Outside Co's transfer and line, an unknown id, a line of another transfer, an unknown line and an extra path segment;
     - for Sultan Co's own finance: Sultan Kids' transfer and line.
   - **Company side only:** every JSON answer read, and the whole of each HTML page checked (the list, September's transfer and Amal's line page, each also asserted 200 and `no-store`), contains none of `candidateTotal`, `personId`, `hourlyRate`, `calculation`, any person's amount, the rate, the note, or Outside Co's name or shop.
   - **HTML,** matched on whole cells:
     - September's and Sultan Kids' October list rows;
     - the Invoices link;
     - the transfer's amount sentence;
     - both line rows ("Paid" with "5 h 15 min", and "Not paid yet" with an empty worked cell);
     - Amal's line page.
   - The ten tables the pages read are hashed before and after, and the hashes match. "Unchanged" means those ten snapshotted tables, not the whole database.
7. **Denied paths** (`COMPANY_TRANSFERS_ACCEPT_DENIED`): on the list, a transfer and a line, in HTML and JSON:
   - StudentHub finance, the recruiter, Outside Co's owner, a person, and Sultan Kids' finance on Sultan Co's page get 404, with the same bytes as a transfer that does not exist;
   - StudentHub's admin and staff on StudentHub's own page (`/organization/root/transfers`) get the same 404, because operator organizations are never billed;
   - signed out and an unknown session get the same 401;
   - a POST from the owner, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The hashes of the ten snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-transfers-http.test.ts` and the company transfer cases of `packages/db/test/postgres-billing-company-transfers.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's company transfer list on real rows;
   - the imported data shape;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-company-transfers-acceptance.test.ts` (tokens `COMPANY_TRANSFERS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/company-transfers-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a lifecycle assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list the oldest period first;
    - break a same-period tie the other way;
    - show a deleted transfer;
    - let a grant on the company reach its sub-companies;
    - show the person's amount as the company's;
    - drop the worked time;
    - treat every grant as covering the tree below;
    - open another transfer's line;
    - show every line as paid;
    - let StudentHub finance read as company finance;
    - let a recruiter read the company's transfers;
    - read StudentHub itself as a company;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-transfers-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/company-transfers-acceptance-mutations.mjs`: 13/13 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
