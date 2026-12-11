# A-12 staff placements and work logs: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-12 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance and C-10 to C-13 acceptance evidence, including GPT's strict mutant verdict, the shared disposable database and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** A-12, StudentHub staff's work screens:
   - placements, `/work/assignments` with its place, end and request forms: open a company, see its waiting requests and placements, place a person, set an end date, accept a company's request;
   - work logs, `/work/logs` with its decide form, `/work/logs/remove` and `/work/logs/restore`: see every company's hours, approve and reject them, undo a decision, remove hours with a reason and put them back.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /work/assignments[?org=]`, `POST /work/assignments/{place,end,request}`, `GET /work/logs?from=&to=&status=`, `POST /work/logs/decide`, `GET` and `POST /work/logs/remove`, and `POST /work/logs/restore`, as same-origin form posts through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant, no placement and no hours.
   - Organizations: root is StudentHub. Sultan Co (two shops, Avenues and Marina) and Other Co (one shop, Salmiya) are companies under it.
   - People: a StudentHub staff member (staff on root, subtree), Sultan Co's owner, Other Co's owner, and Amal, Badr and Rana, each with a display name and an active pay contract at their shop.
   - Made by the work lane's own services (`PlacementService`, `SessionService`):
     - Amal is placed at Marina by staff from the first of last month.
     - Sultan Co's owner asks for Rana at Avenues, with a note.
     - On the 10th of last month Amal logged 09:00 to 11:00 and 13:00 to 14:30, both waiting.
6. **Placements** (`WORK_STAFF_ASSIGN_ACCEPT_NORMAL`), as staff, matched on whole markup:
   - With no company, the company picker and "Open a company to see its placements and requests.", with the Placements tab current.
   - Sultan Co shows Rana's waiting request (name, shop, asked today, "Waiting", her note) with its form, Amal at Marina ("Current", "placed by staff"), and a place form whose shop list is exactly Avenues and Marina.
   - **Place:** Badr at Avenues from the first of last month answers 303 to `/work/assignments?org=P&done=placed`. The stored row is Badr, Avenues, that start, no end, source `staff`, created by staff; the page shows the notice and Badr.
   - Placing Badr again over the same dates answers 409 with "The person is already placed somewhere for part of those dates." and the watched tables are unchanged.
   - **End date:** setting Badr's end date twenty days ahead answers 303 with `done=ended`, and the row stores that date.
   - **Request:** accepting Rana's request from today answers 303 with `done=accepted`. The request is stored as accepted by staff, Rana's placement is stored with source `request` and that request's id, and the page shows the notice, "No requests are waiting." and Rana ("from a company request"). Amal's placement is untouched.
7. **Work logs** (`WORK_STAFF_LOGS_ACCEPT_NORMAL`), as staff, over last month:
   - The totals read 3h 30m waiting. Each of Amal's entries shows its checkbox, time, Marina, "Waiting · entered late", and its correct and remove links. The decide form's way back keeps the filters.
   - **Approve** the morning with a shared note and rating 4, and **reject** the afternoon with a reason: each answers 303 to the filtered list with `done=decided`. `work_decisions` holds exactly those two decisions by staff (outcome, session, reason, note, shared flag, rating), and the hours carry their statuses. The page shows each decision's note or reason, rating, date, "by Staff Sara" and its undo button.
   - **Undo** the rejection: 303 with `done=undone`; an `undone` decision by staff is stored and the afternoon waits again, pointing at it.
   - **Remove:** the removal page shows the form for the afternoon. A blank reason answers 400 with "Give a reason of up to 255 characters." and the watched tables are unchanged. With a reason it answers 303 to `/work/logs?done=removed&restore=<id>`; the row is marked deleted by staff with that reason. The list then offers "Put them back", no longer shows the entry, and the totals drop to 2h approved.
   - **Restore** answers 303 to `/work/logs?done=restored`; the row is in force again and back in the list.
8. **Denied paths** (`WORK_STAFF_ACCEPT_DENIED`):
   - Other Co's owner and Amal get 403 on Sultan Co's placements and on the work logs, and 404 on the removal page for Amal's hours.
   - Sultan Co's own owner gets 403 on the work logs. Their place post answers 403 with "You can't do that for this company." Observed, not judged here: the same owner can read Sultan Co's placements page (`PlacementService.forOrganization` lets a company read its own placements); every write from it is refused.
   - Posts by Other Co's owner: place and end get the 403 staff page, decide gets the 403 review page, remove answers 404 "These hours no longer exist, or aren't yours to look after."
   - A malformed company id gets 400; malformed log filters get 400.
   - Cross-site posts to place, decide and remove get 403. Signed out and an unknown session get 401 on placements and logs. GET on the place, decide and restore paths gets 405.
   - The hashes of the eight watched tables (`work_assignments`, `work_assignment_requests`, `work_sessions`, `work_decisions`, `work_events`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
   - Pages read through the suite's `page` helper (every page on the two normal paths, and the denied pages above whose heading or message is quoted, except the cross-site ones) are checked whole: status, `no-store`, and no trace of Other Co's shop. The removal page for Other Co's owner and Amal is checked for its 404 status only, and the cross-site refusals for their 403 status and heading, through the raw request helper.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's staff assignment and work log screens on real rows;
    - lists longer than one page, the person filter, and the who-worked-where export button;
    - corrections and the staff side of appeals (row A-13);
    - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-staff-assignments-acceptance.test.ts` (tokens `WORK_STAFF_ASSIGN_ACCEPT_NORMAL`, `WORK_STAFF_LOGS_ACCEPT_NORMAL`, `WORK_STAFF_ACCEPT_DENIED`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-staff-assignments-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (the placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **Pinned failure:** the shop-scope mutant keeps the query's `$1` bound, so the page renders every company's shops. It counts only when the failing assertion is the page's own check that Other Co's shop (Salmiya) never shows.
  - **The mutants:**
    - offer another company's shops in the place form;
    - hide the waiting requests;
    - ignore the posted end date;
    - answer an overlapping placement as a plain refusal;
    - mark an accepted request declined;
    - store every note as private;
    - drop the filters on the way back;
    - undo leaves the hours decided;
    - remove hours without a reason;
    - offer no put-back after a removal;
    - restore leaves the hours removed;
    - open the work logs to anyone;
    - let a company owner place people;
    - remove hours of a company the actor doesn't look after;
    - accept a cross-site staff post.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-staff-assignments-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-staff-assignments-acceptance-mutations.mjs`: 15/15 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
