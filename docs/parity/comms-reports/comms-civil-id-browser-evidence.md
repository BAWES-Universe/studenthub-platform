# C-05 civil ID: synthetic browser acceptance evidence

This is synthetic evidence that a person's own civil ID page works in a real browser. Real Chromium opens `/profile/civil-id`, fills its form, saves it, and reads the civil ID row on `/profile`, against the real gateway and PostgreSQL. It is **not release verification**. Row C-05 (people lane) stays where the release matrix has it until the separate release check signs it off. The request rules are covered by `apps/gateway/test/civil-id-http.test.ts`. This note covers only what a browser adds.

## Template

1. **Journey and row:** C-05, served at `/profile/civil-id`.
   - A person opens the page, picks the country, types the number, picks the expiry date and presses Save.
   - The browser sends the form to `POST /profile/civil-id` with its own `Origin` and `Sec-Fetch-Site`, and follows the 303 to `/profile#field-civilId`.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(…, createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The run sets a random `CIVIL_ID_ENCRYPTION_KEY` (32 bytes, base64), so the civil ID service is wired as the gateway wires it.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_civilid_browser_`). It is created on a loopback PostgreSQL server only (`tools/browser-acceptance/src/loopback-database.ts`, checked before the first connection), proven fresh, migrated, and dropped at the end. The drop is registered before the database is created, and the run records its database's exact name (`recordedRunDatabase`).
   - **People:** seven new people, one for each person a journey writes for or could write for.
   - **Numbers:** random 12-digit Kuwaiti numbers for each run.
   - **What is compared:** after each journey, the person's `person_civil_ids` row and their `person_civil_id_events` rows, oldest first.
     - From the row: country, expiry, the review flag, revision, whether it is released, and whether a number is held.
     - From the events: the fields each one names.
     - The stored ciphertext and hash are checked not to contain the number's digits.
     - **Refused saves:** for a person who already has a row, the whole row (every column, the ciphertext and hash as bytes) and every event (every column) are snapshotted in memory just before the refused submit, then compared after it. Only whether they are equal is asserted, so no stored value is printed. This applies to the first person in `duplicate-number-390`, the refused country change in `keep-number-change-expiry-1280` and the stopped tab in `second-tab-stale-390`. A person with no row is compared with "no row, no events".
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-civil-id.mjs`, 8):
   - **Layout,** on these pages: the empty form (390 and 1280), the refused-number page (1280), the duplicate page (390), the country-change refusal (1280) and the stale-tab page (390):
     - the heading answers;
     - the page does not overflow sideways and keeps the shared page margin;
     - no word breaks across lines;
     - every button and link is at least 24 pixels square.
   - **`form-layout-390` and `form-layout-1280`:**
     - The country select offers Kuwait and Bahrain, with Kuwait chosen first.
     - The number field asks for the number keyboard (`inputmode="numeric"`) and has `autocomplete="off"`.
     - The expiry is the browser's own date control.
     - Opening the page writes nothing.
   - **`save-masked-390`:**
     - The number is typed with spaces. With an expiry, it saves and lands on `/profile#field-civilId`.
     - The row reads `•••• •••• <last four>, expires 2030-05-01`, and the full number is nowhere in the page.
     - Reopened, the form keeps the country and expiry, leaves the number empty, shows "Leave blank to keep the number on file.", and again has the full number nowhere in the page.
     - Stored: Kuwait, the expiry, waiting for its document check (`needs_review` true), revision 1, the number sealed, and one event naming number, country and expiry.
   - **`refused-keeps-draft-1280`:**
     - A three-digit Bahraini number gets 400 "Enter a valid civil ID number", shown in the page's alert as the shared notice.
     - Bahrain and the expiry are kept, and the number is not echoed.
     - An expired card gets 400 "This civil ID has expired", and the refused number is nowhere in the page.
     - Nothing is stored.
   - **`duplicate-number-390`:**
     - A second person saving the first person's number gets 409 "Civil ID number already in use with other account!", shown as the shared notice, without the number.
     - Nothing is stored for them. The first person's whole row and events, ciphertext and hash included, are exactly as before the refused submit.
   - **`keep-number-change-expiry-1280`:**
     - After a save, a blank number with a new expiry saves, and the row shows the same last four digits with the new expiry.
     - Changing the country with a blank number gets 400 "Enter the civil ID number again when changing country".
     - The refused country change leaves the whole row and events exactly as before it.
     - Stored: revision 2, and the events name number, country and expiry, then expiry alone.
   - **`second-tab-stale-390`:**
     - Two tabs open the form, and the first saves.
     - The second tab's save, with another number, gets 409 "Your civil ID details changed. Review them and try again.", and its form now shows the saved expiry.
     - The whole row and events, ciphertext and hash included, are exactly as the first save left them. The first save's expiry stands, the second number is not stored, and there is one event.
   - **`signed-out-401`:** signed out, the page answers 401 with "Sign in again to continue safely." and offers no civil ID form.
