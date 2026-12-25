# A-27, A-28 and A-29 platform pages: synthetic browser acceptance evidence

This is synthetic evidence that the Integrations, Operations and Events pages work in a real browser. Real Chromium reads the pages and follows their links against the real gateway and PostgreSQL. It is **not release verification**. Rows A-27, A-28 and A-29 stay where the release matrix has them until the separate release check signs them off. The page-level acceptance is in `platform-integrations-acceptance-evidence.md`, `platform-operations-acceptance-evidence.md` and `platform-events-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journeys and rows:**
   - A-27 `/platform/integrations`: the operator admin reads the integration register and opens one entry (`/platform/integrations/INT-18`, Segment).
   - A-28 `/platform/operations`: the operator admin reads the scheduled jobs and opens one job's page (`/platform/operations/jobs/heartbeat`).
   - A-29 `/platform/events`: the operator admin reads the dormant event bus, opens a preview (`?preview=Candidate Profile Created`) and follows a service to its integration entry.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. The browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_platform_browser_`).
     - It is created on a loopback PostgreSQL server only, and proven fresh before use.
     - The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, on the endpoint the driver would really use: the URL host must be localhost, 127.0.0.1 or ::1, the URL may set no query parameter but `sslmode` (so no `?host=`, `?hostaddr=`, `?port=` or `?service=` override), PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and PGSERVICEFILE must be unset. `dist/tools/browser-acceptance/test/loopback-database.test.js` covers each refusal. It also runs the ID cards runner as an awaited async child against a listener that counts connections on the test's own event loop: a control run with an allowed URL naming the listener connects and the counter rises, then runs with a `?host=` override and with PGSERVICE set are refused by the guard with zero connections counted.
     - It is migrated, then used by the gateway and the fixture.
     - It is dropped at the end. The drop is registered before the database is created.
   - **People:** these all hold their grant on `root`:
     - the one operator admin (`admin`, subtree);
     - operator staff (`staff`, subtree);
     - a candidate (`candidate`, self).
   - **Fixture:** nothing beyond the people. The register is the committed one, the fresh database has no job runs and no email, and the event bus is dormant. So the pages show what a new environment shows.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-platform.mjs`, 17):
   - **Layout,** `integrations-`, `integration-entry-`, `operations-`, `operations-job-`, `events-` and `events-preview-layout-390` and `-1280`:
     - Each page answers 200 on its own path with its own heading, so a sign-in or error page cannot pass.
     - It does not overflow sideways.
     - The heading keeps the shared page margin.
     - No word in a table heading, a table cell, a caption or a field list breaks across lines. This is measured word by word on the text's line boxes, so a cell may still wrap between words. A break right after a hyphen is a normal break, so each part of a hyphenated word is measured on its own ("headless-" and "browser"); a break inside either part still fails.
     - A screenshot is kept for each.
   - **`integrations-to-entry`:**
     - Mixpanel's and Segment's rows read "Replace" (PostHog replaces them), and AWS MediaConvert's reads "Waiting for a decision".
     - "View AWS MediaConvert" opens its entry, which says it is waiting for a decision.
     - "Back to integrations" returns, and "Operations" opens Operations.
   - **`operations-to-job`:**
     - The heartbeat row reads "Never run" and "None" on the fresh database.
     - "View job" opens the job's page with "Worker heartbeat" as heading.
     - "Back to operations" returns, and "Integrations" opens Integrations.
   - **`events-preview-to-integration`:**
     - The page says "Analytics is off." and has no form.
     - The "Candidate Profile Created" link opens its preview.
     - The preview carries identifiers only (`event`, `occurredAt`, `subjectId`), and PostHog reads "Not sent: this service is off".
     - PostHog's "INT-17" link (in its Replaces cell) opens Mixpanel's integration entry.
   - **`events-keyboard`:** Tab from the top of Events reaches the preview link, and Enter opens the same preview, with the same checks.
   - **`refused-not-found`:**
     - Operator staff and a candidate each get a 404 for the register, Segment's entry, Operations, Events and the preview.
     - Each is the gateway's shared not-found page ("We can’t find that page."), with no form. Nothing says that the page exists.
6. **Layout fixes found by this check:** the first run failed three of the twelve layout cases.
   - **Words broke across lines.** At 390 pixels, table headings and cells broke mid-word on Integrations ("Credentials", "Replace", "MediaConvert", "Waiting") and on Operations ("Outcome", "Schedule", "Details").
   - **The fix:** every table on the three pages now sits in the shared `directory-table` box, which scrolls sideways on a narrow screen. This is markup only, in `apps/gateway/src/platform/integrations-page.ts`, `operations-page.ts` and `events-page.ts`. The pages already used the shared page margin. No style rule changed.
   - **Kept unchanged:** the pages' data, routes and JSON, and the refused callers' not-found page.
   - **Negative check:** against the build without the fix, `integrations-layout-390` and `operations-layout-390` failed, naming the broken words above. With it, the run was 17/17.
7. **Output:** `evidence.json` and `evidence.md`, plus one PNG for each case that takes one.
   - The evidence records each case's status, screenshot and first error line. It also records the candidate SHA, the Playwright and Chromium versions, and whether Chromium was the pinned build.
   - No cookies, session values, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the whole run invalid, whatever the cases say. `evidence.json` records `valid: false`, and `evidence.md` opens with "Run invalid" and the reason.
8. **Still needed:**
   - an Arabic reading of the pages;
   - for A-29, decisions D-OP1 and D5 (as in its acceptance note);
   - the operator's sign-off for the release rows.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-platform.mjs`. Its setup has the same shape as `comms-reports.mjs`, and it does not change the other runners.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`.
  - The step runs after the reports checks, and also when earlier checks fail, as long as the TLS step passed.
  - Its evidence goes to `comms-browser-acceptance-artifacts/platform/` in the same upload.
  - The workflow also runs on changes to `apps/gateway/src/platform/**`, `packages/observability/**` and `packages/db/src/postgres-email-outbox-store.ts`, which the pages read.
- **Local run (author):** 17/17 passed against PostgreSQL 17.
  - It used the preinstalled Chromium 158.0.8127.88 via `COMMS_BROWSER_EXECUTABLE`, which is not the pinned build, so the evidence says `pinnedChromium: false`. CI runs the pinned build.
- **Other suites run after the fix (author):**
  - The gateway tests for these pages (`platform-*.test`): 27/27.
  - `postgres-platform-{integrations,operations,events}-acceptance`: 7/7.
  - The mutation harnesses: integration detail 5/5, operations job 5/5, operations acceptance 25/25, integrations acceptance 20/20, events acceptance 20/20.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-platform.mjs` as the runner and `COMMS_PLATFORM_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_platform_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:**
  - The product change is limited to the table markup above.
  - No routes, migrations or matrix rows changed.
  - No production data, credentials or hosts are used.
- **Cleanup failures:** a browser context that fails to close after a case is a cleanup failure, which makes the run invalid (`valid: false`) and exits 1. `tools/browser-acceptance/comms-close-control.mjs` proves this for this runner in CI. It makes every context's close reject after really closing it, then requires exit 1, `valid: false`, no blocker, every case PASS, the browser closed and the run's database dropped. See `comms-list-exports-browser-evidence.md`.
