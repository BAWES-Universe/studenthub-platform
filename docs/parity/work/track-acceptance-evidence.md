# C-11 Track: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-11 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance and C-10 acceptance evidence, including GPT's strict mutant verdict, the shared disposable database and one helper for every page. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** C-11, `/work/track`. A placed person opens Track and:
   - clocks in with their location, and out with their location;
   - discards a session started by mistake;
   - logs forgotten hours by hand (Kuwait time), marked as entered late.

   Every session waits for approval. A person can only change their own running session.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /work/track` and the same-origin form posts `/work/track/start`, `/stop`, `/discard` and `/manual` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no hours.
   - Organizations: root is StudentHub, and Sultan Co is a company under it with two shops, Avenues and Marina.
   - Amal is placed at Marina and Badr at Avenues, from 30 days ago with no end, each with an hourly pay contract at that shop. The placements are made by the work lane's own `PlacementService` as StudentHub staff. A person with no placement and the staff member also sign in.
   - Every hour is written by the page's own form posts and read back from `work_sessions`.
6. **Normal path** (`WORK_TRACK_ACCEPT_NORMAL`), for Amal:
   - Track shows "Not clocked in", "You're placed at Marina today." with the clock-in form, and the forgotten-hours form.
   - Clocking in without a location is refused ("We need your location…", 400), and no session row is added for Amal.
   - **Clock in** answers 303 to `/work/track?done=started`. The stored row is exactly one running timer: Amal's Marina placement and shop, today's Kuwait date, the location sent, no end, pending, no flags, no note, not deleted, created by Amal. The page then shows the notice, "Since <start time> at Marina", and the session id in the stop and discard forms.
   - A second clock-in (409, already clocked in) and a stop with another session id (409, changed in another tab) are refused, and the six watched tables are unchanged.
   - **Clock out** answers 303 to `done=stopped`. The row now ends after it started, its duration is the whole seconds between, its end location is the one sent, and it is still pending.
   - **Discard:** a new clock-in, then discard, answers 303 to `done=discarded`. That row is kept, marked deleted with "discarded by the person", and never ended.
   - **Forgotten hours:** yesterday 09:00 to 11:15 with a note answers 303 to `done=added`. The row is yesterday's, 06:00 to 08:15 UTC, 8100 seconds, flagged `late_entry`, with the note, pending, at Marina, with no location.
   - The same hours again (409, overlap), hours ending tomorrow (400, in the future), an end before the start (400) and a day before the placement (400) are refused, each with its message, and the watched tables are unchanged.
   - Amal ends with exactly the stopped timer, the discarded one and the logged hours. Badr has no hours.
   - Every page is checked whole through one helper: its status, `no-store`, and none of the other person's shop or id.
7. **Denied paths** (`WORK_TRACK_ACCEPT_DENIED`), with Amal clocked in:
   - Badr posting stop or discard with Amal's session id gets 409 "You aren't clocked in right now." Amal's session is untouched.
   - The person with no placement sees "You aren't placed at a store today…". They and the staff member get 400 for clocking in and for logging hours.
   - A cross-site post of each action gets 403. Signed out and an unknown session get 401 for each action.
   - A POST to Track itself, a GET of an action and an unknown action are never accepted as an action.
   - The hashes of the six watched tables (`work_sessions`, `work_assignments`, `organization_stores`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call. Amal then discards her session.
8. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's clock and manual log on real rows;
   - a real browser check, including the location prompt (the suite posts the location fields directly);
   - the imported data shape;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-track-acceptance.test.ts` (tokens `WORK_TRACK_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-track-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - clock in without a location;
    - stop whatever session is running;
    - record the wrong place for clocking out;
    - keep a discarded session running;
    - log hours by hand without the late mark;
    - log hours that end in the future;
    - log hours that end before they start;
    - read a typed time as UTC, not Kuwait time;
    - let a person clock in with no placement;
    - let a person stop anyone's running session;
    - accept a cross-site post.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-track-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/work-track-acceptance-mutations.mjs`: 11/11 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
