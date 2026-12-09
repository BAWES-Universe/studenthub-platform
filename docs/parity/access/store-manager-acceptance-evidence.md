# A4 a store manager sees only their store: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A4 (SHU-153), the store manager scope. A company owner (or StudentHub staff) invites a person as the manager of one store from the company's Team page. The person accepts the link and sees that store at `/workspace/my-stores` and `/workspace/stores/:storeId`, never a sibling store or the rest of the company. Store access is its own table, `store_manager_access`, and adds no role.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to.
5. **Invite** (`A4_ACCEPT_INVITE`):
   - Before: the person's My stores says they manage no store, and they have no store grant row.
   - The owner's Team page offers "Invite a store manager" with only the company's own stores (not a sub-company's or another company's).
   - The invitation answers 201 with the link once, on the app's own origin. The person opens it: it names the store and the company.
   - Accepting redirects to My stores, which lists that one store. The store page is 200, `no-store`, and shows the store and its company.
   - One `store_manager_access` row (granted by the owner), one `access_grant_events` grant row, and no `grants` row. The Team page lists the manager and the store.
6. **No leak** (`A4_ACCEPT_NO_LEAK`):
   - A sibling store, a sub-company's store and another company's store each answer 404 with the signed-out bytes.
   - The company's Team page, its invite path and `/admin/access` answer 404 with the signed-out bytes.
   - The person's own "Your access" page lists no role.
7. **Ends** (`A4_ACCEPT_ENDS`), each checked on the manager's next request:
   - The owner's remove confirm step names the person and the store. Removing redirects to the Team page; the store page is 404 and My stores is empty. The row is revoked by the owner, not deleted, with one grant and one revoke event.
   - StudentHub staff invite a second manager to another store, which is then removed: the store page is 404, My stores is empty, the row stays and is not revoked.
   - Another company's owner invites a third manager, and that company is then deleted: the store page is 404, My stores is empty, the row stays.
8. **Denied paths** (`A4_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant and no store (starting state asserted), separate from every target.
   - A recruiter of the company, the store manager, the zero-grant caller and an unknown session each get 404 with the signed-out bytes on the Team page, the invite post, the remove confirm step and the remove post.
   - The zero-grant caller accepting an invitation sent to someone else gets 403 "This invitation is for a different address", and no store.
   - A cross-site invite and a cross-site removal from the owner get 403.
   - `store_manager_access`, `company_invitations`, `access_grant_events` and `grants` hash the same before and after. The manager keeps their store.
9. **Still needed:**
   - the store's candidates page (M-02) with placements, which this fixture does not seed;
   - a real identity provider sign-in from the invitation link (here the session is written directly);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-store-manager-acceptance.test.ts` (tokens `A4_ACCEPT_*`), in the existing `npm run test:db` group. The tests run in order: `A4_ACCEPT_NO_LEAK` and `A4_ACCEPT_DENIED` use the manager that `A4_ACCEPT_INVITE` creates.
- Fixture: the root-admin scope guard runs after migrations and before any fixture write, as in A6 (#925).
- Mutations: `packages/db/test/access-store-manager-acceptance-mutations.mjs` (discovered as a DB mutation script). Each mutant runs `A4_ACCEPT_INVITE` and the named test. It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Seven mutants, all killed (author-run, locally):
  - a manager opens a sibling store;
  - removed store access still holds;
  - a removed store still holds;
  - a deleted company's store still holds;
  - anyone signed in may open a company's Team page;
  - an invitation accepts any address;
  - a cross-site invitation is accepted.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-store-manager-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-store-manager-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
