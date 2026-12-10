# A-09 staff search for people looking for work: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A-09, served at `GET /recruit/staff/people` (`?q=` name words, facets `area`, `nationality`, `university`, `availability`, `drivingLicence`, `gender` repeated per value, `includeIncomplete=1`, `page=`). StudentHub staff, admins and recruiters (a subtree grant on the operator organization) search people who are actively looking or open to offers.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no profile), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; staff (`staff`, subtree) and a recruiter (`recruiter`, subtree) on `root`; staff with a self-scoped grant on `root`; a company owner (`org-owner`, subtree, on a company under `root`); a candidate; a fresh signed-in caller with no grant. Each test adds its own catalogue items (country, areas, universities) and its own people, named with a fresh word it then searches for. A person's profile rows (`person_profiles`, `person_locations`, `person_civil_ids`, `candidate_profile_records`) are written directly, in the shape the existing `postgres-recruit-search` db suite uses; "complete" means every field the search counts, and an incomplete person has no civil id, education or skill record.
5. **Search** (`A09_ACCEPT_SEARCH`):
   - Staff searching the test's word get 200, "Find people", the word kept in the form, and "2 people": the complete person actively looking and the complete person open to offers, by name. A person not looking and an incomplete person are not on the page.
   - Each result shows its availability, area, nationality, universities and driving licence, the Arabic name, and the person id.
   - A recruiter searching the first letters of two words finds the one person whose name has both.
   - With `includeIncomplete=1` the incomplete person is listed after the two complete people, marked "(profile incomplete)"; the person not looking is still not listed.
   - `grants`, `person_profiles`, `person_locations`, `person_civil_ids`, `candidate_profile_records` and `catalogue_items` hash the same before and after.
6. **Filters** (`A09_ACCEPT_FILTERS`):
   - With no filter, three people, with area counts (2 and 1), gender and licence counts.
   - One area: the two people in it, the box checked, and both area counts still shown.
   - Two areas and a university: the people in either area with that university.
   - Gender, licence, availability and university together: the one person matching all four. Male with a licence: nobody, "No one matches this search."
7. **Denied paths** (`A09_ACCEPT_DENIED`):
   - Staff with a self-scoped grant, the company owner, the candidate and a fresh signed-in caller with no grant (starting state asserted, separate from every target) each get 404 with "This isn’t available to you." and no person on the page.
   - Signed out, the search answers 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - Staff searching with an unknown parameter, an area that is not an id, or page 0 get 400; a post answers 404.
   - The six tables hash the same before and after.
8. **Still needed:**
   - a real browser check of the form, the facets and paging;
   - paging across more than one page of results;
   - people imported from legacy, and names in Arabic script as search words;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-staff-people-acceptance.test.ts` (tokens `A09_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-staff-people-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Ten mutants, all killed (author-run, locally):
  - people not looking are found;
  - incomplete profiles are found unasked;
  - only whole words match;
  - incomplete profiles are mixed in by name;
  - the area filter is ignored;
  - the area counts follow the area choice;
  - the gender filter is ignored;
  - a self-scoped staff grant searches;
  - unknown parameters are ignored;
  - a post searches.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-staff-people-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-staff-people-acceptance-mutations.mjs`: 10/10 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
