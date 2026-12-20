# A-25 staff statistics and firing hit map: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-25 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7556810270). It has the same shape as the A-24 evidence (#913), the A-31 evidence (#921) and the U-04 evidence (#933). This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-25, `/workspace/statistics`.
   - A StudentHub staff member opens Statistics, then "Placements ended per company" (the firing hit map), then one company's detail.
   - They turn the spike email on, and then off again.
2. **Revision:** `2b57e3b2` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393), or the box product review if GPT declines.
4. **Real entry point:**
   - Routes: `GET /workspace/statistics`, `GET|POST /workspace/statistics/firings` and `GET /workspace/statistics/firings/<company>`.
   - They run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions`, over a migrated PostgreSQL fixture.
   - The statistics, hit map and spike services and their stores are never called directly. Who may read is decided by the real wiring over the grants in the database.
5. **Fixture:**
   - The clock is pinned to midday in Kuwait on 1990-06-15, so the twelve months shown are 1990-06 back to 1989-07.
   - The companies are a top-level company (named `Firing & Sons <Main>` to test escaping) with a live sub-company and a deleted sub-company, a deleted top-level company, and a quiet top-level company with nothing ended.
   - The busy company has twelve placements that count, so its sum is 12 and its average is 1.00:
     - June has 5, which is danger (60 is more than 24). They include one ending today, one at the live sub-company and one at the deleted sub-company.
     - April has 2, which is warning (24 is more than 12 but not more than 24), so the danger boundary is tested exactly.
     - March has 1, which is unmarked (12 is not more than 12), so the warning boundary is tested exactly.
     - July 1989, the oldest month shown, has 4, which is danger.
   - These do not count:
     - an end date later this month (1990-06-16);
     - an end date in the month before the twelve (1989-06-30);
     - a placement that is still running;
     - a placement at the deleted top-level company.
   - The map lists every company in the database, so only the fixture's own rows are compared, by their tagged ids.
   - The database's one root admin is reused only if it is at subtree scope. Otherwise the suite stops at setup with a message naming the scope and leaves the grant as it is. With no root admin, the suite grants one and revokes it afterwards. It revokes its own staff and finance grants too.
   - Every company, person and session is new for each run.
6. **Normal path** (`STAT_ACCEPT_NORMAL`):
   - **Statistics:** the page says "as of 1990-06-15 (Kuwait time)" and links to the hit map. The JSON day is 1990-06-15.
   - **Hit map (JSON):**
     - the day is 1990-06-15, and the months are exactly the twelve above, newest first;
     - the fixture's rows are exactly the busy and quiet companies, not the sub-companies and not the deleted one;
     - the busy company's whole row is matched: name, total 12, average 1, and each of the twelve cells with its level;
     - the quiet company is twelve zero cells with average 0;
     - the busy company is listed above the quiet one.
   - **Hit map (HTML):** the raw name never appears. The escaped row is matched on whole cells: danger 5, then 0, then warning 2, then 1. The detail link is escaped, and the form offers to turn the email on.
   - **Detail:**
     - the busy company's JSON equals its hit map row, with the same day and months;
     - the HTML title is escaped, and the April and March rows show their marks;
     - these are 404: a sub-company, the deleted company, an unknown id, and the busy company with a query string.
   - **Spike email:**
     - these get 403, and write nothing:
       - a foreign Origin;
       - no Origin, sent as same-origin;
       - the site's own Origin marked cross-site.

       Origin and `Sec-Fetch-Site` are set independently, so each check is tested on its own.
     - these get 400 `{"status":"invalid","field":"email"}`, and write nothing:
       - `email=maybe`;
       - `email` twice;
       - an extra field;
       - an empty body.
     - `email=on` from HTML gets a 303 to the map and writes the staff member's one row. The map then says `spikeEmail: true` and offers to turn it off.
     - Turning it on again keeps exactly one row.
     - `email=off` removes the row, and the database total returns to where it started. A second staff member, subscribed throughout, stays subscribed until they turn their own email off (CodeRabbit review on #960).
   - A PUT gets 405 `Allow: GET, POST`.
7. **Denied paths** (`STAT_ACCEPT_DENIED`):
   - These callers get 404 with the same bytes as a signed-out request using the same method:
     - an unknown session;
     - a person with no grant;
     - a company admin (an admin grant at a company of the suite's own, with no parent, so root's children are unchanged);
     - operator finance (not staff).
   - This covers statistics, the hit map, a company's detail and the staff report, in HTML and JSON, for both GET and POST.
   - A cross-site POST from finance is the same 404, because authorization comes before the origin check.
   - None of them has a subscription, and the database's subscription total is unchanged.
   - The root admin, who is staff, reads the map and sees the fixture's company.
8. **Existing paths, run unchanged:** `apps/gateway/test/statistics-http.test.ts`, `apps/gateway/test/statistics-firing-company.test.ts`, `packages/db/test/postgres-reports-statistics.test.ts` and `packages/db/test/postgres-reports-firing-spike.test.ts`.
9. **Still needed:**
   - legacy parity of the counts against legacy's `firing_hitmap` and dashboard on real rows;
   - the imported data shape;
   - the 8:00 spike email run itself (covered by `postgres-reports-firing-spike.test.ts`, not by this journey);
   - the operator's sign-off for the release row.

The real-browser check of this page is in `comms-reports-browser-evidence.md`.

## Output and run

- **Test:** `packages/db/test/postgres-reports-statistics-acceptance.test.ts` (tokens `STAT_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/reports-statistics-acceptance-mutations.mjs`. All 13 are killed, each by assertion in the named test:
  - mark a month at exactly twice the average as danger;
  - mark a month at exactly the average as warning;
  - show thirteen months;
  - count placements that end later this month;
  - keep deleted top-level companies;
  - give a sub-company its own row;
  - open a company's detail with a query string;
  - switch the spike email with no Origin;
  - switch the spike email from a cross-site request;
  - accept a switch with extra fields;
  - never turn the spike email off;
  - turn the spike email off for everyone;
  - let anyone signed in read statistics.
- **Equivalent mutant, recorded with the reason:** dropping the hit map's lower date bound is not a mutant here, because the month list filter leaves out the same rows.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-reports-statistics-acceptance.test.js` gives 2/2, and 2/2 again on a second run against the same database.
  - `DATABASE_URL=… node packages/db/test/reports-statistics-acceptance-mutations.mjs` gives 13/13 killed.
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used. Universe is untouched.
