# M-04 store assignment changes: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row M-04 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the O-11, M-03, C-10 to C-13 and A-12/A-13 acceptance evidence. That means GPT's strict mutant verdict with pinned assertions, the shared disposable database, and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** M-04, a store's assignment changes: `/store/<store>/assignment-changes` with its request and cancel forms. The store asks StudentHub for a person, follows those requests, and cancels a waiting one.
2. **Revision:** main at `d97b78e4`. The run below is on `d97b78e4`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** these routes, called as same-origin form posts through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`:
   - `GET /store/<store>/assignment-changes`;
   - `POST /store/<store>/assignment-changes/request`;
   - `POST /store/<store>/assignment-changes/cancel`.

   Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`.
     - The helper registers the drop as soon as the database exists. It proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`.
     - The suite also asserts that the database starts with no grant and no request.
   - **Organizations:** root is StudentHub. Sultan Co has two shops, Avenues and Marina. Other Co has one shop, Salmiya.
   - **People and access:**
     - Mona manages Marina and Ali manages Avenues. Each has a live `store_manager_access` row.
     - Sultan Co's owner (`org-owner`, self) and Other Co's owner.
     - Amal, a person.
     - Badr, Kim and Rana, people with display names.
   - **Requests**, made by the work lane's own `PlacementService`:
     - Sultan Co's owner asked for Badr at Marina, with a note. StudentHub staff declined it with the reason "No vacancy this month".
     - The owner also asked for Kim at Avenues, with a note. That request is still waiting.
   - **Dates:** every expected "asked" day is the Kuwait date of that request's own stored `requested_at`.
6. **Normal path** (`WORK_STORE_CHANGES_ACCEPT_NORMAL`), as Mona unless noted. Each check matches whole markup.
   - **The page:**
     - The title is "Assignment changes: Marina", with the store tabs and Assignment changes current.
     - It shows the ask form (their StudentHub ID, an optional note).
     - It lists exactly one request: Badr's. That request shows "Declined", its asked day, the note and "Answer: No vacancy this month", with no cancel button.
     - Kim's Avenues request is not on the page.
   - **Ask** for Rana with a note:
     - The post answers 303 to `?done=requested`.
     - The stored request is Rana, Sultan Co, Marina, waiting, with that note, asked by the manager and not yet decided.
     - The page shows the notice and Rana's request ("Waiting for StudentHub", asked day, note, cancel button), two requests in all.
   - **Ask again** for Rana while that request waits: 409 "There is already a waiting request for this person here." The seven watched tables are unchanged.
   - **Cancel** Rana's request:
     - The post answers 303 to `?done=cancelled`.
     - The request is stored as cancelled, decided by the manager.
     - The page shows the notice and Rana's request as "Cancelled" with no cancel button left anywhere.
   - **The company's owner:** Sultan Co's owner sees Marina's two requests too.
7. **Denied paths** (`WORK_STORE_CHANGES_ACCEPT_DENIED`):
   - **Reading the page:**
     - Other Co's owner and Amal get the 403 "Not yours to review" page.
     - Ali, Avenues' manager in the same company, gets exactly the same 403 page as Other Co's owner, byte for byte. It names no store, so "Marina" never appears, and none of Marina's requests do either: no Badr, no note, no answer. `PlacementService.requestsFor` answers "no reach" for a store in their company that they don't manage, as it does for any outsider.
     - Signed out and an unknown session get the 401 sign-in page.
     - A store that doesn't exist gets 404.
     - A post to `/assignment-changes/decide` gets 404 "Page not found".
   - **Asking:**
     - Other Co's owner, Amal and Ali get the 403 review page.
     - A person who doesn't exist gets 400 "We couldn't find that person."
     - A blank ID gets 400 "Check the person's StudentHub ID and the note."
   - **Cancelling:**
     - Mona cancelling Kim's request at Avenues gets 403 "You can't ask for people at this store."
     - Mona cancelling Badr's answered request gets 409 "That request was already answered."
     - A request that doesn't exist gets 400 "That request no longer exists."
     - Other Co's owner gets the 403 review page.
   - **Cross-site:** a cross-site post gets 403 "Request refused".
   - **Nothing changed:** the fixture's two requests are as they were. The hashes of the seven watched tables (`work_assignment_requests`, `work_assignments`, `work_events`, `notifications`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
   - **Whole-page checks:** every page in this file is read through the suite's `page` helper, except the cross-site refusal. The helper checks the whole response: status, `no-store`, and no trace of Avenues' request (Kim, its note) or of Other Co's shop. Ali's pages are also checked for no trace of Badr's request or of Marina's name. The cross-site refusal is checked for its 403 status and heading only.
8. **Switched off** (`WORK_STORE_CHANGES_ACCEPT_OFF`): with `WORK_LANE_ENABLED` unset, Mona gets 503 "Work is unavailable" and nothing of the requests.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-review-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's store assignment request screens on real rows;
    - a paused person, a removed store, and an Arabic reader;
    - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-work-store-changes-acceptance.test.ts`, with tokens `WORK_STORE_CHANGES_ACCEPT_NORMAL`, `WORK_STORE_CHANGES_ACCEPT_DENIED` and `WORK_STORE_CHANGES_ACCEPT_OFF`. It runs in the existing `test:db` group by its name, is registered in `tools/test-runner/baseline.json`, and each test also passes on its own.
- **Mutations:** `packages/db/test/work-store-changes-acceptance-mutations.mjs`, also in the baseline.
  - **What counts as killed:** a mutant counts only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its own TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - that record contains the mutant's pinned assertion text.
  - **Control:** a harness control breaks the suite's own fixture (the request step in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - list every store's requests on a store's page;
    - offer a cancel button on answered requests;
    - hide StudentHub's answer;
    - record the company's owner as the requester;
    - take a second waiting request for the same person;
    - show a sibling store's requests to its manager;
    - give a sibling store's manager an empty page;
    - let any company ask for people at any store;
    - let a store manager cancel any store's request;
    - cancel an answered request;
    - take a decide post on the assignment changes screen;
    - accept a cross-site request;
    - switch the work lane on when it is left unset.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-store-changes-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-store-changes-acceptance-mutations.mjs`: 13/13 killed, control not counted, no leftover database
- **Scope:** one product authorization result changes: `requestsFor` in `packages/work/src/placement.ts` now answers undefined for a manager outside the requested store, so the page gives the ordinary 403 denial view. No routes, wiring or matrix row changed. No production data, credentials or hosts are used, and this is no live access proof.
