# Profile in Arabic: synthetic browser acceptance evidence

This is synthetic evidence that a person's profile works in Arabic in a real browser. Real Chromium switches `/profile` to Arabic with the profile's own language form, reads the profile right to left, edits the display name in Arabic, sees an Arabic refusal, and switches back, against the real gateway and PostgreSQL. It is **not release verification**. No release-matrix row changes. The language rules are covered by `apps/gateway/test/language-preference.test.ts`, and the field rules by the C-02 self-edit evidence. This note covers only what a browser adds.

## Template

1. **Journey:**
   - On `/profile`, a person picks العربية in the language select and presses "Review change". This is `POST /profile/language/preview`, then the review page at `/profile/language/review`.
   - They press "Confirm change" and land back on `/profile`, now in Arabic.
   - They edit their display name at `/profile/edit/displayName`.
   - They switch back the same way, from the Arabic page.
   - After switching to Arabic, they open their notifications feed at `/notifications` and mark lines read.
   - After switching to Arabic, they change their area at `/profile/area`, and share their location at `/profile/area/location`.
   - After switching to Arabic, they add, remove and restore education and experience entries at `/profile/background`.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(…, createRuntimeLoginFromEnv(env).application)`, with a random `SAFE_WRITE_SIGNING_KEY` for each run. It is served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_arabic_browser_`). It is created on a loopback PostgreSQL server only (`tools/browser-acceptance/src/loopback-database.ts`, checked before the first connection), proven fresh, migrated, and dropped at the end. The drop is registered before the database is created, and the run records its database's exact name (`recordedRunDatabase`).
   - **People:** six new people, one for each journey. Each starts in English with no profile row.
   - **What is compared:** after each journey, the person's `person_preferences.language`, their `person_profiles.display_name`, and their count of `profile.safe_write` rows in `authorization_mutation_audit`. In the feed journeys, it is the person's unread `notifications` rows. Each feed person gets two hours-decision rows (`work.session_approved` and `work.session_rejected`), which read no other table.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-arabic-profile.mjs`, 6):
   - **Layout:**
     - The shared checks run on these pages: the Arabic profile (390 and 1280), the Arabic name form and its refusal (390), the English profile after switching back (1280), and the Arabic feed (390 and 1280). The checks are:
       - the heading answers;
       - the page does not overflow sideways and keeps the shared page margin;
       - no word breaks across lines;
       - every button and link is at least 24 pixels square.
     - On Arabic pages the runner also checks:
       - `<html lang="ar" dir="rtl">`, and the body's computed direction is `rtl`;
       - the heading keeps a right-hand margin of at least 16 pixels;
       - the heading's text starts at its right edge.
   - **`switch-to-arabic-390`:**
     - The profile starts in English (`lang="en"`, `ltr`).
     - The language select offers "English" and "العربية", each in its own script.
     - Through the review page ("Review language change"), Confirm lands on an Arabic `/profile`: right to left, with the heading "ملفي الشخصي", the bell reading "الإشعارات" (text and label), and the select showing Arabic.
     - Stored: `ar`, no name, 1 audit row.
   - **`arabic-profile-1280`:**
     - Every Edit link on the Arabic profile is in Arabic script, with no Latin letters.
     - A reload stays Arabic.
     - The person's objective form opens in Arabic. That means it answers 200 and shows `#profile-edit-form` with its value field, labelled "الهدف المهني". An Arabic 503 page, which is also right to left, does not pass.
     - Stored: `ar`, 1 audit row.
   - **`edit-name-arabic-390`:**
     - The Arabic name form is checked for layout.
     - A one-word name, "نور", typed and sent by Enter, gets 400:
       - focus moves to the error summary;
       - the heading is "صحّح هذا الحقل" and the exact Arabic reason is shown;
       - the draft is kept, and the field is `aria-invalid`;
       - nothing is written.
     - "نور الهدى" then saves, landing on `/profile#field-displayName` with "تم تأكيد الحفظ", and the profile shows the name.
     - Stored: `ar`, the name, 2 audit rows.
   - **`back-to-english-1280`:**
     - From the Arabic profile, the review page is itself Arabic ("مراجعة تغيير اللغة", naming العربية and الإنجليزية).
     - Its "تأكيد التغيير" button returns the profile to English, left to right, with the English bell.
     - Stored: `en`, 2 audit rows.
   - **`arabic-feed-390`:**
     - The feed opens (200) in Arabic: right to left, with the title "الإشعارات · StudentHub" and the heading "الإشعارات.".
     - Both lines are in Arabic, newest first: "تم رفض ساعاتك المسجلة في 2026-11-11." and "تمت الموافقة على ساعاتك المسجلة في 2026-11-10.". Each date sits in a left-to-right isolate.
     - The bell reads "الإشعارات 2", labelled "الإشعارات (2 غير مقروءة)".
     - There is one "تحديد كمقروء" button per unread line, and no English chrome is left.
     - Pressing one by keyboard returns to the Arabic feed with one unread line left. One row is stored read.
   - **`arabic-feed-1280`:**
     - The same Arabic lines appear, with the same links as in English (`/work/history/<date>`).
     - "تحديد الكل كمقروء" leaves nothing unread, both on the page and in storage. The bell then has no count.
     - The JSON feed, read with the context's cookies, has the same Arabic text, and its shape (`items`, `page`, `unreadCount`) is unchanged.
   - **`arabic-area-390`:**
     - The run's own catalogue has two areas: Bayan, with its Arabic names and coordinates, and one with no details.
     - `/profile/area` opens (200) in Arabic, right to left, titled and headed "تغيير المنطقة".
     - The choices are grouped "حولي" (بيان) and "مناطق أخرى" (the area with no details, by its only name). The empty choice reads "غير مسجّلة". No English chrome is left.
     - Choosing بيان and pressing "حفظ" by keyboard returns to the Arabic profile. The area is stored with no coordinates.
     - `/profile/area/location` is Arabic too ("استخدام موقعي", "لن يطلب المتصفح الإذن إلا بعد أن تضغط على الزر.").
   - **`arabic-area-1280`:**
     - Geolocation is granted to the run's origin, at 29.3031, 48.0479.
     - Pressing "استخدام موقعي" sends the location. The confirm page reads "وجدنا منطقة قريبة. يُرجى تأكيدها." with بيان chosen.
     - "حفظ" stores the area and the coordinates together (29.303100, 48.047900).
     - Back on `/profile/area`, the sentence reads "إحداثياتك المحفوظة: 29.303100, 48.047900". The coordinates sit in a left-to-right isolate.
     - After the stored revision moves on, "حفظ" is refused (409) with the Arabic page "تغيّرت المنطقة" and its link "العودة إلى المنطقة".
   - **`arabic-background-390`:**
     - `/profile/background` opens (200) in Arabic, right to left, titled "التعليم والخبرة · StudentHub" and headed "التعليم والخبرة.". The sections read التعليم، الخبرة، المهارات، الروابط, and no English chrome is left.
     - Adding experience by keyboard ("إضافة خبرة", then Enter) shows "تم الحفظ." and the line "Cashier لدى Shop …", with "2020 – حتى الآن". Names sit in first-strong isolates and years in left-to-right isolates. One experience row is stored.
     - An end year before the start year is refused with "لا يمكن أن تكون سنة الانتهاء قبل سنة البدء.". The draft is kept, and nothing more is stored.
   - **`arabic-background-1280`:**
     - Adding a skill shows "تم الحفظ.". "إزالة" shows "أُزيل. يمكنك استعادته أدناه." and the "أُزيلت مؤخرًا" section, with the row stored removed. "استعادة" shows "تمت الاستعادة.", with the row stored again.
     - The record's own page is Arabic ("سجل المهارات.", with "العودة إلى المهارات"). An unknown record is refused (404) with the Arabic page "تعذّر إكمال هذا الطلب.".
