# A-31 revenue report: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-31 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7495660975), in the same shape as the A-24 evidence (#913). This evidence does not hold SHU-887's slot, and it does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-31, `/reports/revenue`. Someone the access lane lets read finance reports (operator finance or operator admin, subtree on the operator organization) opens Revenue. They see the reconciliation by transfer status, payment received per currency, and the last twelve whole months by pay period, and they can open one month on its own page. Operator staff do not see money figures.
2. **Revision:** `842ed0e5` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /reports/revenue` and `GET /reports/revenue/<currency>/<month>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions` over a migrated PostgreSQL fixture. `RevenueService` and the renderer are never called directly. Sessions are put in `login_sessions` by `PostgresLoginStore.sessions.put`, because the fixture has no identity provider.
5. **Fixture:**
   - Transfers move through the pay lane's own lifecycle (`TransferLifecycleService` over `PostgresTransferLifecycleStore`). They are never written in their final status.
   - **Fixture-only lifecycle policy.** To move its own transfers, the suite gives the lifecycle a policy that allows every transition and reports nobody unassigned. That policy only builds the fixture. It is not what this evidence tests, and it says nothing about who may lock, pay or complete a transfer, which the pay lane's own suites cover.
   - **Authorization under test.** Who may read the report is decided only by the real gateway wiring. `createRuntimeLoginFromEnv` wires `RevenueService` with the access lane's `mayViewFinanceReports` (`reportAccess`) over the grants in the database, and the suite never stubs or bypasses it.
   - Every transfer uses a currency code that no other transfer in the database has, picked at run time. Every figure for that currency is therefore this suite's alone and is asserted exactly, not as a delta.
   - There is one transfer per status, each with its own amounts:
     - draft;
     - three locked (one in a month before the page's twelve, one in the current month that is not yet whole);
     - payment sent;
     - payment received, paying candidates (two lines);
     - complete (two lines, paid before completing);
     - cancelled;
     - deleted.
   - The clock is pinned to midday in Kuwait on 2026-12-07.
   - The root admin is the database's one root admin, granted for the suite only when there is none (the SHU-887 lesson), and revoked afterwards. The same applies to the suite's own finance and staff grants.
   - **Root-scope guard.** If the existing root admin holds any scope other than subtree, the suite stops at setup with a message naming that scope. It does not change or replace that grant, because such an admin could not show the subtree finance requirement. This is the same guard as the A1 evidence (#920).
6. **Normal path** (`REV_ACCEPT_NORMAL`):
   - The day is 2026-12-07, and the months are 2025-12 to 2026-11, oldest first.
   - The reconciliation is exact per status, in lifecycle order: transfers, lines, company total, candidate total and gross profit. The deleted transfer appears nowhere.
   - Payment received counts only payment sent, distributing and complete: 3 transfers, 5 lines, 19.700, 13.300 and 6.400.
   - By month:
     - 2026-09 is 2 transfers, 3.700, 1.300 and 2.400, with 0.700 received;
     - 2026-10 is 2 transfers, 19.000, 13.000 and 6.000, with 19.000 received;
     - the other ten months are zero rows;
     - drafts, cancelled transfers, the month before the twelve and the current month are left out.
   - Staff salaries, expenses and net profit are not available, never 0.
   - The month page for 2026-10 returns the same row. These are 404:
     - the current month;
     - the month before;
     - a lower-case currency;
     - a query string;
     - a two-letter currency.
   - The HTML is matched on whole cells for the received row, both months and three reconciliation rows, plus the month link and "Net profit: Not available".
   - Finance alone gets no link to the staff-only operations page. The operator admin, who is staff, gets it. The admin's JSON equals finance's.
   - The six tables the page reads are hashed by row count and content before and after the reads, and the hashes match.
7. **Denied paths** (`REV_ACCEPT_DENIED`): on the page and on a month page, in HTML and JSON, for both GET and POST, these callers get 404 with the same bytes as a signed-out caller:
   - operator staff;
   - a finance grant on the operator organization scoped to itself only;
   - a finance grant at a company;
   - a person with no grant;
   - an unknown session.

   A POST from finance or the admin, from the same origin or cross-site, gets 405 `Allow: GET`. The table hashes are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/revenue-http.test.ts`, `apps/gateway/test/revenue-month.test.ts` and `packages/db/test/postgres-reports-revenue.test.ts`.
9. **Still needed:**
   - legacy parity of the figures against legacy's revenue statistics on real rows;
   - the imported data shape;
   - the operator's sign-off for the release row.

The real-browser check of this page is in `comms-reports-browser-evidence.md`.

## Output and run

- Test: `packages/db/test/postgres-reports-revenue-acceptance.test.ts` (tokens `REV_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group (`dbTests`, run one file at a time), so no runner change is needed.
- Mutations: `packages/db/test/reports-revenue-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - Each mutant rewrites one built module, and the named test must fail by assertion.
  - The mutants are: count deleted transfers; count drafts in the months; count a locked month as received; count lines as transfers; count locked transfers as payment received; show finance the operations link; open a month page with a query string; let operator staff, a self-scoped grant, or a grant at any organization read money figures; answer a POST like a GET. All 11 are killed.
- Commands, with a disposable local PostgreSQL 16:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-reports-revenue-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/reports-revenue-acceptance-mutations.mjs`: 11/11 killed
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
