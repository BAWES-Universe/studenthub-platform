# A-14 My work: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-14 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance and C-10 to A-13 acceptance evidence, including GPT's strict mutant verdict with a pinned assertion, the shared disposable database and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** A-14, My work for StudentHub's own staff:
   - the day, `/me/work`, with its start and end posts (`POST /me/work/start`, `POST /me/work/end`) and the stand-up asked while the day is in progress (`POST /me/work/standup`);
   - leave, `/me/work/leave`, a request (`POST /me/work/leave`) and its withdrawal (`POST /me/work/leave/<id>/withdraw`);
   - expenses, `/me/work/expenses`, a claim (`POST /me/work/expenses`), its page (`/me/work/expenses/<id>`), an edit at its revision (`POST /me/work/expenses/<id>`) and the cancel (`POST /me/work/expenses/<id>/withdraw`).
2. **Revision:** main at `d97b78e4`. The run below is on `d97b78e4`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** the routes above as same-origin form posts and GETs through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no staff day.
   - Organizations: root is StudentHub. Sultan Co is a company under it.
   - People: StudentHub staff Sara, Hana and Omar (staff on root, subtree), an operator admin (admin on root), operator finance (finance on root), Sultan Co's owner, a staff member of Sultan Co only (staff on Sultan Co), and Amal with no grant.
   - Inserted directly as legacy imports (with a legacy reference and digest): a day each that Sara (09:00 to 17:30) and Omar (08:00 to 12:00) worked five days ago.
   - Made by the work lane's own services: the admin's two stand-up questions ("What did you finish yesterday?", then "What's blocking you?", by `StandupService.addQuestion`), and Omar's own leave request (note `omar-note`) and expense (supplier `Omar Supplies`, description `omar-desc`) by `StaffRequestService`.
6. **The day and the stand-up** (`MY_WORK_ACCEPT_NORMAL`, first part), matched on whole markup:
   - The gateway stamps the day with its own Kuwait date and reads "today" on its own clock, which a test cannot set. The day flow takes seconds, so it starts at least two minutes clear of Kuwait midnight (waiting past midnight when closer), and asserts at the end that the Kuwait date did not move. This avoids midnight; it does not test a day that crosses midnight. Every expected time and minute count is taken from the stored row, not from the fixture.
   - Before the day: today's date heading, "You haven't started today." and the start form; the stand-up card says "Start your day to answer the stand-up."; "Last 30 days" lists exactly Sara's imported day ("8h 30m"); the leave and expenses links show.
   - An answer before the day answers 409 "Start your day to answer the stand-up." and the eight watched tables hash unchanged.
   - **Start:** 303 to `?done=started`. A second start answers the same 303, and exactly one session of today is stored, open. The page shows the notice, "<start> to now", "Today so far: 0h 00m, plus the session in progress.", the end form with "You started at <start>.", the first question's form, and "Last 30 days" with today ("not ended") above the imported day.
   - **Stand-up:** answering the second question first answers 409 "Answer the stand-up questions one at a time, in order."; a blank answer answers 400 "Write an answer of up to 4000 characters."; the eight watched tables hash unchanged. The first answer answers 303 to `?done=answered`; the page shows the notice, the second question and "Your answers today" with the first answer. The first question again answers 409 "You've already answered that question today." and the eight watched tables hash unchanged. After the second answer both are stored with the wording asked, today's date and source `app`, and the page says every question is answered.
   - **End:** 303 to `?done=ended`. Still one session today, now ended with whole minutes. The page shows "<start> to <end> (<minutes>)", "Today so far: <minutes>.", a new start form, and today's minutes in "Last 30 days". A second end answers 409 "There is no session in progress today. Start your day first." and the eight watched tables hash unchanged.
7. **Leave** (`MY_WORK_ACCEPT_NORMAL`, second part):
   - The list is empty ("You haven't asked for leave yet.").
   - A last day before the first answers 400 with the invalid-form message, keeps the typed kind, first day and note, and the eight watched tables hash unchanged.
   - **Request:** a vacation from 4 to 6 January 2027 with a note answers 303 to `?done=leave` and is stored pending, filed by Sara, from the app. The list shows the notice and exactly that request with its withdraw form.
   - **Withdraw:** 303 to `?done=withdrawn`; stored as withdrawn, decided by Sara. The list shows "Withdrawn" with no form. Withdrawing again answers 409 "It has already been decided, so it can't be changed now." and the eight watched tables hash unchanged.
