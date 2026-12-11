# C-12 History: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-12 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance, C-10 and C-11 acceptance evidence, including GPT's strict mutant verdict, the shared disposable database and one helper for every page. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** C-12, `/work/history` and `/work/history/<date>`. A person opens History. They see:
   - a month's approved, waiting and rejected time, and its days newest first, each with its session count and parts;
   - links to the previous month, and to the next month up to the current one;
   - one day: each session's time, store, status and marks, the reason and public note of its decision, their own note, and an appeal link on rejected hours only.

   A person sees only their own hours, and never a decision's private note or rating.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /work/history[?month=YYYY-MM]` and `GET /work/history/<date>[?after=<cursor>]` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no hours.
   - Organizations: root is StudentHub, and Sultan Co is a company under it with two shops, Avenues and Marina.
   - Everything is made by the work lane's own services: `PlacementService` and `DecisionService` as StudentHub staff, `SessionService` as the person. One fixture instant is captured: today and the months are its Kuwait date, and `SessionService` is given that instant as its clock, so the running session is stamped on the same day even if setup crosses Kuwait midnight.
     - Amal is placed at Marina, and Badr at Avenues, from the first of the month before last.
     - Last month, on the 10th, Amal logged 09:00 to 11:00 (approved, with the public note "Great shift" and a rating of 5) and 13:00 to 14:30 (rejected, reason "Wrong store", with a private note). On the 12th she logged 10:00 to 12:00 with her own note (waiting). Today she is clocked in.
     - Badr logged the 10th at Avenues (approved, with his own public note).
     - A person with no hours.
6. **Normal path** (`WORK_HISTORY_ACCEPT_NORMAL`), matched on whole markup:
   - **This month** (the default): totals 0, today with "1 session, in progress", a link to last month and none to a next month.
   - **Last month:** approved 2h, waiting 2h, rejected 1h 30m; the 12th ("1 session, 2h waiting") before the 10th ("2 sessions, 2h approved, 1h 30m rejected"); links to the month before and to the current month.
   - **The month before last** says no hours were logged.
   - **The 10th:** the day as the title and its totals; the approved hours with "Note: Great shift"; the rejected hours with "Reason: Wrong store" and the one appeal link (to `/work/appeals/new` for that session and day); each marked "entered late"; and the link back to the month. The private note and the rating never appear.
   - **The 12th:** waiting, entered late, with "Your note: Forgot to clock in". **Today:** "In progress". **The 11th:** no hours.
   - **Badr's 10th:** his one Avenues session with his note, and nothing of Amal's. The person with no hours sees an empty month.
   - Every page is checked whole through one helper: 200, `no-store`, and none of the other person's shop or note, the private note, "rating", or a principal id.
   - The eight tables the pages read are hashed before and after, and the hashes match. "Unchanged" means those eight snapshotted tables, not the whole database.
7. **Denied paths** (`WORK_HISTORY_ACCEPT_DENIED`):
   - Next month, month 13, a two-digit year and an empty month get 400 "Month not found".
   - 30 February and month 13 as days get 404 "Day not found".
   - A malformed page cursor, and another day's cursor, get 400 "Page not found".
   - Signed out and an unknown session get the same 401 sign-in page. A POST, same-origin or cross-site, gets 405.

   The hashes of the eight snapshotted tables are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's history screens on real rows;
   - a day with more than one page of sessions (the suite checks only that a page cursor for another day is refused);
   - a run on the first day of a month (the fixture's "today" session and the current month coincide then);
   - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-history-acceptance.test.ts` (tokens `WORK_HISTORY_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-history-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - show a decision's private note to the person;
    - list a month's days oldest first;
    - drop the in-progress mark;
    - offer an appeal on hours that were not rejected;
    - hide the reason for a decision;
    - offer a next month after the current one;
    - drop the entered-late mark;
    - show everyone's hours as the person's;
    - open a month in the future;
    - accept another day's page on this day.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-history-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/work-history-acceptance-mutations.mjs`: 10/10 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
