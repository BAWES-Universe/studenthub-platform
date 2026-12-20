# A-04 staff ID cards: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-04 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7593905645), in the same shape as the C-16, A-25 and A-26 evidence. Linear: SHU-937. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-04, served at `/workspace/id-cards`. A StudentHub staff member sees who is assigned to a store and needs a card, issues a batch all or nothing, prints it, and renews or re-issues cards once they expire. The person then sees their own card.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes: `GET`/`POST /workspace/id-cards`, `GET /workspace/id-cards/print`, `GET /profile/id-card` and `GET /profile/id-card.pdf`.
   - These run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The ID cards service, its store and the PDF writer are never called directly. Who is staff is decided only by the real wiring over the grants in the database.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - The clock is pinned to 15 June 1990 in Kuwait, then moved.
   - People, at one company whose trading name is `Sultan & <Co> "One"` and store `Avenues 'A'`:
     - Alia, working since January;
     - Badr, starting in July;
     - Omar, whose last day is today;
     - Faris, working since February;
     - Dana, who stopped yesterday;
     - Zed, never placed.
   - Other personas: a staff member, a staff member whose grant is revoked during the run, an admin of the fixture company, and an unknown session.
   - The staff lists cover every person in the database. Every list call therefore searches by the run's own word, which only the fixture's names carry, so the totals are exact.
   - Every company, person and session is new for each run. The fixture company has no parent. The suite grants no root admin, and its staff grants go with its database. Card events are read only for the fixture's people.
6. **Normal path** (`ID_ACCEPT_NORMAL`):
   - **Needs a card:** exactly Alia, Badr, Faris and Omar, sorted by name, as JSON (`total`, `today`, rows with name, no employee ID, no card and the placement).
     - An upcoming assignment counts, and so does one whose last day is today. An ended one and none do not.
     - The page's tabs keep the search.
     - Each row is exact and escaped.
     - A page past the end still reports the total.
   - **All or nothing:** issuing Alia, Dana and Zed is refused with 409 and both `not_assigned` refusals. No event is written, and four people still need a card.
   - **Batch issue from the form:**
     - The page says "3 cards issued, valid until 1990-09-15." and links the print PDF for the three.
     - Three `issued` events are written with the staff member as actor.
     - Card numbers follow the order issued.
     - "All cards" lists the three, and only Faris still needs one.
   - **Renewing a card that was never issued** is refused (409 `no_card`) and writes nothing.
   - **Print:** the PDF (`id-cards.pdf`, `no-store`, `nosniff`, `no-referrer`) prints each card number. A batch that includes someone without a card is refused (409 `no_card`).
   - **Own card:**
     - Alia's card as JSON is exact: name, number, expiry, placement and valid. Badr's shows the store he starts at.
     - Zed has none.
     - The PDF (`studenthub-id-card.pdf`) prints the number and "Valid until 15 September 1990".
   - **The next day:** Omar's assignment has ended, so his card shows no store.
   - **15 September:** the cards are valid on their last day, and nothing is listed as expired.
   - **16 September:**
     - Alia's card is not valid, and her page shows the "expired on 1990-09-15" alert.
     - The expired view is Alia and Badr. Omar is not listed because he is no longer assigned.
     - The page offers renew and re-issue.
   - **Renew and re-issue:**
     - Renewing Alia and re-issuing Badr each give 1990-12-16 and keep the card numbers. They are recorded as `renewed` and `reissued`.
     - Nothing is left expired.
     - "All cards" is ordered by expiry first.
7. **Denied paths** (`ID_ACCEPT_DENIED`):
   - **Same answer as signed out:** these callers get bytes identical to a signed-out request with the same method and representation, and nothing is written:
     - a person;
     - a never-placed person;
     - the company admin;
     - the revoked staff member;
     - an unknown session.
     - This covers the page and the print path, GET, POST and PUT, in JSON and HTML.
   - **Staff writes must come from this site's form.** Each of these refusals writes nothing:
     - another Origin, sent as same-origin;
     - no Origin;
     - this Origin marked cross-site;
     - a JSON body;
     - an extra key;
     - two actions;
     - an unknown action;
     - no person;
     - the same person twice;
     - 101 people.
   - **Staff, other refusals:**
     - PUT gets 405 `Allow: GET, POST`, and a POST to print gets 405 `Allow: GET`.
     - An unknown view, page 0, a page that is not a number and a 101-character name each get 400.
     - An empty, duplicated or extra-key print query gets 400.
   - **Own card:**
     - Signed out and an unknown session get the same 401 on the page and the PDF.
     - POST gets 405 `Allow: GET` with an empty body.
     - Someone with no card gets 404 for the PDF.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/id-cards-http.test.ts`
   - `packages/reports/test/id-cards.test.ts`
   - `packages/db/test/postgres-reports-id-cards.test.ts`
9. **Still needed:**
   - legacy parity of the lists against legacy's `CandidateIdCardController` on real rows;
   - the imported cards and their legacy numbers;
   - the photo and QR code on a printed card with the production keys and storage (this run has neither, so the cards print without them);
   - a person reading a printed card;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-people-id-cards-acceptance.test.ts` (tokens `ID_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/people-id-cards-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 14 are killed:
    - write the rest of a refused batch;
    - stop counting someone on their last day;
    - make cards valid for four months;
    - expire a card on its last day;
    - record a re-issue as an issue;
    - renew a card that was never issued;
    - list names in reverse;
    - drop the escape on the company and store;
    - treat everyone signed in as staff;
    - accept a write from any Origin;
    - accept a cross-site write;
    - accept a person twice in a batch;
    - answer a PUT like a GET;
    - answer a signed-out own card with not found.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-people-id-cards-acceptance.test.js` gives 2/2, and 2/2 again on a second run, each run in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/people-id-cards-acceptance-mutations.mjs` gives 14/14 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.

The real-browser check of these pages is in `comms-id-cards-browser-evidence.md`.