6. **Finding fixed by this check:**
   - The header's notifications link stayed in English, as text and label, on every Arabic page.
   - `addNotificationBell` in `apps/gateway/src/web-ui.ts` now reads the page's own `<html lang>`. An Arabic page gets "الإشعارات" and "(N غير مقروءة)". English pages are unchanged byte for byte, and the bell's position and count are unchanged. A new unit test, `NOTIFY_BELL_LANGUAGE` in `apps/gateway/test/web-ui.test.ts`, covers Arabic with and without unread items, English, and a body that only mentions `lang="ar"`.
   - **Negative check:** with the language fixed to English in the built `web-ui.js`, `switch-to-arabic-390` failed on "the bell is in Arabic too". With the fix, the run was 4/4.
   - The notifications feed was English only: its chrome and every kind's line, for a person who chose Arabic. Legacy's candidate app showed these in Arabic (`src/assets/i18n/ar.json` in the legacy candidate app).
     - The feed now follows the person's own language choice. It is read from their profile, as the profile and documents pages do (`createNotificationsHttp`'s `languageOf`, wired in `login-runtime.ts`). Anything but `ar`, or an unreadable preference, is English.
     - Every kind has an Arabic line (`packages/notifications/src/notifications.ts`, `renderStaffMessage` in `packages/comms/src/staff-messages.ts`):
       - Legacy wording is used where legacy had the event: hours approved and rejected, the invitation, and shortlisted.
       - Names are first-strong isolates, and dates and amounts are left-to-right isolates.
       - A staff message's own text is shown as staff wrote it.
     - `renderNotifications(page, language)` gives Arabic chrome on `lang="ar" dir="rtl"`. English output is byte for byte what it was before.
     - Unit tests: `COMMS_FEED_ARABIC` (every kind in both languages, the same links, English unchanged, anything but `ar` is English; in `notifications.test`, `notifications-http.test` and `web-ui.test`) and `COMMS_STAFF_ARABIC`.
     - **Negative checks:** with the language dropped in the built service, or the Arabic page reverted to the English document, both feed cases failed. With the person's language ignored, or the English fallback broken, `notifications-http.test` failed.
   - The education and experience page was English only, for a person who chose Arabic.
     - `/profile/background`, its record pages, its refusals and its denied and unavailable pages now follow the person's own language choice. It is read from their profile, as the language page does (`handleProfileRecords`'s `languageOf`, wired in `routes/profile.ts`). Anything but `ar`, or a failed read, is English. A signed-out visit and the JSON API never read it.
     - Arabic pages use the Arabic document (`lang="ar" dir="rtl"`, title "التعليم والخبرة"), with the Arabic shell, sections, forms, the 19 refusal messages, and arrows pointing left. Typed names and catalogue names are shown as written.
     - English output is byte for byte what it was, across 32 page states with the language unset, English and unreadable, apart from the record-page fix below.
     - Unit tests: three `COMMS_BACKGROUND_ARABIC` tests in `profile-records-http.test`. Two harness needles now name the copy table: the recovery seam in `profile-records-http.test` and the link mutant in `profile-record-detail-mutations.mjs` (5 of 5 killed).
     - **Negative checks:** with the language fixed to English in the built route, both background cases failed. In the built `profile-records-http.js`, ignoring the language, reading it for JSON, breaking the English fallback, dropping the name isolates, or not asking for the Arabic document each failed a unit test.
   - The record page's "Back to …" link was 19 pixels tall. It is now `class="button"`. The English background runner still passes 8/8.
   - The area pages were English only, for a person who chose Arabic, although My profile links to them in Arabic.
     - `/profile/area`, `/profile/area/location` and every result page (confirm, refused, invalid, stale, not saved) now follow the person's own language choice. `AreaHttp.languageOf` is wired in `wiring/profile.ts` with one preferences read. Anything but `ar`, a missing reader or an unreadable preference is English, and a signed-out visit never reads it.
     - Arabic pages are `lang="ar" dir="rtl"`, with Arabic area and governorate names. Areas with no governorate group under "مناطق أخرى" (`groupAreasByGovernorate`, `packages/profile/src/area.ts`). Saved coordinates sit in a left-to-right isolate.
     - Unit tests: three `COMMS_AREA_ARABIC` tests in `area-http.test` and one in `packages/profile/test/area.test`. The `Q14_5` mutation script's needle for the confirm call now names `language`; it still kills 8 of 8.
     - **Negative checks:** with the language fixed to English in the built wiring, both area cases failed. In the built `area-http.js`, ignoring the language, dropping `dir="rtl"`, reading English area names, dropping the coordinates' isolate, breaking the English fallback, or reading the language for a signed-out visit each failed a unit test.
   - The area pages linked `/assets/web.css`, which the gateway does not serve, so they had no styles in either language (no page margin). They now link `/assets/studenthub.css`, as every other page does. Their two links ("Use my location" and "Back to area") were 20 pixels tall; they are now `class="button"`, as on the other error-page layouts. No CSS changes.
     - English output is otherwise unchanged: 13 page states rendered by the old and new module were byte for byte the same (with the language unset, English, and unreadable), before these two fixes.
   - Each feed line's link was 20 pixels tall, below the 24-pixel tap size. A rule in the shared style sheet now makes it at least 24 pixels (`main.profile-main>ol>li.profile-card>a`). The E1 golden rows 36 and 37 (`/assets/studenthub.css`) are re-pinned, with a comment. The English feed runner still passes 13/13.
