# U-07 shared failure pages: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row U-07 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7594636461), in the same shape as the C-02, C-03, C-16 and A-04 evidence. Linear: SHU-940. The orchestrator gave this row to the comms lane for this evidence. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** U-07, the shared failure states. A person is sent to `/error/<kind>` (not found, server, app error, offline), opens a path that does not exist, is refused a page that is hidden as missing, or hits a failure the gateway did not handle.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes:
     - `GET|HEAD /error/<kind>`;
     - the gateway's not-found wildcard;
     - refusals hidden as missing pages (`/workspace/people` for a person without a staff grant, `/profile/edit/salary`);
     - the unhandled-failure page.
   - These run through `createGatewayServer` over `createRuntimeLoginFromEnv`, with cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The unhandled failure uses a second runtime gateway pointed at the same database name on 127.0.0.1 port 1, where no PostgreSQL listens, so every query fails and nothing anywhere can be read or written. That URL drops any `host`, `hostaddr` or `port` query parameter copied from `DATABASE_URL`, because one would override the address and could reach a live database. The suite asserts that none is left. The normal URL is unchanged.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - One new person, Noor, with a session and a display name, plus an unknown session and a signed-out visitor.
   - What is compared before and after each test: Noor's number of sessions, her display name, and the number of audit rows in the suite's database. Nothing else is compared.
6. **Normal path** (`ERRORS_ACCEPT_NORMAL`):
   - **Signed in:** Noor's profile carries the signed-in shell, so the session is real.
   - **Every kind, three visitors:** Noor, a signed-out visitor and an unknown session get the same bytes, equal to `errorPage(kind)`. Each page has:
     - its own title and single heading, pinned as literal text;
     - status 200 for a page someone was sent to, 404 for not found;
     - `text/html; charset=utf-8`, `no-store` and the content security policy;
     - no cookie set;
     - nothing about the account (no name, id, email or "Sign out").
   - **Wording:** each page links back to `/`. Each failure kind says to check whether the last save or send went through before trying again.
   - **JSON:** an API caller gets the same status, `no-store`, `Vary: Accept` and `{"ok":false,"error":<code>}` (`not_found`, `service_unavailable`, `app_error`, `offline`).
   - **HEAD** answers like GET, with no body.
   - **Distinct pages:** the four pages differ.
   - **No echo:** a query string with markup is never echoed.
   - **Afterwards:** `/` answers 200 and Noor is still signed in. Her session count, display name and the audit row count are unchanged.
7. **Denied paths** (`ERRORS_ACCEPT_DENIED`):
   - **Other methods:** POST, PUT, DELETE and PATCH on `/error/server` give 405 with `Allow: GET, HEAD` and no body, signed in or out.
   - **Not a kind:** `/error/whatever`, `/error/SERVER`, `/error/%73erver`, `/error/server/extra`, `/error/` and `/error` give the not-found page (404), and the not-found JSON to an API caller.
   - **Wildcard:**
     - It is the same not-found page for GET, POST, PUT, DELETE and PATCH, for every visitor.
     - The path and query are never echoed.
     - API callers (`application/json`, `*/*`, no Accept) keep the exact bytes `{"ok":false,"error":"not_found"}`.
   - **Hidden refusals:** answer byte for byte like the wildcard, as a page and as JSON:
     - the staff people directory for Noor, who has no staff grant;
     - a field that cannot be edited, signed in, signed out and with an unknown session.
   - **Unhandled failure:** with the database unreachable, Noor's request for `/workspace/people`:
     - gives a browser the server page with 503, showing no error detail;
     - gives an API caller 503 `{"ok":false,"error":"service_unavailable"}`.
   - **Afterwards:** Noor is still signed in. Her session count, display name and the audit row count are unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/error-pages.test.ts` (6/6).
9. **Still needed:**
   - a real browser check, including an app sending a person to `/error/offline`, now in `comms-error-pages-browser-evidence.md` (synthetic);
   - legacy apps' own offline fallbacks, which need a service worker or the app bundle and are outside this page;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-shell-error-pages-acceptance.test.ts` (tokens `ERRORS_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/shell-error-pages-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 20 are killed:
    - show a failure page someone was sent to with the failure's own status;
    - show the not-found kind with 200;
    - let failure JSON be cached;
    - send every failure kind's JSON as not found;
    - refuse HEAD on a failure page;
    - show the server page as the offline page;
    - drop the advice to check the last save from the server page;
    - show a signed-in visitor a different page;
    - unwire the failure pages;
    - match the kind against the URL with its query;
    - accept any method on a failure page;
    - refuse other methods without the allowed ones;
    - show an unknown kind as the server page;
    - let a deeper path reach a failure page;
    - show the wildcard page with 200;
    - change the not-found JSON API callers have always had;
    - give API callers the wildcard page;
    - echo the request on the wildcard page;
    - answer an unhandled failure with 500;
    - send API callers the page on an unhandled failure.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-shell-error-pages-acceptance.test.js` gives 2/2, and 2/2 again on a second run, each run in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/shell-error-pages-acceptance-mutations.mjs` gives 20/20 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.
