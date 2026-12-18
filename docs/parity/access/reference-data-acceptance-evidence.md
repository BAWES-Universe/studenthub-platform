# A-07 reference data, the tag catalogue: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, run against fixtures. It is **not release verification**. Row A-07 stays "built" in the release matrix until the separate release check signs it off.

The suite was built by the box (#929). This note and the mutation harness were added afterwards. Neither changes the suite.

## Template

1. **Journey and row:** the operator's reference data pages, `/reference-data/:catalogue` with `/:id`, `/preview` and `/confirm`. Operator staff or an admin add an entry, change it or remove it. They review the change and confirm it with the signed intent the review page carries.
   - **Rows covered:** A-07, for the `tag` catalogue only. The tests are `REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING`, `REFDATA_ACCEPT_ADD_CONFIRM_ONCE`, `REFDATA_ACCEPT_CHANGE_REMOVE`, `REFDATA_ACCEPT_DENIED`, `REFDATA_ACCEPT_STALE` and `REFDATA_ACCEPT_ORIGIN`. No other catalogue is exercised: countries, currencies, banks, brands, malls, universities, majors, degrees, degree groups and areas are not covered.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(...)` with `createRuntimeLoginFromEnv(env).application` (`SAFE_WRITE_SIGNING_KEY` set) and `createRuntimeCatalogueFromEnv(env).service`, over a migrated PostgreSQL database.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - The admin is the database's root admin (StudentHub `admin`, scope `subtree`). If the database has no root admin, one is made. If its root admin has another scope, setup stops.
   - Each test uses entries with fresh random names and codes. The hidden intent is read from the review page's HTML.

## What the journeys assert

5. **Add preview** (`REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING`):
   - The Tags list page has the add form.
   - The review page says "Add this entry to Tags.", shows the name and the code in capitals, and carries only the signed `intent`.
   - The `tag` rows matching the entry's name are the same before and after the review (the only state this step checks).
6. **Add confirm** (`REFDATA_ACCEPT_ADD_CONFIRM_ONCE`):
   - Confirming answers 303 to the list. Exactly one `tag` row is written:
     - the code in capitals and the name's lowercase sort key;
     - active, with no removal time;
     - written by the admin: created and updated by the hash of the admin's id.
   - The entry's page shows its name, code, "Active" and the change and removal forms.
   - The name appears exactly once across the list's pages.
   - Confirming the same review again answers 303, and the stored row (selected by its id) is unchanged.
   - Adding the same name in capitals is refused with 409 "Tags already has an entry with that name.", and no `tag` row with the capitalised name exists afterwards.
7. **Change and remove by operator staff** (`REFDATA_ACCEPT_CHANGE_REMOVE`):
   - Staff use the entry page's change form. The review shows the old and new name.
   - The confirm answers 303 to the entry. The row has the new name and code, a later update time and staff as the last writer, and keeps its creator.
   - The removal review names the entry and its code. Confirming it answers 303 to the list.
   - The row is kept: it is marked deleted and given a removal time.
   - The entry's page shows "Removed" with no forms. A change preview for it answers 404.
   - The same name can then be added again, as a new row.
8. **Denied** (`REFDATA_ACCEPT_DENIED`):
   - A company's admin and a person with no grant get 404 on the list, the preview and the confirm.
   - Another operator staff member, and the same admin in another session, confirming the admin's review get 400 "This review has expired or was not made by you here."
   - A signed-out caller gets 401 on all three.
   - After each of these, the `tag` rows with the entry's name are as they were. The admin's own confirm then writes exactly one row with that name.
9. **Stale** (`REFDATA_ACCEPT_STALE`):
   - A change reviewed before another change was confirmed answers 409 "The entry changed while you were reviewing." A removal reviewed before a change answers the same. After each, the entry's row (selected by its original id) is unchanged.
   - Two changes confirmed at once give one 303 and one 409. The row holds the winner's name.
10. **Origin** (`REFDATA_ACCEPT_ORIGIN`): a preview or confirm from another origin, or marked `sec-fetch-site: cross-site`, answers 403 "Reference data must be changed from StudentHub itself.", and the `tag` rows with the entry's name are as they were.

## Output and run

- Test: `packages/db/test/postgres-reference-data-acceptance.test.ts` (tokens `REFDATA_ACCEPT_*`), in the existing `npm run test:db` group. This note doesn't change it.
- Mutations: `packages/db/test/reference-data-acceptance-mutations.mjs` (discovered as a DB mutation script). Its classifier, alone gate and control run are the same as the A-06 harness (`access/company-admin-status-acceptance-evidence.md`):
  - #934 classification;
  - each kill pinned to part of the assertion's own error text and to the built suite line it must be raised on, read from the failure's stack;
  - every child run on a new database of its own, dropped afterwards.
  - Each SQL mutant keeps every bind parameter in use, so the statement still runs and the kill comes from the changed meaning, not from a broken query.
  - Nineteen mutants, all killed (run by the author, locally):
    - the review shows no code;
    - the name is stored without its lowercase sort key;
    - the writer is recorded by session, not person;
    - a confirmed add review confirmed again is refused;
    - staff may not write reference data (the catalogue refuses, so the confirm answers 503);
    - a change returns to the list;
    - a change keeps the last writer;
    - a change keeps the version;
    - the removal review names no code;
    - a removal records no removal time (the table's check refuses the row, so the confirm answers 503);
    - a removed entry reads as active;
    - a removed entry keeps its forms;
    - a stale change is written;
    - a stale removal is written;
    - a review is taken from another session;
    - a company's admin opens reference data;
    - a signed-out request reads as not found;
    - another origin is taken;
    - a cross-site fetch is taken.
- Baseline: one `dbMutationTests` entry in `tools/test-runner/baseline.json`. The suite already had its `dbTests` entry.

## Still needed

- every catalogue other than `tag`: countries, currencies (with their details), banks (with payment details), brands, malls, universities, majors, degrees, degree groups and areas;
- legacy parity: legacy reference rows compared with the catalogue;
- a real browser check;
- the operator's sign-off for the release row.

## Index page, paging and the 503 page

A separate suite, `packages/db/test/postgres-reference-data-index-acceptance.test.ts` (tokens `REFIDX_ACCEPT_*`), on the real gateway with the PostgreSQL catalogue, in a database of its own (prefix `refdata_acceptance_`). Every write the suite causes lands in that database. That includes two table renames that make reads fail, each put back before its journey ends. This is not a claim about anything else on the server.

- **Index** (`REFIDX_ACCEPT_INDEX`):
  - Operator staff open `/reference-data` and see one link per catalogue, all eleven, in order and with their names.
  - A query answers 400, and a signed-out caller gets 401. A company admin and a signed-in person with no role get the unknown-path 404, byte for byte.
  - No table in the suite's database changes.
- **Paging** (`REFIDX_ACCEPT_PAGING`):
  - With 51 area entries (fixture rows), the list shows the first 50 by name and a "Next page" link.
  - The linked page shows the 51st entry only, with no link.
  - A forged cursor answers 400.
- **No signing key** (`REFIDX_ACCEPT_NO_KEY`):
  - A gateway started without `SAFE_WRITE_SIGNING_KEY` still opens the list and the entry page. It renders no add, change or remove form.
  - A posted preview answers the 503 page "Reference data is unavailable right now.", and only the request counter changes.
- **Unavailable** (`REFIDX_ACCEPT_UNAVAILABLE`):
  - With `catalogue_items` renamed away, the list and the entry page answer the 503 page, and the index still opens.
  - With `grants` renamed away, the index answers the 503 page.
  - Once both are back, the list opens with its entry.
- **Mutations:** `packages/db/test/reference-data-index-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Ten mutants, all killed (author-run, locally):
  - the index leaves out the first catalogue;
  - the index takes any query;
  - a company admin is an operator;
  - a page holds 51 entries;
  - the next page link is never shown;
  - the add form is shown without the key;
  - the entry forms are shown without the key;
  - an unreadable catalogue reads as not found;
  - an unreadable entry reads as not found;
  - a failing operator check reads as not found.
- **Timeout cleanup:** each child is the suite file itself, run with SIGKILL as its timeout signal. Each child also gets a run token of its own (`REFIDX_RUN`, `r` and 10 random hex digits): the suite names its database `refdata_acceptance_<token>_<pid>_…`, and every connection the child opens carries the application name `refidx_<token>`. A killed child never reaches its after hook, so the harness then cleans up under that token only. Nothing under another token is touched, even a run on another host whose child had the same pid. In a check with a 1.5 s timeout, the pid-only harness before #1073 left one database behind and the swept one left none. Before the sweep, the harness ends every backend that carries the run's application name (idle or not) and every backend running a `CREATE DATABASE` under the token, and waits until none is left, or fails. A SIGKILL can land while a `CREATE` is running, or after the client sent one the server has not started, and either would otherwise commit after the sweep. The harness checks this on a disposable fixture before every run. A child opens one idle connection and one `CREATE DATABASE` held in flight (a session on its template holds it). The child is killed, the hold is released, and the sweep must leave no database, connection or running `CREATE` under that token. With the termination step removed, an earlier version of that check failed in 3 of 3 local runs and left the database behind. Every exit path of that check, including a failed setup or observation, first kills the child and waits up to 5 s for its exit. Only after a confirmed exit does it release the hold, sweep the token and drop the template. If the exit is not confirmed, the check fails with that error and claims no sweep (this branch is not exercised here). A second control first sees the real `CREATE` in flight and then fails on purpose. It asserts the child is gone and nothing of the run is left. The window between a sent `CREATE` and the server starting it is not reproduced on its own here. Ending the run's idle backends by application name is what covers it.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-reference-data-index-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/reference-data-index-acceptance-mutations.mjs`: 10/10 killed
