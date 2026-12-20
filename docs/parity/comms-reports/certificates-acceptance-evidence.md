# C-16 experience certificates: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-16 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7593674553), in the same shape as the A-25 and A-26 evidence. Linear: SHU-936. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** C-16, served at `/profile/certificates`. A person lists a certificate of appreciation for each store assignment that has started, opens one at `/profile/certificates/<assignment>`, and downloads its PDF.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes: `GET /profile/certificates`, `GET /profile/certificates/<assignment>` and `GET /profile/certificates/<assignment>.pdf`. The staff paths `/workspace/certificates?person=`, `/workspace/certificates/<assignment>?person=` and `/workspace/certificates/<assignment>.pdf` are covered on the denied side.
   - These run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The certificates service, the ID cards store and the PDF writer are never called directly. Who is staff is decided only by the real wiring over the grants in the database.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Setup's own writes stay in that database: it creates the root organization there, and saving a session clears expired sessions there. Nothing in the shared database is read or written.
   - The clock is pinned to 15 June 1990 in Kuwait.
   - The worker's assignments:
     - one that ended on 30 June 1989, at a company with no trading name;
     - one ending today;
     - one starting tomorrow.
   - A second person's assignment starts today and ends on 31 December 1990.
   - One company has the trading name `Sultan & <Co> "One"` (and a different legal name) and the store `Avenues 'A'`. The other company has no trading name, so its name is printed.
   - Other personas:
     - a person with no assignments;
     - a staff member;
     - a staff member whose grant is revoked during the run;
     - an admin of the fixture company;
     - an unknown session.
   - Every company, person, assignment and session is new for each run. The fixture companies have no parent. The suite grants no root admin, and its staff grants go with its database.
6. **Normal path** (`CERT_ACCEPT_NORMAL`):
   - **List as JSON:** exactly `{status: "ok", rows}`. It holds only started assignments, latest first, each with company, store, start and end dates, `until` and `ongoing`.
     - The assignment ending today is not ongoing and is dated to its end.
     - The second person's assignment, which starts today, is listed and is ongoing, so it is dated to today.
     - The one starting tomorrow is absent.
   - **List page:** the table body is exact: company and store escaped, long dates, "Still working" while running, and one PDF link per row.
   - **Each detail:** the JSON row equals the list's row. The page's certificate block is exact and escaped, with the PDF link and the way back to the list.
   - **Each PDF:**
     - Headers: `application/pdf`, attachment `studenthub-experience-certificate.pdf`, `content-length` equal to the bytes, `no-store`, `nosniff` and `no-referrer`.
     - Body: it starts with `%PDF-`.
     - It draws the title, the person's name, the trading name (or the company name), the store, "From <start> to <until>" and the signature lines.
   - **No assignments:** the person gets an empty list, and the page says a certificate comes once they start working at a store.
   - **One day later:**
     - the assignment that starts on 16 June appears, ongoing and dated 16 June;
     - the second person's running assignment moves to 16 June;
     - the ended ones keep their end dates.
     - Every list, detail and PDF is checked again.
7. **Denied paths** (`CERT_ACCEPT_DENIED`):
   - **Same not found on the detail path:** each of these gets the same 404, byte for byte, in JSON (`{"status":"not_found"}`) and in HTML:
     - someone else's assignment;
     - the person's own assignment that has not started;
     - an id that does not exist;
     - a malformed id;
     - an upper-case id.

     The callers are the worker, the second person, the person with no assignments, the company admin, and staff on the person's own path.
   - **Same not found on the PDF path:** someone else's assignment, the person's own assignment that has not started, and an id that does not exist get that same 404, byte for byte. The callers are the worker, the second person, the person with no assignments and the company admin.
   - **Not a certificate path:** a PDF path with a malformed or upper-case id does not match the certificate route. It gets the gateway's own not-found answer, byte for byte the same as a path that does not exist.
   - **Staff on the person's own PDF path:** staff are not refused there. The PDF service lets StudentHub staff download any started certificate, as on the staff PDF path, so the test checks for a 200 PDF.
   - **Sign in:** signed out and an unknown session get the same 401 on the list, the detail and the PDF: `{"status":"unauthenticated"}`, or the sign-in page.
   - **Other methods:** POST, PUT, DELETE and PATCH on the three own paths get 405 `Allow: GET` with an empty body, signed in or not.
   - **Staff paths:**
     - A staff member reads the worker's list, one certificate and its PDF.
     - Everyone else gets bytes identical to a signed-out request with the same method and representation: the worker (including for their own assignment's staff PDF), the second person, the person with no assignments, the company admin, the revoked staff member and an unknown session. This holds for GET and POST, in JSON and HTML.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/certificates-http.test.ts`
   - `apps/gateway/test/certificate-detail.test.ts`
   - `apps/gateway/test/certificates-staff-detail.test.ts`
   - `packages/reports/test/certificates.test.ts`
   - `packages/db/test/postgres-reports-id-cards.test.ts`
9. **Still needed:**
   - legacy parity of the certificate against legacy's `appreciation-certificate` on real rows;
   - the imported work history;
   - a person reading the printed PDF, including the Arabic lines;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-people-certificates-acceptance.test.ts` (tokens `CERT_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/people-certificates-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 16 are killed:
    - keep an assignment running on its last day;
    - date a running assignment to its end date;
    - leave out an assignment that starts today;
    - list the oldest first;
    - print the legal name over the trading name;
    - drop the escape on the detail page's company;
    - drop the escape on the list's store;
    - send the PDF without its referrer policy;
    - print the start date as the end date;
    - show the person's first certificate for any id;
    - give a person someone else's certificate;
    - print a certificate before its assignment starts;
    - let anyone signed in onto the staff paths;
    - answer a signed-out caller with not found;
    - accept an upper-case id on the person's PDF path;
    - answer a POST on the person's paths like a GET.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-people-certificates-acceptance.test.js` gives 2/2, and 2/2 again on a second run, each run in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/people-certificates-acceptance-mutations.mjs` gives 16/16 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.

The real-browser check of these pages is in `comms-id-cards-browser-evidence.md`.
