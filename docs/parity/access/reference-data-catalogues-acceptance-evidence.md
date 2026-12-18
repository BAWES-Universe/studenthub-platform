# A-07 reference data, the ten catalogues other than tag: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, run against fixtures. It is **not release verification**. Row A-07 stays "built" in the release matrix until the separate release check signs it off.

## Template

1. **Journey and row:** A-07, `/reference-data/:catalogue`, for country, currency, bank, brand, mall, university, major, degree, degree-group and area. An operator writer opens a catalogue, reviews an add, change or removal, and confirms it with the signed review the page carries.
   - **Rows covered:** A-07 (catalogues other than `tag`). The tests are `REFCAT_ACCEPT_EACH_CATALOGUE`, `REFCAT_ACCEPT_APART` and `REFCAT_ACCEPT_DENIED`.
   - **How this fits with the other suites:**
     - The `tag` catalogue's journeys (`REFDATA_ACCEPT_*`, `postgres-reference-data-acceptance.test.ts`) are left as they are. Stale and concurrent reviews and foreign origins are asserted there, on `tag`, through the same page code.
     - This suite asserts that each of the other ten catalogues behaves the same way through its own pages, and that the catalogues stay apart.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(... createRuntimeLoginFromEnv(env).application ..., createRuntimeCatalogueFromEnv(env).service)` with `SAFE_WRITE_SIGNING_KEY` set.
   - **Sessions:** written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - **Database scope:** the suite runs in a database of its own (`helpers/isolated-import-database`, prefix `refdata_acceptance_`). The database is created on the `DATABASE_URL` server, proven new and empty, and migrated. Every fixture write, the login store, the catalogue store and the gateway use that database, and teardown drops it.
   - **Fixtures:** StudentHub (the default operator organization), a company under it, a company admin and a person with no role. Each journey adds two operator staff members of its own, both catalogue writers, because the gateway allows one person 120 signed-in writes per 10 minutes. With their own writers, the journeys also pass alone.
   - **Forms:** every form the suite posts is read from the page before it: the list's add form, the review's confirm form, and the entry page's change and remove forms.
   - **Snapshots:** "changes" and "stores nothing" below are judged on snapshots of every enumerated public table (`pg_tables`, schema `public`). Each table's snapshot is its row count and an order-independent hash of its rows' text. The abuse gate's request counter (`person_request_counts`) is the one table a signed-in POST always changes, so it is named wherever it changes.

## What the journeys assert

5. **Each catalogue** (`REFCAT_ACCEPT_EACH_CATALOGUE`). The `/reference-data` index links all ten. Then, for each catalogue in turn:
   - The list page names the catalogue. Its add form leads to a review that names the catalogue and shows the normalized (upper-case) code, and the review stores nothing.
   - The confirm answers 303 to the list. Only `catalogue_items` and the request counter change. The stored row has this catalogue's type, the name, its lower-case sort key, the upper-case code, `active`, and the first writer as both creator and last writer. The list shows it with its code.
   - A second entry with the same name in the same catalogue is refused at confirm with 409 "<Catalogue> already has an entry with that name.", and nothing is stored.
   - A second writer changes the entry from the entry page's form. The review names the catalogue, and the confirm answers 303 back to the entry. Only `catalogue_items` and the counter change. It is the same row, renamed, with the second writer as last writer and the first still as creator.
   - The second writer removes it from the entry page's form. The confirm answers 303 to the list. Only `catalogue_items` and the counter change. The row stays with `deleted` status and a removal time. The entry page says "Removed" and offers no form, and the list no longer shows it.
6. **Catalogues stay apart** (`REFCAT_ACCEPT_APART`). For each catalogue, paired with the next one:
   - Its entry is a 404 under the other catalogue, with its name not shown, and a change review naming it there is a 404.
   - A removal review signed for this catalogue, posted to the other catalogue's confirm, answers 400 "This review has expired or was not made by you here. Review the change again." Only the counter changes and the entry is untouched.
   - The same name may be added to the other catalogue as a separate entry.
   - The review still applies at its own catalogue, and only that catalogue's entry is removed.
7. **Denied** (`REFCAT_ACCEPT_DENIED`). For each catalogue:
   - A company admin and a person with no role get the gateway's unknown-path 404, byte for byte, on the list. A signed-out request and an unknown session are refused too (401 or 404).
   - For all four, the entry page shows nothing, the add review is refused, and the writer's confirm form is refused.
   - Another operator writer can't use this writer's review (400).
   - Nothing but the counter changes, and the writer's own review then still applies.

## Output and run

- Test: `packages/db/test/postgres-reference-data-catalogues-acceptance.test.ts` (tokens `REFCAT_ACCEPT_*`). It is named `postgres-*`, so `npm run test:db` runs it in the serial lane.
- Mutations: `packages/db/test/reference-data-catalogues-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - **Classifier:** the exact failure classifier from #934. A mutant counts as killed only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named journey's own `testCodeFailure` with `ERR_ASSERTION`;
    - the assertion's message is the one the mutant targets.
  - A setup failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run, whose setup throws, checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name. It must exit 0 with exactly one passing test.
  - Thirteen mutants, all killed (run by the author, locally):
    - the index leaves out a catalogue;
    - one catalogue is labelled as another;
    - an add review names the wrong catalogue;
    - an entry is stored in the wrong catalogue;
    - a duplicate refusal names the wrong catalogue;
    - a change review names the wrong catalogue;
    - a change keeps the last writer;
    - a removal records no removal time;
    - the list shows removed entries;
    - an entry is found under any catalogue;
    - a review for one catalogue is taken at another;
    - a company's admin opens these catalogues;
    - a review is taken from another writer.
  - The SQL mutants keep every bind parameter in use.
- Author-run results, locally:
  - The suite passed twice, 3 of 3, about 12 s each.
  - Each journey passed alone.
  - No `refdata_acceptance_` database was left afterwards.
- Baseline: one `dbTests` entry and one `dbMutationTests` entry in `tools/test-runner/baseline.json`.

## Still needed

- Bank payment details and currency details now have their own page writes and suite; see reference-data-acceptance-evidence.md, "Bank payment details and currency details".
- University suggestions by candidates and their moderation now have their own page and suite; see reference-data-acceptance-evidence.md, "Suggested entries". Majors are not suggested from the profile (legacy let candidates create universities only).
- Paging past 50 entries is shown on one catalogue (areas) by the index suite; see reference-data-acceptance-evidence.md.
