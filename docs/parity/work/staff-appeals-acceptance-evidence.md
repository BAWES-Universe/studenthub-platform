# A-13 staff appeals and corrections: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-13 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance and C-10 to A-12 acceptance evidence, including GPT's strict mutant verdict, the shared disposable database and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** A-13, StudentHub staff's appeals and corrections:
   - the staff appeal list, `/work/appeals?as=staff[&org=][&status=]`;
   - an appeal's staff view, `/work/appeals/<id>`, with its reply, status and missing-time forms (`POST /work/appeals/<id>/{reply,status,missing-time}`) and its correction form (`POST /work/corrections` with the appeal id);
   - the correction of one entry from the work logs, `/work/corrections/new?session=&date=`, `POST /work/corrections` and `/work/corrections?done=entered`.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** the routes above as same-origin form posts and GETs through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant, no appeal and no hours.
   - Organizations: root is StudentHub. Sultan Co (shop Marina) and Other Co (shop Salmiya) are companies under it.
   - People: StudentHub staff (staff on root, subtree), a staff member for Sultan Co only (staff on Sultan Co), Other Co's owner, Amal (at Marina) and Badr (at Salmiya), each with a display name and an active pay contract.
   - Made by the work lane's own services (`PlacementService`, `SessionService`, `DecisionService`, `AppealService`):
     - Amal and Badr are placed from the first of last month.
     - On the 10th of last month Amal logged 09:00 to 11:00 (rejected) and 13:00 to 14:30 (approved); Badr logged 09:00 to 12:00 (rejected).
     - Amal and Badr each appealed their rejected hours.
6. **Appeals** (`WORK_STAFF_APPEALS_ACCEPT_NORMAL`), matched on whole markup:
   - StudentHub staff's list shows exactly both appeals (name, raised today, "New", reason). Sultan Co's staff with their company see exactly Amal's. Filtering on "In progress" shows "No appeals match."
   - As Sultan Co's staff, Amal's appeal shows "Amal Q: New", what was appealed ("Raised <today> about <hours> at Marina (Rejected).") and her reason, "No replies yet.", the reply form, and the correction form for the appealed hours.
   - A blank reply answers 400 with "Check the form and try again." and the watched tables are unchanged.
   - **Reply:** 303 to `?done=posted`; the reply is stored with its title and text, by that staff member, unread.
   - **Status:** "In progress" answers 303 to `?done=updated` and is stored.
   - **Correct** the appealed hours to 09:00 to 12:00 and **add missing time** 15:00 to 16:00, each answering 303 to `?done=entered`. Each is stored as hours created by that staff member, approved by their own decision with the posted reason, tied to the appeal: the first as a `correction` of the appealed entry, the second as `manual`. The appealed entry stays on record, still rejected.
   - The page then shows the notice, "Changes made" listing "Corrected to …" and "Added …", "In progress", and the reply "by Staff Pari". Setting "Resolved" shows it resolved in the list.
7. **Corrections** (`WORK_STAFF_CORRECTIONS_ACCEPT_NORMAL`), as StudentHub staff:
   - The correction page for Amal's approved 13:00 to 14:30 shows the entry and a form with its times as they stand.
   - A blank reason answers 400 with "Check the form and try again.", keeps the typed start, and the watched tables are unchanged.
   - Saving 13:30 to 14:30 with a reason answers 303 to `/work/corrections?done=entered`. The correction is stored as a `correction` of that entry, approved by staff with the reason; the original stays on record. The page shows the notice and "Back to work logs".
   - Correcting the replaced entry again answers 400 "Those hours were already corrected. Correct the newer entry instead." and the watched tables are unchanged.
8. **Denied paths** (`WORK_STAFF_APPEALS_ACCEPT_DENIED`):
   - The staff list gets 403 for Amal, for Other Co's owner on Sultan Co, and for Sultan Co's staff without a company or on Other Co.
   - Badr's appeal is "Appeal not found" (404) for Sultan Co's staff, to read, reply, set a status or add time. Amal replying to her own appeal as staff is 404.
   - Sultan Co's staff correcting Badr's hours is 404 "Those hours no longer exist, or aren't in a company you look after." Amal and Other Co's owner get 404 on the correction page and on a correction post.
   - A broken list cursor and a malformed company id get 400. Cross-site posts to a reply and to corrections get 403. Signed out and an unknown session get 401 on the list and the correction page. GET on `/work/corrections` (without a notice) and on a reply path gets 405.
   - The hashes of the eight watched tables (`work_appeals`, `work_appeal_updates`, `work_sessions`, `work_decisions`, `work_events`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
   - Pages read through the suite's `page` helper (every page on the two normal paths, and the denied pages above whose heading or message is quoted, except the cross-site ones) are checked whole: status, `no-store`, and, for everyone but StudentHub staff, no trace of Other Co's shop or Badr's reason. The correction posts by Amal and Other Co's owner are checked for their 404 status only, and the cross-site refusals for their 403 status and heading, through the raw request helper.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's appeal and correction screens on real rows;
    - an appeal list longer than one page (50 appeals; the suite checks only that a broken cursor is refused), and the date filter;
    - reopening a resolved appeal while another is open;
    - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-staff-appeals-acceptance.test.ts` (tokens `WORK_STAFF_APPEALS_ACCEPT_NORMAL`, `WORK_STAFF_CORRECTIONS_ACCEPT_NORMAL`, `WORK_STAFF_APPEALS_ACCEPT_DENIED`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-staff-appeals-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - list every company's appeals for one company;
    - drop the status filter;
    - accept a blank reply;
    - store a reply with no author;
    - detach a correction from its appeal;
    - store added time as a correction;
    - list added time as a correction;
    - drop the typed times on a refusal;
    - correct without a reason;
    - correct a replaced entry again;
    - give company staff every company's appeals;
    - show another company's appeal;
    - let anyone answer an appeal;
    - correct another company's hours;
    - accept a cross-site staff post.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-staff-appeals-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-staff-appeals-acceptance-mutations.mjs`: 15/15 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
