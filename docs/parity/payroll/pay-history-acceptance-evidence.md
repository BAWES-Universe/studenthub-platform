# C-14 a person's own pay: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-14 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the other pay acceptance evidence (#934, #948, #958, #964): GPT's strict mutant verdict, the shared disposable database, and every HTML page checked whole. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** C-14, `/pay`. A signed-in person opens My pay. They see:
   - their own pay lines that were paid out (the line is paid and its transfer is distributing or complete), newest period first, ten a page;
   - each such line on its own page, with the worked time and their own hourly rate when the line came from an hourly contract.

   Only the person's side is shown. The company's amount, the transfer cost and the line note never leave. Nobody reads another person's pay here, StudentHub's own staff, admins and finance included.
2. **Revision:** main at `422fa122` (built on `52ad5e97`; no billing, payroll, gateway billing or wiring source changed between them). The suite was rerun at the PR head on `422fa122`; the mutation run was on `52ad5e97`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /pay[?page=n]` and `GET /pay/<line>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no transfer and no line.
   - Organizations: root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids. Shops: Avenues (Sultan Co), Marina (Sultan Kids).
   - Transfers move through the pay lane's own lifecycle, with a fixture-only policy that lets the suite move its own transfers. A line's paid flag is set directly as fixture once the company has paid; in production the bank result files set it, which their own suites cover.
   - **Amal's paid-out lines (13):**
     - Sultan Co, September (payment received): two paid lines in one transfer. Avenues, 1.250, 5 h 15 min at 0.250 an hour. Marina, 0.900, no worked time. They share a period, so the line id breaks the tie.
     - Sultan Kids, October: complete and paid, 2.000, 12 h at 0.300.
     - Ten older paid months at Sultan Co, Avenues, 0.100 each.
   - **Not Amal's to see:**
     - an unpaid line in September;
     - a paid line of a transfer that is only locked;
     - a paid line of a transfer that was locked and then deleted (the lifecycle deletes only draft, cancelled or locked transfers, so a deleted transfer is never paid out);
     - Badr's paid September line.
   - Every company amount (4.666 to 9.111), Badr's amount (3.777) and the line note are distinct values, so the suite can prove none of them reaches Amal.
   - **Personas:** Amal, Badr, a person with no pay, and an operator admin holding admin, finance and staff at subtree on root.
   - **Authorization under test** is only the real wiring: the session's own person id, nothing else.
6. **Normal path** (`PAY_HISTORY_ACCEPT_NORMAL`):
   - **List:**
     - 13 lines in exactly the expected order: Sultan Kids' October, both September lines (highest line id first), then the ten older months.
     - Page 1 has 10 and page 2 has 3, with `pageCount` 2 and `total` 13.
     - Page 3 is past the end: empty, still `pageCount` 2.
     - September's two entries and Sultan Kids' entry are exact (company, store, period, currency, amount, status). The older ten are exact on company, store and amount.
   - **Detail:**
     - The Avenues line equals its entry plus 5 h 15 min at 0.250.
     - Sultan Kids' line equals its entry plus 12 h at 0.300.
     - The Marina line has no worked time.
   - **Not found (404):** the unpaid line, the locked transfer's paid line, the deleted transfer's line, Badr's line, an unknown id, an over-long id and an extra path segment.
   - **Pages:** `?page=0`, `01`, `-1`, `x` and `1000000` are 404.
   - **Each person sees only their own:** Badr sees exactly his one line. The person with no pay and the operator admin each see an empty first page.
   - **Person's side only:** none of these appear in any of Amal's JSON answers or anywhere in the whole of each HTML page:
     - the fields `companyTotal`, `company_total`, `transferCost`, `calculation` and `personId`;
     - any company amount, Badr's amount or name, and the note.

     Each HTML page is also asserted 200 and `no-store`. The pages checked are page 1, page 2 and the Avenues line.
   - **HTML,** matched on whole cells:
     - the Sultan Kids and September-at-Avenues rows, each with its Details link;
     - "Page 1 of 2" with the Older link;
     - on page 2, "Page 2 of 2" with Newer and no Older;
     - on the line page, the worked time, rate, amount and status.
   - The eight tables the pages and sign-in read are hashed before and after, and the hashes match. "Unchanged" means those eight snapshotted tables.
7. **Denied paths** (`PAY_HISTORY_ACCEPT_DENIED`), in HTML and JSON:
   - Amal on Badr's line, and Badr, the person with no pay and the operator admin on Amal's line (the admin also on Badr's), get 404 with the same bytes as a line that does not exist;
   - signed out and an unknown session get the same 401 on the list, page 2 and a line;
   - a POST from Amal, the admin or the person with no pay, same-origin or cross-site, gets 405 `Allow: GET`. These POSTs are sent asking for JSON only; the HTML form of the refusal is not checked.

   The hashes of the eight snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-pay-history-http.test.ts` and `packages/db/test/postgres-billing-pay-history-reads.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's salary pages on real rows;
   - the imported pay history shape (M-5 is separate);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-pay-history-acceptance.test.ts` (tokens `PAY_HISTORY_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/pay-history-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a lifecycle assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list the oldest period first;
    - break a same-period tie the other way;
    - show an unpaid line;
    - count a locked transfer as paid out;
    - show the company's amount as the person's;
    - round the page count down;
    - put eleven on a page;
    - drop the worked time;
    - show a rate other than the person's own;
    - accept any number as a page;
    - never offer an older page;
    - let a person open anyone's paid line;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-pay-history-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/pay-history-acceptance-mutations.mjs`: 13/13 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
