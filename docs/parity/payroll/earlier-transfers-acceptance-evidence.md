# A-18 Finance transfers, earlier transfers from the old system: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-18 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the A-18 native transfers evidence (`transfers-acceptance-evidence.md`) and the A-17 evidence (`contracts-acceptance-evidence.md`), including the strict mutant verdict. It does not approve dispatch, parity, activation or release.

## Why

Before this change, the M-5 legacy pay history (migration 0664, written by the importer at cutover) was read only by the person's own `/pay` page. Finance's `/finance/transfers` showed native `pay_transfers` only, so after the 1 January full migration StudentHub's Finance would see no transfer made before cutover. Legacy's admin `TransferController::actionList` and `actionView` show them.

## Template

1. **Journey and row:** A-18, `/finance/transfers/earlier` and `/finance/transfers/earlier/<legacy id>`. StudentHub's own Finance (a finance grant at subtree on the operator organization) opens Transfers and follows "Earlier transfers (from the old system)". They see:
   - every StudentHub company's imported transfers, newest period first (the larger legacy id first within a period), 100 a page, optionally of one legacy status (`locked`, `payment_sent`, `distributing`, `complete`);
   - each one on its own page, with its sub-company split, its totals as legacy stored them, and every line: person, store, the company it is billed to, salary, billed amount, paid.

   Nothing on either page acts. No bank file, bank result, invoice or settlement reads these rows, and the pages say so.