8. **Expenses** (`MY_WORK_ACCEPT_NORMAL`, third part):
   - The list is empty ("You haven't claimed an expense yet.").
   - A zero amount answers 400 with the invalid-form message, keeps the typed supplier and amount, and the eight watched tables hash unchanged.
   - **Claim:** Gulf Books, education and training, 3 November 2026, 12.5 KWD with 0.5 VAT, paid back, "Course books" answers 303 to `?done=expense`. It is stored as 12.500 and 0.500, pending at revision 1, filed by Sara. The list shows the notice and exactly that claim, linked.
   - **Its page** shows the stored facts, the edit form at revision 1 and the cancel form at revision 1.
   - **Edit** at revision 1 to 15 KWD with a new description answers 303 to `?done=saved` and is stored at revision 2.
   - **Stale edit:** a second edit still at revision 1 answers 409 "It changed since you opened it. Here it is as it is now.", shows the expense as stored (15.000), the typed change in "Your changes, not saved" (99), and the edit form at revision 2. The eight watched tables hash unchanged.
   - **Cancel** at revision 2 answers 303 to `?done=cancelled`; stored as cancelled by Sara, the revision kept at 2. The page shows the notice and "Only an expense waiting for a decision can be changed or cancelled." with no form. Cancelling again answers 409 "It has already been decided" and the eight watched tables hash unchanged.
   - **The admin's My work is their own:** "You haven't started today.", "No days in the last 30 days." (Sara's and Omar's days exist), and empty leave and expense lists (Omar's exist).
9. **Denied paths** (`MY_WORK_ACCEPT_DENIED`):
   - Sultan Co's owner, Sultan Co's own staff member, Amal and operator finance get 403 "Staff only" on `/me/work`, on `/me/work/leave`, on a start post and on a leave request. The first three also get 403 on `/me/work/expenses` and on a claim.
   - **Observed, not judged here:** operator finance reads expenses, so its own (empty) expense list opens with 200. It still gets 403 on a claim.
   - Omar's expense is "Not found" (404) for Sara, the admin and finance to open, for Sara and the admin to edit, and for Sara to cancel. Withdrawing Omar's leave is 404 for Sara and for the admin on this page.
   - A field on a start post answers 400 "This form sends nothing."; a leave form with a field the page never sends (`staffId`) answers 400; a broken cursor on either list answers 400 "Broken link"; Hana ending a day she never started answers 409.
   - Cross-site posts to start and to a leave request get 403. Signed out and an unknown session get 401 on all three pages. GET on start and end, PUT on `/me/work`, GET on both withdraw paths and DELETE on the expense list get 405. An unknown `/me/work/…` path is not a page (404).
   - The hashes of the eight watched tables (`work_staff_sessions`, `work_standup_questions`, `work_standup_answers`, `work_staff_leave`, `work_staff_expenses`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
10. **Switched off** (`MY_WORK_ACCEPT_OFF`): without `WORK_LANE_ENABLED`, all three pages, a start post and a leave request answer 503 with the switched-off message and no form, even for Sara, and the eight watched tables hash unchanged.
11. **Pages read whole:** every page and refusal above except the unknown-path 404 goes through the suite's `page` helper: status, `no-store`, and no trace of Omar's leave note, supplier or description anywhere in the response.
12. **Existing paths, run unchanged:** `apps/gateway/test/work-staff-time-pages.test.ts`, `apps/gateway/test/work-staff-request-pages.test.ts`.
13. **Still needed:**
    - legacy parity against legacy's staff app screens on real rows;
    - a day that runs past Kuwait midnight (the suite avoids midnight on purpose and does not test the transition), and a second session in a day;
    - lists longer than one page (50 requests; the suite checks only that a broken cursor is refused);
    - a retired or reworded stand-up question while the day is in progress;
    - the Arabic pages, the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-my-work-acceptance.test.ts` (tokens `MY_WORK_ACCEPT_NORMAL`, `MY_WORK_ACCEPT_DENIED`, `MY_WORK_ACCEPT_OFF`), in the existing `test:db` group by its name and listed in `tools/test-runner/baseline.json`.
- Mutations: `packages/db/test/work-my-work-acceptance-mutations.mjs`, also listed in the baseline.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, its own TAP record is `failureType: 'testCodeFailure'` with an assertion error, and the record carries the mutant's pinned assertion text.
  - **Control:** a harness control breaks the suite's own empty-database check in `before` and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - end the day without storing the end;
    - ask the stand-up before the day starts;
    - take stand-up answers out of order;
    - show an admin everyone's days on My work;
    - show an admin everyone's leave on My work;
    - offer a withdrawal on decided leave;
    - drop the typed leave form on a refusal;
    - bind the edit form to the first revision;
    - hide the typed changes of a stale edit;
    - let a staff member withdraw someone else's leave;
    - open someone else's expense on My work;
    - edit someone else's expense on My work;
    - count a company's staff as StudentHub staff;
    - accept a cross-site start;
    - switch the work lane on when unset.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-my-work-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-my-work-acceptance-mutations.mjs`: 15/15 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
