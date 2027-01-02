# A-22 campaigns and A-23 webhooks: synthetic browser acceptance evidence

This is synthetic evidence that the two comms admin pages work in a real browser: real Chromium drives the pages' own forms against the real gateway and PostgreSQL. It is **not release verification**. Both rows stay where the release matrix has them until the separate release check signs them off. It does not prove webhook delivery, which the worker does and the delivery tests cover.

## Template

1. **Journeys and rows:**
   - A-23 `/communications/webhooks`, for the operator admin;
   - A-22 `/communications/campaigns`, for operator staff (the admin is staff too).
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - `WEBHOOK_SIGNING_KEY` is set, so the signing key and test calls can be shown.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** a database of the run's own (`helpers/isolated-import-database`, prefix `comms_browser_`). It is created on a loopback PostgreSQL server only, proven fresh, migrated, used by the gateway and the fixture, and dropped at the end. The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, on the endpoint the driver would really use: the URL host must be localhost, 127.0.0.1 or ::1, the URL may set no query parameter but `sslmode` (so no `?host=`, `?hostaddr=`, `?port=` or `?service=` override), PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and PGSERVICEFILE must be unset. `dist/tools/browser-acceptance/test/loopback-database.test.js` covers each refusal. It also runs the ID cards runner as an awaited async child against a listener that counts connections on the test's own event loop: a control run with an allowed URL naming the listener connects and the counter rises, then runs with a `?host=` override and with PGSERVICE set are refused by the guard with zero connections counted.
   - **People:** the one operator admin (`admin`, subtree, on `root`), operator staff (`staff`, subtree, on `root`) and a candidate.
   - **Browser:** Chromium from the Playwright pin (1.64.1). The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run, which the evidence records as `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-admin.mjs`):
   - `webhooks-create-edit-remove`:
     - The admin picks an event and method, types an endpoint and clicks Create. The row shows the event, endpoint and method.
     - The admin opens Edit, changes the method and clicks Save. The stored row is at version 2.
     - The admin clicks Remove. The row is listed under "Removed" with no form, and the stored row is kept at version 3.
   - `webhooks-refusal-alert`: a private address answers 400. The page shows the endpoint message as its alert, and nothing is stored.
   - `webhooks-stale-two-tabs`:
     - The same webhook's edit form is open in two tabs. The first tab saves.
     - The second tab's older form answers 409, with "Another admin changed this webhook…" as the alert.
     - The page shows the webhook as it is now. Only the first tab's change is stored.
   - `webhooks-signing-key-and-test-call`:
     - Opening "Signing key" shows a 32-byte base64url key.
     - "Send a test call" lands back on the page. "Latest calls (1)" lists the call as Queued, and one pending "Test event" call is stored.
   - `webhooks-keyboard-create`: keyboard only.
     - Type-ahead picks the event, and Tab moves to the endpoint.
     - After the endpoint is typed, Enter submits the form, and the new webhook is listed.
   - `campaigns-create-retire`:
     - Filling the new-campaign form and clicking Create lists the values with investment `12.500`.
     - Edit, then Retire, leaves the row marked Retired with no form, and the campaign is stored as retired.
   - `campaigns-duplicate-alert`: the same UTM values again answer 400 with "A live campaign already has those UTM values." as the alert. One campaign is stored.
   - `campaigns-keyboard-create`: keyboard only. Tab follows the form's order, Enter submits, and the campaign is listed.
   - `webhooks-layout-390`, `webhooks-layout-1280`, `campaigns-layout-390`, `campaigns-layout-1280`: each page, with the rows the earlier cases made, has no horizontal page overflow at 390 and at 1280 pixels wide, and no single-word table cell (heading or value) wraps onto a second line. The heading keeps the shared page margin (at least 16 px from the left edge). The wrap check measures the text's own line boxes with a DOM `Range`, so a tall row does not count. A screenshot is kept for each.
   - `non-admin-not-found`: operator staff get a 404 "Not found" page with no form for webhooks. A candidate gets 404 for campaigns.
