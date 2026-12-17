# Company invoices, invoice and receipt PDFs, and the Finance void: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The journey has no release matrix row of its own: the statement (O-14) and transfers (O-13) pages link to it, and it was built as I3 (list and PDF, #635) and F4.7 (void with a credit note, #676, #681, #682). No matrix row changes.

It has the same shape as the O-14 statement and A-19 bank files evidence, including GPT's strict mutant verdict, the shared disposable database, the cleanups stack and one helper for every 200 answer. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey:** a company's own readers open Invoices (`/organization/invoices/<org>`). They see each standing invoice billed to the company and to each sub-company their grants also cover, newest first: its number, the company billed, the transfer, the issue date, the amount, whether it is paid (and on which day) and, once voided, the credit note that voided it. Each has a PDF: an invoice while unpaid, a receipt once paid. StudentHub's own Finance sees the same list without documents and voids an invoice with a credit note, giving a reason.
2. **Revision:** main at `14a3e58d`. The suite and the mutation run below are on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points**, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions` put there by `PostgresLoginStore.sessions.put`:
   - `GET /organization/invoices/<org>`, in HTML and JSON;
   - `GET /organization/invoices/<org>/<number>.pdf`;
   - `POST /organization/invoices/<org>/<number>/void`, as a form or JSON, same-origin only.

   `BILLING_BANK_INFO` is set to synthetic bank details, so the PDF's bank block can be checked.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `invoices_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. The suite asserts it starts with no grant, no invoice and no credit note. Teardown closes the login store and drops the database in a `finally`.
   - Each test registers the login runtime's close as soon as the runtime is created, before the gateway is built, then the server's close. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Organizations:** root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids. Outside Co is another company under root. Shops: Avenues (Sultan Co), Marina (Sultan Kids), Elsewhere (Outside Co).
   - **Invoices** are issued, paid, voided and reissued by the pay lane's own lifecycle and its invoice effects, with a fixture-only policy that lets the suite move its own transfers. One is credited in the fixture by the credit-note store (`PostgresTransferInvoiceVoids`) as StudentHub Finance. All in KWD unless said:
     - September: Avenues 4.000 (billed to Sultan Co) and Marina 2.500 (billed to Sultan Kids), locked, then payment received.
     - October: 3.000, locked and unpaid.
     - A second October: 1.250, locked, then credited in the fixture.
     - A third October: 2.750, locked and unpaid; the void test voids it.
     - August: locked at 8.888, unlocked, changed to 5.555 and locked again. The 8.888 invoice is voided by the relock and a 5.555 one is issued.
     - July: locked at 6.666 and unlocked. Its invoice is no longer payable.
     - November: a draft at 7.777, never invoiced.
     - Sultan Kids: a locked 1.500 in USD.
     - Outside Co: a locked 9.000.
   - **Kuwait midnight:** every invoice is stamped with the database's Kuwait date. The suite reads that date before the first invoice and after the last; if they differ, it drops the database and builds it again, up to three times. Each rendered date is taken from that row's own stored value (issue date, payment date, credit note date), never from a shared `today`. A credit note issued in the void test is checked against the date read just before and just after the post.
   - **Readers:** Sultan Co's owner at subtree; Sultan Co's finance on Sultan Co itself only; Sultan Kids' finance; StudentHub staff and admin at subtree on root.
   - **Voids:** StudentHub Finance (finance on root at subtree). One more person holds both Sultan Co's finance on Sultan Co alone and StudentHub Finance on root.
   - **Refused:** StudentHub finance scoped to root itself only, a recruiter at Sultan Co, Outside Co's owner, and a person with no grant.
   - **Authorization under test** is only the real wiring: `transferInvoiceReadDecision` for reading and `transferInvoiceVoidDecision` for voiding, both over `DEFAULT_OPERATOR_ORG_IDS`, and the store's own decision inside the credit's transaction.
