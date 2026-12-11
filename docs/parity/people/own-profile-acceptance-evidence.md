# C-01 own profile: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-01 (legacy `/profile`, a person's own profile projection), served at `GET /profile`, with the optional `?person_id=` that only ever opens the person's own profile.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture, with a synthetic 32-byte `SAFE_WRITE_SIGNING_KEY` so the profile editor is wired. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no profile, no audit row), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; three candidates (`candidate`, self, on `root`); a fresh signed-in caller with no grant. Profile values are saved only through the real editor (`/profile/edit/:field` and its save route).
5. **Own profile** (`C01_ACCEPT_OWN`):
   - A new candidate's `/profile` answers 200 with the placeholder heading "Your StudentHub profile"; the name shows "Unavailable" and the phone "Not recorded".
   - The page has an edit link for each of the twelve editable fields checked (objective, introduction, preferred time, name, Arabic name, phone, profile link, gender, birth date, nationality, driving licence, university) and a link to education and experience.
   - After the candidate saves "Noor Al Sabah" and "نور الصباح" through the editor, `/profile` answers 200, the name heads the page, both rows show the saved values, and the update history shows both as "Updated by you on …".
   - `person_profiles` and `authorization_mutation_audit` hash the same before and after that read.
6. **Someone else's profile** (`C01_ACCEPT_PRIVATE`):
   - A candidate whose name was saved opens their own profile with their own `person_id` (200, with the name).
   - Another candidate, and a fresh caller with no grant (starting state asserted, separate from every target), asking for that `person_id` get 404 "This profile isn’t available." without the name or the person id; their own `/profile` does not show the name either.
   - Both tables hash the same before and after.
7. **Signed out** (`C01_ACCEPT_DENIED`): `/profile` and `/profile?person_id=…` answer 401 signed out; an unknown session gets the same status and the same bytes; both tables hash the same.
8. **Not covered here:**
   - profile completeness and "still to do", which read document storage (not wired in this fixture; both show "Unavailable" here);
   - imported legacy values and their history (covered by the import suites, not here);
   - the Arabic page and language switching;
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-people-own-profile-acceptance.test.ts` (tokens `C01_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/people-own-profile-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Four mutants, all killed (author-run, locally):
  - the page drops the edit links;
  - the saved name does not head the page;
  - the history hides the person's own updates;
  - an unknown session reaches the profile.
- Asking for another person's profile is refused by three separate checks (the login application, the gateway's `person_id` handling and the profile reader). Removing any one of them leaves the outcome unchanged, so there is no single-point mutant for it; `C01_ACCEPT_PRIVATE` pins the outcome.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-people-own-profile-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/people-own-profile-acceptance-mutations.mjs`: 4/4 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
