# C-02 profile self edits: synthetic browser acceptance evidence

This is synthetic evidence that a person's own profile edits work in a real browser. Real Chromium opens the profile, follows an Edit link, fills the field's form and presses Save by mouse and by keyboard, against the real gateway and PostgreSQL. It is **not release verification**. Row C-02 stays where the release matrix has it until the separate release check signs it off. The token, replay, conflict and refusal rules are covered in `self-edit-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journey and row:** C-02, served at `/profile/edit/<field>`.
   - A person opens `/profile` and follows a field's Edit link (`Edit <field>`) to `/profile/edit/<field>`.
   - The browser sends the form itself to `POST /profile/edit/<field>/save`, with the form's signed token and the browser's own `Origin` and `Sec-Fetch-Site`.
   - It follows the 303 to `/profile#field-<field>`, where the confirmation is shown once.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with a random `SAFE_WRITE_SIGNING_KEY` for each run. It is served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_selfedit_browser_`). It is created on a loopback PostgreSQL server only (`tools/browser-acceptance/src/loopback-database.ts`, checked before the first connection), proven fresh, migrated, and dropped at the end. The drop is registered before the database is created.
   - **People:** ten new people (Noor, Sara, Lina, Dana, Maha, Rana, Huda, Amal, Reem and Noura), one for each person a journey writes for or could write for, so every journey starts from people with no profile row, whether it runs alone or after the others.
   - **Catalogue:** the run's database starts with no catalogue. The run adds its own active countries (Bahrain `BH`, Egypt `EG`, Kuwait `KW`) and universities (Gulf University, Kuwait University, Retiring College) to `catalogue_items`, plus one university that is already deleted (Closed Institute).
   - **What is compared:** after each save and each refusal, the person's whole `person_profiles` row and their count of `profile.safe_write` rows in `authorization_mutation_audit`.
     - Every column is compared. The column list is read from the database, so a column added later is compared too.
     - Each value column must hold the saved value or be empty. Each `*_written_at` column must be set exactly for the saved fields (its time is the server's).
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-self-edit.mjs`, 10):
   - **Layout,** on these pages: the name form (390, and 1280 in the Cancel journey), the gender and birth date forms (1280), the refused-name page (1280), the stale-tab page (390), the phone form and the taken-phone page (390), the nationality and Kuwaiti-mother forms (1280), the university form (390) and the refused-university page (1280):
     - the heading answers;
     - the page does not overflow sideways and keeps the shared page margin;
     - no word breaks across lines;
     - every button and link is at least 24 pixels square.
   - **`save-name-390`:**
     - From `/profile`, "Edit Display name" opens the form.
     - The browser fills the field and presses Save, and lands on `/profile#field-displayName`.
     - The saved row is the page's `:target` and is in view.
     - "Save confirmed" and its exact words are shown, and the row shows the new name.
     - A reload shows no confirmation and keeps the name, and only the session cookie is left in the browser.
     - Stored: the name, and 1 audit row.
   - **`refused-name-keeps-draft-1280`,** submitted by keyboard:
     - Typing a one-word name and pressing Enter gives 400, with the form offered again.
     - Focus moves to the error summary, which links to the field and gives the reason.
     - The field keeps the draft and is marked `aria-invalid`.
     - Clicking the summary's link puts focus in the field.
     - Nothing is stored: no row and no audit.
   - **`choice-and-date-keyboard-1280`:**
     - Gender, by keyboard: Tab reaches the first choice, ArrowDown chooses Female, and Enter saves. The profile shows "Female". Stored right then: the gender alone, and 1 audit row.
     - Birth date, through the browser's own date control: 1999-04-30 saves with a confirmation.
     - Stored: gender `female` and birth date `1999-04-30`, and 2 audit rows.
   - **`second-tab-stale-390`:**
     - Two tabs open the name form, and the first saves.
     - The second tab's save gets 409 and the exact "This value changed since you opened the form…" reason. The current value is shown, and the draft is kept on a new form.
     - The whole row after the 409 is the row the first save left, its write times included.
     - Stored: the first value only, and 1 audit row.
   - **`cancel-writes-nothing-1280`:** filling the form and pressing Cancel goes back to `/profile`, with no confirmation and without the draft. Nothing is stored.
   - **`phone-save-and-taken-390`:**
     - From `/profile`, "Edit Phone number" opens the form. Its input is `type="tel"`.
     - A random `+9655…` number saves. The profile shows it grouped as `+965 5xxx xxxx`, reading left to right.
     - Stored: the phone alone, and 1 audit row.
     - A second person typing the same number gets 400 with "This contact value is not available.". The field is empty, so the number is not echoed back, and it is marked `aria-invalid`. The page has the shared error summary.
     - Nothing is stored for the second person.
   - **`nationality-and-mother-1280`:**
     - With no nationality, `/profile/edit/kuwaitiMother` answers 403 "This question applies only when your nationality is not Kuwaiti.".
     - The nationality select offers "Choose nationality", Bahrain, Egypt and Kuwait, in that order. Bahrain, picked in the browser's own select, saves, and the profile shows "Bahrain".
     - Now the Kuwaiti-mother form is offered, with "Not recorded", "Yes" and "No". By keyboard, Tab reaches the choices, ArrowDown chooses Yes, and Enter saves. The profile shows "Yes".
     - Stored: Bahrain's catalogue id and `kuwaiti_mother` true, and 2 audit rows.
     - After the nationality changes to Kuwait, stored as Kuwait's id with a third audit row, the question answers 403 again.
   - **`university-choose-clear-390`:**
     - The select offers "Not recorded" and the three active universities. The deleted one is not offered.
     - Kuwait University saves and is shown. Stored: its id alone, and 1 audit row.
     - Reopened, the form has it selected. Choosing "Not recorded" clears it: the profile shows "Not recorded", the stored id is empty, and there are 2 audit rows.
   - **`retired-choice-1280`:**
     - The form is opened and Retiring College is chosen. The university is then deleted in the catalogue before Save.
     - The save gets 400 "Choose one of the available options.". Focus is on the shared error summary, which links to `#field-university`. The deleted university is no longer offered.
     - Nothing is stored.
   - **`signed-out-401`:** with no session the form path answers 401 with "Sign in again to continue safely." and no form.
6. **Finding fixed by this check:**
   - The error summary's link, which is how a person reaches the field to fix it, was 20 pixels tall, below the 24-pixel tap target. It is now an inline block of at least 24 pixels (one rule in `apps/gateway/src/ui/profile-kit.ts`, under `#profile-error-summary`, so it applies to every profile form's error summary).
   - The E1 main-host golden table in `apps/gateway/test/universe-embed-http.test.ts` is re-pinned for the two `GET /assets/studenthub.css` rows, which serve that stylesheet. No other row changes.
   - **Negative check:** before the fix, `refused-name-keeps-draft-1280` failed on "every control can be tapped" (the link was 605×20). With the fix, the run was 6/6.
   - **Found by the choice cases:**
     - The nationality, university and Kuwaiti-mother forms used a summary of their own on a refusal. It was unstyled: no notice box, a plain heading, and a bare link. Those forms now use the same markup as every other field: the `p-notice-error` notice, the `profile-error-heading` heading, and the reason as a list item (`apps/gateway/src/profile-browser-edit-http.ts`, markup only).
     - On a phone, a reason that wraps put the summary's bullet on its last line, because the link is an inline block. The link is now top-aligned (`vertical-align: top`, the same rule in `profile-kit.ts`), so the bullet sits on the first line. The two stylesheet rows of the E1 golden table are re-pinned again.
     - **Negative check:** with the old markup and without the new rule, in the built files, `phone-save-and-taken-390` (which can fail only on the rule) and `retired-choice-1280` failed on "the shared error summary". With both fixes, the run was 10/10.
