# U-04 notification feed with staff messages: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, tested against fixtures. It is **not release verification**. Row U-04 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7520618362) in the same shape as the A-24 evidence (#913) and the A-31 evidence (#921). This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** U-04, `/notifications`, fed by the staff send at `/workspace/people/<person>/message`. StudentHub staff send a person a profile photo request, a civil ID request or a free-text message. The person sees each one in their feed with its link and the unread count, and marks them read. Nobody else sees or changes those rows.
2. **Revision:** `6de7d4d5` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `GET`/`POST /workspace/people/<person>/message`, `GET /notifications`, `POST /notifications/<id>/read` and `POST /notifications/read-all`. All of them go through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with cookie sessions in `login_sessions` over a migrated PostgreSQL fixture. Sessions are put in `login_sessions` by `PostgresLoginStore.sessions.put`, because the fixture has no identity provider. No service or store is called directly.
5. **Fixture:** a recipient, a second person, operator staff, operator finance (not staff) and a company admin, each with a fresh tagged id. The database's single root admin is reused only if it is at subtree scope. If it holds another scope, the suite stops with a message naming that scope and leaves the grant as it is. If there is no root admin, the suite grants one for the run. The suite's own operator grants are revoked afterwards. Every write check reads the rows keyed to the fixture's two people. The whole-database row counts for `staff_messages` and `notifications` must also move by exactly the expected amount.
6. **Normal path** (`MSG_ACCEPT_NORMAL`):
   - Opening the form twice gives two distinct lower-case UUID send keys.
   - Staff send the two requests and the admin sends a message containing `&` and `<…>`. Each returns 201 `sent`.
   - These attempts return the status shown and write nothing:
     - the same key and kind again: 200 `already_sent`;
     - the same key for another kind or another person: 409;
     - an empty message, a 1,001-character message, or a body on a request: 400.
   - A message of exactly 1,000 characters to the second person returns 201.
   - The recipient's feed has exactly the three lines, newest first, unread, each with its link (`/notifications`, `/profile/civil-id`, `/profile/documents`), and `unreadCount` is 3. `types=staff.message` returns the same ids, another type returns none, and an unknown type returns 400. The HTML bell shows 3, the message is escaped, and each row has its own mark-read form.
   - The second person sees only their own message, with a count of 1.
   - These read attempts return 404 and change nothing:
     - the second person marking the recipient's row;
     - a foreign Origin;
     - no Origin header, sent with `Sec-Fetch-Site: same-origin`, so only the missing Origin can refuse it;
     - the site's own Origin with `Sec-Fetch-Site: cross-site`, so only the fetch-site check can refuse it;
     - a malformed id.

     Signed out, the read returns 401, the same as the feed.
   - The recipient marks one row read (303 to `/notifications`) and the count drops to 2. Read-all returns 404 for the same three origin cases (a foreign Origin, no Origin with same-origin, and the own Origin with cross-site). A same-origin read-all then brings the count to 0. The second person's row stays unread.
   - Across the database, the journey added exactly 4 messages and 4 feed rows, and only 1 of them is still unread.
7. **Denied paths** (`MSG_ACCEPT_DENIED`):
   - These callers get 404 with the same bytes as a signed-out caller using the same method, in HTML and JSON. The suite sends a signed-out GET and a signed-out POST as references and compares each denied GET and POST with its own method (review 7537835828):
     - a company admin;
     - the person themself;
     - operator finance;
     - an unknown session.
   - Staff posting with a foreign Origin, with no Origin (sent as same-origin) or with the own Origin marked cross-site get 403. The request helper sets Origin and `Sec-Fetch-Site` independently, so each check is tested on its own (review 7536164419).
   - A person who does not exist returns 404.
   - Signed out, the feed returns 401.
   - Nothing is written, both for the fixture's people and across the database.
8. **Existing paths, run unchanged:** the staff messages and notifications gateway and DB suites.
9. **Still needed:**
   - legacy parity on real rows (legacy `CandidateStaffNotificationService`, types 12 to 14);
   - the imported data shape;
   - a real browser check, now in `comms-feed-browser-evidence.md` (synthetic);
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-comms-staff-messages-acceptance.test.ts` (tokens `MSG_ACCEPT_*`). It is in the existing `npm run test:db` group.
- **Mutations:** `packages/db/test/comms-staff-messages-acceptance-mutations.mjs`. All 15 are killed, each by assertion in the named test:
  - accept a send key reused for another kind;
  - count every person's unread staff messages;
  - let anyone mark a feed row read;
  - count read staff messages as unread;
  - give the form the same send key every time;
  - refuse a message of exactly the limit;
  - mark all read with no Origin (only the Origin check removed);
  - mark all read from a cross-site request (only the fetch-site check removed);
  - mark one read with no Origin;
  - mark one read from a cross-site request;
  - answer a signed-out POST with 401;
  - give a signed-out POST different not-found text;
  - let anyone signed in send;
  - let staff send with no Origin;
  - let staff send from a cross-site request.
- **Faults this journey cannot see, and why:**
  - **Skipping the send-key lookup.** The unique send key and the store's conflict path still answer `already_sent`.
  - **Listing every person's feed rows.** The staff message renderer reads each message only for its own recipient.

  Both are pinned below the gateway.
- **Commands** (disposable local PostgreSQL 16):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-comms-staff-messages-acceptance.test.js` gives 2/2, and the same again on a second run.
  - `DATABASE_URL=… node packages/db/test/comms-staff-messages-acceptance-mutations.mjs` gives 15/15 killed.
- **No changes outside tests and docs:** no product source, route, wiring, package or matrix row changed. No production data, credentials or hosts are used.
