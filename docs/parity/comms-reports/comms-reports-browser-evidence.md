# A-24, A-25 and A-31 reports pages: synthetic browser acceptance evidence

This is synthetic evidence that the Operations, Statistics (with the firing hit map) and Revenue pages work in a real browser. Real Chromium reads the pages, follows their links and uses the spike email switch, against the real gateway and PostgreSQL. It is **not release verification**. Rows A-24, A-25 and A-31 stay where the release matrix has them until the separate release check signs them off. The page-level acceptance is in `operations-acceptance-evidence.md`, `statistics-acceptance-evidence.md` and `revenue-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journeys and rows:**
   - A-24 `/reports/operations`: staff read today's counters and follow a report link.
   - A-25 `/workspace/statistics`: staff go from Statistics to the hit map (`/workspace/statistics/firings`) to one company's detail and back. They turn the spike email on and off.
   - A-31 `/reports/revenue`: finance read Revenue and open a month page (`/reports/revenue/<currency>/<month>`).
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - The callback URL is on the same origin, so the spike email form's same-origin check runs exactly as it does in production.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. The browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_reports_browser_`).
     - It is created on a loopback PostgreSQL server only, and proven fresh before use.
     - The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, on the endpoint the driver would really use: the URL host must be localhost, 127.0.0.1 or ::1, the URL may set no query parameter but `sslmode` (so no `?host=`, `?hostaddr=`, `?port=` or `?service=` override), PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and PGSERVICEFILE must be unset. `dist/tools/browser-acceptance/test/loopback-database.test.js` covers each refusal. It also runs the ID cards runner as an awaited async child against a listener that counts connections on the test's own event loop: a control run with an allowed URL naming the listener connects and the counter rises, then runs with a `?host=` override and with PGSERVICE set are refused by the guard with zero connections counted.
     - It is migrated, then used by the gateway and the fixture.
     - It is dropped at the end. The drop is registered before the database is created.
   - **People:** these all hold their grant on `root`:
     - the one operator admin (`admin`, subtree);
     - operator staff (`staff`, subtree);
     - operator finance (`finance`, subtree);
     - a candidate (`candidate`, self).
   - **Fixture:** dated from the run's own Kuwait day, so nothing depends on the clock being pinned.
     - **One day per run:** the pages read the live clock, so the fixture's day must still be today at the last case. A run that starts within 10 minutes of Kuwait midnight waits for the new day first, since a run takes about a minute. The day is read again after the cases. If it changed anyway, the run fails with a blocker that says so ("the run crossed Kuwait midnight …; run it again"), never with a misleading case. The time to midnight is read once and used for both the check and the wait, so the wait can never stretch to the next day's midnight. Negative check (author): with the second reading forced to another day, the run exited 1 with that blocker, and `evidence.md` opened with "Run invalid".
     - **Company:** one, under the root organization, with a store.
     - **Placements:** six that end, each for a person of its own. Five end today and one on the last day of last month. Six over twelve months is an average of 0.5, so this month (5) is marked "more than twice the average" and last month (1) "more than the average".
     - **Transfers:** two for last month's pay period, in a currency code of the run's own. They move through the pay lane's own lifecycle (`TransferLifecycleService`): one is locked then payment sent, and one is locked. The fixture's lifecycle policy allows every move. That policy only builds the fixture; who may read the report is decided by the real gateway wiring.
   - **Browser:** Chromium from the Playwright pin (1.64.1). The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-reports.mjs`):
   - **Layout,** `operations-`, `statistics-`, `firings-` and `revenue-layout-390` and `-1280`:
     - Each page answers 200 on its own path with its own heading, so a sign-in or error page cannot pass.
     - It does not overflow sideways.
     - The heading keeps the shared page margin.
     - No word in a table heading, a table cell or the hiring list breaks across lines. This is measured word by word on the text's line boxes, so a cell may still wrap between words.
     - A screenshot is kept for each.
   - **`operations-links`:**
     - Staff see today's Kuwait day.
     - They get no Standup link.
     - The Statistics link opens Statistics.
     - The operator admin gets Standup and Staff time.
   - **`statistics-to-company-detail`:**
     - The link "Placements ended per company, last 12 months" opens the hit map.
     - The company's row has twelve months, the total and the average. It reads 5 "(more than twice the average)", then 1 "(more than the average)", total 6 and average 0.5, and the marks sit on those cells.
     - "View … ended placements" opens the company's detail with its name as heading.
     - "Back to placements ended per company" returns.
   - **`statistics-spike-email-on-off`:**
     - "Email me when a company spikes" lands back on the hit map after the redirect, and the subscription is stored.
     - The page then says the email is on.
     - "Stop the spike emails" removes the subscription, and the switch offers to turn it on again.
   - **`statistics-keyboard`:**
     - Tab from the top of Statistics reaches the hit map link, and Enter opens it.
     - Enter on the switch turns the email on, and Space turns it off. Each is checked in the database.
   - **`revenue-month-page`:**
     - Last month's row under the run's currency reads 2 transfers, 19.000 billed, 13.000 belonging to candidates, 6.000 gross profit and 12.500 received.
     - Finance alone get no link to Operations.
     - "Open <month> <currency>" opens the month page, which does not overflow. "Back to revenue" returns.
   - **`refused-not-found`:**
     - A candidate gets the 404 "Not found" page, with no form, for Operations, Statistics, the hit map and Revenue.
     - Operator staff get it for Revenue.
6. **Layout fixes found by this check:** the first run failed four of the eight layout cases.
   - **Words broke across lines.** At 390 pixels, table headings and cells broke mid-word on Statistics ("Accepted", "Withdrawn"), on the hit map ("Company" and the month columns, even at 1280 pixels) and on Revenue ("Currency", "Transfers").
   - **No margin.** The text started at the window's edge.
   - **Months broke inside their names.** A screenshot then showed that month names in row headings broke inside the word ("Dece/mber 2025"). The word-by-word measure above was added to catch this.
   - **The fix:**
     - Every table on these pages now sits in the shared `directory-table` box, which scrolls sideways on a narrow screen.
     - Every page, apart from the not-found page, uses the shared page margin (`profile-main`). This is markup only, in `apps/gateway/src/reports/statistics-http.ts` and `apps/gateway/src/reports/revenue-http.ts`.
     - One shared style rule is added in `apps/gateway/src/web-ui.ts`: `.directory-table tbody th{overflow-wrap:normal}`. The page body breaks words anywhere (`overflow-wrap:anywhere`), and row headings in a table box now break only between words. The table box already scrolls, so a long word widens its column instead of breaking. This also applies to the people and company directories' row headings.
     - The style sheet's pinned digest in `apps/gateway/test/universe-embed-http.test.ts` (rows 36 and 37, `GET /assets/studenthub.css`) is re-pinned with a comment, as it was for the shared not-found page. Every other row and every gate state is unchanged.
   - **Kept unchanged:**
     - The not-found page's markup, so a refused caller still gets the same bytes as a signed-out one.
     - The pages' data, routes and JSON.
   - **Tests kept in step:** two mutation harnesses bind on the heading markup: `apps/gateway/test/statistics-firing-company-mutations.mjs` and `statistics-recruiter-detail-mutations.mjs`. Their needles now include the margin class. Both still kill 5/5.
   - **Negative check:** against the build without the new style rule, five layout cases failed, naming the broken words (the month names, and the company's name on the hit map). With the rule, the run was 14/14.
7. **Output:** `evidence.json` and `evidence.md`, plus one PNG for each case that takes one.
   - The evidence records each case's status, screenshot and first error line. It also records the candidate SHA, the Playwright and Chromium versions, and whether Chromium was the pinned build.
   - No cookies, session values, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the whole run invalid, whatever the cases say. `evidence.json` records `valid: false`, and `evidence.md` opens with "Run invalid" and the reason.
8. **Still needed:**
   - an Arabic reading of the pages;
   - legacy parity on real rows (as in the acceptance notes);
   - the operator's sign-off for the release rows.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-reports.mjs`. Its setup has the same shape as `comms-admin.mjs` and `comms-feed.mjs`, and it does not change them.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`.
  - The step runs after the feed checks, and also when earlier checks fail, as long as the TLS step passed.
  - Its evidence goes to `comms-browser-acceptance-artifacts/reports/` in the same upload.
  - The workflow also runs on changes to `packages/payroll/**`, `packages/db/src/payroll/**` and `packages/db/src/billing/**`, which the runner's fixture uses.
- **Local run (author):** 14/14 passed against PostgreSQL 17.
  - It used the preinstalled Chromium 158.0.8127.88 via `COMMS_BROWSER_EXECUTABLE`. That is not the pinned 156.0.8078.4, which the proxy here cannot download, so the evidence says `pinnedChromium: false`. CI runs the pinned build.
  - No `comms_reports_browser_` database was left.
- **Other suites run after the fix (author):**
  - The gateway tests for these pages: 48/48, and the whole gateway test folder: 1210/1210.
  - `postgres-reports-{operations-acceptance,revenue-acceptance,statistics-acceptance,revenue,statistics}`: 24/24.
  - The two statistics mutation harnesses: 5/5 each.
  - `revenue-month-mutations.mjs` 5/5, `operator-reader-operations-mutations.mjs` 3/3, and the reports acceptance harnesses: operations 9/9, revenue 11/11, statistics 13/13.
- **Negative check (author, not committed):** with the built hit map's switch always sending `on`, `statistics-spike-email-on-off` failed ("the subscription is removed") and so did `statistics-keyboard`. Every other case passed, and the build was then restored.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-reports.mjs` as the runner and `COMMS_REPORTS_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_reports_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:**
  - The product change is limited to the markup and the one style rule above.
  - No routes, migrations or matrix rows changed.
  - No production data, credentials or hosts are used.
- **Cleanup failures:** a browser context that fails to close after a case is a cleanup failure, which makes the run invalid (`valid: false`) and exits 1. `tools/browser-acceptance/comms-close-control.mjs` proves this for this runner in CI. It makes every context's close reject after really closing it, then requires exit 1, `valid: false`, no blocker, every case PASS, the browser closed and the run's database dropped. See `comms-list-exports-browser-evidence.md`.
