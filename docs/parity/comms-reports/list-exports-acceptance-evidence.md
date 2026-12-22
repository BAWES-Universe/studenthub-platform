# A-26 staff country and university list exports: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-26 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7569708899), in the same shape as the A-24, A-31, U-04 and A-25 evidence. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-26, served at `/workspace/lists`. A StudentHub staff member opens Lists and exports the countries or the universities. They get a link that works for 15 minutes and download a CSV of every active entry with how many people chose it.
2. **Revision:** `97ff21c7` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393), or the box product review if GPT declines.
4. **Real entry point:**
   - Routes: `GET /workspace/lists`, `POST /exports/catalogue-country`, `POST /exports/catalogue-university` and `GET /exports/<id>`.
   - These run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The export service, the catalogue list store and the CSV writer are never called directly. Who may export is decided only by the real wiring over the grants in the database.
5. **Fixture:**
   - Countries:
     - Kuwait, chosen by 3 people;
     - `=SUM(A1), "quoted"`, a formula-looking name with a comma and quotes, with no code, chosen by 1 person;
     - a deleted country, chosen by 2 people;
     - a country nobody chose.
   - Universities: one chosen by 4 people, and a deleted one chosen by 2.
   - A person who gave no answer is counted nowhere.
   - Every name carries the run's tag. The export lists every active entry in the database, so only the fixture's lines are compared, by id. The row count is checked against the database's active entries of that type.
   - The database's one root admin is reused only if it is at subtree scope. Otherwise the suite stops at setup with a message naming that scope, and leaves the grant as it is. With no root admin, the suite grants one and revokes it afterwards. It also revokes its own staff and finance grants afterwards.
   - Every entry, person and session is new for each run.
6. **Normal path** (`LIST_ACCEPT_NORMAL`):
   - **Lists page:** it offers both exports as same-site form posts.
   - **Countries from the HTML form:**
     - The page says "<n> countries exported.", where n is every active country, and links the download.
     - The download is `text/csv; charset=utf-8`, attachment `countries.csv`, `nosniff` and `no-store`. It is read with its byte order mark kept: a BOM, the header `ID,Name,Code,Total Candidate`, then CRLF lines, one per active country.
     - The fixture's lines are exact:
       - `Kuwait …,KW,3`;
       - `"'=SUM(A1), ""quoted"" …",,1`, so the formula is defused and the commas and quotes are escaped;
       - `Nobody …,NB,0`.
     - The deleted country is absent.
   - **Universities as JSON:** the response is exactly `{id, downloadUrl, rowCount}`, with the download URL at `/exports/<id>`. The file is `universities.csv`, with `Kuwait University …,KU,4`. The deleted one is absent.
   - **Audit:** each export writes one row. The kind, the empty filters, the row count, the outcome `created`, the stored file and an expiry of exactly 15 minutes after creation are all checked.
   - **Only the requester downloads.** These callers get 404 on the staff member's link: another staff member, the root admin, finance, a person, a company admin, an unknown session and signed out.
   - **Authorized again at download:** a staff member downloads their own export, their staff grant is revoked, and the same link then gives 404.
   - **Refused before the service:** a query string, a foreign Origin, no Origin (sent as same-origin), the site's own Origin marked cross-site, and a JSON content type. Each gets `{"error":"not_found"}`, and the export table total is unchanged.
   - **A browser's missed download:** the other staff member opening the link with `Accept: text/html` gets 404 and the shared not-found page, byte for byte the page an unknown address gets. A JSON request still gets `{"error":"not_found"}`.
   - **Expiry:** with the clock mocked, a download 1 ms before 15 minutes works, and at exactly 15 minutes it is 404.
7. **Denied paths** (`LIST_ACCEPT_DENIED`):
   - These callers get 404 with the same bytes as a signed-out request using the same method and representation:
     - an unknown session;
     - a person with no grant;
     - a company admin;
     - operator finance, who is not staff.
   - The paths are GET and POST on Lists, POST on both exports and GET on an unknown export id, each in HTML and JSON.
   - Each signed-in export request is audited as `refused_authorization`, with row count 0, no file and empty filters. That is four rows each for the person, the company admin and finance.
   - Unknown and signed-out calls write nothing, so the table grows by exactly 12.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/list-exports-http.test.ts`
   - `apps/gateway/test/exports-http.test.ts`
   - `packages/exports/test/catalogue-list-export.test.ts`
   - `packages/exports/test/exports.test.ts`
   - `packages/db/test/postgres-exports.test.ts`
9. **Still needed:**
   - legacy parity of the counts against legacy's `download-list-excel` on real rows;
   - the imported catalogue and profile data;
   - legacy wrote Excel and this writes CSV with a BOM, so a person should open the file in Excel;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-reports-list-exports-acceptance.test.ts` (tokens `LIST_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/reports-list-exports-acceptance-mutations.mjs`. All 15 are killed, each by assertion in the named test:
  - leave formulas as they are;
  - leave quotes unescaped;
  - list deleted entries;
  - count everyone with any answer;
  - keep the link at exactly 15 minutes;
  - let any staff member download another's export;
  - skip authorization at download;
  - accept a cross-site export request;
  - accept an export request from any Origin;
  - accept an export request that is not a form;
  - accept a query string on a list export;
  - give links a longer life;
  - answer a browser's missed download with JSON;
  - show the Lists page to anyone signed in;
  - stop auditing refused export requests.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-reports-list-exports-acceptance.test.js` gives 2/2, and 2/2 again on a second run against the same database.
  - `DATABASE_URL=… node packages/db/test/reports-list-exports-acceptance-mutations.mjs` gives 15/15 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.
- **Browser check:** the pages in real Chromium, the downloads included, are in `comms-list-exports-browser-evidence.md`.
