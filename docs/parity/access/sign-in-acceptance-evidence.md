# U-02 Universe sign-in: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** U-02 (legacy `/sign-in` and `/auth/callback`), served at `GET /login/universe?return_to=…` (302 to the issuer's authorization endpoint) and `GET /login/callback?state=…&code=…` (302 back to the return URL with a session cookie). StudentHub's side only: the issuer is a stand-in in the test process, and nothing in any Universe repository is used or changed.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture, with synthetic OIDC settings (issuer, client id and secret, callback, authorization, token and JWKS URLs on `.test.invalid` hosts) and two allowed return URLs. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no person, identity or session), migrated, and used by the fixture write, the login store and the gateway. Each gateway's login runtime and server are closed by cleanups registered as soon as each is acquired; teardown closes the login store's pool and then drops only that database, even if closing fails. Every write the suite causes lands in that database. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Issuer stand-in:** the test replaces `fetch` for the issuer's origin only (restored after each test). The JWKS URL answers one ES256 public key (`kid`, `alg` ES256, `use` sig). The token URL answers only a code the test granted for that sign-in, and only for a POST with `grant_type=authorization_code`, the client id and secret, the callback URL and a code verifier whose S256 hash is the code challenge from the authorization redirect; anything else gets 400. Its ID token is signed with the published key unless a test says otherwise, and carries `iss`, `aud`, `iat`, `exp` (five minutes) and the sign-in's `nonce`, plus the test's claims. Any other issuer request fails. Requests to the gateway use the real `fetch`.
   - **Fixture:** one existing person whose email equals the first test's new subject.
   - **Compared tables:** "unchanged" below means the row count and an order-independent md5 of `principals`, `external_identities`, `login_sessions` and `principal_email_verifications` are the same before and after. `login_states` is not compared: starting a sign-in writes a row and a callback consumes it.
5. **First sign-in** (`U02_ACCEPT_FIRST`):
   - The start answers 302 to the authorization endpoint with exactly `client_id`, `redirect_uri` (the callback), `response_type=code`, `scope=openid profile email`, `code_challenge_method=S256`, an opaque `state`, an opaque `nonce` (different from the state) and a `code_challenge`, and sets the browser cookie.
   - The callback with that browser cookie answers 302 to the asked return URL with `__Host-studenthub_session=<43 characters>; Path=/; HttpOnly; Secure; SameSite=Lax`, after one token request.
   - The session maps to a new person, not the existing person with the same email. The subject is bound to that person in `external_identities`; the person carries the issuer's name and email; `principal_email_verifications` records the issuer's answer (`verified` true, source `oidc`). The existing person is untouched.
6. **Returning** (`U02_ACCEPT_RETURN`): the same subject signs in again, to the second allowed return URL, as the same person, with a new session and no new person; the first session still works.
7. **Replay** (`U02_ACCEPT_REPLAY`): after a callback signs in, the same state again (with a freshly granted code) gets 400 with no cookie, and the four tables are unchanged by it.
8. **Refused** (`U02_ACCEPT_REJECTED`), each 400 with no cookie and no redirect:
   - an unlisted return URL, and no return URL;
   - a callback with another browser's cookie, and then the same state with its own browser (the first attempt used it up);
   - a wrong nonce, a wrong audience, a token signed by a key the JWKS does not publish (same `kid`), an expired token, and a subject that is not an email;
   - a callback with no browser cookie.
   - The four tables are unchanged.
9. **Not covered here:**
   - RS256 and EdDSA tokens, key rotation and the JWKS cache;
   - a paused person signing in (the session store's refusal is covered by the A6 pause suite; the callback's paused page is not covered here);
   - upstream session checks and sign-out (covered by the A5 sign-out suite);
   - login state expiry, the `uid`/`hashed_user_id` stable-id binding and email-verification write failures;
   - a real Universe issuer, a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-sign-in-acceptance.test.ts` (tokens `U02_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/access-sign-in-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Ten mutants, all killed (author-run, locally):
  - the code challenge is not the S256 hash of the verifier;
  - the session cookie is readable by scripts;
  - any return URL is taken;
  - a callback from another browser is taken;
  - the nonce is not checked;
  - the audience is not checked;
  - an ES256 signature is not checked;
  - an expired token is taken;
  - any subject is taken;
  - a login state can be used twice (in the login store).
- A returning subject is found twice (by the callback's lookup and again inside the store's identity creation, under an advisory lock), so no single mutant gives a returning subject a new person; the suite pins that outcome.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-sign-in-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-sign-in-acceptance-mutations.mjs`: 10/10 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used, and no Universe repository is touched.
