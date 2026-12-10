# C-10 a person's own placements: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-10 stays "built" in the release matrix until the separate release check signs it off.

It has the same shape as the finance acceptance evidence (#948, #958, #964, #968), including GPT's strict mutant verdict, the shared disposable database and one HTML helper for every page. It does not approve dispatch, parity, activation or release, and it does not switch the work lane on anywhere.

## Template

1. **Journey and row:** C-10, `/work/assignment` and `/work/assignment/<id>`. A signed-in person opens Placement. They see:
   - where they work now, with links to the placement's details and to clocking in or out;
   - where they are placed next ("Coming up") and where they were placed before ("Before");
   - each placement on its own page: the store, the period and how they were placed.

   A person sees only their own placements, in their saved language.
2. **Revision:** main at `7aa2566c` (first built on `422fa122`). The run below is on `7aa2566c`.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET /work/assignment` and `GET /work/assignment/<id>` through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true` and a synthetic `SAFE_WRITE_SIGNING_KEY`. Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts`. The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating. Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes the login store and drops the database in a `finally`. The suite also asserts that the database starts with no grant and no placement.
   - Organizations: root is StudentHub, and Sultan Co is a company under it with three shops: Avenues, Marina and Salmiya.
   - Each person has an hourly pay contract at each shop they are placed at. Placements are made by the work lane's own `PlacementService` as StudentHub staff (staff on root, subtree). Dates are counted from the database's Kuwait date:
     - Amal: Avenues from 60 to 31 days ago (before), Marina from 30 days ago to 5 days ahead (now), Avenues from 10 to 40 days ahead (coming up). Amal has no saved language.
     - Badr: Salmiya from 5 days ago with no end date. Badr's saved language is Arabic.
     - The gateway sorts placements by the Kuwait date of its own clock, not the database's. Every placement edge is at least five days from the fixture's date, so the expected pages hold for any gateway date within five days of it. Each page read in the first test takes the gateway's Kuwait date just before and just after the request and asserts both are in that window, so a run across Kuwait midnight checks the same pages.
     - A person with no placement, and the staff member.
   - **Authorization under test** is only the real wiring: the session's person, and `PlacementService.mine` over `PostgresWorkPlacementStore`.
6. **Normal path** (`WORK_PLACEMENT_ACCEPT_NORMAL`):
   - Amal's Placement page, matched on whole markup:
     - now: Marina with its period and the Details and "Clock in or out" links;
     - coming up: Avenues with its period;
     - before: Avenues with its period;
     - exactly three placement links, and the Placement tab marked current.
   - Amal's current placement page: Marina as the title; store, period and "Placed by StudentHub"; the links to her hours and to all placements. Her past placement page shows its period.
   - Badr's page is an Arabic document (`lang="ar" dir="rtl"`) with his Salmiya placement in Arabic and only his one link.
   - The person with no placement is told "You aren't placed at a store right now." and gets no Coming up or Before section.
   - Every page is checked whole through one helper: 200, `no-store`, and none of Badr's store, the contracts, or any principal id on Amal's pages (and neither of Amal's stores on Badr's or the empty page).
   - The seven tables the pages read are hashed before and after, and the hashes match. "Unchanged" means those seven snapshotted tables, not the whole database.
7. **Denied paths** (`WORK_PLACEMENT_ACCEPT_DENIED`):
   - Amal opening Badr's placement, the person with no placement and the staff member opening Amal's, and staff opening Badr's all get 404 with the same bytes as a placement that does not exist. Badr opening Amal's gets the same bytes as an unknown placement in Arabic.
   - Signed out and an unknown session get the same 401 sign-in page, on both pages.
   - A POST to both pages, same-origin or cross-site, gets 405 "Not allowed".

   The hashes of the seven snapshotted tables are unchanged.
8. **Switched off** (`WORK_PLACEMENT_ACCEPT_OFF`): without `WORK_LANE_ENABLED`, both pages answer 503 with the "switched on" message (not the error message), and nothing of the placement.
9. **Existing paths, run unchanged:** `apps/gateway/test/work-pages.test.ts`.
10. **Still needed:**
    - legacy parity against legacy's assignment screens on real rows;
    - the imported data shape;
    - a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-work-placement-acceptance.test.ts` (tokens `WORK_PLACEMENT_ACCEPT_*`), in the existing `test:db` group by its name.
- Mutations: `packages/db/test/work-placement-acceptance-mutations.mjs`.
  - **What counts as killed:** a mutant counts only when the child exits normally with status 1, exactly one test fails, that test is the named one, and its own TAP record is `failureType: 'testCodeFailure'` with an assertion error.
  - **Control:** a harness control breaks the suite's own fixture (a placement assertion in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - count an ended placement as current;
    - count every placement as coming up;
    - count a placement with any end date as before;
    - open the first placement whatever the id;
    - say every placement was simply placed;
    - drop the store's name;
    - ignore the person's saved language;
    - list everyone's placements as the person's;
    - let a signed-out visitor through;
    - let a POST past the read-only pages;
    - serve the pages with the lane switched off.
- Commands, with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-work-placement-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/work-placement-acceptance-mutations.mjs`: 11/11 killed, control not counted, no leftover database
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
