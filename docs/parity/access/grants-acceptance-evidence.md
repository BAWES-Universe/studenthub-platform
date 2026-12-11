# A1 admins grant and revoke roles: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A1 (SHU-150), `/admin/access/people/:principalId` with `/admin/access/preview` and `/admin/access/confirm`. An admin opens a person's Access page, reviews giving or taking away a role with a reason, and confirms it with a single-use token. The person's next request reflects the change.
   - **Rows covered:** G-02 (`/admin/access/people/:principalId` with `/admin/access/preview` and `/admin/access/confirm`): giving and taking away a role in `A1_ACCEPT_OPERATOR` and `A1_ACCEPT_COMPANY`, and the refusals in `A1_ACCEPT_DENIED`; the gateway journey for G-02's `/admin/access/store-preview` is not asserted in a synthetic PG acceptance journey (the gateway's in-memory `apps/gateway/test/access-store-grants.test.ts` covers it; the store grants themselves have PG tests in `postgres-access-store-grants.test.ts` and `postgres-access-store-manager-acceptance.test.ts`). A-15 (`/admin/access`): only that a person opens it after a staff grant and is refused after the revoke (`A1_ACCEPT_OPERATOR`), that a company role never opens it (`A1_ACCEPT_COMPANY`), and the signed-out 404 for callers without an operator grant (`A1_ACCEPT_DENIED`); search results are not asserted in a synthetic PG acceptance journey. G-01 (`/admin/access/catalogue`) and G-03 (`/admin/access/people/:principalId/audit`): only the signed-out 404 for callers without an operator grant (`A1_ACCEPT_DENIED`); what an operator sees on either page is not asserted in a synthetic PG acceptance journey (the gateway's in-memory `apps/gateway/test/access-admin.test.ts` covers the catalogue, the audit page and `/admin/access`).
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set, over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to, because the fixture has no identity provider. The services and renderers are never called directly. The confirm form's hidden fields, including the token, are read from the review page's HTML.
5. **Operator path** (`A1_ACCEPT_OPERATOR`):
   - The root admin is offered StudentHub roles on the person's page. Staff are offered none.
   - The admin gives the person Staff on StudentHub (scope: sub-companies) with a reason, and gets a 303 to `?done=granted`.
   - There is exactly one grant row, and exactly one `access_grant_events` row: grant, actor, reason, and the token id of the review that was confirmed.
   - On the session they already had, the person's next request opens `/admin/access` (it was 404 before). Their own "Your access" page lists the role.
   - The person page's history shows the reason.
   - Confirming the same token again is refused with 409 "This change was already confirmed.", and `grants` and `access_grant_events` hash the same.
   - The admin takes the role away (303 to `?done=revoked`). There is one more audit row (revoke, actor, reason, its own token id), the grant row is gone, and the person's next request on the same session gets 404 again.
6. **Company path** (`A1_ACCEPT_COMPANY`):
   - Staff are offered company roles on a company under StudentHub at "this organization only" scope.
   - These are refused with no confirm form, and the tables hash the same:
     - a StudentHub role (403);
     - a company role over its whole tree (403);
     - a role outside the catalogue (403);
     - a change to their own access (403);
     - taking away a role nobody holds (409).
   - Staff give the person Recruiter and then take it away. Each change writes one audit row with the actor, the reason and its own review token id.
   - The person's "Your access" page lists the role on the next request, and lists none after the revoke.
   - A company role never opens `/admin/access`.
7. **Denied paths** (`A1_ACCEPT_DENIED`):
   - These callers get 404 with the same content type and bytes as a signed-out caller:
     - an unknown session;
     - a person with no grant;
     - a company admin;
     - a read-only admin;
     - the person whose access is being changed.
   - The paths are the Access search, the person page, the audit page, the catalogue, and POSTs to preview and confirm.
   - The admin's cross-site POSTs to preview and confirm get 403 with no confirm form.
   - `grants` and `access_grant_events` hash the same before and after.
8. **Existing paths, run unchanged:** `apps/gateway/test/access-admin.test.ts` and the A-20 reader-pages and A-24 operations acceptance DB suites.
9. **Still needed:**
   - legacy parity: legacy permission rows mapped to grants, with unmapped permissions reported (contract A1 "Migration");
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-grants-acceptance.test.ts` (tokens `A1_ACCEPT_*`), in the existing `npm run test:db` group.
- Fixture: the suite uses the database's root admin when it holds scope "subtree", and otherwise grants one for the run and takes it back. If the root admin holds another scope, setup stops with that reason and leaves the grant alone, because a database holds one root admin.
- Mutations: `packages/db/test/access-grants-acceptance-mutations.mjs` (discovered as a DB mutation script). Each mutant rewrites one built module, and the named test must fail by assertion. Nine mutants, all killed:
  - a revoke leaves the grant in place;
  - the audit row records every change as a grant;
  - the audit row names no review token;
  - a used review token is accepted again;
  - staff may give StudentHub roles;
  - staff may give a company role over its whole tree;
  - a person may change their own access;
  - anyone signed in may open Access;
  - a cross-site post reaches the review.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-grants-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/access-grants-acceptance-mutations.mjs`: 9/9 killed
  - Run together with the A-20 reader-pages and A-24 operations acceptance suites in one serial run: 13/13.
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