7. **Observed, not changed:**
   - For a person with no stored language, the English review page reads "Language: Unavailable → Arabic", although the page itself is shown in English.
   - The civil ID page is English only, also when reached from the Arabic profile.
   - A probe of other pages after switching to Arabic found these still English: `/pay`, `/recruit/invitations`, `/recruit/my-interviews`, `/workspace` and the hours page `/work/history/<date>`.
   - Neither is asserted.
8. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - Each case records its status, screenshots and first error line.
   - No cookies, session values, tokens, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - Each cleanup step has a bounded wait of 60 s.
   - Each browser context close inside a case is bounded the same way, by the same helper (`within`). A close that doesn't settle within 60 s is recorded as `closing a browser context in <case>: the close did not finish within 60 s`, and the run goes on to the next case and its cleanup.
   - **Hung-close control:** the close control's `context-close-hangs` entry loads controls/context-close-hangs.mjs, where every context close never settles, and gives the child a 1 s bound (COMMS_BROWSER_CLEANUP_BOUND_MS, accepted only from 100 to 600000 ms). The run must exit 1, invalid, with the bounded close as its cleanup failure, every case passed, the browser closed and its database dropped. Locally it passed for this runner. With the runner from before the bound, the same control failed: the run never ended, and the supervisor's deadline killed it and dropped its database.
   - A blocker or a cleanup failure makes the run invalid (`valid: false`). A browser context that fails to close counts as a cleanup failure. `tools/browser-acceptance/comms-close-control.mjs arabic-profile` proves it for this runner, as for the other comms runners.
