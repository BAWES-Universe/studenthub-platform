# U-07 shared failure pages: synthetic browser acceptance evidence

This is synthetic evidence that the shared failure pages work in a real browser. Real Chromium opens each failure page, an unknown address, pages a person may not open, and the page shown when the gateway cannot reach its database, against the real gateway and PostgreSQL. It is **not release verification**. Row U-07 stays where the release matrix has it until the separate release check signs it off. The statuses, JSON answers, methods and byte-for-byte equality are covered in `error-pages-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journey and row:** U-07, the shared failure states.
   - A person is sent to `/error/<kind>` (not found, server, app error, offline), including by an app's script once it is back online.
   - A person opens an address that does not exist, or a page that is hidden from them as missing.
   - The gateway cannot reach its database.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - A second gateway, also on `localhost`, is built over the same database name on `127.0.0.1` port 1, where no PostgreSQL listens, so every query fails and nothing anywhere can be read or written. That URL drops any `host`, `hostaddr` or `port` query parameter, and the run checks that none is left.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_errpages_browser_`). It is created on a loopback PostgreSQL server only (`tools/browser-acceptance/src/loopback-database.ts`, checked before the first connection), proven fresh, migrated, and dropped at the end. The drop is registered before the database is created.
   - **People:** Noor, signed in, with a display name; a signed-out visitor; and an unknown session.
   - **Cookies:** no cookie value is ever recorded. Each failure response's `Set-Cookie` header must be absent, and at the end of each case the browser's cookies must equal, in memory, the cookies it started with. Every case does both.
   - **What is compared:** after every case, Noor's session count, her whole `person_profiles` row and the number of audit rows must equal what they were before the first case.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-error-pages.mjs`, 7):
   - **Layout,** on the four failure pages at 390 and 1280, the wildcard page (390), the offline page (390) and the unhandled-failure page (390):
     - the heading answers;
     - the page does not overflow sideways and keeps the shared page margin;
     - no word breaks across lines;
     - every button and link is at least 24 pixels square.
   - **`each-kind-390` and `each-kind-1280`:** for Noor, a signed-out visitor and an unknown session, each of the four kinds:
     - answers 200, or 404 for not found;
     - has its own title (`<heading> · StudentHub`) and one heading, pinned as literal text;
     - links "Start again from StudentHub" to `/`;
     - except for not found, says to check whether the last save or send went through;
     - shows nothing about the account (no name, id, session value or "Sign out") and no form;
     - sets no cookie: each failure response is checked to carry no `Set-Cookie` header at all, so neither a new cookie nor the session cookie sent back under its own name (even with the same value) can pass, and a later page cannot hide an earlier one;
     - leaves the browser's cookies, compared whole (value, expiry and flags) in memory, exactly as they were at the start;
     - shows the signed-out visitor and the unknown session exactly the text Noor sees.
   - **`start-again-keyboard-1280`:** on the server page, Tab reaches "Start again from StudentHub", which shows a focus outline. Enter goes to `/`, and Noor is still signed in.
   - **`app-sends-to-offline-390`:**
     - From `/profile`, a script navigation (`location.assign("/error/offline")`), as an app would do once it is back online, lands on the offline page with 200.
     - Nothing is fetched from another origin, and no request fails.
     - With JavaScript turned off, the page reads the same, and its link still goes to `/`.
   - **`wildcard-not-echoed-390`:**
     - An unknown path with markup in its query gives 404 and the not-found page.
     - Neither the path nor the query appears anywhere in the document, and no markup from the address is rendered.
     - It reads the same as `/error/not-found`.
   - **`hidden-refusal-1280`:** for Noor, `/workspace/people` (she has no staff grant) and `/profile/edit/salary` each give 404 and read exactly like an unknown address.
   - **`unhandled-failure-390`:** on the unreachable gateway, Noor's `/workspace/people` gives 503 and the server page.
     - It says to check the last save.
     - It shows no error detail: no `ECONNREFUSED`, address, `Error:`, `postgres` or stack line.
     - It links back to `/`.
6. **Findings:** none. The pages passed on the first run once the runner's own expectations were corrected: the title carries " · StudentHub", and the link's arrow is hidden from its accessible name.
   - **Negative check:** with the built not-found answer changed to echo the request's path, `wildcard-not-echoed-390` failed on "neither the path nor the query is echoed", and `hidden-refusal-1280` failed on "looks like a missing page". With the real build, the run was 7/7.
   - **Cookie control (review follow-up):** the first version compared only cookie names at the end of a case. That would pass a failure page that sends the session cookie back, as the GPT review found. The control preload `controls/failure-page-sets-cookie.mjs` makes every failure response (a 404 or 503, or any `/error/` page) send the request's own session cookie back, with the same name and value, so the cookie jar looks unchanged at the end. With that preload, the first version still passed 7/7, after 44 refreshed responses. The current runner fails all 7 cases on "sends no Set-Cookie". `comms-close-control.mjs --control failure-sets-cookie error-pages` runs this under the same supervision as the close control. It requires exit 1, every case failed on its `Set-Cookie` check, a valid run (no blocker, no cleanup failure) and the run's database dropped. CI runs it as one more entry in the `comms-close-control` matrix.
7. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - Each case records its status, screenshots and first error line.
   - No cookies, session values, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the run invalid (`valid: false`). A browser context that fails to close counts as a cleanup failure. `tools/browser-acceptance/comms-close-control.mjs error-pages` proves it for this runner, as for the other comms runners.
8. **Still needed:**
   - legacy apps' own offline fallbacks, which need a service worker or the app bundle and are outside this page;
   - the Arabic reading of the pages;
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-error-pages.mjs`, with the same setup shape as `comms-self-edit.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`, after the profile self edits checks. It also runs when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/error-pages/`. The main job's limit goes from 85 to 90 minutes, the sum of its steps.
  - The close control gets an `error-pages` entry in `RUNNERS` and in the `comms-close-control` matrix (12 and 49 minutes, as for the others), plus a second matrix entry for the cookie control (`--control failure-sets-cookie`). Every matrix step now names its control explicitly (`--control context-close` for the others).
  - The workflow now also runs on changes to `apps/gateway/src/shell/**`.
- **Local runs (author):**
  - The runner passed 7/7 against PostgreSQL 17, with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build).
  - The run wrote its record, which ended with `"dropped": true`.
  - `comms-close-control.mjs --control failure-sets-cookie error-pages` passed: 7 of 7 cases failed on `Set-Cookie`, exit 1, the run database was dropped.
  - `comms-close-control.mjs error-pages` passed. The run was invalid with "closing a browser context in each-kind-390" and exited 1. The browser closed and the run database was dropped.
  - No `comms_errpages_browser_` database was left.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-error-pages.mjs` as the runner and `COMMS_ERROR_PAGES_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_errpages_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:** test, workflow and docs only. No product source, migrations, matrix rows, production data, credentials or outside hosts. Universe is untouched.
