# M-03 store time approvals: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row M-03 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the O-11, C-10 to C-13 and A-12/A-13 acceptance evidence: GPT's strict mutant verdict with pinned assertions, the shared disposable database, and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** M-03, a store's time approvals. The queue is `/store/<store>/time-approvals`, with its decide form, and one entry's page is `/store/<store>/time-approvals/<session>?date=`. The store's hours show waiting first. An entry is decided from the queue or from its own page, and a decision can be undone there.
2. **Revision:** main at `d97b78e4`. The run below is on `d97b78e4`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** these requests, as same-origin form posts through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`:
   - `GET /store/<store>/time-approvals?from=&to=[&status=]`;
   - `GET /store/<store>/time-approvals/<session>?date=`;
   - `POST /store/<store>/time-approvals/decide`.

   Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`.
     - The suite also asserts that the database starts with no grant and no hours.
   - **Organizations:** root is StudentHub. Sultan Co has two shops, Avenues and Marina. Other Co has one shop, Salmiya.
   - **Readers:**
     - Mona, Marina's store manager;
     - Ali, Avenues' store manager;
     - Sultan Co's owner (`org-owner`, self);
     - Other Co's owner;
     - Amal, a person.

     Each manager has a live `store_manager_access` row.
   - **Placements:** each worker has a display name and an active pay contract. The work lane's own `PlacementService` places them as staff from the first of last month: Amal at Marina, Badr at Avenues and Qasim at Salmiya.
   - **Hours:** entered through `SessionService.addManual` on the 10th of last month, all waiting:
     - Amal: 09:00 to 11:00 and 13:00 to 14:30;
     - Badr: 10:00 to 12:00;
     - Qasim: 09:00 to 17:00.
   - **Dates:** every queue read names its date range (last month), and every expected decision day is the Kuwait date of that decision's own stored `decided_at`. No check uses the date the suite read at setup.
6. **Normal path** (`WORK_STORE_APPROVALS_ACCEPT_NORMAL`), as Mona unless noted. Each check below matches whole markup.
   - **The queue with no status chosen:**
     - The title is "Time approvals: Marina", with the store tabs and Time approvals current.
     - "Waiting" is the selected status.
     - Exactly Amal's two entries are listed, each with its checkbox, time, Marina, "Waiting · entered late" and a Details link to its entry page.
     - The totals read 3h 30m waiting, and there are no export buttons.
   - **One entry's page (the morning):**
     - It shows the title "Hours: Amal Q" and the entry.
     - Its form decides that one entry and comes back to the same page. It links back to the queue.
     - Approving with a shared note and rating 5 answers 303 to the entry's page with `done=decided`.
     - `work_decisions` holds exactly that approval by the manager. The entry is approved, and its page shows the notice, "Approved", the note, the rating, the date, "by Manager Mona" and the undo button.
   - **Back to the queue:**
     - Waiting only, it now lists just the afternoon.
     - Rejecting it from the queue with a reason answers 303 to the filtered queue with `done=decided`, and the rejection by the manager is stored.
     - With every status, the queue lists both entries and shows the rejection with its date.
   - **Undo the approval from the entry's page:**
     - It answers 303 to the entry's page with `done=undone`.
     - An `undone` decision by the manager is stored, and the morning waits again, pointing at it.
     - The page shows the undone notice.
   - **The company's owner:** Sultan Co's owner sees Marina's two entries too.
7. **Denied paths** (`WORK_STORE_APPROVALS_ACCEPT_DENIED`):
   - **The queue:**
     - Ali (Avenues' manager), Other Co's owner and Amal get the 403 "Not yours to review" page.
     - Signed out and an unknown session get the 401 sign-in page.
     - A store id that doesn't exist gets 404 "Store not found".
     - A post to `/time-approvals/request` gets 404 "Page not found".
   - **One entry:**
     - Hours that don't exist get the 404 "Hours not found" page.
     - These get exactly that page's body: Badr's hours opened through Marina, Amal's morning on the wrong day, and Amal's morning opened by Ali, by Other Co's owner or by Amal herself.
     - A post to an entry's page gets 405.
   - **Deciding:**
     - Mona deciding Badr's hours gets 409, with "Some of those hours aren't yours to decide, or no longer exist."
     - Ali and Other Co's owner deciding Amal's hours through Marina get the 403 review page.
     - A cross-site post gets 403 "Request refused".
   - **Nothing changed:** both entries are still waiting, and the hashes of the seven watched tables (`work_sessions`, `work_decisions`, `work_events`, `notifications`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
   - **Whole-page checks:** every page in this file except the cross-site refusal is read through the suite's `page` helper. The helper checks each response whole: its status, `no-store`, and no trace of another shop's hours (Badr, Avenues) or of Other Co (Salmiya, Qasim). The cross-site refusal is checked for its 403 status and heading.
8. **Switched off** (`WORK_STORE_APPROVALS_ACCEPT_OFF`): with `WORK_LANE_ENABLED` unset, the queue and an entry's page give Mona 503 "Work is unavailable" and nothing of the hours.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-review-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's store time approval screens on real rows;
    - lists longer than one page, hours still in progress, corrected entries, and an Arabic reader;
    - assignment changes (row M-04);
    - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-work-store-approvals-acceptance.test.ts`, with tokens `WORK_STORE_APPROVALS_ACCEPT_NORMAL`, `WORK_STORE_APPROVALS_ACCEPT_DENIED` and `WORK_STORE_APPROVALS_ACCEPT_OFF`. It runs in the existing `test:db` group because of its name, and it is registered in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/work-store-approvals-acceptance-mutations.mjs`, also in the baseline.
  - **What counts as killed:** a mutant counts only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its own TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - that record contains the mutant's pinned assertion text.
  - **Control:** a harness control breaks the suite's own fixture (the hours step in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **Manager-scope mutant:** with any manager counted as covering any store, the first assertion to fail is Ali reading Marina's queue. That is the pinned failure.
  - **The mutants:**
    - show every status by default on a store's queue;
    - drop each entry's details link;
    - send an entry's decision back to the queue;
    - undo leaves the hours decided;
    - show a store's queue to another store's manager;
    - open an entry to anyone;
    - open another store's entry from this store;
    - open an entry on any day;
    - let a store manager decide any store's hours;
    - take a request post on the approvals screen;
    - let an entry's page take a post;
    - accept a cross-site decision;
    - switch the work lane on when it is left unset.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-store-approvals-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-store-approvals-acceptance-mutations.mjs`: 13/13 killed, control not counted, no leftover database
- **Scope:** no product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
