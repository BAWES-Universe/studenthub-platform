# A2 a company invites people to its team: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A2 (SHU-152). An owner opens their company's Team page at `/workspace/companies/:orgId/team` and invites an address with a role (owner, recruiter, finance) and a scope. The invitee opens the link signed in and accepts at `/invitations/:token`. The grant is created on acceptance, never before. Owners revoke invitations and remove members; the last owner cannot be removed.
   - **Rows covered:** O-04 (served at `/workspace/companies/:orgId/team`): `A2_ACCEPT_INVITE`, `A2_ACCEPT_SCOPE`, `A2_ACCEPT_ENDS` and `A2_ACCEPT_DENIED`, as described below.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Nothing outside it is read or written. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to.
5. **Invite** (`A2_ACCEPT_INVITE`):
   - The owner (this organization only) is offered Organization owner, Recruiter and Finance, at this organization only, not its sub-companies.
   - The invitation answers 201 with the link once, on the app's own origin. It expires in 7 days. The Team page lists it as pending.
   - Before acceptance the invitee holds no grant and their own "Your access" page is empty.
   - The link names the company, role and scope. Accepting redirects to "Your access", which now shows the role. One `grants` row and one grant event (by the inviter, "Invitation accepted") are written, and the invitation is marked used by the invitee. The Team page lists the new member.
   - Replaying the accept, or opening the used link, answers 404 "This invitation is no longer valid" and writes nothing.
6. **Scope** (`A2_ACCEPT_SCOPE`):
   - The same owner posting an invitation at the sub-companies gets 403 and nothing is written.
   - An owner they invite at this organization only opens the company's Team page, and a sub-company's Team page answers 404 with the signed-out bytes.
   - An owner who holds the sub-companies is offered them, and an owner they invite at that scope opens the sub-company's Team page.
7. **Ends** (`A2_ACCEPT_ENDS`):
   - A revoked invitation (revoked by the owner from the Team page) is dead: the link and the accept answer 404, and no grant is written.
   - An expired invitation (the fixture moves its window into the past) is dead on accept, and no grant is written.
   - The owner's remove confirm step names the member. Removing redirects to the Team page, the member holds no grant, their own access page is empty, and one revoke event is written.
   - A company's last owner removing themselves gets 409 "This is the company’s last owner." The role stays and nothing is written.
8. **Denied paths** (`A2_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted), separate from every target.
   - A recruiter of the company, the zero-grant caller and an unknown session each get 404 with the signed-out bytes on the Team page, the invite post, the revoke post, the remove confirm step and the remove post.
   - The zero-grant caller accepting an invitation sent to someone else gets 403 "This invitation is for a different address", and no role.
   - A cross-site invite from the owner and a cross-site accept by the invitee get 403.
   - `grants`, `company_invitations` and `access_grant_events` hash the same before and after.
9. **Still needed:**
   - a real identity provider sign-in from the link (here the session is written directly), including the signed-out invitee's return to the link;
   - the invitation email (the default mailer sends nothing and the owner copies the link);
   - the migration of legacy `company_contact` rows with access (O4);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-company-invites-acceptance.test.ts` (tokens `A2_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Fixture: a database of the suite's own (see the entry point above), which starts with no grant; the suite makes its own root admin at "this organization and its sub-companies".
- Mutations: `packages/db/test/access-company-invites-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Seven mutants, all killed (author-run, locally):
  - an owner of this organization only is offered its sub-companies;
  - a grant at this organization only reaches its sub-companies;
  - the last owner can be removed;
  - anyone signed in may open a company's Team page;
  - an invitation accepts any address;
  - a cross-site invitation is accepted;
  - a cross-site acceptance is accepted.
- Not mutated: single use, revocation and expiry at acceptance. The acceptance decision and the store's `UPDATE … WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now` each enforce them, so removing either one alone is equivalent.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-company-invites-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-company-invites-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
