# A9 staff view a person's account: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A9 (SHU-156, decision D2/SHU-201 kept it as a read-only view), `/admin/access/people/:principalId/view`. Staff start a view of a person's account with a reason. For 15 minutes they see the person's own My profile with every form, script and link taken out. Staff never hold a session as the person. The person sees the date of the view, never who opened it.
   - **Rows covered:** A-16 (served at `/admin/access/people/:principalId/view`): `A9_ACCEPT_VIEW`, `A9_ACCEPT_EXPIRY`, `A9_ACCEPT_GUARDS` and `A9_ACCEPT_DENIED`, as described below. It is a read-only view (decision D2/SHU-201), not acting as the person.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env, profiles).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to. `profiles` is the existing `InMemoryApprovedProfileAdapter` (the profile adapter the runtime takes), holding distinct synthetic profiles for the target, the staff member and the expiry person: each has its own career objective marker.
5. **View** (`A9_ACCEPT_VIEW`):
   - Staff see the start form, which names the person and the 15 minutes. The profile is not shown before a view starts.
   - Posting a reason gets a 303 back to the view. Exactly one `staff_views` row is written, with the staff member, the person, the reason and a 15-minute window.
   - The view returns 200 with `cache-control: no-store` and a CSP with `form-action 'none'`.
   - First, each person's own My profile shows their own marker and not the other's, so the adapter is live and tells them apart.
   - Before a view starts, none of the target's values are shown.
   - The body is the person's own My profile document, with a banner that says read-only and until when. It shows the target's marker and none of the staff member's.
   - The body has no form, script, input, button, textarea or select. Its only link is the banner's way back to the person's Access page.
   - The person's `login_sessions` count is unchanged.
   - The person's own "Your access" page says "StudentHub staff opened a view of your account on" today's date. It shows neither the staff member's name or id nor the reason.
6. **Expiry** (`A9_ACCEPT_EXPIRY`):
   - A view this staff member started 20 minutes ago shows nothing of the profile (no profile document, no marker) and offers a new view. The table is append-only, so the fixture writes that row as already ended.
   - Starting again writes a second row, and the profile shows with that person's own marker.
7. **Guards** (`A9_ACCEPT_GUARDS`):
   - Staff are not offered a view of other StudentHub staff, or of themselves.
   - Posting one gets 403 "Nothing was started.": staff viewing staff, staff viewing themselves, and the admin viewing themselves.
   - A reason under 3 characters gets 400.
   - The tables hash the same after these refusals.
   - The admin can view a staff member, and one row is written.
8. **Denied paths** (`A9_ACCEPT_DENIED`):
   - The checks use a fresh signed-in caller with no grant (starting state asserted), plus a target nobody has viewed.
   - These callers get 404 with the signed-out bytes on GET and POST: an unknown session, the zero-grant caller, a company admin, and a read-only admin.
   - A cross-site start from staff gets 400 "Nothing was started.".
   - The tables hash the same.
9. **Still needed:**
   - the profile here comes from the synthetic approved-profile adapter; a check against the production profile source (the legacy link or person profile store) is still needed;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-staff-view-acceptance.test.ts` (tokens `A9_ACCEPT_*`), in the existing `npm run test:db` group.
- Fixture: the root-admin scope guard runs after migrations and before any fixture write, as in A6 (#925).
- Mutations: `packages/db/test/access-staff-view-acceptance-mutations.mjs` (discovered as a DB mutation script). Each mutant must fail the named test by assertion, with the message the mutant targets. Seven mutants, all killed:
  - the view keeps the profile's forms;
  - the view renders the staff member's own profile instead of the target's;
  - the view keeps the profile's links;
  - the person is not told of the view;
  - staff may view StudentHub staff;
  - anyone signed in may open the view;
  - a cross-site start is accepted.
- Not mutated: the 15-minute expiry. The store's open query and the handler's `viewOpen` each enforce it, so removing either one alone is equivalent.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-staff-view-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-staff-view-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
