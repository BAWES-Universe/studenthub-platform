# A-24 operations report: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-24 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7479737046), and GPT Dot amended it (7480097959). The amendments were to pin the clock, put rows on both sides of both Kuwait-day cutoffs, add a control outside the operator data, check the read-only view's links and JSON fields, and run the test in the existing DB CI step. This evidence does not hold SHU-887's slot, and it does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-24, `/reports/operations`. A StudentHub staff member opens Operations and sees today's morning-summary counters and the team's totals for the same Kuwait day. The operator admin also gets the Standup and Staff time links. With `OPERATOR_READER_PAGES=operations`, a read-only admin reads the same numbers with no links.
2. **Revision:** `f8a64dfe` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /reports/operations` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions` over a migrated PostgreSQL fixture. `OperationsService` and the renderer are never called directly. Sessions are put in `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes, because the fixture has no identity provider.
5. **Normal path** (`OPS_ACCEPT_NORMAL`):
   - The clock is pinned to midday in Kuwait on a far-past day that no other fixture writes.
   - The page is read once, the fixture rows are written, and the page is read again. Each counter must move by its own fixture count:

     | Counter | Moves by |
     | --- | --- |
     | interviews | 3 |
     | active requests | 5 |
     | missing bank info | 6 |
     | assigned without ID card | 4 |
     | expired civil ID | 2 |
     | expired ID card | 1 |
     | 40-day and idle counters | 0 |
     | requests created | 6 |
     | notes | 7 |
     | other team columns | 0 |

   - Counters that wait on a lane stay "not available" and say what they wait on.
   - In both the interview and team fixtures, two rows fall in the first three hours of the Kuwait day and one in the three hours after it, so a count taken on the UTC day comes out different.
   - The controls are not counted. They are:
     - rows one second outside both cutoffs;
     - a cancelled interview;
     - an interview on a closed request;
     - a USD company's open request;
     - a civil ID that expires today;
     - an ID card valid through today;
     - an assignment that ended yesterday;
     - requests and notes written by a company user rather than staff.
   - The team's staff count equals the operator staff grants.
   - The HTML shows every counter row and the staff links, but not the admin-only links. The operator admin sees the same numbers plus Standup and Staff time.
   - All 24 tables the page reads (and around the first read of the day) are hashed by row count and content before and after the reads, and the hashes match.
6. **Denied paths** (`OPS_ACCEPT_DENIED`, with the reader page off):
   - These callers get 404 with the same bytes as a signed-out caller, in HTML and JSON:
     - an unknown session;
     - a person with no grant;
     - a company admin;
     - a read-only admin.
   - A POST from them is the same 404.
   - A staff POST, from the same origin or cross-site, gets 405 `Allow: GET`.
   - The table hashes are unchanged.
7. **Read-only admin** (`OPS_ACCEPT_READER`, with `OPERATOR_READER_PAGES=operations`):
   - The JSON has exactly `attention, day, operatorAdmin, status, team`. Each counter row has exactly `key, label, value, waitsOn`, and `operatorAdmin` is false. The numbers match staff's.
   - The HTML has the read-only line, no links at all, and no Standup or Staff time.
   - A POST is the same 404 as for no access. People who were refused while the page was off are still refused.
   - The table hashes are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/statistics-http.test.ts`, `apps/gateway/test/operator-reader-operations.test.ts` and `packages/reports/test/operations.test.ts` (16/16), plus the reports DB suites below.
9. **Still needed:**
   - legacy parity of each counter against the legacy staff dashboard on real rows;
   - the real data shape;
   - the operator's sign-off for the release row.

The real-browser check of this page is in `comms-reports-browser-evidence.md`.

## Output and run

- Test: `packages/db/test/postgres-reports-operations-acceptance.test.ts` (tokens `OPS_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group (`dbTests`, run one file at a time), so no runner change is needed.
- Mutations: `packages/db/test/reports-operations-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - Each mutant rewrites one built module, and the named test must fail by assertion.
  - The mutants count the interview day in UTC, count the team's day in UTC, drop filling requests, count USD requests, count a civil ID or ID card expiring today, give every staff member the admin links, let anyone signed in read the page, and show the reader the staff links. All are killed.
- Commands, with a disposable local PostgreSQL 16:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-reports-operations-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/reports-operations-acceptance-mutations.mjs`: 9/9 killed
  - Run together with the A-20 reader-pages, morning-summary, statistics and ID-card DB suites in one serial run: 40/40.
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
