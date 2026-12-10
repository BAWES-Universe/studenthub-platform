# A-18 Finance transfers: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-18 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-20 evidence (#934, `settled-acceptance-evidence.md`), including GPT's stricter mutant verdict. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-18, `/finance/transfers`. StudentHub's own Finance (a finance grant at subtree on the operator organization) opens Transfers. They see:
   - the salary transfers of every StudentHub company, newest period first, 100 a page, optionally of one status;
   - each transfer's detail, with its lines;
   - each line on its own page.
2. **Revision:** main at `2b57e3b2` when built. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /finance/transfers[?status=…&page=…]`, `GET /finance/transfers/<id>` and `GET /finance/transfers/<id>/lines/<line>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite migrates a fresh schema of its own (`search_path` in the connection's `options`), which the gateway also uses, and drops it afterwards. Every figure is therefore exact.
   - Organizations: root is StudentHub; Sultan Co sits under it with its sub-company Sultan Kids; Outside Co is outside StudentHub. Shops: Avenues (Sultan Co), Marina (Sultan Kids).
   - Transfers move through the pay lane's own lifecycle, with a fixture-only policy that lets the suite move its own transfers:
     - September: payment received, with two lines (Amal at Avenues, Badr at Marina);
     - October: locked;
     - November: draft;
     - December: cancelled;
     - July: deleted;
     - 97 older drafts, one per month back from June 2026;
     - Outside Co: one locked transfer.
   - Amal's line is marked paid directly as fixture. In production the bank result files set it, which their own suites cover.
   - **Authorization under test** is only the real wiring: `operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, "finance")`, then the per-company settle decision.
6. **Normal path** (`TRANSFERS_ACCEPT_NORMAL`):
   - **List:** 101 transfers, 100 on page 1 (with `more`) and 1 on page 2. They are in exactly the expected order: December, November, October, September, then the older months. The deleted transfer and Outside Co's transfer appear nowhere. September's, October's, November's and December's status, period, line and person counts and company total are exact. The payment-received date is checked only for its format (September has one, October and November have none) and for showing the same date in the HTML row; the test does not expect a particular calendar date.
   - **Filters:** each status returns exactly its transfers, and `complete` returns an empty page. These are 404: an unknown status, page 0, a repeated parameter and an unknown parameter.
   - **Detail:** September's detail equals its list entry, plus a salary total of 1.700, 1.000 paid so far and 1 of 2 lines paid. It lists both lines by person name, exactly (person, store, salary, billed, paid). Badr's line page returns the transfer's heading fields and that line.
   - **Not found (404):** Outside Co's transfer and its line, the deleted transfer, an unknown id, a line of another transfer, an unknown line and an extra path segment.
   - **HTML,** matched on whole cells:
     - September's and December's list rows, with the received date;
     - the Older link;
     - the detail totals sentence;
     - both line rows ("Paid" and "Not paid yet");
     - the bank payments link.

     Outside Co is absent.
   - The nine tables the pages read are hashed before and after, and the hashes match. "Unchanged" in this note means those nine snapshotted tables, not the whole database.
7. **Denied paths** (`TRANSFERS_ACCEPT_DENIED`): on the list, a filtered list, a detail and a line page, in HTML and JSON:
   - the operator admin without finance, operator staff, finance scoped to the operator organization only, a company's own finance user and a person with no grant get 404, with the same bytes as a transfer that does not exist;
   - signed out and an unknown session get the same 401;
   - a POST from Finance, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The hashes of the nine snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/billing-finance-transfers-http.test.ts` and `packages/db/test/postgres-billing-finance-transfers.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's transfer list on real rows;
   - the imported data shape;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-finance-transfers-acceptance.test.ts` (tokens `TRANSFERS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/finance-transfers-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a `before` assertion) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - list the oldest period first;
    - ignore the status filter;
    - never offer an older page;
    - count unpaid lines as paid so far;
    - show a deleted transfer;
    - open another transfer's line;
    - show every line as paid;
    - settle a company outside StudentHub;
    - let a self-scoped finance grant through the gate;
    - let anyone through the central gate;
    - gate on the operator admin role;
    - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-transfers-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/finance-transfers-acceptance-mutations.mjs`: 12/12 killed, control not counted
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