6. **Layout fix found by this check:** the first run showed that at 390 pixels the webhooks and campaigns tables fit only by breaking words mid-word ("Eve nt", "Met hod", "Sou rce", the event names and the buttons). Both tables now sit in the shared `directory-table` box that the other staff directories use: cells keep whole words and the table scrolls sideways inside its box, while the page itself does not overflow. The layout cases fail if a single-word cell wraps again.
7. **Margin fix (31 Dec 2026), found by the comms staging walk's local proof** (`walk/comms.mjs` run on the browser-acceptance gateway): both pages' text started at the window's edge, because their `<main>` had no class. Each now carries the shared `profile-main` class, as the other staff pages do. The layout cases now check the margin; before the fix the walk's margin check failed on all four campaigns and webhooks layout cases.
8. **Output:** `evidence.json` and `evidence.md` (each case's status, screenshot and first error line; the candidate SHA; Playwright and Chromium versions; whether Chromium was the pinned build), plus one PNG for each case that takes one. No cookies, session values, HTML, traces or HAR are recorded. Every case starts NOT_RUN; the run exits 1 if any case does not pass, setup is blocked or a cleanup step fails.
9. **Still needed:**
   - an Arabic reading of these pages, if staff pages are ever shown in Arabic (they are English today);
   - the operator's sign-off for the release rows.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-admin.mjs`. It is separate from the profile runner (`run.mjs`, `fixture.mjs`), which it does not change. It only imports `prepare-tls.mjs`'s output through the environment.
- **CI:** `.github/workflows/comms-browser-acceptance.yml`, on pull requests touching the comms or reports gateway, packages and stores, migrations, the runner or the lockfile. It uses PostgreSQL 17.11 as a service and the pinned Chromium (`npx playwright install --with-deps chromium`). It uploads the screenshots and evidence.
- **Local run (author):** 13/13 passed against PostgreSQL 17, with the preinstalled Chromium 158.0.8127.88 via `COMMS_BROWSER_EXECUTABLE`. That is not the pinned 156.0.8078.4, which the proxy here cannot download, so the evidence says `pinnedChromium: false`. CI runs the pinned build.
- **Negative check (author, not committed):** with the built gateway answering a stale form with 400 instead of 409, `webhooks-stale-two-tabs` failed ("the second tab's older form is a conflict") and the run exited 1. No `comms_browser_` database was left.
- **Negative check for the wrap test (author):** with only the webhooks table in its box, `campaigns-layout-390` failed and named the wrapped cells (Source, Medium, Campaign, Content, Term); with both boxes in place the run was 13/13.
- **Commands:**
  - `npm run build`
  - `prepare-tls.mjs` prints JSON with `HOME`, `BROWSER_ACCEPTANCE_TLS_CERT`, `BROWSER_ACCEPTANCE_TLS_KEY` and the test CA paths. It does not set them, so export them in the same shell before the runner.
  - The exported `HOME` is a throwaway one, so Playwright would look for its browsers there. As CI does, set an absolute `PLAYWRIGHT_BROWSERS_PATH` first, install the pinned Chromium into it, and run with the same path:

    ```sh
    export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright-comms"  # your real HOME, outside the checkout
    npx --no-install playwright install chromium
    eval "$(node tools/browser-acceptance/prepare-tls.mjs "$(mktemp -d)" | node -e 'const v=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const[k,x]of Object.entries(v))console.log(`export ${k}=${JSON.stringify(x)}`)')"
    COMMS_BROWSER_DATABASE_URL=postgres://…@localhost:5432/… node tools/browser-acceptance/comms-admin.mjs
    ```
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- Product change: the webhooks and campaigns tables are wrapped in the existing `directory-table` box (markup only, no route, data or style change). No migrations or matrix rows changed. No production data, credentials or hosts are used.
- **Cleanup failures:** a browser context that fails to close after a case is a cleanup failure, which makes the run invalid (`valid: false`) and exits 1. `tools/browser-acceptance/comms-close-control.mjs` proves this for this runner in CI. It makes every context's close reject after really closing it, then requires exit 1, `valid: false`, no blocker, every case PASS, the browser closed and the run's database dropped. See `comms-list-exports-browser-evidence.md`.
