# A6 staff pause and resume accounts: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A6 (SHU-154), `/admin/access/people/:principalId/pause` and `/resume`. Staff pause a person from the person's Access page with a reason. Every role and store is taken away, existing sessions end on their next request, and sign-in is refused until access is resumed. Resume gives back what was taken.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set, over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, the same store the sign-in callback writes to. The pause and resume forms' hidden fields are read from the person page's HTML.
5. **Pause and resume** (`A6_ACCEPT_PAUSE`). The person is a company recruiter who also manages one of the company's stores, and has two sessions.
   - Staff are offered the pause form. Posting it with a reason gets a 303 to `?done=paused`.
   - The pause takes every role and the store away and deletes every session. The `account_pauses` row records who paused, the reason, the suspended role and the suspended store.
   - There is one `access_grant_events` revoke row per role and store, with the actor and an "Access paused: reason" text.
   - On the person's next request, both sessions are signed out (404 on "Your access").
   - A new session cannot be written while paused. The session store the sign-in callback uses refuses it with 42501 "access is paused", and no session row is written.
   - The person page shows the pause, its reason, and "2 roles will be given back on resume".
   - A second pause gets 409 "already paused", and the tables hash the same.
   - Staff are offered the resume form. Posting it gives back the role and the store, records who resumed and why, and adds one grant row per role and store.
   - Ended sessions stay ended. A new session opens and shows the role. Resuming again gets 409.
6. **Guards** (`A6_ACCEPT_GUARDS`):
   - Staff are offered no pause form for another StudentHub staff member, nor for themselves.
   - Staff pausing staff gets 403, staff pausing themselves gets 403, and the admin pausing themselves gets 403. The tables hash the same.
   - The admin can pause a staff member. That person's session then no longer opens Access. After the admin resumes them, a new session opens Access again.
7. **Denied paths** (`A6_ACCEPT_DENIED`):
   - The person they try to pause and a signed-in caller with no grant are fresh, separate people, untouched by the earlier cases. The test checks that both start with no grant, that the target is not paused, and that the caller's session works.
   - Pause and resume POSTs get 404 with the signed-out bytes from: an unknown session, the zero-grant caller, a company admin, and a read-only admin.
   - The admin's cross-site pause and resume get 403.
   - The tables hash the same, and no pause row is written.
8. **Existing paths, run unchanged:** `apps/gateway/test/access-pause.test.ts` and the A1 grants acceptance DB suite.
9. **Still needed:**
   - the profile hidden from companies while paused (the contract's employer view), shown end to end;
   - the sign-in callback's "Your StudentHub access is paused" page through a real identity provider;
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-pause-acceptance.test.ts` (tokens `A6_ACCEPT_*`), in the existing `npm run test:db` group.
- Fixture: the suite uses the database's root admin when it holds scope "subtree", and otherwise grants one for the run and takes it back. If the root admin holds another scope, setup stops with that reason before writing anything, and leaves the grant alone. This was checked on a fresh database seeded with a `self` root admin: the suite stopped with the message, and principals, organizations and grants were unchanged.
- Run together with the A1 grants acceptance suite in one serial run: 6/6.
- Mutations: `packages/db/test/access-pause-acceptance-mutations.mjs` (discovered as a DB mutation script). Each mutant rewrites one built module, and the named test must fail by assertion with the message the mutant targets, not some other assertion. Eight mutants, all killed:
  - a pause leaves the person's sessions;
  - a pause leaves the person's roles;
  - a pause leaves the person's stores;
  - a resume gives no role back;
  - a paused person can be paused again;
  - staff may pause StudentHub staff;
  - anyone signed in may pause;
  - a cross-site pause is accepted.
  - Not mutated: the self-pause refusal, because the decision and the offer check it separately, so removing either one alone is equivalent.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-pause-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/access-pause-acceptance-mutations.mjs`: 8/8 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