6. **Findings fixed by this check:**
   - **The refusal box was unstyled.** It used a class with no rules (`p-error-summary`), so the reason showed as plain text. The civil ID page and the civil ID suggestion page now use the shared notice classes (`p-notice p-notice-error`), keeping `role="alert"` and the same words (`apps/gateway/src/civil-id-http.ts`, `apps/gateway/src/civil-id-suggestion-http.ts`, markup only).
   - **A signed-out person was offered the form.** The 401 page showed the full form, which could never save. It now shows the reason and the link back, without the form.
   - **Negative check:** with both changes reverted in the built `civil-id-http.js`, `refused-keeps-draft-1280` and `duplicate-number-390` failed on "the refusal is the shared notice", and `signed-out-401` failed on "no civil ID form is offered". With the changes, the run was 8/8.
7. **Observed, not changed:**
   - "Leave blank to keep the number on file." is shown even when no number is on file.
   - The Country label wraps its select, so the select's name includes the chosen country. The runner finds it by its `name`.
   - Neither is asserted.
8. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - Each case records its status, screenshots and first error line.
   - No cookies, session values, civil ID numbers, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - Each cleanup step has a bounded wait of 60 s. A step that doesn't finish is recorded as a cleanup failure, the remaining steps still run, and the report is still written.
   - Each browser context close inside a case is bounded the same way, by the same helper (`within`). A close that doesn't settle within 60 s is recorded as `closing a browser context in <case>: the close did not finish within 60 s`, and the run goes on to the next case and its cleanup.
   - **Hung-close control:** the close control's `context-close-hangs` entry loads controls/context-close-hangs.mjs, where every context close never settles, and gives the child a 1 s bound (COMMS_BROWSER_CLEANUP_BOUND_MS, accepted only from 100 to 600000 ms). The run must exit 1, invalid, with the bounded close as its cleanup failure, every case passed, the browser closed and its database dropped. Locally it passed for this runner. With the runner from before the bound, the same control failed: the run never ended, and the supervisor's deadline killed it and dropped its database.
   - A blocker or a cleanup failure makes the run invalid (`valid: false`). A browser context that fails to close counts as a cleanup failure. `tools/browser-acceptance/comms-close-control.mjs civil-id` proves it for this runner, as for the other comms runners.
9. **Still needed:**
   - the document upload and the staff review that clear `needs_review`;
   - the civil ID suggestion page in a browser;
   - the Arabic interface;
   - imported legacy civil IDs;
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-civil-id.mjs`, with the same setup shape as `comms-background.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`, after the profile background checks. It also runs when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/civil-id/`. The main job's limit goes from 95 to 100 minutes, the sum of its steps.
  - The close control gets a `civil-id` entry in `RUNNERS` and in the `comms-close-control` matrix (12 and 49 minutes, as for the others).
  - The workflow now also runs on changes to `apps/gateway/src/civil-id-http.ts`, `apps/gateway/src/civil-id-suggestion-http.ts` and `packages/db/src/postgres-person-civil-id-store.ts`.
- **Local runs (author):**
  - The runner passed 8/8 twice against PostgreSQL 17, with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build). Each run's record ended `"dropped": true`.
  - `comms-close-control.mjs civil-id` passed. The run was invalid with "closing a browser context in form-layout-390" and exited 1. The browser closed and the run database was dropped.
  - No `comms_civilid_browser_` database was left.
  - **Review follow-up (amend 1):**
    - The runner passed 8/8 again.
    - **Snapshot control:** a copy of the runner overwrote the first person's ciphertext with random bytes before the duplicate submit, and the stopped tab's hash before its compare. `duplicate-number-390` and `second-tab-stale-390` then failed on the whole-row checks.
    - **Cleanup control:** a copy with a 1 s bound and a cleanup step that never finishes exited 1 with `valid: false` and "cleanup step 1 did not finish within 1 s". The browser still closed, and the run database was still dropped, with its record ending `"dropped": true`.
  - Gateway suites after the fix: `civil-id-http` 7/7, `civil-id-suggestion-http` 19/19, `civil-id-review-http` 18/18, `civil-id-review-shown` 3/3, `profile-completeness` 11/11 and `universe-embed-http` 8/8.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-civil-id.mjs` as the runner and `COMMS_CIVIL_ID_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run:** as in `comms-error-pages-browser-evidence.md`. Drop only the exact name in a `run-database-<tag>.json` record not marked dropped, on the checked loopback server, and never by prefix. A `comms_civilid_browser_…` database with no readable record is reported and left in place.
- **Scope:** the runner, its workflow step and close-control entry, and markup in the two civil ID page files. No CSS, routes, validation, migrations, matrix rows, production data, credentials or outside hosts. Universe is untouched.
