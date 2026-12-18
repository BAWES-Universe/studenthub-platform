# F5 bank result files: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**, and it does not switch Apply on: every deployment keeps `BILLING_BANK_RESULTS_APPLY` unset until a sanitized native AUB result file and KFH transfer report have been read and checked by this reader. The apply journey here runs a gateway of its own with Apply on, as such a deployment would. The workbooks are generated in the suite from the AUB result columns, not taken from a bank.

It has the same shape as the A-19 bank files and company invoices evidence, including GPT's strict mutant verdict, the shared disposable database, the cleanups stack and one helper for every 200 answer. It does not approve dispatch, parity, activation or release. The older store-level suite (`postgres-pay-bank-results-acceptance.test.ts`, #732) is unchanged.

## Template

1. **Journey:** StudentHub's own Finance opens Bank result files (`/finance/bank-results`), uploads the result file the bank returned after a salary transfer, opens it to see what applying it would do, row by row, and, once Apply is switched on, applies exactly that outcome. Held rows change nothing; Finance finds them, and each line's payment, from the ordinary pages: Held bank rows (`/finance/bank-results/held`) and a transfer's pay status (`/finance/bank-results/transfers/<id>`). A transfer completes when its last line is paid.
2. **Revision:** main at `9fa366af`. The suite and the mutation run below are on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points**, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions` put there by `PostgresLoginStore.sessions.put`:
   - `GET` and `POST` (multipart upload) `/finance/bank-results`;
   - `GET /finance/bank-results/<id>`, and `POST /finance/bank-results/<id>/apply` (a `review` identity as a form or JSON);
   - `GET /finance/bank-results/held` and `GET /finance/bank-results/transfers/<id>`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `bank_results_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateways use only that database. The suite asserts it starts with no grant and no bank result file. Teardown closes the login store and drops the database in a `finally`.
   - Each test registers the login runtime's close as soon as the runtime is created, before the gateway is built, then the server's close. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Organizations:** root is StudentHub. Sultan Co sits under it. Outside Co is not under StudentHub.
   - **Transfers,** moved through the pay lane's own lifecycle (lock, then payment received) with a fixture-only policy: October for Sultan Co with Amal's line (12.500 KWD) and Badr's (20.000 KWD); November for Outside Co with Omar's line (7.000 KWD).
   - **Workbooks:** AUB result files written by `write-excel-file`, a title row, the AUB header, then one SUCCESS row per bank reference and line.
   - **People:** StudentHub Finance (finance on root, at subtree); StudentHub admin; finance on root scoped to root itself; Sultan Co's own finance; a person with no grant.
   - **Authorization under test** is only the real wiring: the page and store gate `operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE)`, and the per-transfer rule `bankResultLifecyclePolicy` over `transferInvoiceVoidDecision`, with `complete` run through the pay lifecycle inside the apply.
6. **Watched tables:** `bank_result_files`, `bank_result_rows`, `bank_result_confirmations`, `pay_transfers`, `pay_transfer_lines`, `pay_transfer_lifecycle_history`, `transfer_invoice`, `organizations`, `principals`, `grants`, `login_sessions`, `candidate_bank_details`. Each is hashed with its row count.
7. **Preview, Apply off** (`BANK_RESULTS_ACCEPT_PREVIEW`):
   - Every 200 answer goes through one helper that asserts `no-store` and checks the whole body for a NEVER list: the lines' note, and Amal's and Badr's IBANs and beneficiary names. Those bank details are seeded in `candidate_bank_details` (a watched table), and the setup asserts they are stored, so each absence check has a real value to miss.
   - Before any upload the list says no file yet and shows the upload form, AUB and KFH, matched whole; the JSON is `{"files":[]}`.
   - A browser upload answers 303 to the new file's page. The same bytes again, as JSON, answer 200 `{"kind":"duplicate_file","fileId":<the first>}`. Only `bank_result_files` changes, and the file is stored as Finance's, pending.
   - The file's JSON is matched whole except the upload instant and the review identity: two rows, no recorded decisions, and a preview that pays Amal's line (row 3, its transfer and reference) and holds the unknown line as unmatched (row 4), completing no transfer. The review identity is 64 hex.
   - The file's HTML: the file line from the stored upload time, "marks 1 line paid and completes 0 transfers", both rows matched whole, the "not switched on yet" sentence, and no apply form. The list row is matched whole, not applied yet.
   - An apply with the reviewed identity answers 409, `no-store`, exactly `{"error":"apply_disabled"}`.
   - Across previews, pages and the refused apply, the twelve tables hash unchanged and no line is paid.