6. **Watched tables:** `transfer_invoice`, `transfer_invoice_credit`, `billing_sequence`, `pay_transfers`, `pay_transfer_lines`, `organizations`, `organization_profiles`, `organization_deletions`, `principals`, `grants`, `login_sessions`. Each is hashed with its row count.
7. **Normal path** (`COMPANY_INVOICES_ACCEPT_NORMAL`):
   - Every 200 page and JSON answer goes through one helper that asserts `no-store` and checks the whole body for a NEVER list: the person paid, the lines' own amounts and note, the fixture's credit reason, the 7.777, 6.666, 8.888 and 9.000 amounts, and Outside Co and its shop. Every PDF's drawn text is checked against the same list.
   - **JSON, whole answers:**
     - the owner, staff and admin get exactly the seven standing invoices of Sultan Co and Sultan Kids, newest first, each with exactly its twelve fields;
     - Sultan Co's finance gets Sultan Co's five only; Sultan Kids' finance gets Sultan Kids' two only;
     - the credited invoice names its credit note and date.

     The invoice a relock replaced, the one whose transfer went back to draft, the draft and Outside Co's appear for no one.
   - **The owner's HTML:** the heading and the column header are matched whole (a document column, no void column), every row is matched whole with its PDF link (Invoice or Receipt), there is one row per standing invoice, and no void form appears.
   - **One who reads Sultan Co and voids every company:** the JSON is Sultan Co's invoices in full and Sultan Kids' with only the nine fields a voider sees. In HTML, Sultan Co's rows have the PDF link and a void form (none on the credited one); Sultan Kids' rows have a void form and no PDF link.
   - **PDFs,** each a `no-store` attachment named `studenthub-invoice-<number>.pdf` or `studenthub-receipt-<number>.pdf`, with a matching length and a PDF header:
     - the unpaid October invoice: its number, transfer, issue date, payment terms, amount due, period, and the bank block with the synthetic account;
     - the paid September receipt: its payment date and amount paid, and no bank block or payment terms;
     - the credited invoice: "Voided by credit note … on …", the amount invoiced, and no bank block or payment terms;
     - Sultan Kids' finance opens its receipt through its own page; staff open Sultan Kids' dollar invoice through Sultan Co's page.
   - The eleven watched tables hash unchanged across the test.
