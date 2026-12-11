# O-11 company work review: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-11 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the C-10 to C-13 and A-12/A-13 acceptance evidence: GPT's strict mutant verdict, the shared disposable database, and one helper for the pages it reads. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** O-11, a company's work review, `/organization/<org>/work` with its decide form. The company sees its hours with filters, approves or rejects chosen entries, and undoes a decision.
2. **Revision:** main at `d97b78e4`. The run below is on `d97b78e4`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /organization/<org>/work?from=&to=&status=[&store=]` and `POST /organization/<org>/work/decide`, as same-origin form posts through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`.
     - The suite also asserts that the database starts with no grant and no hours.
   - **Organizations:** root is StudentHub. Sultan Co has two shops, Avenues and Marina, and a sub-company, Sultan Kids, with one shop, Kids Corner. Other Co has one shop, Salmiya.
   - **Readers:**
     - Sultan Co's owner (`org-owner`, self, so Sultan Co only);
     - Sultan Co's recruiter (`recruiter`, subtree, so Sultan Kids too);
     - Mona, Marina's store manager (a live `store_manager_access` row);
     - Other Co's owner;
     - Amal, a person.
   - **Placements:** each worker has a display name and an active pay contract at their shop. The work lane's own `PlacementService` places them as staff from the first of last month: Amal at Marina, Badr at Avenues, Kira at Kids Corner and Qasim at Salmiya.
   - **Hours:** entered through `SessionService.addManual` on the 10th of last month, all waiting:
     - Amal: 09:00 to 11:00 and 13:00 to 14:30;
     - Badr: 10:00 to 12:00;
     - Kira: 08:00 to 09:00;
     - Qasim: 09:00 to 17:00.
   - **Dates:** every read names its date range (last month), and every expected decision day is the Kuwait date of that decision's own stored `decided_at`. No check uses the date the suite read at setup.
6. **Normal path** (`WORK_COMPANY_REVIEW_ACCEPT_NORMAL`). Each check below matches whole markup.
   - **Sultan Co's owner, last month:**
     - The page shows "Work review" and exactly three entries: Amal's two at Marina and Badr's at Avenues. Each has its checkbox, name, time, shop and "Waiting · entered late".
     - The totals read 5h 30m waiting.
     - The decide form's way back keeps the filters, and the form offers Approve and Reject.
     - There are no staff-only correction or removal links.
   - **Shop filter:** status "waiting" at Avenues lists Badr's entry only.
   - **Approve and reject:** the owner approves the morning with a shared note and rating 4, and rejects the afternoon with a reason.
     - Each post answers 303 to the filtered list with `done=decided`.
     - `work_decisions` holds exactly those two decisions by the owner: outcome, session, reason, note, shared flag and rating.
     - The hours carry their statuses, and Badr's entry is still waiting.
     - The page shows the notice. Each decision shows its note or reason, its rating, its date and "by Owner Omar", with its undo button. The totals read 2h approved, 2h waiting and 1h 30m rejected.
   - **Undo the rejection:** answers 303 with `done=undone`.
     - An `undone` decision by the owner is stored.
     - The afternoon waits again, and its `decision_id` points at that decision.
     - The page shows the undone notice.
   - **Reach:**
     - The subtree recruiter sees Sultan Kids' entry (Kira at Kids Corner) as well, four in all.
     - Mona, the manager of Marina, sees only Marina's two entries: no Badr and no Avenues.
7. **Denied paths** (`WORK_COMPANY_REVIEW_ACCEPT_DENIED`):
   - **Reading:**
     - Other Co's owner and Amal get the 403 "Not yours to review" page.
     - Signed out and an unknown session get the 401 sign-in page.
     - A status not in the list gets 400 "Filters not valid".
   - **Deciding:**
     - Sultan Co's owner deciding Qasim's hours (Other Co) or Kira's (Sultan Kids, outside a self grant) gets 409. The review comes back with "Some of those hours aren't yours to decide, or no longer exist."
     - Mona deciding Badr's hours (Avenues) gets the same 409.
     - Other Co's owner, and Amal on her own hours, get the 403 review page.
     - Rating 9 gets 400 with "Choose at least one entry, and check the rating and the text."
     - A cross-site post gets 403 "Request refused".
   - **Nothing changed:** Badr's hours are still waiting, and the hashes of the seven watched tables (`work_sessions`, `work_decisions`, `work_events`, `notifications`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
   - **Whole-page checks:** every page in this test is read through the suite's `page` helper except the cross-site refusal, which is checked for its 403 status and heading. The helper checks each response whole: its status, `no-store`, and no trace of Other Co (Salmiya, Qasim) or Sultan Kids (Kids Corner, Kira).
8. **Switched off** (`WORK_COMPANY_REVIEW_ACCEPT_OFF`): with `WORK_LANE_ENABLED` unset, the owner gets 503 "Work is unavailable" and nothing of the hours.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-review-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's company work log screens on real rows;
    - lists longer than one page, the two export buttons, and an Arabic reader;
    - the store screens (rows M-03 and M-04);
    - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-work-company-review-acceptance.test.ts`, with tokens `WORK_COMPANY_REVIEW_ACCEPT_NORMAL`, `WORK_COMPANY_REVIEW_ACCEPT_DENIED` and `WORK_COMPANY_REVIEW_ACCEPT_OFF`. It runs in the existing `test:db` group because of its name, and it is registered in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/work-company-review-acceptance-mutations.mjs`, also in the baseline.
  - **What counts as killed:** a mutant counts only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its own TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - that record contains the mutant's pinned assertion text.
  - **Control:** a harness control breaks the suite's own fixture (the hours step in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **Rating mutant:** with the service's range check removed, the rating reaches the database, whose own check fails the post with 503. The pinned failure is the page's expected 400 refusal answering 503.
  - **The mutants:**
    - let a self-scoped grant reach the sub-company;
    - show a store manager every shop of the company;
    - ignore the shop filter;
    - store a rejection as an approval;
    - keep every note private;
    - undo leaves the hours decided;
    - drop the filters on the way back;
    - open the review to anyone;
    - let anyone decide any hours;
    - accept a rating out of range;
    - let a signed-out visitor through;
    - accept a cross-site decision;
    - switch the work lane on when it is left unset.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-company-review-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-company-review-acceptance-mutations.mjs`: 13/13 killed, control not counted, no leftover database
- **Scope:** no product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
