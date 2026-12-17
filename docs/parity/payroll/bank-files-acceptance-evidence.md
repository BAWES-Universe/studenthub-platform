# A-19 Finance bank files, built half: synthetic acceptance evidence

This is synthetic acceptance evidence for the part of row A-19 that is built, against fixtures. It is **not release verification**. Row A-19 stays "open" in the release matrix: making, downloading and sending a bank file, each bank's format, the debit account and the approval steps are not built, and this evidence does not cover them.

It has the same shape as the A-18 Finance transfers evidence (`transfers-acceptance-evidence.md`), including GPT's strict mutant verdict, with each mutant pinned to its expected assertion. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-19, `/finance/bank-files`. StudentHub's own Finance opens Bank files. They see:
   - the salary transfers a bank file is for, by stage: waiting for a bank file (locked, the default), sent to the bank (payment sent), received and being paid out (distributing), newest period first;
   - for one transfer, its prepared bank file manifests (`/finance/bank-files/transfers/:id`), newest first, 20 a page, continued with `?after=<batch id>`: when each was prepared (Kuwait time), at which transfer version, its line count, total and digest, whether it was voided and why, whether its payees are frozen and its file facts set.

   Neither page shows a line, a person, an account number, a bank code or a beneficiary name, and neither prepares, voids or freezes anything.
2. **Revision:** main at `7c62f7a6`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /finance/bank-files[?stage=…&page=…]` and `GET /finance/bank-files/transfers/<id>[?after=<batch id>]`, in HTML and JSON, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `bank_files_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. The suite asserts it starts with no grant, no transfer and no manifest.
   - Each test registers the login runtime's close as soon as the runtime is created, before the gateway is built, then the server's close. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Organizations:** root is StudentHub (the operator). Sultan Co sits under it, with its sub-company Sultan Kids. Outside Co is outside StudentHub.
   - **Transfers,** moved through the pay lane's own lifecycle (`TransferLifecycleService` over `PostgresTransferLifecycleStore`):
     - Sultan Co: August received and being paid out; September sent to the bank; October locked, with two lines (Amal and Badr); a December draft; July locked, prepared, then deleted.
     - Sultan Kids: November locked, with no manifest.
     - Outside Co: November locked.
   - **Manifests,** through the pay lane's own `PostgresBankFileBatchStore` with the production gate and per-company rule:
     - October: 21 manifests prepared and each voided in error, then a live one whose payees are frozen from the two people's synthetic bank details (published test IBANs, made-up names and bank). That is 22 manifests, so the page runs to a second page.
     - July: one manifest, prepared before the transfer was deleted.
     - No file facts are set on any manifest: no bank format is approved, so none can be.
   - **Readers:** StudentHub Finance (root, subtree); StudentHub admin and staff without finance (root, subtree); finance on root scoped to itself only; Sultan Co's own finance user; a person with no grant.
   - **Authorization under test** is only the real wiring: the central gate `operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE)` and the per-company rule `transferInvoiceVoidDecision`, inside `PostgresFinanceTransferReads` and `PostgresBankFileBatchStore.summaries`.
6. **Normal path** (`BANK_FILES_ACCEPT_NORMAL`):
   - Every 200 answer goes through one helper. It asserts `no-store` and checks the whole body for a NEVER list: both IBANs, both beneficiary names, both people's names, the bank's SWIFT code, October's own line amounts (1.250, 0.750), the line id prefix and Outside Co. The two amounts are matched as whole amounts, never inside a longer number or a timestamp (an instant such as `…:21.250Z` holds `1.250` as text): in the text, with no digit or point before and no digit after, so a JSON string, a compact JSON number and a table cell all count; and in every JSON answer, also on the parsed values, where a number equal to the amount (written 1.25 or 1.250) or a string holding it counts. At load the suite checks both matchers: they find a JSON string, compact JSON numbers and table cells, and find neither a timestamp nor a longer number.
   - **Stages, in JSON:**
     - waiting is November (Sultan Kids) then October (Sultan Co), and is the default;
     - sent is September;
     - paying is August;
     - a page past the end is empty.

     The draft, the deleted July transfer and Outside Co's appear on none.
   - **The list's HTML:** the waiting table body is matched whole, two rows, each linking to the transfer, its bank payments and its prepared files. The stage tabs are matched whole, and so is the sentence saying a bank file can't be made yet.
   - **October's prepared files, in JSON:**
     - The first page has 20 manifests and a cursor; the second has 2 and no cursor. Together they are every manifest once, newest first.
     - Each summary has exactly its ten fields.
     - The live manifest: 2 lines, 2.000 KWD, its stored digest, not voided, payees frozen for 2, no file facts. Every other manifest is voided as prepared in error.
   - **October's prepared files, in HTML:**
     - The first two rows of the newest page, and both rows of the second page, are matched whole. Each expected row is built from that manifest's own stored `prepared_at`, `voided_at` and `frozen_at`, formatted in Kuwait time.
     - The Older and Newest links are checked.
   - **Other transfers:**
     - September says "No file has been prepared for this transfer."
     - The deleted July transfer's page answers 200 with its one manifest, `transferDeleted: true`, and the sentence saying it was deleted.
   - **Not found for Finance (404, exactly `{"error":"not_found"}`):** Outside Co's transfer, an unknown transfer, a cursor naming July's manifest on October's page, and an unknown cursor.
   - The ten watched tables hash unchanged across the test: `pay_transfers`, `pay_transfer_lines`, `organizations`, `organization_profiles`, `grants`, `login_sessions`, `pay_bank_file_batches`, `pay_bank_file_batch_lines`, `pay_bank_file_payee_freezes`, `candidate_bank_details`.
