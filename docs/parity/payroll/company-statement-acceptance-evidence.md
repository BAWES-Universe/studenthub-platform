# O-14 a company's account statement: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-14 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-18, A-17, O-13 and C-14 evidence (#948, #958, #964, #968), including GPT's strict mutant verdict, the shared disposable database and one HTML helper for every page. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-14, `/organization/<org>/statements`. A company's own readers open Statement. For a window of Kuwait dates (this month to today by default) they see, per currency:
   - a line per company (the company and each sub-company their grants also cover) with the opening balance, what was invoiced, paid and credited, and the closing balance;
   - the currency's totals;
   - every movement in the window: invoice issued, payment received, credit note, with its date, invoice number, company and amount.

   The statement is the company's account. No person, person's amount or credit reason appears.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /organization/<org>/statements` with optional `?from=YYYY-MM-DD&to=YYYY-MM-DD`, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no invoice.
   - Organizations: root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids. Outside Co is another company. Shops: Avenues (Sultan Co), Marina (Sultan Kids), Elsewhere (Outside Co).
   - Invoices are issued, paid, voided and reissued by the pay lane's own lifecycle and its invoice effects, with a fixture-only policy that lets the suite move its own transfers. One invoice is credited by the credit-note store (`PostgresTransferInvoiceVoids`) as StudentHub finance. All in KWD unless said:
     - September: Avenues 4.000 (billed to Sultan Co) and Marina 2.500 (billed to Sultan Kids), locked, then payment received.
     - October: 3.000, locked and unpaid.
     - A second October: 1.250, locked, then credited.
     - August: locked at 8.888, unlocked, changed to 5.555 and locked again. The 8.888 invoice is voided by the relock and a 5.555 one is issued.
     - July: locked at 6.666 and unlocked. Its invoice is no longer payable.
     - November: a draft at 7.777, never invoiced.
     - Sultan Kids: a locked 1.500 in USD.
     - Outside Co: a locked 9.000.
   - Every document is issued today, because the lifecycle and the credit note stamp the database's Kuwait date. So the windows are this month (the default) and today alone, a day after today (everything is opening balance) and a day before today (nothing). The suite reads today, yesterday and tomorrow from the database.
   - **Kuwait midnight:** the suite reads the database's Kuwait date before and after building the fixture. If the two differ (setup crossed midnight, so documents could fall on two days), it drops the database and builds it again, up to three times, so every document carries the one `today` the checks use. Each default-window read takes the date before and after the request and repeats the read if midnight fell in between; its expected end is that date. If a month-end midnight has passed since setup, the fixture's month is opened by name up to the fixture's day instead, and the default window itself is not checked in that run.
   - **Readers:**
     - the owner of Sultan Co, at subtree;
     - Sultan Co's finance, on Sultan Co itself only;
     - Sultan Kids' finance;
     - StudentHub staff and admin, at subtree on root.
   - **Refused:** StudentHub finance (finance on root), a recruiter at Sultan Co, Outside Co's owner, and a person with no grant.
   - **Authorization under test** is only the real wiring: `transferInvoiceReadDecision`, decided for the company and again for each company below it.
6. **Normal path** (`COMPANY_STATEMENT_ACCEPT_NORMAL`):
   - **This month,** for the owner, staff and admin, by default and for today alone, the whole JSON answer equals the expected statement:
     - KWD: Sultan Kids opens 0.000, invoiced 2.500, paid 2.500, credited 0.000, closes 0.000. Sultan Co opens 0.000, invoiced 13.805, paid 4.000, credited 1.250, closes 8.555. Totals 0.000, 16.305, 6.500, 1.250, 8.555.
     - USD: Sultan Kids invoiced 1.500 and closes 1.500.
     - Nine movements: the six invoices by number, then the two payments by number, then the credit note with its own number.
   - **Tree:** Sultan Co's own finance sees only Sultan Co's KWD line and movements. Sultan Kids' finance, on Sultan Kids' statement, sees only Sultan Kids (KWD and USD).
   - **Windows:** a day after today opens on today's closing balances (Sultan Co 8.555 KWD, Sultan Kids 0.000 KWD and 1.500 USD) with no movement. A day before today has no currency and no movement.
   - **Not on the statement:** every JSON answer read, and the whole of each HTML page checked (this month, and the empty window, each also asserted 200 and `no-store`), contains none of the person's name, `candidateTotal`, `personId`, the person's amounts, the line note, the credit reason, the draft's 7.777, the unlocked 6.666, the voided 8.888, or anything of Outside Co.
   - **HTML,** matched on whole cells:
     - the heading sentence with both dates;
     - Sultan Co's KWD line and the KWD total row;
     - Sultan Kids' USD line;
     - the reissued invoice, Sultan Kids' payment (shown with a minus) and the credit note (with its number, shown with a minus);
     - the Invoices link;
     - "Nothing was owed or invoiced in this period." for the empty window.
   - Field sets of the statement, each currency, each company line and each movement are exact.
   - The ten tables the statement reads are hashed before and after, and the hashes match. "Unchanged" means those ten snapshotted tables, not the whole database.
7. **Denied paths** (`COMPANY_STATEMENT_ACCEPT_DENIED`). The not found and sign-in answers are checked in HTML and JSON; the bad periods and the POSTs in JSON only:
   - StudentHub finance, the recruiter, Outside Co's owner, a person, Sultan Kids' finance on Sultan Co's statement and Sultan Co's own finance on Sultan Kids' statement get 404, with the same bytes as a company that does not exist;
   - StudentHub's admin and staff on StudentHub's own statement (`/organization/root/statements`) get the same 404, because operator organizations are never billed;
   - an end before the start, 367 days, 30 February, a date before 2000 and a word for a date get 400 `invalid_period`; 366 days is allowed;
   - signed out and an unknown session get the same 401;
   - a POST from the owner, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The hashes of the ten snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-invoices-http.test.ts` and the statement cases of `packages/db/test/postgres-billing-transfer-invoice-reads.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's company statement on real rows;
   - documents issued on different days (every fixture document is issued today; the window arithmetic across days is covered only by the after and before windows);
   - the imported data shape;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-company-statement-acceptance.test.ts` (tokens `COMPANY_STATEMENT_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/company-statement-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a lifecycle assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - count today's movements in the opening balance;
    - list movements after the window;
    - order a day's movements by invoice number alone;
    - count payments as credit notes;
    - leave credit notes out of the closing balance;
    - count an invoice whose transfer went back to draft;
    - count an invoice voided by a relock;
    - let a grant on the company reach its sub-companies;
    - show payments and credit notes as additions;
    - let StudentHub finance read as company finance;
    - let a recruiter read the company's statement;
    - read StudentHub itself as a company;
    - allow a period longer than 366 days;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-statement-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/company-statement-acceptance-mutations.mjs`: 14/14 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
