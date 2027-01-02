# A-02 person merge: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The release row stays "built" in the release matrix until the separate release check signs it off.

## Template

1. **Journey and row:** A-02 (legacy staff candidate merge and restore), the merge half, served at `GET /workspace/people/:personId/merge` (the person's merges both ways, and the merge or restore form), `POST /workspace/people/:personId/merge` (merge this person into `destination`) and `POST /workspace/people/:personId/merge/restore` (undo the live merge `merge`). Only StudentHub staff and admins open them. The lifecycle half of A-02 (warnings and tags) has its own suite on main (`postgres-person-lifecycle-acceptance`), not re-run here.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer` with `createRuntimeLoginFromEnv(env).application` over a migrated PostgreSQL fixture, with a synthetic 32-byte `SAFE_WRITE_SIGNING_KEY`. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, merge or pause), migrated, and used by every fixture write, the login store and the gateway. Each gateway's login runtime and server are closed by cleanups registered as soon as each is acquired. Teardown closes the login store's pool and then drops only that database, even if closing fails. Every write the suite causes lands in that database, including the `root` organization and the login store's expired-session sweep. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** `root` (StudentHub); Sultan Co (`P`) under it. Grants: StudentHub staff and a second staff member (`root`, subtree), a StudentHub admin (`root`, subtree), a `P` owner, `P`'s own staff, a candidate (`root`, self); a fresh signed-in caller with no grant (starting state asserted). Each test makes its own candidates (`root`, self) with display names; the first duplicate's name carries markup, quotes and `&`. One fixture merge in the refusals test is made through the page by the admin.
   - **Compared tables:** "unchanged" below means the row count and an order-independent md5 of `person_merges`, `account_pauses`, `grants`, `access_grant_events`, `principals` and `login_sessions` are the same before and after. No other table is compared.
5. **Merge** (`A02M_ACCEPT_MERGE`, StudentHub staff):
   - The duplicate's page names it (escaped) and shows the merge form and "No merges." The duplicate is signed in.
   - Merging it into another candidate answers 303 to its merge page with `done=merged` and the committed merge id (`merge=<id>`). The page shows the merged notice, "Merged into" the other account with a restore form for that merge, and the history line naming the staff member. The other account's page shows the duplicate merged into it.
   - In the database: one `person_merges` row (source, destination, merged by the staff member, not undone); a live pause on the duplicate holding its candidate grant; no grant and no session left for the duplicate, whose old session now gets 401; the other account keeps its grant and its session.
6. **Restore** (`A02M_ACCEPT_RESTORE`, StudentHub staff):
   - Restoring the live merge answers 303 with `done=restored` and that merge id. The merge is marked undone by the staff member, the pause is resumed, and the candidate grant is given back. The page shows the restored notice, the merge form again, and the history line with "Restored by".
   - After a second merge, a restore that names the first merge answers 409 with the "merged again since you opened this page" message, the compared tables are unchanged by it, and the second merge stays live.
7. **Refused** (`A02M_ACCEPT_REFUSED`, StudentHub staff), each with its message on the page and the compared tables unchanged by it:
   - into itself (400), into an unknown id (400), into a merged account (409), merging an account others are merged into (409), another StudentHub staff account (409, admin only), the staff member's own account (409), a destination that is not an id (400), an extra form field (400), a restore whose merge id is not an id (400).
   - From another origin: 403. A query string on a merge: 404.
8. **Denied** (`A02M_ACCEPT_DENIED`):
   - A `P` owner, `P`'s own staff, a candidate and a caller with no grant get the shared unknown-path 404 on the page and on a merge, byte for byte.
   - Signed-out and unknown sessions get 401 with the same bytes; a signed-out merge gets 401. An unknown `done` notice in the query gets 404.
   - The compared tables are unchanged.
9. **Not covered here:**
   - a source with a current or future work assignment (refused by the store; no work fixture here);
   - two crossing merges at the same moment (the `busy` answer);
   - a merge whose pause was resumed on the Access page (the "Ended when access was resumed" state; the pause itself is covered by the A6 pause suite);
   - store manager access held on a pause (the A6 suite covers it);
   - the JSON answer of the page, and Arabic copy;
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-person-merge-acceptance.test.ts` (tokens `A02M_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/person-merge-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eleven mutants, all killed (author-run, locally):
  - the person's name is not escaped;
  - a restored merge still counts as live;
  - the restore is recorded under another name (in the merge store);
  - a restore of an earlier merge is taken (in the merge store);
  - an account can be merged into itself (in the merge store);
  - a merged account can take merges (in the merge store);
  - an account others are merged into can be merged (in the merge store);
  - any text is taken as a person id;
  - a merge from another origin is taken;
  - a merge with a query string is taken;
  - the page takes any query.
- Who may open the page is decided twice (the People gate, then the merge store's own staff check on every read), so no single mutant opens it to a company person or a candidate; the suite pins the refusal.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-person-merge-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/person-merge-acceptance-mutations.mjs`: 11/11 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
