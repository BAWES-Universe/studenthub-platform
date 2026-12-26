# C-03 profile background: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-03 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7594204009), in the same shape as the C-02, C-16 and A-04 evidence. Linear: SHU-939. The row is in the people lane; the orchestrator gave it to the comms lane for this evidence. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** C-03, served at `/profile/background`. A person adds their education, experience, skills and links, opens one, removes it and restores it.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes:
     - `GET /profile/background`;
     - `POST /profile/background/<kind>`;
     - `POST /profile/background/<kind>/<id>/remove|restore`;
     - `GET /profile/background/<kind>/<id>`;
     - `/profile/records`.
   - These run through `createGatewayServer` over `createRuntimeLoginFromEnv`, with the production profile records runtime (`createRuntimeProfileRecordsFromEnv`) and cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The profile records service and store are never called directly.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - Two new people, Noor and Sara, each with a session, and an unknown session.
   - The compared state is each person's records in `candidate_profile_records` as kind and state, in the order made, and their `profile_record.*` operations in `authorization_mutation_audit`, in order. Record fields are checked on the pages and in the JSON, not in that comparison.
   - No catalogue entry is used (education is a school that isn't listed), so nothing depends on the catalogue.
6. **Normal path** (`BACKGROUND_ACCEPT_NORMAL`):
   - **Empty page:** the page shows four empty sections and their forms.
   - **Adding from the forms:** each form gives 303 to `?saved=<kind>#<kind>` with `no-store`. The four entries are:
     - an experience `Cashier & <lead> …` at Sultan Center from 2019 with no end year;
     - a school that isn't listed, "Gulf College", Design, 2021;
     - the skill "Excel";
     - the link "Portfolio".
   - **The page lists each exactly:**
     - the experience is escaped, "2019 – now";
     - the education reads "Design · Graduated 2021";
     - the link has `rel="noopener noreferrer nofollow"`.
   - **The JSON** holds exactly what was entered: years as numbers, and the blank end year left out.
   - **Writes:** four rows and four `profile_record.create` audit rows.
   - **Record page:** the experience page's role, employer, years, state and dates are exact.
   - **Refused entries** come back on the page with the exact reason, the person's draft kept and the form open. Afterwards Noor still has exactly four records (the count is what is compared):
     - a duplicate skill " excel " gets 409;
     - an end year before the start gets 400;
     - a `javascript:` link gets 400;
     - a school that isn't listed but has no name gets 400.
   - **Remove:**
     - It gives 303 to `?removed=experience`.
     - The section says "Removed. You can restore it below." and is empty.
     - "Recently removed" lists the entry with a restore form.
     - The record page says Removed.
   - **Restore:** it gives 303 to `?restored=experience`. The same record comes back with the same fields, and the audits read `remove` then `restore`.
   - **Limit:** with 50 links, the 51st gets 409 "You’ve reached the limit of 50 entries here.", and 50 remain.
7. **Denied paths** (`BACKGROUND_ACCEPT_DENIED`):
   - **Sign in:**
     - Signed out and an unknown session get the same 401 sign-in page, byte for byte, for the page, a record page, an add and a remove.
     - The JSON answers `{"error":"unauthorized"}`.
   - **Another person:**
     - Sara gets the same 404 page, byte for byte, as for an id that does not exist when she opens Noor's record, removes it, uses an id that is not an id, or uses a kind that does not exist.
     - The JSON change and remove answer `{"error":"not_found"}`.
     - Sara's own list holds none of Noor's records.
   - **Only this site:**
     - In HTML, another Origin (sent as same-origin) on an add gets the 403 page, and a remove with no Origin or with this Origin marked cross-site gets the same 403 page.
     - For the JSON create, two of those three are sampled, another Origin and cross-site. Each gets 403 `{"error":"forbidden"}`.
   - **Not the page's form:**
     - an owner field, a repeated field, a body on remove and a JSON body to the page each come back to `?error=invalid_profile_record`;
     - a JSON create with an owner field gets 400.
   - **What is compared afterwards:** Noor's and Sara's records (kind and state) and their `profile_record.*` audit operations are unchanged from before the denied checks.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/profile-records-http.test.ts`
   - `packages/profile-records/test/records.test.ts`
   - `packages/db/test/postgres-profile-records.test.ts` (with `TEST_DISPOSABLE_DATABASE_URL`, as CI runs it)
9. **Still needed:**
   - education against listed universities, degrees and majors from the live catalogue;
   - imported legacy records;
   - the skills bulk replace;
   - a real browser check, now in `comms-background-browser-evidence.md` (synthetic);
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-people-background-acceptance.test.ts` (tokens `BACKGROUND_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/people-background-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 12 are killed:
    - drop the escape on a listed record;
    - allow fifty-one entries;
    - accept a skill the person already has;
    - accept an end year before the start;
    - accept a link that is not a web address;
    - lose the draft of a refused entry;
    - stop auditing new entries;
    - list removed entries as active;
    - change another person's record;
    - accept a write from any Origin;
    - accept a cross-site write;
    - take the last of a repeated form field.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-people-background-acceptance.test.js` gives 2/2, and 2/2 again on a second run, each run in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/people-background-acceptance-mutations.mjs` gives 12/12 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.
