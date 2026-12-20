# A-27 platform integrations: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-27 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7594977500), in the same shape as the U-07, C-02, C-03, C-16 and A-04 evidence. Linear: SHU-941. The orchestrator gave this row to the comms lane for this evidence. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-27, served at `/platform/integrations`. A StudentHub admin reads every outside service the old platform used, what happens to it at the move, and the state of its credentials, then opens one entry.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes: `GET|HEAD /platform/integrations` and `GET|HEAD /platform/integrations/<id>`, as pages and JSON.
   - These run through `createGatewayServer` over `createRuntimeLoginFromEnv`, with cookie sessions in `login_sessions` and grants in PostgreSQL, over a migrated fixture.
   - The integrations service is never called directly.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - A root admin.
     - There is one root admin per database (`one_root_admin_grant`). The suite's own database starts with none, which setup checks, so the suite makes its own.
   - Operator staff (taken back afterwards), an admin of a new company, a person with no grant, an unknown session and a signed-out visitor.
   - The expected register is read from `deploy/coolify/integration-register.json`, the source of truth. The page's labels and the counts (7 keep, 8 replace, 7 drop, 5 waiting; Mixpanel and Segment moved from waiting to replace on 2026-12-20, when the owner chose PostHog) are pinned as literal text.
   - The number of audit rows in the suite's own database is compared before and after.
6. **Normal path** (`INTEGRATIONS_ACCEPT_NORMAL`):
   - **Register page:**
     - 200, `no-store` and `Vary: Accept`.
     - The four counts.
     - The warning "5 integrations are waiting for a decision. …".
     - All 27 rows in the committed order, each with its name, plan ("Waiting for a decision" in bold where it applies), credential state and notes.
     - A link to each entry's page, and a link to Operations.
   - **Register JSON:** exactly `{status:"ok", counts, integrations}`, each entry with its id, name, credential state, plan and notes.
   - **Each entry:** all 27 have a page with the name as heading, plan, credential state, notes and a link back. The waiting warning appears only on the five waiting entries. The JSON is exactly that entry.
   - **Kept back:** no credential name and no owner card (from the deploy register) appears on any page or in any JSON. No form, input or post appears either.
   - **HEAD** answers like GET with no body, for the register and an entry, as page and JSON.
   - **Nothing stored:** no audit row is written.
7. **Denied paths** (`INTEGRATIONS_ACCEPT_DENIED`):
   - **Not an operator admin:** these all get the gateway's not-found answer for the register and an entry:
     - operator staff;
     - an admin of another organization;
     - a person with no grant;
     - an unknown session;
     - a signed-out visitor.

     It is byte for byte the shared not-found page for a browser, and `{"ok":false,"error":"not_found"}` for an API caller. HEAD gets 404 too.
   - **No changes, even for the admin:** POST, PUT, PATCH and DELETE on the register and an entry get the not-found answer. The admin is new in each run's own database, so the per-person write limit (a separate journey) never answers instead of the page.
   - **Paths the page does not serve:** these all get the not-found answer, while the admin's session still reads the register afterwards:
     - `INT-99`, `int-01`, `INT-1`;
     - `INT-01/history`;
     - `INT-01?raw=1`;
     - an empty id;
     - an id that does not decode;
     - `/platform/integrationsx`.
   - **Grant taken back:** the admin reads the register, the root admin grant is taken back, and the very next request for the register or an entry is the not-found answer. Once the grant is given again, the page is back.
   - **Nothing stored:** no refusal writes an audit row.
8. **Existing paths, run unchanged:** `apps/gateway/test/platform-integrations.test.ts` and `apps/gateway/test/platform-integration-detail.test.ts` (11/11). The first also checks the shown register against the deploy register.
9. **Still needed:**
   - a live connection check and the credential rotation itself, which the page deliberately doesn't do;
   - the owner decisions for the five waiting integrations;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-platform-integrations-acceptance.test.ts` (tokens `INTEGRATIONS_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/platform-integrations-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 20 are killed:
    - count waiting integrations as kept;
    - drop the waiting warning from the register;
    - show a waiting entry like any other plan;
    - show the wrong credential state;
    - link every entry to the register instead of its page;
    - drift the shown register from the deploy register;
    - offer a form to change an entry;
    - drop the warning from a waiting entry's page;
    - let the register JSON be cached;
    - send an entry's JSON without its status;
    - let operator staff read the register;
    - let any organization's admin read the register;
    - let any signed-in person read the register;
    - let a visitor with no session read the register;
    - answer other methods like GET;
    - serve an entry with a query string;
    - match entry ids in any case;
    - show the register for an unknown entry;
    - answer a refused caller with 403 instead of not found;
    - keep a person's grants after they are taken back.
  - One candidate was dropped as equivalent: removing `no-store` from the register page's own headers. The shared HTML writer always sets `no-store`, so that change cannot be seen. The JSON one is used instead.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-platform-integrations-acceptance.test.js` gives 2/2, and 2/2 again on a second run, each run in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/platform-integrations-acceptance-mutations.mjs` gives 20/20 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.

The real-browser check of this page is in `comms-platform-browser-evidence.md`.