8. **Void path** (`COMPANY_INVOICES_ACCEPT_VOID`), as StudentHub Finance:
   - The void list in JSON is every standing invoice with exactly the nine voider fields. In HTML the column header is matched whole (a void column, no document column), every row is matched whole with its form (none on the credited one), and no `.pdf` link appears.
   - **Refused with nothing written** (the eleven tables hash unchanged): a cross-site post (403, exactly `{"error":"forbidden"}`); an empty, blank, two-line or 501-character reason, or none (400, exactly `{"error":"invalid_reason"}`); a JSON body that is not an object (400, exactly `{"error":"invalid_request"}`).
   - **The form void** of the 2.750 invoice answers 303 to the list, `no-store`. Its credit note is stored with the company, currency, full total, the reason and the actor, numbered in the invoice series after every invoice already issued, and dated the day it was issued. The invoice row keeps every field and becomes void as `credited`.
   - **Voiding again** answers 200 `{"kind":"already_credited","creditNumber":<the first>}`, and the eleven tables hash unchanged.
   - **A paid receipt** (Sultan Kids' September) is voided by JSON with a reason of exactly 500 characters, each outside the Basic Multilingual Plane, so 1,000 UTF-16 units: 201 with exactly `kind` and `creditNumber`. The credit note is billed to Sultan Kids for 2.500 with that reason; the receipt stays paid and becomes void as `credited`.
   - Across the void test, only `transfer_invoice`, `transfer_invoice_credit` and `billing_sequence` change: exactly two credit notes are added and no invoice is added or removed.
   - Afterwards the owner's rows name each credit note and its date, the voided invoice's PDF names its credit note and asks for no payment, and Finance's list offers no form on either.
9. **Denied paths** (`COMPANY_INVOICES_ACCEPT_DENIED`):
   - The not-found answer is pinned once per format, from a company that does not exist, and its format is asserted: `no-store`, and either a `text/html; charset=utf-8` page with `<main><h1>Not found</h1><p>The page could not be found.</p></main>` or `application/json` exactly `{"error":"not_found"}`. Every refusal below answers 404 with those same bytes.
   - **The list,** in HTML and JSON: the recruiter, Outside Co's owner and the person on Sultan Co; Sultan Co's finance on Sultan Kids; Sultan Kids' finance on Sultan Co; StudentHub finance scoped to root itself on Sultan Co; the owner on Outside Co; admin, staff and StudentHub Finance on StudentHub itself.
   - **The PDF,** in HTML and JSON: StudentHub Finance on the October invoice (it voids but never opens a document); the mixed reader on Sultan Kids' receipt through Sultan Co's page; the owner on the invoice a relock replaced, the one whose transfer went back to draft and Outside Co's; staff on Outside Co's through Sultan Co's page; Sultan Co's finance on Sultan Kids' receipt; Sultan Kids' finance on Sultan Co's invoice; the recruiter; and a number with month 13.
   - **The void,** as JSON: the owner, Sultan Co's finance, staff, admin, StudentHub finance scoped to root itself, the recruiter and the person on the October invoice; StudentHub Finance on the invoice whose transfer went back to draft, the one a relock replaced, Outside Co's through Sultan Co's page, an invoice through StudentHub's own page, and a number that is not an invoice number.
   - **Sign in:** signed out gets 401, `no-store`, on the list, the PDF and the void (same-origin): in HTML a page with `<p>Sign in to see your company&#39;s invoices.</p>` or `<p>Sign in to void an invoice.</p>`, in JSON exactly `{"error":"unauthorized"}`. An unknown session gets the same status and body as signed out; its headers are not checked separately.
   - **Cross-site void:** StudentHub Finance, the owner and a signed-out caller all get 403, exactly `{"error":"forbidden"}`.
   - **Other methods,** sent as JSON requests, same-origin, by the owner and by StudentHub Finance: POST and DELETE on the list and POST on the PDF get 405 with `Allow: GET`; GET and PUT on the void get 405 with `Allow: POST`.
   - The eleven watched tables hash unchanged across the denied test.
10. **Not reached:** the 409 `not_creditable` answer. Through the gateway it needs an invoice that stops being creditable between the page's own check and the store's (a race), so no single-request journey reaches it; the store's own Postgres test covers it.
11. **Existing paths, run unchanged:** `apps/gateway/test/billing-invoices-http.test.ts`, `packages/db/test/postgres-billing-transfer-invoice-reads.test.ts` and `packages/db/test/postgres-billing-transfer-invoice-voids.test.ts`.
12. **Still needed:** legacy parity against legacy's invoice and receipt PDFs on real rows, the per-rate hours breakdown legacy prints, a real browser check, and the operator's sign-off.

## Output and run

- Test: `packages/db/test/postgres-company-invoices-acceptance.test.ts` (tokens `COMPANY_INVOICES_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/company-invoices-acceptance-mutations.mjs`.
  - **What counts as killed:** the child exits normally with status 1, exactly one test fails, that test is the named one, its TAP record is `failureType: 'testCodeFailure'` with an assertion error, and the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the fixture's credit note expects a kind it never gets) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - list the oldest invoice first;
    - list an invoice whose transfer went back to draft;
    - list an invoice a relock replaced;
    - let a grant on the company reach its sub-companies;
    - link a PDF on an invoice the viewer may only void;
    - label a receipt as an invoice on the list;
    - print the bank block on a receipt;
    - name every PDF an invoice;
    - void from another site;
    - accept a reason on two lines;
    - count the reason in UTF-16 units;
    - forget an invoice was already credited;
    - answer a new credit note as a repeat;
    - answer a form void in JSON;
    - void an invoice the void list does not show;
    - let StudentHub finance read as company finance;
    - read StudentHub itself as a company;
    - let a recruiter read the company's invoices;
    - answer signed-out readers as not found;
    - answer a POST like a GET.
  - **Not used, equivalent through the gateway:** dropping the store's own void decision. The gateway checks the void list first, so the store's second check changes no answer here; the store's Postgres test covers it.
- Commands, with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-invoices-acceptance.test.js`: 3/3, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/company-invoices-acceptance-mutations.mjs`: 20/20 killed, control not counted
  - 0 leftover `invoices_acceptance_%` databases
- Both files are registered in `tools/test-runner/baseline.json`.
- No product source, routes, wiring, packages, migrations or matrix row changed. No production data, credentials or hosts are used.