7. **Denied paths** (`BANK_FILES_ACCEPT_DENIED`), in HTML and JSON:
   - The not-found answer is pinned once, from Finance asking for an unknown transfer, and its format is asserted: `no-store`, and either a `text/html` page with `<main><h1>Not found</h1><p>This page does not exist.</p></main>` or `application/json` exactly `{"error":"not_found"}`.
   - These get 404 with those same bytes: admin, staff, finance scoped to itself, Sultan Co's own finance user and the person. Each is checked on the list, the sent stage, October's prepared files and its second page.
   - **Sign in:** signed out gets 401, `no-store`: in HTML a page with `<p>Sign in to see bank files.</p>`, in JSON exactly `{"error":"unauthorized"}`. An unknown session gets the same status and body as signed out; its headers are not checked separately.
   - **Bad requests**, all 404 with the same bytes, for Finance too:
     - on the list: an unknown stage, `page=0`, a repeated stage and an unknown parameter;
     - paths: `/finance/bank-files/transfers` with no id, an unknown sub-path, a transfer id that does not decode, and a path past the transfer id;
     - on October's page: a cursor that is not a batch id, two cursors, and a `page` parameter.
   - **Other methods:** POST, PUT and DELETE, sent as JSON requests, same-origin or cross-site, by Finance and by the person, get 405 with `Allow: GET`.
   - The ten watched tables named above hash unchanged across the denied test.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-finance-bank-files-http.test.ts` and `packages/db/test/postgres-billing-bank-file-batches.test.ts`.
9. **Still needed:**
   - everything in A-19 that is not built: preparing, voiding and freezing from the gateway, each bank's approved format, the debit account context, stored file bytes, and retrieving and sending a bank file (bank file contract, sections 6 and 7);
   - legacy parity against legacy's payables and transfer files on real rows;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-finance-bank-files-acceptance.test.ts` (tokens `BANK_FILES_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/finance-bank-files-acceptance-mutations.mjs`.
  - **What counts as killed:** the child exits normally with status 1, exactly one test fails, that test is the named one, its TAP record is `failureType: 'testCodeFailure'` with an assertion error, and the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the payee freeze's `before` assertion) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list sent transfers as waiting;
    - show a deleted transfer on the list;
    - show the oldest prepared file first;
    - never offer an older page of prepared files;
    - continue after another transfer's prepared file;
    - hide that the transfer was deleted;
    - show a voided file as live;
    - show frozen payees as not frozen;
    - drop the older link;
    - settle a company outside StudentHub;
    - let a self-scoped finance grant through the gate;
    - let anyone through the central gate;
    - accept any query on the list;
    - accept any query on the prepared files page;
    - answer signed-out callers as not found;
    - answer a POST like a GET.
  - **Not used, equivalent:** accepting any cursor in the gateway. The store checks the cursor's form again and answers not found, so that mutant changes no answer.
- Commands, with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-bank-files-acceptance.test.js`: 2/2, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/finance-bank-files-acceptance-mutations.mjs`: 16/16 killed, control not counted
  - 0 leftover `bank_files_acceptance_%` databases
- Both files are registered in `tools/test-runner/baseline.json`.
- No product source, routes, wiring, packages, migrations or matrix row changed. No production data, credentials or hosts are used.
