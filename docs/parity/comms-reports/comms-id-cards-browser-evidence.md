# A-04 ID cards and C-16 certificates: synthetic browser acceptance evidence

This is synthetic evidence that the staff ID cards page, a person's own card, and the experience certificates (the person's and the staff view) work in a real browser. Real Chromium reads the pages, uses the issue form by mouse and by keyboard, and follows the links, against the real gateway and PostgreSQL. It is **not release verification**. Rows A-04 and C-16 stay where the release matrix has them until the separate release check signs them off. The page-level acceptance, including what the PDFs draw, is in `id-cards-acceptance-evidence.md` and `certificates-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journeys and rows:**
   - A-04 `/workspace/id-cards`: staff search the people who need a card, tick two and issue them, download the batch to print, and see the cards under "All cards". Another card is issued by keyboard alone. The person then reads their own card at `/profile/id-card` and downloads it.
   - C-16 `/profile/certificates`: a person opens one certificate from their list and goes back. Staff open a person's certificate from `/workspace/certificates?person=…`.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - The callback URL is on the same origin, so the issue form's same-origin check runs as it does in production.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_id_cards_browser_`).
     - It is created on a loopback PostgreSQL server only, and proven fresh before use.
     - The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, on the endpoint the driver would really use: the URL host must be localhost, 127.0.0.1 or ::1, the URL may set no query parameter but `sslmode` (so no `?host=`, `?hostaddr=`, `?port=` or `?service=` override), PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and PGSERVICEFILE must be unset. `dist/tools/browser-acceptance/test/loopback-database.test.js` covers each refusal. It also runs the ID cards runner as an awaited async child against a listener that counts connections on the test's own event loop: a control run with an allowed URL naming the listener connects and the counter rises, then runs with a `?host=` override and with PGSERVICE set are refused by the guard with zero connections counted.
     - It is migrated, then used by the gateway and the fixture.
     - It is dropped at the end. The drop is registered before the database is created.
   - **People:**
     - operator staff (`staff` on `root`, subtree);
     - Alia, Faris and Omar, each working at the fixture store;
     - Zed, a candidate who was never placed.
   - **Fixture:**
     - One company under the root organization, "Al Sultan General Trading Company", with two stores: "The Avenues, Phase Four" and "Marina Mall, Salmiya".
     - Alia worked at Marina Mall from 5 January to 20 March 2025. She has worked at the Avenues since 1 June 2025.
     - Faris has worked at the Avenues since 1 July 2025, and Omar since 1 August 2025.
     - The dates are fixed, so nothing depends on the day of the run.
     - The names carry the run's own word, which the staff search uses.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-id-cards.mjs`, 33):
   - **Layout,** at 390 and 1280 pixels for these pages:
     - `id-cards-needs`, before any card;
     - `id-cards-issued`, after the issue;
     - `own-card` (Alia);
     - `own-certificates` and `own-certificate` (Alia's Marina Mall certificate);
     - `staff-certificates` and `staff-certificate`;
     - `arabic-own-card`, `arabic-own-certificates`, `arabic-own-certificate`, `arabic-own-statistics` (`/profile/statistics`) and `arabic-own-interviews` (`/recruit/my-interviews`): the own pages after Alia chooses Arabic (a `person_preferences` row, as the profile's language form writes). Their headings are the Arabic ones.
     - The Saved page that answers the issue form is checked the same way inside `issue-batch` (390) and `issue-keyboard` (1280).
     - Each page answers 200 with its own heading, and does not overflow sideways.
     - The heading keeps the shared page margin. On a right-to-left page it keeps the right margin too.
     - No word in a table heading, a table cell or a field list breaks across lines. This is measured word by word, and a break right after a hyphen counts as a normal break.
   - **`issue-batch`:**
     - The Name search lands on `?view=needs&name=<word>`, where exactly Alia, Faris and Omar read "No card".
     - Ticking Alia and Faris and pressing "Issue cards" answers "2 cards issued, valid until <date>".
     - "Download these cards to print (PDF)" answers 200 as `application/pdf`.
     - "See all cards" lists both, each with a card number and a PDF link.
   - **`issue-keyboard`:**
     - Tab reaches Omar's checkbox, and Space ticks it.
     - Tab reaches "Issue cards", and Enter answers "1 card issued".
     - Exactly one card event is recorded for Omar.
   - **`own-card`:**
     - Alia's card says "This card is valid." and shows her name, the company and the store.
     - "Download to print (PDF)" answers a PDF.
     - Zed is told he has no card yet.
   - **`own-certificates-to-detail`:**
     - Alia's list has one row per store: Marina Mall dated 5 January to 20 March 2025, and the Avenues from 1 June 2025, "Still working".
     - The list's PDF link answers a PDF.
     - "View certificate" opens the Marina Mall certificate with those details, and "Back to your experience certificates" returns.
   - **`staff-certificates-to-detail`:**
     - The staff list names Alia.
     - "View certificate" opens the Avenues certificate, and its PDF link answers a PDF.
     - "Back to this person's experience certificates" returns.
   - **`refused-not-found`:**
     - Zed gets 404 and the "Not found" page, with nothing to submit, for the needs list, the issued list, the staff certificates list and a staff certificate.
     - He gets the same for Alia's own certificate at `/profile/certificates/<id>`.
   - **`arabic-own-certificates-to-detail`** (390 px, after Alia chooses Arabic):
     - The list is `lang="ar" dir="rtl"`. Its rows carry the company and store as written, and Arabic dates with the day and year isolated left to right: "5 يناير 2025" to "20 مارس 2025", and "1 يونيو 2025", "لا يزال يعمل".
     - "الشهادة (PDF)" answers a PDF. "عرض الشهادة" opens the Marina Mall certificate with Arabic labels, and "العودة إلى شهادات الخبرة" returns.
     - Her card reads "هذه البطاقة صالحة." and still downloads as a PDF.
     - The staff view of her certificates stays English (`lang="en"`).
   - **`arabic-own-statistics`** (390 px): `/profile/statistics` is `lang="ar" dir="rtl"`, with the sections "وقت العمل", "الأجر" and "المقابلات". Counts read "label: number" (for example "الساعات: 0، الدقائق: 0، الثواني: 0"), which is correct Arabic for any number, with the numbers isolated left to right. Nothing is paid yet, so it says "لم يُدفع لك أي مبلغ بعد.", and the pay, work history and interviews links keep their addresses.
   - **`arabic-own-interviews`** (390 px), after the statistics case: one finished interview for Alia on a fixed past date (10 June 2025, 45 minutes, in person, "Gate 3"), seeded as the recruit store keeps it (request, pipeline card, interview). Her list is right to left. The company (the recruit store reads the organization's own name) and the store are first-strong isolates, then "مكتملة". The time line reads "2025-06-10 10:30 (بتوقيت الكويت) · المدة بالدقائق: 45 · حضوريًا · Gate 3", with the time and minutes isolated left to right. The position opens `/recruit/interviews/<id>`, whose heading is the position, and "العودة إلى مقابلاتي" (a full-size button) returns.
   - The runner sets a random `SAFE_WRITE_SIGNING_KEY` for the run, as `comms-arabic-profile.mjs` does. That wires the profile reader the own pages use for the language choice. Without it the gateway has no profile reader, and the pages stay English.
6. **Findings fixed by this check:** the first run failed all 14 page layout cases and one journey.
   - **No margin.** Every page's text started at the window's edge. Each `<main>` on these pages now carries the shared `profile-main` class.
   - **Tables.** The tables now sit in the shared `directory-table` box, which scrolls sideways on a narrow screen.
   - **No way into a certificate.** A person's own certificate list linked only the PDF. Its detail page existed at `/profile/certificates/<id>`, but nothing linked to it. The list now has a "View certificate" link on each row, as the staff list already had.
   - These are markup changes only, in `apps/gateway/src/reports/id-cards-http.ts` and `certificates-http.ts`. Routes, JSON, PDFs and access are unchanged.
   - **Tests kept in step:** two acceptance suites pin these pages' markup.
     - `postgres-people-id-cards-acceptance` pins the Saved page's `<main>`.
     - `postgres-people-certificates-acceptance` pins the detail page's `<main>` and the list row, which gains the new link.
     - Both suites are updated, and their mutation harnesses still kill 14/14 and 16/16.
   - **Negative check:** before the fix, the run failed with "the page keeps its margin" on every layout case. `own-certificates-to-detail` timed out looking for "View certificate". With the fix, the run was 20/20.
7. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - It records each case's status, screenshot and first error line, the candidate SHA, the Playwright and Chromium versions, and whether Chromium was the pinned build.
   - No cookies, session values, HTML, PDFs, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the whole run invalid (`valid: false`, and "Run invalid" first in `evidence.md`).
8. **Still needed:**
   - an Arabic reading of the staff pages (they stay English by design for now), and a native speaker's read of the Arabic wording;
   - a person reading a printed card and certificate;
   - legacy parity on real rows (as in the acceptance notes);
   - the operator's sign-off for the release rows.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-id-cards.mjs`, with the same setup shape as `comms-platform.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`. It runs after the platform checks, and also when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/id-cards/`.
- **Local run (author):** 30/30 against PostgreSQL 17 (20/20 before the Arabic cases were added, 27/27 before the statistics cases, 30/30 before the interviews cases), with the preinstalled Chromium 158 (`pinnedChromium: false`; CI runs the pinned build). No `comms_id_cards_browser_` database was left.
- **Other suites run after the fix (author):**
  - the whole gateway test folder: 1211/1211;
  - `postgres-people-id-cards-acceptance`, `postgres-people-certificates-acceptance` and `postgres-reports-id-cards`;
  - harnesses: ID cards acceptance 14/14, certificates acceptance 16/16, certificate detail 4/4, certificate staff detail 5/5.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-id-cards.mjs` as the runner and `COMMS_ID_CARDS_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_id_cards_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:** markup only, plus the one link. No migrations, matrix rows, production data, credentials or outside hosts.
- **Cleanup failures:** a browser context that fails to close after a case is a cleanup failure, which makes the run invalid (`valid: false`) and exits 1. `tools/browser-acceptance/comms-close-control.mjs` proves this for this runner in CI. It makes every context's close reject after really closing it, then requires exit 1, `valid: false`, no blocker, every case PASS, the browser closed and the run's database dropped. See `comms-list-exports-browser-evidence.md`.
