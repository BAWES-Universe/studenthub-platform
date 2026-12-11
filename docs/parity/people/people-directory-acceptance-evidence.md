# A-01 people directory: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A-01 (legacy `/people/candidates` and `/people/candidates/:id`), served at `GET /workspace/people` (the list, with `q`, `status`, `nationality`, `civil`, `details` and `page`) and `GET /workspace/people/:personId` (one person). Only operator staff and the operator admin (role `staff` or `admin`, scope `subtree`, on the operator organization) may open them.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture, with a synthetic 32-byte `SAFE_WRITE_SIGNING_KEY` so the profile editor is wired. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no person, no profile), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; operator staff (`staff`, subtree) and the operator admin (`admin`, subtree); two candidates (`candidate`, self); a staff member granted only for themselves (`staff`, self, on `root`); a company under `root` with a staff member of its own (`staff`, subtree, on the company); a fresh signed-in caller with no grant. Both candidates save their name through the real profile editor, and one also sets "Open to offers" there.
5. **List** (`A01_ACCEPT_LIST`):
   - Operator staff's `/workspace/people` answers 200 and links both candidates to their pages by name, with "Open to offers" on one row and "Not recorded" on the other.
   - `?q=` with a word of one name lists only that person; `?status=open_to_offers` lists only the person open to offers; a search for other words lists neither.
   - The operator admin's list answers 200 and links the candidate too.
   - `?status=retired` answers 400.
   - `principals`, `grants`, `person_profiles` and `authorization_mutation_audit` hash the same before and after.
6. **Person page** (`A01_ACCEPT_DETAIL`): operator staff and the admin open one candidate's page (200, with the name and status, and not the other candidate's name); an unknown person id answers 404; the four tables hash the same.
7. **Denied paths** (`A01_ACCEPT_DENIED`):
   - A candidate, the self-scoped staff member, the company's staff member, and the fresh caller with no grant (starting state asserted, separate from every target) each get 404 for the list and for the person page, without the candidate's name.
   - Signed out, both pages answer 401; an unknown session gets the same status and the same bytes.
   - The four tables hash the same.
8. **Not covered here:**
   - the full-timers pages (`/recruit/staff/fulltimers`), also served under this row;
   - the nationality, civil ID and details filters, paging (25 a page), and phone, handle and employee id search;
   - the read-only operator reader view (covered by `postgres-operator-reader-pages.test.ts`);
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-people-directory-acceptance.test.ts` (tokens `A01_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone; the candidates' names are saved once per run, by whichever test runs first.
- Mutations: `packages/db/test/people-directory-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Six mutants, all killed (author-run, locally):
  - the search words are ignored;
  - the status filter is ignored;
  - an unknown status filter is taken;
  - the operator admin is turned away;
  - staff granted only for themselves get in;
  - a company's staff get in.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-people-directory-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/people-directory-acceptance-mutations.mjs`: 6/6 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
