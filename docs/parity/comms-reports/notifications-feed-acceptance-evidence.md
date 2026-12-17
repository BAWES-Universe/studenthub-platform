# U-04 Notification feed across event kinds: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row U-04 stays "built" in the release matrix until the separate release check signs it off.

It adds to the staff messages evidence (`staff-messages-acceptance-evidence.md`, tokens `MSG_ACCEPT_*`). That suite proves the feed only for `staff.message` rows. This one covers the rest:
- the feed's other kinds;
- which company status changes a person may see;
- the types filter across kinds;
- paging;
- how read times behave.

It also catches a fault that note lists as invisible to its journey: a feed that lists every person's rows. Mutant verdicts follow GPT's strict rule, with each mutant pinned to the assertion it should break. This note does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** U-04, `/notifications`. A signed-in person can:
   - read their own event feed, newest first, 25 to a page, each line with its link;
   - narrow it to registered kinds;
   - mark one event or all events read.

   The bell shows how many visible events are unread.
2. **Revision:** main at `14a3e58d`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points:** these run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, with `SAFE_WRITE_SIGNING_KEY` set:
   - `GET /notifications[?types=…&page=…]`, as HTML and as JSON;
   - `POST /notifications/<id>/read`;
   - `POST /notifications/read-all`.

   Cookie sessions are stored in `login_sessions`, put there by `PostgresLoginStore.sessions.put`. No service or store is called directly.
5. **Fixture:**
   - **Database scope:** the suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `notifications_acceptance_`. The helper registers the drop as soon as the database exists and proves it new and empty before migrating. The suite asserts that it starts with no person, notification or session. Every fixture write, the login store and the gateway use only that database. Each journey makes its own people, companies and rows, so each passes alone.
   - **Feed rows** are written straight into `notifications` with fixed `created_at` (and, for one row, `read_at`) values, the way a lane's writer would leave them:
     - `work.session_approved` and `work.session_rejected` with a work date;
     - `organization.status_changed`;
     - `staff.message`, backed by a `staff_messages` row (profile photo request).
   - **Companies,** all under the operator (StudentHub):
     - one where the reader is the owner;
     - one where the reader holds no grant;
     - one where the reader is the owner but which has a row in `organization_deletions`.
6. **Normal path:**
   - **List** (`FEED_ACCEPT_LIST`):
     - The reader has six rows. The page shows exactly four lines, newest first:
       - the read rejection, with no mark-read form;
       - the profile photo request (`/profile/documents`);
       - the own company's "status changed to Under review", linked to its owner workspace;
       - the approval (`/work/history/2026-12-01`).
     - The status changes for the ungranted company and the deleted company are not shown. Another person's row is not shown either.
     - Each unread line carries its own mark-read form, and the page has the mark-all form.
     - The bell reads "Notifications (3 unread)".
     - JSON gives the same ids with their read flags and ISO times, `unreadCount` 3 and `page` 1.
     - Every stored row of both people is unchanged (whole rows, `row::text`).
   - **Types** (`FEED_ACCEPT_TYPES`):
     - Both hours kinds, given comma-separated, repeated, or with a duplicate, return exactly the two hours rows.
     - `organization.status_changed` returns only the company line.
     - These each get 400: `work.session_paused`, an unknown kind beside a known one, and an upper-cased kind. The JSON answer is `invalid_types`, and the HTML page says "We couldn’t complete that request."
     - Nothing is stored.
   - **Pages** (`FEED_ACCEPT_PAGES`):
     - 27 rows give page 1 with the 25 newest, page 2 with the last 2, and page 3 empty. `unreadCount` is 27.
     - `page=0`, `page=-1` and `page=two` fall back to page 1.
   - **Read** (`FEED_ACCEPT_READ`):
     - The mark-read form taken from the page answers 303 to `/notifications`. Only that row gets a `read_at`.
     - The line loses its form and the bell drops to 2.
     - Marking it again answers 303 and keeps the first read time.
     - Mark all read answers 303 and reads the reader's other rows. The second person's row stays unread, and the bell shows no count.
7. **Denied paths** (`FEED_ACCEPT_DENIED`):
   - Signed out, or with an unknown session:
     - the feed answers 401 "Let’s get you signed in.", with no feed text;
     - marking one read and marking all read each answer 401.
   - Each of these answers 404 with no redirect:
     - the reader marking another person's row;
     - an unknown id;
     - a malformed id.
   - A foreign Origin, and the own Origin marked `Sec-Fetch-Site: cross-site`, each get 404 for one read and for all read.
   - Every stored row of both people is unchanged.
8. **Existing paths, run unchanged:** `apps/gateway/test/notifications-http.test.ts`, `packages/notifications/test/notifications.test.ts`, `postgres-notifications.test.ts` and the staff messages acceptance suite.
9. **Still needed:**
   - the recruit, placement and transfer kinds in a synthetic PG feed journey (each has its own feed test under `packages/db/test/postgres-comms-*-feed.test.ts`);
   - legacy parity against legacy's candidate and staff activity on real rows;
   - the imported data shape;
   - an Arabic reader and a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-comms-notifications-feed-acceptance.test.ts`, with tokens `FEED_ACCEPT_*`. It runs in the existing `test:db` group by its name, and is listed in `tools/test-runner/baseline.json` (dbTests).
- **Mutations:** `packages/db/test/comms-notifications-feed-acceptance-mutations.mjs`, listed in dbMutationTests.
  - **Fresh database per run:** every child run (baseline, each alone check, the control, each mutant, and the restored run) is given a new base database from the same helper, with the prefix `feed_mutation_`. It is dropped in an outer `finally`.
  - **What counts as killed:** all of these must hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - the error carries the mutant's pinned text;
    - its stack passes through the pinned built suite line.
  - **Alone gate:** before any mutant, each journey runs alone, unmutated, filtered by name. It must exit 0 with `# pass 1`.
  - **Control:** the harness makes the suite's own `before` throw. It checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 5`.
  - **The mutants:**
    - the feed lists the oldest event first;
    - the feed reads every person's events;
    - a company status shows without a grant there;
    - a deleted company's status still shows;
    - a status is shown by its lower-case name;
    - a read event keeps its mark-read form;
    - the bell counts read hours decisions;
    - the types filter is ignored;
    - an unknown type is accepted;
    - pages overlap by one;
    - reading again moves the read time;
    - mark all read reaches every person;
    - a person marks another person's event read;
    - a signed-out feed reads as not found;
    - another origin marks an event read.

    Every SQL mutant keeps each bind parameter in use.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`;
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-comms-notifications-feed-acceptance.test.js`: 5/5, and each test passes alone;
  - `DATABASE_URL=… node packages/db/test/comms-notifications-feed-acceptance-mutations.mjs`: 15/15 killed, control not counted;
  - 0 leftover `notifications_acceptance_%` or `feed_mutation_%` databases.
- **Scope:** no product source, routes, wiring, packages, migrations or the matrix row changed. No production data, credentials or hosts are used.
