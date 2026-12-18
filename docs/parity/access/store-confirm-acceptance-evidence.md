# G-02 store manager access, confirmed from the Access page: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, run against fixtures. It is **not release verification**. Row G-02 stays "built" in the release matrix until the separate release check signs it off.

## Template

1. **Journey and row:** G-02's store manager step on a person's Access page, `/admin/access/people/:principalId?store=…`, then `POST /admin/access/store-preview` and `POST /admin/access/store-confirm`. An operator finds a store on the person's page, gives a reason, reviews giving (or taking away) store manager access and confirms it with the single-use token the review carries.
   - **Rows covered:** G-02 (`/admin/access/store-preview` and its confirm). The tests are `STORE_CONFIRM_ACCEPT_GRANT`, `STORE_CONFIRM_ACCEPT_REVOKE`, `STORE_CONFIRM_ACCEPT_STALE` and `STORE_CONFIRM_ACCEPT_DENIED`.
   - How this fits with the other suites:
     - the review page's content is asserted in `PAGES_ACCEPT_STORE_PREVIEW` (`access/access-pages-acceptance-evidence.md`);
     - the store and service rules (atomic write, guards read again inside the confirm, store search) are in `postgres-access-store-grants.test.ts`, which calls the service, not the gateway.
     - This suite is the confirm through the real gateway, from forms read off the rendered pages.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(... createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - The suite runs in a database of its own (`helpers/isolated-import-database`, prefix `access_acceptance_`). The database is created on the `DATABASE_URL` server, proven new and empty and migrated. Every fixture write, the login store and the gateway use it, and teardown drops it.
   - The fixture holds:
     - StudentHub (`root`), with an operator admin and two operator staff members (subtree);
     - one company with one store;
     - a company admin and a person with no role.
   - Each journey makes its own target person, so each journey also passes alone.
   - **Snapshots:** "changes" and "writes nothing" below are judged on snapshots of every enumerated public table (`pg_tables`, schema `public`). Each table's snapshot is its row count and an order-independent hash of its rows' text. The abuse gate's request counter is the one table a signed-in POST always changes, so it is named wherever it changes.
   - Every form the suite posts is read from the page before it: the person page's give or take-away form, then the review page's confirm form.

## What the journeys assert

5. **Give** (`STORE_CONFIRM_ACCEPT_GRANT`):
   - The person page, searched by the store's name, offers exactly one give form, naming the person and the store.
   - The review page carries one confirm form with the request and the reason. The review writes no access.
   - The confirm answers 303 to the person's page with `done=store-granted`. It writes:
     - one store access row: this store, its company, granted by the admin, not revoked;
     - one `access_grant_events` row: `store-manager`, `store`, `grant`, the admin, the reason, the store and the confirmed review's token id.
   - It adds no role or scope to the person. No other public table changes except the abuse gate's request counter.
   - The person page says "Store manager access was given." and lists the store with its company.
   - The same confirm again answers 409 "This change was already confirmed.". It writes no access and no event. The replay still changes the abuse gate's request counter, as every signed-in POST does, and that counter is the only table it changes.
6. **Take away** (`STORE_CONFIRM_ACCEPT_REVOKE`):
   - After the admin gives access, operator staff are offered taking it away on the person page. The review says what is taken away.
   - The confirm answers 303 with `done=store-revoked`.
   - The row stays, revoked by staff. One more event is written: revoke, by staff, with its own review. Nothing else changes except the request counter.
   - The follow-up person page is checked for its content only, not its response status: it says "Store manager access was taken away." and that the person manages no store.
7. **Stale and concurrent** (`STORE_CONFIRM_ACCEPT_STALE`):
   - Two reviews of the same grant: once the first is confirmed, the second answers 409 "This person's store access changed while you were reviewing. Review it again." It writes nothing.
   - One review confirmed twice at once gives one 303 and one 409. One access row and one event are written.
8. **Denied** (`STORE_CONFIRM_ACCEPT_DENIED`): the admin's confirm form, posted:
   - by a company admin, a person with no role, a signed-out request or an unknown session, is the gateway's unknown-path 404, byte for byte;
   - by another operator staff member, answers 409 "This review doesn't match the change.";
   - from another site, answers 403;
   - with another store of the same company swapped in, answers 409 "doesn't match".
   - None of these writes access or an event, and only the request counter changes. The admin's own confirm then still applies.

## Output and run

- Test: `packages/db/test/postgres-access-store-confirm-acceptance.test.ts` (tokens `STORE_CONFIRM_ACCEPT_*`). It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
- Mutations: `packages/db/test/access-store-confirm-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - It uses the exact failure classifier from #934. A mutant counts as killed only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named journey's own `testCodeFailure` with `ERR_ASSERTION`;
    - its error line is the assertion message the mutant targets.
  - A setup failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run, whose setup throws, checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name. It must exit 0 with exactly one passing test.
  - Twelve mutants, all killed (run by the author, locally):
    - a used review is not looked up (the replay is then refused for another reason);
    - the access is recorded as given by the person;
    - the event names another review;
    - the person page says something else was given;
    - the person page lists the store's name as its company;
    - a revoke names the person as the one who took it away;
    - a revoke is recorded as a grant;
    - a revoke reads as given;
    - the held state is not checked again inside the confirm;
    - a review is taken from another caller;
    - a review is taken for another change;
    - a cross-site confirm is taken.
  - A revoke that deletes the row is not a mutant here: the table's own trigger (migration 0403) refuses any delete.
- Baseline: one `dbTests` entry and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- a real browser check;
- the operator's sign-off for the release row.

## When something changes between the review and the confirm

A separate suite, `packages/db/test/postgres-access-store-changed-acceptance.test.ts` (tokens `STORE_CHANGED_ACCEPT_*`), on the same pages and the real gateway, in a database of its own (prefix `access_acceptance_`). Each confirm is posted from the form read off the rendered review page. Every write the suite causes lands in that database; this is not a claim about anything else on the server.

- **Paused** (`STORE_CHANGED_ACCEPT_PAUSED`): an admin reviews giving a person store manager access, and the person's access is then paused (an `account_pauses` fixture row). The confirm answers 409 "This person’s access is paused. Resume it before giving store manager access." Only the request counter changes, and the person has no access row or event. After the pause is resumed, a fresh review is offered and applies.
- **Expired** (`STORE_CHANGED_ACCEPT_EXPIRED`): the gateway runs in the test process, so its clock (`Date`) is moved on for the confirm only, then put back. A review confirmed 15 minutes and 5 seconds later answers 409 "This review expired after 15 minutes. Start again from the person’s page." and writes nothing but the request counter. A fresh review confirmed 14 minutes later applies.
- **Store removed** (`STORE_CHANGED_ACCEPT_STORE_REMOVED`): a review of the journey's own store, which is then marked deleted, answers 404 "This store was removed, or its company was deleted." and writes nothing but the request counter.
- **Company deleted** (`STORE_CHANGED_ACCEPT_COMPANY_DELETED`): the same, with the store's company deleted (an `organization_deletions` fixture row) instead.
- **Mutations:** `packages/db/test/access-store-changed-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Six mutants, all killed (author-run, locally):
  - a paused person is given store access;
  - a resumed pause still counts;
  - a review lasts 10 minutes;
  - a removed store is still offered;
  - a deleted company's store is still offered;
  - the removed store's reason is not shown.
- **Layered, not pinned by one mutant:** the 15-minute expiry is checked by the token check and again by the store once it holds its locks. Removing either one alone still refuses the expired review, so no mutant is claimed for it.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-store-changed-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-store-changed-acceptance-mutations.mjs`: 6/6 killed
