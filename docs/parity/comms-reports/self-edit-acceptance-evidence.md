# C-02 profile self edits: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-02 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7594074822), in the same shape as the C-16 and A-04 evidence. Linear: SHU-938. The row is in the people lane; the orchestrator gave it to the comms lane for this evidence. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** C-02, served at `/profile/edit/<field>`. A person opens one field's form, saves it with the form's own signed token, and lands back on their profile with a confirmation.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes: `GET /profile/edit/<field>`, `POST /profile/edit/<field>/save` and `GET /profile`.
   - These run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY`, cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The browser edit service, the profile store and the token signer are never called directly. The test reads the token from the form, as a browser would.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - Three new people, Noor, Sara and Dana, each with a session, and an unknown session. Dana is used only by the denied-path journey, so that journey starts from its own fresh fixture and does not depend on the normal journey having run first.
   - Every save is checked against the person's `person_profiles` row and their `profile.safe_write` rows in `authorization_mutation_audit`.
   - The phone number is random for each run.
6. **Normal path** (`SELFEDIT_ACCEPT_NORMAL`):
   - **Save:** Noor opens the name form and posts it back with its token and a new name.
     - The answer is 303 to `/profile#field-displayName`, with `no-store` and `no-referrer`.
     - The confirmation cookie is `studenthub_profile_notice=<data>.<mac>; Max-Age=120; Path=/profile; HttpOnly; SameSite=Strict; Secure`.
     - The row holds the name, and there is one audit row.
   - **Confirmation:**
     - `/profile` with that cookie shows the exact "Save confirmed" notice and the new name, and clears the cookie (`Max-Age=0`, same attributes).
     - Without the cookie there is no notice.
   - **Replay:** the same form posted again with the same value is 303. Noor's `profile.safe_write` audit count stays at 1 (the count is what is compared).
   - **Refused values:** each is a 400 with the form offered again and the exact reason. Afterwards Noor's profile row (name, gender, birth date, phone, objective, introduction) and her audit count are unchanged:
     - a one-word name;
     - a birth date in 2999;
     - 1990-02-30;
     - the gender `Male`;
     - a gender form posted with nothing chosen.
   - **Choices and dates:** gender `female` and birth date `1999-04-30` save, giving three audit rows.
   - **Two forms open at once:**
     - The first saves.
     - The second gets 409 "This value changed since you opened the form…", showing the current value and keeping the draft on a new form.
     - The first form's spent token with yet another value gets 409 "This save attempt contains a different change…".
     - Afterwards Noor's profile row holds the first value and her audit count is one more, from the first save only.
   - **Phone:** Noor saves a phone number. Sara saving the same number gets 400 "This contact value is not available.", and Sara's `profile.safe_write` audit count stays at 0. Only that audit count is compared here, not Sara's profile row.
7. **Denied paths** (`SELFEDIT_ACCEPT_DENIED`):
   - **Sign in:** signed out and an unknown session get the same 401 "Sign in again to continue safely." page, byte for byte, for the form and for the save.
   - **Wrong token:**
     - Sara posting Dana's token gets 403.
     - Dana posting her objective token to the intro field gets 403.
     - A token with a forged mac gets 401.
     - `{}` as a token gets 403.
   - **Only this site's form:**
     - another Origin (sent as same-origin), no Origin, and this Origin marked cross-site each get 403;
     - a JSON content type gets 400;
     - a repeated key gets 400;
     - an extra key gets 400;
     - a missing value gets 400.
   - **Other methods:** PUT and GET on the save path, and POST and DELETE on the form path, each get 404. A field that cannot be edited has no form (404).
   - **Confirmation cookie:** Dana's cookie shown with Sara's session, and Dana's cookie with a changed signature, each show no confirmation.
   - **What is compared:** before the denied checks, Dana has no profile row and no `profile.safe_write` audit row. Afterwards her audit count is 1, from her one real save, and her whole compared row is the expected one: objective "Learn" and name, gender, birth date, phone and introduction all empty. Sara's profile row and audit count are unchanged from the start of the journey.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/profile-browser-edit-http.test.ts`
   - `apps/gateway/test/web-ui.test.ts`
   - `packages/db/test/postgres-person-profile.test.ts`
9. **Still needed:**
   - the Arabic interface;
   - the nationality, university and Kuwaiti-mother choices against the live catalogue;
   - fields with imported legacy values;
   - recovery after a dropped commit, which is covered only by the store tests;
   - a real browser check, now in `comms-self-edit-browser-evidence.md` (synthetic, including the phone and the catalogue choice forms against a catalogue the run adds);
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-people-self-edit-acceptance.test.ts` (tokens `SELFEDIT_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/people-self-edit-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - Before any mutant, each journey is run alone, unmutated, with the same name filter the mutants use. It must pass as exactly one test, so a mutant is never scored against a journey that already fails on its own.
  - A control run then breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 15 are killed:
    - save over a value that changed since the form opened;
    - treat a replayed save as a different change;
    - take a spent token's different change as already saved;
    - let a second person take a phone number;
    - accept a birth date in the future;
    - skip the field rules on save;
    - keep the confirmation cookie after it is shown;
    - send the confirmation cookie cross-site;
    - redirect to the top of the profile;
    - accept a save from any Origin;
    - accept a cross-site save;
    - accept a token for another field;
    - accept another person's token;
    - save on any method;
    - trust a confirmation cookie without its signature.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-people-self-edit-acceptance.test.js` gives 2/2, and 2/2 again on a second run. With `--test-name-pattern="^SELFEDIT_ACCEPT_DENIED "` it gives 1/1. Each run is in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/people-self-edit-acceptance-mutations.mjs` gives 15/15 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.
