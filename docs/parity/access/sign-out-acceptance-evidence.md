# A5 signing out ends the session everywhere: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A5 (SHU-151, I2). Signing out (`POST /logout`) clears the local session and asks Universe's issuer to end its own session; "Sign out everywhere" (`POST /account/sign-out-everywhere`) ends every StudentHub session of the person; a session revoked upstream stops working within a fixed bound (2*T, T set by `LOGIN_UPSTREAM_CHECK_SECONDS`); a "Signed out" page.
   - **Rows covered:** U-03 (`/account`), in part: the account page's "Sign out everywhere" (`A5_ACCEPT_EVERYWHERE`), the account page answering only while the session works (`A5_ACCEPT_SIGN_OUT`, `A5_ACCEPT_BOUND`), the refused sign-outs (`A5_ACCEPT_DENIED`), and the account page's session-count line (`A5_ACCEPT_SIGN_OUT`, `A5_ACCEPT_EVERYWHERE`). The rest of the account page (who is signed in and the sign-in list) is asserted in `PAGES_ACCEPT_ACCOUNT` (`access/access-pages-acceptance-evidence.md`).
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `LOGIN_UPSTREAM_SESSIONS=on` and T = 60 seconds, over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, with an issuer session reference, as the sign-in callback writes them.
   - **Issuer stand-in:** the test replaces `fetch` for the issuer's origin only: it answers the discovery document (naming an end-session endpoint) and records each end-session request; any other issuer request fails. Requests to the gateway use the real `fetch`. Nothing leaves the process.
5. **Sign out** (`A5_ACCEPT_SIGN_OUT`):
   - A person signed in in two browsers sees "this browser and 1 other" on the Account page.
   - Signing out redirects to `/signed-out`, clears the cookie, and the Signed out page says "You’re signed out."
   - This browser's session row is gone, and its old cookie gets the signed-out bytes.
   - The issuer is asked to end exactly this browser's session (`client_id` and `sid`).
   - The other browser still works and is now the only one.
6. **Sign out everywhere** (`A5_ACCEPT_EVERYWHERE`):
   - A person signed in in three browsers is offered the form; posting it redirects to `/signed-out` and clears the cookie.
   - Every session row of the person is gone, and each of the three cookies gets the signed-out bytes.
   - Another person's session keeps working.
7. **Bound** (`A5_ACCEPT_BOUND`):
   - A session last confirmed 1.5*T ago still works: the issuer is checked on that request, the answer is unknown, and the confirmation time does not move.
   - Once the last confirmation is more than 2*T ago, the next request gets the signed-out bytes and the session row is deleted.
   - A session without an issuer reference is checked only by its own expiry and keeps working.
8. **Refused** (`A5_ACCEPT_DENIED`):
   - A cross-site sign-out answers 403 and keeps the cookie.
   - A cross-site "Sign out everywhere" answers 403 "That request did not come from this page. Nothing changed."; one with a field answers 400.
   - An unknown session posting "Sign out everywhere" gets the signed-out bytes.
   - `login_sessions` hashes the same before and after, the person's sessions still work, and the issuer was asked to end nothing.
9. **Still needed:**
   - a real Universe (Authentik) issuer: its discovery document, end-session endpoint and session revocation;
   - a real identity provider sign-in that writes the issuer reference (here the session is written directly);
   - a liveness answer from the issuer (today it is always unknown, so the 2*T bound is what ends a revoked session);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-sign-out-acceptance.test.ts` (tokens `A5_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone. The store-level suite `postgres-access-sessions.test.ts` is unchanged.
- Mutations: `packages/db/test/access-sign-out-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Seven mutants, all killed (author-run, locally):
  - sign-out keeps the local session;
  - sign-out does not ask the issuer;
  - sign out everywhere ends nothing;
  - the bound is longer than 2*T;
  - a cross-site sign-out is applied;
  - a cross-site sign-out-everywhere is applied;
  - sign-out-everywhere takes fields.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-sign-out-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-sign-out-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.