9. **Still needed:**
   - the other profile fields' forms in Arabic;
   - the civil ID page in Arabic;
   - the pages listed under "Observed, not changed" in Arabic;
   - the area pages' form controls use the browser's default look (unchanged by this check);
   - the feed's other kinds (organization, staff, placement, pay and recruit) in an Arabic browser run (their Arabic lines are unit-tested);
   - an Arabic reader's review of the wording;
   - the operator's sign-off.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-arabic-profile.mjs`, with the same setup shape as `comms-civil-id.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`, after the civil ID checks. It also runs when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/arabic-profile/`.
  - The main job's limit goes from 100 to 105 minutes, the sum of its steps.
  - The close control gets an `arabic-profile` entry in `RUNNERS` and in the `comms-close-control` matrix (12 and 49 minutes, as for the others).
  - The workflow now also runs on changes to `apps/gateway/src/language-preference.ts` and `apps/gateway/src/ui/profile-copy.ts`, and (with the area pages) `apps/gateway/src/area-http.ts` and `packages/profile/src/area.ts`.
- **Local runs (author):**
  - The runner passed 4/4 twice against PostgreSQL 17, with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build). Each run's record ended `"dropped": true`.
  - `comms-close-control.mjs arabic-profile` passed. The run was invalid with "closing a browser context in switch-to-arabic-390" and exited 1. The browser closed and the run database was dropped.
  - No `comms_arabic_browser_` database was left.
  - **Review follow-up (amend 1):**
    - The runner passed 4/4 again.
    - **Control:** the built form handler was made to answer the objective form with its Arabic 503 failure page. The runner from before this follow-up still passed 4/4. The amended runner failed `arabic-profile-1280` on "the edit form opens".
  - **Background page:** the runner passed 10/10 against PostgreSQL 17. All gateway tests passed (1233/1233).
  - **Area pages:** the runner passed 8/8 against PostgreSQL 17. All gateway tests passed (1229/1229), `packages/profile` 85/85, and `area-mutations.mjs` killed 8 of 8.
  - Gateway suites after the fix: `web-ui` 30/30 (with the new test), `universe-embed-http` 8/8, `notifications-http` 3/3, `language-preference` 28/28, `profile-kit` 14/14. `tsc --noEmit` is clean.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-arabic-profile.mjs` as the runner and `COMMS_ARABIC_PROFILE_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run:** as in `comms-error-pages-browser-evidence.md`. Drop only the exact name in a `run-database-<tag>.json` record not marked dropped, on the checked loopback server, and never by prefix. A `comms_arabic_browser_…` database with no readable record is reported and left in place.
- **Scope:**
  - **Changed:** the runner, its workflow step and close-control entry, the bell's language in `web-ui.ts`, and its unit test. With the background page: `profile-records-http.ts`, its route, its tests and two needles. With the area pages: `area-http.ts`, its wiring, the Arabic heading for areas with no governorate, their tests and the mutation needle.
  - **Not changed:** CSS, routes, copy tables, migrations, matrix rows, production data, credentials and outside hosts.
  - Universe is untouched.