8. **Apply on** (`BANK_RESULTS_ACCEPT_APPLY`):
   - File A (Amal, and an unknown line): the page's apply form carries the review it shows. An apply of any other identity answers 409 with `review_changed` and exactly the fresh review, and writes nothing. The reviewed apply answers 303 to the file; only Amal's line is paid; October stays `distributing`; and only `bank_result_files`, `bank_result_rows`, `bank_result_confirmations` and `pay_transfer_lines` change. The applied page gives the stored apply time and links Amal's line to its transfer, with no apply form. Applying again answers 409, exactly `{"error":"already_applied"}`, and the twelve watched tables hash unchanged (the stored apply time included).
   - File B reuses Amal's bank reference for Badr: the row is held as `reference_conflict`, naming both lines. Applying it answers 303, pays nothing, and changes only `bank_result_files` and `bank_result_rows` (snapshot taken just before the apply).
   - **Held rows:** the JSON lists file B's row then file A's unmatched row (newest first), each with its reference and lines; the HTML rows are matched whole, with each line linked to its transfer and whether it is paid now.
   - **Transfer pay status:** Amal paid by file A row 3 (reference REF-A), and named by file B's held row; Badr unpaid, held by file B row 3. The HTML rows for both are checked.
   - File C pays Badr with a new reference: its preview says October completes; after the apply Badr is paid and October is `complete`, and only the six bank result and transfer tables change (files, rows, confirmations, transfers, lines and lifecycle history); no invoice, company, person, grant, session or bank detail.
   - Outside Co's file uploads, but its preview is refused (`{"kind":"refused","code":"forbidden"}`), the page says "You can't settle the transfers in this file.", and an apply answers 403 exactly `{"error":"forbidden"}` with the twelve tables unchanged.
9. **Denied paths** (`BANK_RESULTS_ACCEPT_DENIED`):
   - The not-found answer is pinned once per format from Finance asking for a missing file, with its format asserted: `no-store`, and a `text/html; charset=utf-8` page with `<main><h1>Not found</h1><p>The page could not be found.</p>` or `application/json` exactly `{"error":"not_found"}`.
   - Admin, finance on root itself, Sultan Co's own finance and the person get 404 with those same bytes, in HTML and JSON, on the list, a file, the held rows, a transfer's pay status, an upload and an apply.
   - **Sign in:** signed out gets 401: in HTML a page with `<p>Sign in to see bank result files.</p>`, in JSON exactly `{"error":"unauthorized"}`. An unknown session gets the same status and body; its headers are not checked separately.
   - **Another site:** an upload and an apply from another origin, by Finance, answer 403 exactly `{"error":"forbidden"}`.
   - **Bad requests,** by Finance: a file that is not a workbook (422 `unreadable`), an AUB file uploaded as KFH (422 `missing_headers`), a workbook with no rows (422 `no_rows`), a post that is not a multipart upload (400 `invalid_request`), an apply without a 64-hex review (400 `invalid_request`).
   - **Methods:** DELETE on the list (`Allow: GET, POST`), POST on a file and on the held rows (`Allow: GET`), GET on apply (`Allow: POST`), each 405.
   - The twelve watched tables hash unchanged across the denied calls (measured after the test's own upload).
10. **Existing paths, run unchanged:** `apps/gateway/test/billing-bank-results-http.test.ts`, `packages/db/test/postgres-billing-bank-results.test.ts` and `packages/db/test/postgres-pay-bank-results-acceptance.test.ts`.
11. **Still needed:** a sanitized native AUB result file and KFH transfer report read by this reader (the condition for switching Apply on), the KFH format end to end, unpaid and failed rows from a bank, the paid notice to the person (the comms lane's feed, covered by #732), a real browser check, and the operator's sign-off.

## Output and run

- Test: `packages/db/test/postgres-finance-bank-results-acceptance.test.ts` (tokens `BANK_RESULTS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/finance-bank-results-acceptance-mutations.mjs`.
  - **What counts as killed:** the child exits normally with status 1, exactly one test fails, that test is the named one, its TAP record is `failureType: 'testCodeFailure'` with an assertion error, and the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (its lifecycle step expects an outcome it never gets) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - apply while Apply is off;
    - show the apply form while Apply is off;
    - commit a preview;
    - answer a repeated upload as a new file;
    - answer a browser upload in JSON;
    - apply an outcome other than the one reviewed;
    - apply a file twice;
    - pay a line with a bank reference that already paid another;
    - never complete a transfer;
    - complete a transfer with an unpaid line (the lifecycle refuses it, so file A's page no longer answers 200);
    - settle a company outside StudentHub;
    - list held rows oldest first;
    - show a held line's paid flag inverted;
    - let finance on StudentHub itself through the file gate;
    - skip the page's own gate before an upload;
    - answer signed-out callers as not found;
    - accept a post from another site;
    - accept a POST on a file page;
    - accept an apply without a review identity.
- Commands, with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-bank-results-acceptance.test.js`: 3/3, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/finance-bank-results-acceptance-mutations.mjs`: 19/19 killed, control not counted
  - 0 leftover `bank_results_acceptance_%` databases
- Both files are registered in `tools/test-runner/baseline.json`.
- No product source, routes, wiring, packages, migrations or matrix row changed. No production data, bank files, credentials or hosts are used.
