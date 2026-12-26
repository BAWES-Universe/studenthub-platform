# C-03 profile background: synthetic browser acceptance evidence

This is synthetic evidence that a person's education, experience, skills and links work in a real browser. Real Chromium opens the page, opens each add form, fills and saves it, removes and restores an entry by keyboard, and opens a record's page, against the real gateway and PostgreSQL. It is **not release verification**. Row C-03 stays where the release matrix has it until the separate release check signs it off. The request rules, ownership, limits and JSON answers are covered in `background-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journey and row:** C-03, served at `/profile/background`.
   - A person opens a section's "Add …" form, fills it and presses Save. The browser sends the form to `POST /profile/background/<kind>` and follows the 303 to `?saved=<kind>#<kind>`.
   - They remove an entry and restore it from "Recently removed".
   - They open a record's page at `/profile/background/<kind>/<id>`.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application, …, createRuntimeProfileRecordsFromEnv(env))`, the production profile records runtime, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_bg_browser_`). It is created on a loopback PostgreSQL server only (`tools/browser-acceptance/src/loopback-database.ts`, checked before the first connection), proven fresh, migrated, and dropped at the end. The drop is registered before the database is created, and the run records its database's exact name (`recordedRunDatabase`).
   - **People:** six new people, one for each journey that writes or could write, so every journey starts from a person with no records, whether it runs alone or after the others.
   - **What is compared:** after each journey, the person's records in `candidate_profile_records` (kind, state and the whole `fields` object, oldest first) and their `profile_record.*` operations in `authorization_mutation_audit`, in order.
   - No catalogue entry is used: education is a school that isn't listed.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-background.mjs`, 8):
   - **Layout,** on these pages: the empty page with its forms closed and with all four open (390 and 1280), the page after four saves (390), the refused experience (1280) and the page after a remove (1280):
     - the heading answers;
     - the page does not overflow sideways and keeps the shared page margin;
     - no word breaks across lines;
     - every button and link is at least 24 pixels square.
     - The record page is checked for sideways overflow only.
   - **`empty-layout-390` and `empty-layout-1280`:**
     - The page has four empty sections ("No education added yet." and so on) and four add forms, which start closed.
     - Opening the page writes nothing.
   - **`add-each-kind-390`:** the browser opens each form by its summary, fills it and presses Save.
     - **Experience:** `Cashier & <lead> …` at Sultan Center from 2019. The page comes back at `?saved=experience#experience`, with that section as the page's `:target` and in view, and "Saved.". The role shows as text, with no `<lead>` element, and the years read "2019 – now".
     - **Education:** a school that isn't listed, picked in the browser's own select, "Gulf College", Design, 2021. It reads "Design · Graduated 2021".
     - **Skill:** Excel.
     - **Link:** Portfolio. Its `href` is the address, and its `rel` is exactly `noopener noreferrer nofollow`.
     - Stored: four records with exactly the fields entered (years as numbers, the blank end year left out), and four `profile_record.create` audits.
   - **`refused-keeps-draft-1280`:**
     - An end year before the start gets 400. The page shows "The end year can’t be before the start year.", keeps the form open and keeps the draft.
     - A `javascript:alert(1)` address passes the browser's own URL check, so the server refuses it. It gets 400 with "Enter a full web address starting with https://" and keeps the draft, and no `javascript:` link appears anywhere.
     - Nothing is stored.
   - **`browser-required-fields-1280`:** the browser's own checks stop incomplete forms before they are sent.
     - These are an experience without a role, an empty skill, and a link whose address is "not an address".
     - The role is flagged `valueMissing`, and the address is flagged `typeMismatch`.
     - No POST is sent, the page stays, and nothing is stored.
   - **`record-page-390`:** after a save, the experience's own page lists Role, Employer, Start year, End year, State, Created and Updated. The values read, as text, the role, "Sultan Center", "2019", "Present" and "Active". Opening it writes nothing.
   - **`remove-restore-keyboard-1280`,** keyboard only:
     - Tab reaches the skill's Remove, and Enter gives `?removed=skill` with "Removed. You can restore it below." and an empty section.
     - Tab reaches Restore, and Enter gives `?restored=skill` with the skill back.
     - Audits: `create`, `remove`, `restore`.
   - **`signed-out-401`:** signed out, the page answers 401 with "Let’s get you signed in." and no form.
6. **Findings:** none that needed a change. The pages passed on the first run.
   - **Negative check:** in the built page, the link's `rel` was cut to `noopener` and every `required` attribute was removed. `add-each-kind-390` failed on "the link opens safely", and `browser-required-fields-1280` failed on "the empty role is flagged". With the real build, the run was 8/8.
   - **Observed, not changed** (outside this check's files): the list does not link to a record's own page, so that page is reached only by its address.
7. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - Each case records its status, screenshots and first error line.
   - No cookies, session values, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the run invalid (`valid: false`). A browser context that fails to close counts as a cleanup failure. `tools/browser-acceptance/comms-close-control.mjs background` proves it for this runner, as for the other comms runners.
8. **Still needed:**
   - education against listed universities, degrees and majors from the live catalogue;
   - imported legacy records;
   - the Arabic interface;
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-background.mjs`, with the same setup shape as `comms-self-edit.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`, after the shared failure pages checks. It also runs when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/background/`. The main job's limit goes from 90 to 95 minutes, the sum of its steps.
  - The close control gets a `background` entry in `RUNNERS` and in the `comms-close-control` matrix (12 and 49 minutes, as for the others).
  - The workflow now also runs on changes to `apps/gateway/src/profile-records-http.ts`, `apps/gateway/src/profile-records-runtime.ts` and `packages/profile-records/**`.
- **Local runs (author):**
  - The runner passed 8/8 twice against PostgreSQL 17, with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build). Each run's record ended `"dropped": true`.
  - `comms-close-control.mjs background` passed. The run was invalid with "closing a browser context in empty-layout-390" and exited 1. The browser closed and the run database was dropped.
  - No `comms_bg_browser_` database was left.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-background.mjs` as the runner and `COMMS_BACKGROUND_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run:** as in `comms-error-pages-browser-evidence.md`. Drop only the exact name in a `run-database-<tag>.json` record not marked dropped, on the checked loopback server, and never by prefix. A `comms_bg_browser_…` database with no readable record is reported and left in place.
- **Scope:** test, workflow and docs only. No product source, migrations, matrix rows, production data, credentials or outside hosts. Universe is untouched.
