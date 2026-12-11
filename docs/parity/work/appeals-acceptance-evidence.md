# C-13 a person's appeals: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-13 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance and C-10 to C-12 acceptance evidence, including GPT's strict mutant verdict, the shared disposable database and one helper for every page. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** C-13, `/work/appeals`, `/work/appeals/new` and `/work/appeals/<id>`. A person:
   - appeals rejected hours with a reason;
   - follows the appeal: its status, the hours, their reason;
   - reads StudentHub's replies (marked new until seen) and the changes made to their hours.

   Only the person's own rejected hours can be appealed, one open appeal at a time, and a person sees only their own appeals.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /work/appeals`, `GET /work/appeals/new?session=&date=`, the same-origin form post `POST /work/appeals`, and `GET /work/appeals/<id>`, through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no appeal.
   - Organizations: root is StudentHub, and Sultan Co is a company under it with two shops, Avenues and Marina.
   - Everything other than the person's own appeal is made by the work lane's own services (`PlacementService`, `SessionService`, `DecisionService`, `AppealService`), as the person or as StudentHub staff:
     - Amal is placed at Marina and Badr at Avenues from the first of last month.
     - On the 10th of last month Amal logged 09:00 to 11:00 (approved) and 13:00 to 14:30 (rejected). Badr logged 09:00 to 12:00 and 13:00 to 17:00 (both rejected) and appealed the first himself.
     - After Amal appeals, StudentHub staff post a reply, correct her hours to 13:00 to 15:00 against the appeal (with a staff-only reason), and set the appeal to "Being looked at".
6. **Normal path** (`WORK_APPEALS_ACCEPT_NORMAL`), for Amal, matched on whole markup:
   - With no appeal, the list says how to appeal, with a link to History.
   - The form for her rejected hours shows the day and time, "Marina · Rejected", and posts that session and day.
   - A blank reason is refused (400, "Tell us what is wrong with these hours.") and the seven watched tables are unchanged.
   - **Appeal:** the post answers 303 to `/work/appeals/<id>?done=raised`. Exactly one appeal is stored: Amal's, about those hours, at Marina, with her reason, status "submitted". The page shows the sent notice, "Sent", "Raised <day> about <hours> at Marina." (the Kuwait date of the stored appeal's `created_at`), her reason, and "No reply yet."
   - A second appeal on the same hours is refused (400, "You already have an open appeal…") and the watched tables are unchanged.
   - **After StudentHub's reply:** the page shows "Being looked at", "Corrected to <day>, 13:00 to 15:00 (2h)", and the reply with its title, text, date (the Kuwait date of the stored reply's `created_at`) and " · New". The reply is then marked read in `work_appeal_updates` (the page is sent first and the receipt written after it, so the suite waits up to 5 s for it), and the next view no longer marks it new.
   - The list shows exactly her one appeal with "Raised <day>" (from the appeal's `created_at`), "Being looked at" and her reason.
   - Every page is checked whole through one helper: its status, `no-store`, and none of Badr's shop or reason or the staff-only correction reason (and none of Amal's shop on Badr's page).
7. **Denied paths** (`WORK_APPEALS_ACCEPT_DENIED`):
   - The "hours not found" page is pinned once: a made-up session answers 404 with that heading. The checks below compare response bodies only (not status) against that page.
   - The appeal form for her approved hours, for either of Badr's sessions, for another day, or for a bad date returns exactly that page's body.
   - Posting an appeal on her approved hours or on either of Badr's sessions returns exactly that page's body.
   - The "appeal not found" page is pinned the same way (a made-up appeal answers 404 with that heading); Badr's appeal returns exactly that page's body to Amal. Badr still sees it in his own list.
   - A malformed list page gets 400. A cross-site post gets 403. Signed out and an unknown session get 401 on the list, a post and an appeal page. A POST to an appeal page gets 405.
   - The hashes of the seven watched tables (`work_appeals`, `work_appeal_updates`, `work_sessions`, `work_decisions`, `principals`, `grants`, `login_sessions`) are unchanged across every denied call.
8. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
9. **Still needed:**
   - legacy parity against legacy's appeal screens on real rows;
   - a list longer than one page (50 appeals; the suite checks only that a malformed page is refused);
   - the staff side of an appeal (row A-13);
   - the imported data shape, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-appeals-acceptance.test.ts` (tokens `WORK_APPEALS_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-appeals-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 2`.
  - **The mutants:**
    - accept an appeal with no reason;
    - accept a second open appeal on the same hours;
    - never mark a reply read;
    - drop the new-reply mark;
    - list everyone's appeals as the person's;
    - offer the appeal form on hours that were not rejected;
    - accept an appeal on hours that were not rejected;
    - accept an appeal on someone else's hours;
    - show someone else's appeal;
    - accept a cross-site post.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-appeals-acceptance.test.js`: 2/2
  - `DATABASE_URL=… node packages/db/test/work-appeals-acceptance-mutations.mjs`: 10/10 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