2. **Product change:** `PostgresFinanceLegacyTransferReads` (`packages/db/src/billing/postgres-finance-legacy-transfer-reads.ts`) reads the three read-model tables in one REPEATABLE READ snapshot. It uses the same `centralFinanceCompanies` gate and per-company decision as the native list, with legacy's `transfer.company_id` (the parent) as the owning company. The list chooses its page from transfers alone, then counts lines only for that page, as the native list does (`transfers-page-first-evidence.md`). The HTTP side is in `apps/gateway/src/billing/finance-transfers-http.ts`, which matches the earlier routes before the native detail route, and the wiring is in `apps/gateway/src/wiring/billing.ts`. The matrix row A-18 lists both routes, and `release-matrix check` passes.
3. **Named reviewer:** GPT Dot (desk issue #1293).
4. **Real entry point:** `GET /finance/transfers/earlier[?status=…&page=…]` and `GET /finance/transfers/earlier/<legacy id>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`. Cookie sessions are in `login_sessions`.
5. **Fixture:**
   - The suite runs in a freshly migrated PostgreSQL schema of its own, dropped in `after`. Every figure is exact.
   - Organizations: root is StudentHub, Sultan Co sits under it with its sub-company Sultan Kids, and Outside Co is outside StudentHub. Shops: Avenues (Sultan Co), Marina (Sultan Kids), Elsewhere (Outside Co).
   - Earlier transfers are written straight into the read model, as the importer writes it (the importer's own suites prove how it gets there):
     - Sultan Co, September 2025, complete, split with Sultan Kids (child 9002, still distributing). Amal at Avenues is paid and settled; Badr at Marina, billed to Sultan Kids, is paid but not settled.
     - October 2025, distributing, one unpaid line.
     - Two November 2025 transfers with legacy ids 99 and 100, payment sent.
     - December 2025, locked, with no lines.
     - 100 older complete transfers with no lines.
     - Outside Co: one complete transfer.
   - **Authorization under test** is only the real wiring: the central finance gate, then the per-company decision.
6. **Normal path** (`EARLIER_TRANSFERS_ACCEPT_NORMAL`):
   - **List:** 105 earlier transfers, 100 then 5, in exactly the expected order, with 100 before 99. Outside Co's transfer appears nowhere. Every entry has exactly the entry fields.
   - **Filters:** each legacy status gives exactly its transfers. `complete` runs to a second page with one transfer. These are 404: the native statuses `draft` and `cancelled`, page 0, page `01`, a repeated parameter, an unknown parameter and two statuses.
   - **Detail:** September is matched whole: entry, the split, and both lines with their company, paid and settled. A transfer with no lines has empty lists.
   - **Not found (404):** Outside Co's transfer, a child's own id, an unknown id, `0`, a non-digit id, a path below a transfer, a query string on a transfer, and the bare `earlier/`.
   - **HTML,** matched on whole cells: the September and December rows, the Older link, paging links that keep the status, the read-only sentence, the split sentence, both line rows, and no form, button or bank-results link. The native list links to the earlier transfers.
   - The eleven tables the pages read (the three read-model tables, `organizations`, `organization_profiles`, `organization_stores`, `principals`, `person_profiles`, `grants`, `login_sessions`, `pay_transfers`) are hashed before and after, and the hashes match.
7. **Denied paths** (`EARLIER_TRANSFERS_ACCEPT_DENIED`): on the list, a filtered list and a transfer page, in HTML and JSON:
   - the operator admin without finance, operator staff, finance on the operator organization only, a company's own finance user and a person with no grant get 404, with the same bytes as a transfer that does not exist;
   - signed out and an unknown session get the same 401;
   - a POST from Finance, the admin or a person, same-origin or cross-site, gets 405 `Allow: GET`.

   The hashes of the snapshotted tables are unchanged.
8. **Plan shape at volume** (`EARLIER_TRANSFERS_ACCEPT_VOLUME`): plan shape only, never a time. It uses 6,000 transfers and 60,000 lines in a schema of their own, ANALYZEd. The real reader's statements are captured as it runs, then EXPLAINed under both `force_custom_plan` and `force_generic_plan`:
   - no statement seq-scans `legacy_pay_history_lines`;
   - the list has exactly one Limit, the page choice, and no line read sits under it.
9. **Existing paths, run unchanged:** `billing-finance-transfers-http`, `billing-finance-bank-files-http`, `billing-finance-wrong-hourly-http`, `billing-finance-transfer-line-detail`, `db-subpaths` (with the two new exports), `postgres-finance-transfers-acceptance` and `postgres-billing-finance-transfers`.
10. **Still needed:**
    - the company's own view (O-13, `/organization/:orgId/transfers`), a separate slice;
    - legacy parity against legacy's transfer list on real rows;
    - a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-finance-earlier-transfers-acceptance.test.ts` (tokens `EARLIER_TRANSFERS_ACCEPT_*`), in the `test:db` group by its name.
- Mutations: `packages/db/test/finance-earlier-transfers-acceptance-mutations.mjs`. The kill rule and the hook-failure control are the same as A-17's. The control uses a legacy status the read model refuses. The baseline and restored runs must report `# pass 3`. The 15 mutants:
  - let anyone through the central finance gate;
  - show a company outside StudentHub;
  - order legacy ids as text;
  - count lines before choosing the page;
  - drop the sub-company split;
  - bill every line to the parent;
  - ignore the status filter;
  - accept a query string on an earlier transfer;
  - accept page 0;
  - accept an unknown query parameter;
  - drop the link from the transfers list;
  - lose the status on the next page;
  - lose the status on the previous page;
  - leave the earlier transfers unwired;
  - answer a POST like a GET.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-finance-earlier-transfers-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/finance-earlier-transfers-acceptance-mutations.mjs`: 15/15 killed, control not counted
- The existing mutant scripts over the same modules still bind each pattern exactly once and kill every mutant: `apps/gateway/test/billing-finance-transfers-mutations.mjs` 8/8, `billing-finance-transfer-line-detail-mutations.mjs` 5/5, and in `packages/db/test/` `billing-finance-transfers-mutations.mjs` 21/21, `finance-transfers-acceptance-mutations.mjs` 12/12, `finance-bank-files-acceptance-mutations.mjs` 16/16 and `finance-settled-acceptance-mutations.mjs` 14/14. The new HTML builds its rows through one helper, so no literal of the native pages is repeated.
- No migration, pay lane or importer file changed. No production data, credentials or hosts are used.