7. **Observed, not changed** (outside this check's files):
   - The civil ID pages (`civil-id-http.ts`, `civil-id-suggestion-http.ts`) still use the old unstyled `p-error-summary` markup. They are another journey's pages.
   - On a new person's profile, empty fields read "Unavailable", where the phone and profile link read "Not recorded". The profile also shows "Couldn't check right now" for the checklist in this runtime. Neither is asserted here.
8. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - Each case records its status, screenshots and first error line, and the refused case also records the reason shown.
   - No cookies, session values, tokens, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the run invalid (`valid: false`). A browser context that fails to close counts as a cleanup failure. `tools/browser-acceptance/comms-close-control.mjs self-edit` proves it for this runner, as for the other comms runners.
9. **Still needed:**
   - the Arabic interface for the other fields (the language switch and the name form in Arabic are now in `comms-arabic-profile-browser-evidence.md`, synthetic);
   - the nationality, university and Kuwaiti-mother choices against the live catalogue (here the run adds its own);
   - fields with imported legacy values;
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-self-edit.mjs`, with the same setup shape as `comms-list-exports.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`, after the list exports checks. It also runs when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/self-edit/`. The main job's limit goes from 80 to 85 minutes, the sum of its steps.
  - The close control gets a `self-edit` entry in `RUNNERS` and in the `comms-close-control` matrix (12 and 49 minutes, as for the others).
  - The workflow now also runs on changes to `apps/gateway/src/ui/profile-kit.ts`, `apps/gateway/src/profile-browser-edit-http.ts` and `packages/profile/**`, and, since the choice cases, on `apps/gateway/src/wiring/profile.ts` and `packages/db/src/person-profile-store.ts`.
- **Local runs (author):**
  - The runner passed 6/6 twice against PostgreSQL 17, and again after review follow-ups (the whole-row comparison and the added layout pages). With the expected write times forced to empty, `save-name-390` and `choice-and-date-keyboard-1280` fail, so the write-time columns are really compared. It ran with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build).
  - With the choice cases, the runner passed 10/10 three times. Each run's record ended `"dropped": true`.
  - `comms-close-control.mjs self-edit` passed: the run was invalid with "closing a browser context in save-name-390", exited 1, the browser closed and the run database was dropped.
  - No `comms_selfedit_browser_` database was left.
- **Other suites run after the fix (author):**
  - the whole gateway test folder, with every failure accounted for: the one failure was the E1 stylesheet row, which is re-pinned above, and `universe-embed-http` then passed 8/8;
  - `profile-kit`, `profile-journey`, `profile-browser-edit-http` and `web-ui`: 71/71;
  - `postgres-people-self-edit-acceptance`: 2/2.
  - After the choice-case fixes: `profile-browser-edit-http` 16/16, `profile-kit` 14/14, `web-ui` 29/29, and `universe-embed-http` 8/8 after the re-pin.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-self-edit.mjs` as the runner and `COMMS_SELF_EDIT_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_selfedit_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:** one CSS rule (and later a second declaration in it), the choice fields' summary markup, and their golden pins. No migrations, routes, matrix rows, production data, credentials or outside hosts. Universe is untouched.
