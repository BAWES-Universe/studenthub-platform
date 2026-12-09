# A-20 Finance settled: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-20 stays "built" in the release matrix until the separate release check signs it off. The built note's open parts (the admin read-only and finance read-settled reader, expense views, deployment and live acceptance) stay open.

It follows the same shape as the A-31 (#921) and A1 (#920) evidence. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-20, `/finance/settled`. StudentHub's own Finance (a finance grant at subtree on the operator organization) opens Settled. They see every StudentHub company's balance per currency (invoiced, paid, credited, still owed, all time) and the transfer invoices of every such company, newest first, 100 a page, filtered by unpaid, paid or credited. They can open one company's balances on its own page.
2. **Revision:** main at `6cbb855c` when built. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:**
   - `GET /finance/settled`, `GET /finance/settled?status=…&page=…` and `GET /finance/settled/<company>` go through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`.
   - Cookie sessions are in `login_sessions`. They are put there by `PostgresLoginStore.sessions.put`, because the fixture has no identity provider.
   - The settled reads and the renderer are never called directly.
5. **Fixture:**
   - The suite migrates a fresh PostgreSQL schema of its own (`search_path` in the connection's `options`) and drops it afterwards. The gateway runs over the same schema. Every company, invoice and grant is therefore the suite's own, and every figure is asserted exactly, with no root-admin guard needed.
   - Organizations: root is StudentHub; Sultan Co sits under it with its sub-company Sultan Kids; Gone Co sits under root; Outside Co is outside StudentHub.
   - Invoices are issued by locking transfers through the pay lane's own lifecycle (`TransferLifecycleService` over `PostgresTransferLifecycleStore` with `PostgresTransferInvoiceEffects`). They are paid by `payment_received` and credited through `PostgresTransferInvoiceVoids.credit` as central Finance. Nothing is written in its final state.
   - **Fixture-only lifecycle policy.** The lifecycle policy lets the suite move its own transfers. It only builds the fixture and says nothing about who may lock or pay.
   - **Authorization under test.** Who may read is decided only by the real gateway wiring: `operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, "finance")`, then the per-company settle decision. The suite never stubs it.
   - Documents:
     - September: one Sultan Co transfer with lines at Sultan Co (4.000) and Sultan Kids (2.500), paid;
     - October: Sultan Co 3.000, credited;
     - November: Sultan Kids 1.250, unpaid; Sultan Co 0.500, locked then unlocked (so not due); Outside Co 9.000; Gone Co 0.750, unpaid, after which Gone Co is deleted;
     - August: 96 Sultan Co invoices of 0.001, unpaid, so the list runs to a second page.
6. **Normal path** (`SETTLED_ACCEPT_NORMAL`):
   - Balances, by company name: Gone Co 0.750 invoiced and owed; Sultan Co 7.096 invoiced, 4.000 paid, 3.000 credited, 0.096 owed; Sultan Kids 3.750 invoiced, 2.500 paid, 1.250 owed. Outside Co and the unlocked invoice appear nowhere. Gone Co is reported as deleted.
   - Invoices: 101 in all, 100 on page 1 (with `more`) and 1 on page 2, never overlapping, and in exactly the reverse of the order they were issued (newest first, including the `issued_at` tie-break within one invoice date). The five named invoices have exact company, total, status and credit. Paid invoices carry a payment date.
   - Filters: credited is only the credited invoice (whatever its payment status); paid is the two paid ones; unpaid is the 98 unpaid ones, credited excluded. These are 404: an unknown status, page 0, a repeated parameter, an unknown parameter.
   - Each company's own page returns exactly its balance and whether it is deleted. Outside Co, the operator organization, an unknown id and a query string are 404.
   - The HTML is matched on whole cells: both live balances with their links, Gone Co named "(deleted company)" without a link, the credited invoice's credit note and date, a paid invoice row, and the Older link. Outside Co is absent.
   - The ten tables the page reads are hashed by row count and content before and after, and the hashes match.
7. **Denied paths** (`SETTLED_ACCEPT_DENIED`): on the page, a filtered page and a company page, in HTML and JSON:
   - the operator admin without finance, operator staff, finance on the operator organization scoped to itself only, a company's own finance user and a person with no grant get 404, with the same bytes as a company page that does not exist;
   - signed out and an unknown session get the same 401 sign-in answer;
   - a POST from Finance, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The table hashes are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-finance-settled-http.test.ts` and `packages/db/test/postgres-billing-finance-settled.test.ts`.
9. **Still needed:**
   - legacy parity of balances against legacy's settled figures on real rows;
   - the imported data shape;
   - the admin read-only and finance read-settled reader, and expense views (built note);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-finance-settled-acceptance.test.ts` (tokens `SETTLED_ACCEPT_*`), in the existing `npm run test:db` group by its `postgres-` name.
- Mutations: `packages/db/test/finance-settled-acceptance-mutations.mjs`. Each mutant rewrites one built module. It counts as killed only when:
  - the child exits normally with status 1, with no signal and no spawn error;
  - exactly one test fails, and it is the named test;
  - that test's own TAP record says `failureType: 'testCodeFailure'` with `ERR_ASSERTION` / `AssertionError`.

  A setup or hook failure, a timeout or any other failure is refused. A harness control breaks the fixture (the credit note is refused, so `before` fails its own assertion), checks that it is reported as `hookFailed`, and checks that the verdict does not count it. The mutants:
  - file a credited invoice under its payment status;
  - leave credit notes out of the balances;
  - list an unlocked transfer's invoice as due;
  - forget that a company was deleted;
  - list the oldest issued invoice first;
  - never offer an older page;
  - show the first page again as the second;
  - link a deleted company's closed invoices page;
  - accept a repeated filter;
  - settle a company outside StudentHub;
  - let a self-scoped finance grant through the gate;
  - let anyone through the central gate;
  - gate on the operator admin role;
  - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-settled-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/finance-settled-acceptance-mutations.mjs`: 14/14 killed
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
