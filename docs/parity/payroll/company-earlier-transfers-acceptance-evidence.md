# O-13 a company's transfers, earlier transfers from the old system: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-13 stays "built" in the release matrix until the separate release check signs it off.

It is the company half of the earlier transfers work. The Finance half is A-18 (`earlier-transfers-acceptance-evidence.md`, PR #1300), and this has the same shape as that and the O-13 native evidence (`company-transfers-acceptance-evidence.md`). It does not approve dispatch, parity, activation or release.

## Why

Before this change, the M-5 legacy pay history (migration 0664, written by the importer at cutover) was read only by the person's own `/pay` page and, with #1300, by StudentHub Finance. A company's `/organization/:orgId/transfers` showed native `pay_transfers` only. After the 1 January full migration, a company would therefore see none of the transfers it was billed for before cutover. Legacy's company `TransferController::actionList` and `actionView` show them.

## Template

1. **Journey and row:** O-13, `/organization/<org>/transfers/earlier[?page=N]` and `/organization/<org>/transfers/earlier/<legacy id>`. A company's owners and finance users, and StudentHub staff and admins, open the company's Transfers and follow "Earlier transfers (from the old system)". They see the company's imported transfers and its sub-companies', newest period first (the larger legacy id first within a period), 100 a page. Each one opens on its own page, with its lines. Only the company side is shown: what the company was billed per line, never the person's amount or id. Nothing on either page acts, and the pages say so.
2. **Product change:**
   - **Where:** `PostgresTransferInvoiceReads.companyEarlierTransfers` and `companyEarlierTransfer`, in `packages/db/src/billing/postgres-transfer-invoice-reads.ts`. They use the same `#visible` rule and tree as the native company transfers and invoices.
   - **The tree:** a transfer legacy made for a company is that company's entry. When the reader does not see the parent, a sub-company's share of a split transfer (legacy's child transfer) is the sub-company's own entry, with the child's own id and status. Otherwise the share is inside the parent's entry, so it is never listed twice.
   - **Lines and amounts:** each entry shows only the lines billed to companies the reader sees. Its amount is the sum of those lines, never legacy's stored transfer total.
   - **Page order:** the page is chosen from the entries alone. Each shown entry's lines are counted once, in a lateral subquery, through the transfer index.
   - **HTTP:** in `apps/gateway/src/billing/invoices-http.ts`. `earlier` is reserved under a company's transfers: every path below it is an earlier transfer's or the same not found, and never a native transfer or line path.
3. **Named reviewer:** GPT Dot (desk issue #1293).
4. **Real entry point:** `GET /organization/<org>/transfers/earlier[?page=…]` and `GET /organization/<org>/transfers/earlier/<legacy id>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`.
5. **Fixture:**
   - The suite runs in a freshly migrated PostgreSQL schema of its own, dropped in `after`.
   - Organizations: root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids, and Outside Co is another company. Shops: Avenues, Marina and Elsewhere.
   - Grants: Sultan Co's owner (subtree), finance on Sultan Co itself (self), finance on Sultan Kids, StudentHub staff, admin and finance, a recruiter on Sultan Co, and Outside Co's owner.
   - Earlier transfers are written straight into the read model, as the importer writes it. Each stores legacy's own transfer totals as 0.444 and 7.777, which no page may show:
     - Sultan Co, September 2025, complete, split with Sultan Kids (child 9002, distributing). Amal at Avenues is billed to Sultan Co (4.000); Badr at Marina is billed to Sultan Kids (2.500). Both are paid.
     - Sultan Co, October 2025, distributing, one unpaid line (3.000).
     - Sultan Co, two November 2025 transfers, ids 99 and 100.
     - Sultan Co, 100 older complete transfers.
     - Sultan Kids, its own October 2025 transfer 9300, locked (1.750).
     - Outside Co, one complete transfer.
6. **Normal path** (`COMPANY_EARLIER_ACCEPT_NORMAL`):
   - **Tree list:** for the owner, staff and admin, Sultan Co's tree has 105 entries, 100 then 5, in exactly the expected order. Child 9002 is not listed again. September is 2 lines, 2 people, KWD 6.500. Sultan Kids' own October is listed under Sultan Kids.
   - **Finance on Sultan Co itself:** Sultan Co's entries only. September is 1 line, KWD 4.000; on its page, only Amal's line and no split.
   - **Finance on Sultan Kids:** exactly 9300 and the share 9002, with September's period and the child's own status (distributing), 1 line, KWD 2.500. On its page, only Badr's line.
   - **Detail:** September is matched whole for the owner and staff: the entry, the split with Sultan Kids, and both lines with the company each is billed to.
   - **Not found,** with the same bytes as a missing transfer:
     - Outside Co's transfer;
     - the child 9002 under Sultan Co;
     - 9300 for finance on Sultan Co itself;
     - 9001 under Sultan Kids;
     - an unknown id, `0` and a non-digit id;
     - a path below a transfer, and `earlier/lines/70` (which the native line route would otherwise take);
     - a query string on a transfer, and the bare `earlier/`;
     - page 0, page `01`, a repeated or unknown parameter.
   - **Never shown,** in any JSON or HTML answer: `candidateTotal`, `personId`, `settled`, a person id, the persons' amounts, legacy's stored totals (0.444, 7.777), "Elsewhere" and "Outside Co".
   - **HTML,** matched on whole cells:
     - the September and Sultan Kids rows;
     - Older and Newer;
     - the read-only sentence, the amount, the split and both line rows;
     - Sultan Kids' page showing its own line alone;
     - no form or button;
     - the native transfers page linking to the earlier transfers.
   - **Unchanged:** the eleven read tables are hashed before and after, and the hashes match.
7. **Denied paths** (`COMPANY_EARLIER_ACCEPT_DENIED`), on the list, page 2 and a transfer, in HTML and JSON:
   - StudentHub finance, a recruiter, Outside Co's owner, a person with no grant, Sultan Kids' finance on Sultan Co, Sultan Co's self-scoped finance on Sultan Kids, and staff and admin on StudentHub itself all get 404, with the same bytes as a missing transfer;
   - signed out and an unknown session get the same 401;
   - a POST from the owner, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.
8. **Plan shape at volume** (`COMPANY_EARLIER_ACCEPT_VOLUME`): plan shape only, never a time. It uses 6,000 transfers and 60,000 lines for one company in a schema of their own, ANALYZEd. The real reader's statements are captured as it runs, then EXPLAINed under `force_custom_plan` and `force_generic_plan`:
   - no statement seq-scans `legacy_pay_history_lines`;
   - the list has exactly one Limit, the page choice, and no line read sits under it.

   The children table has no index on `org_id`, so the share part of the list scans `legacy_pay_history_children`. Children carry no amounts and are one row per split, far fewer than transfers. Adding the index needs a migration in the importer's range, so it is offered to the importer and not done here.
9. **Existing paths, run unchanged:**
   - `billing-transfers-http`, `billing-invoices-http`, `billing-company-transfer-line-detail`, `db-subpaths`;
   - `postgres-company-transfers-acceptance`, `postgres-company-invoices-acceptance`, `postgres-company-statement-acceptance`, `postgres-billing-company-transfers`, `postgres-billing-transfer-invoice-reads`, `postgres-billing-transfer-invoice-voids`;
   - every existing mutant script over these modules, with each pattern still binding exactly once.
10. **Still needed:**
    - legacy parity against legacy's company transfer list on real rows;
    - a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-company-earlier-transfers-acceptance.test.ts` (tokens `COMPANY_EARLIER_ACCEPT_*`), in the `test:db` group by its name.
- **Mutations:** `packages/db/test/company-earlier-transfers-acceptance-mutations.mjs`. The kill rule and the hook-failure control are A-17's. The control uses a legacy status the read model refuses. The baseline and restored runs must report `# pass 3`.
- **The 17 mutants:**
  - skip the company read rule;
  - list a sub-company's share twice;
  - hide a sub-company's share from it;
  - count every line of the transfer;
  - show legacy's own transfer total;
  - show lines of companies the reader does not see;
  - show splits with unseen sub-companies;
  - show the person's amount;
  - order legacy ids as text;
  - read a transfer's lines without the transfer index;
  - count the list's lines without the transfer index;
  - accept page 0;
  - accept a query string on an earlier transfer;
  - let the native routes read earlier paths;
  - drop the link from the transfers page;
  - never offer an older page;
  - answer a POST like a GET.

  One candidate was dropped as equivalent: "count lines before choosing the page". PostgreSQL defers the counting subqueries above Sort and Limit, so that version counts only the shown entries too.
- **Existing mutant scripts over the changed modules, re-run:**
  - `company-transfers-acceptance-mutations` 13/13;
  - `company-invoices-acceptance-mutations` 20/20;
  - `company-statement-acceptance-mutations` 14/14;
  - `billing-transfer-invoice-reads-mutations` 23/23;
  - `billing-transfer-invoice-voids-mutations` 19/19;
  - `billing-finance-transfers-mutations` 21/21;
  - `billing-invoice-mutations` 13/13;
  - `billing-company-transfer-line-detail-mutations` 5/5;
  - the Finance scripts as in #1300.

  The new SQL uses its own aliases, and the line cells use a lookup, so no literal of the native code is repeated.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-earlier-transfers-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/company-earlier-transfers-acceptance-mutations.mjs`: 17/17 killed, control not counted
- No migration, pay lane or importer file changed. No production data, credentials or hosts are used.
