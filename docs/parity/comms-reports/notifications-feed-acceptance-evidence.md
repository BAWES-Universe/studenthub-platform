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
   - an Arabic reader (the real browser check is now in `comms-feed-browser-evidence.md`, synthetic, English only);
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

## From the writers: placements and received transfers (SHU-971)

The journeys above write feed rows straight into `notifications`. This second suite drives two lanes' real writers instead, and reads the result on the person's page through the gateway. It is still synthetic evidence, not release verification.

- **Suite:** `packages/db/test/postgres-comms-feed-writers-acceptance.test.ts`, tokens `FEEDW_ACCEPT_*`, in a database of its own (prefix `feed_writers_acceptance_`). The suite asserts that database starts with no person, notification, placement or transfer. Each journey drains both dispatchers before it starts and makes its own people, companies and stores, so each passes alone.
- **Writers:**
  - a staff placement through `PlacementService` over `PostgresWorkPlacementStore`, against an active hourly contract, then `PostgresPlacementFeedStore.dispatch`;
  - a transfer locked and then marked payment received the way the pay lane's adapter records it (the lifecycle history row and the status change, in one transaction), then `PostgresTransferInitiatedFeedStore.dispatch`.
- **Placement** (`FEEDW_ACCEPT_PLACEMENT`):
  - Nothing shows before the placement, or before the dispatcher runs.
  - The dispatcher writes one row, and nothing on a second run.
  - The placed person's page shows "You were placed at Avenues, Sultan Co, starting 2026-11-20." linked to `/work`, and the bell shows 1 unread.
  - The staff member and a bystander see nothing.
  - After the store is renamed, the line reads the new name, and reading the page writes nothing.
- **Transfer** (`FEEDW_ACCEPT_TRANSFER`):
  - Locking writes nothing.
  - Payment received writes one row for each of the three lines, and nothing on a second run.
  - The first person sees both of their lines, "KWD 12.500" and "KWD 1,250.000", each linked to `/pay`, and the bell shows 2 unread. The second person sees their one line.
  - The person on a transfer that is only locked, and the staff member, see nothing and no count.
- **Foreign rows** (`FEEDW_ACCEPT_FOREIGN`): feed rows left in a reader's feed that point at another person's placement and transfer line are neither shown nor counted. The owner sees both lines, with a count of 2.
- **Mutations:** `packages/db/test/comms-feed-writers-acceptance-mutations.mjs` kills 9 of 9, with the same rules as above: an alone gate, a setup-throw control, and the pinned assertion text and built line. The mutants:
  - the placement dispatcher skips the events it claims;
  - a placement links to the assignment page;
  - the transfer dispatcher fires on a lock;
  - an amount loses its thousands separator;
  - a transfer line links somewhere other than pay history;
  - a placement line reads anyone's placement;
  - a transfer line reads anyone's line;
  - the bell counts another person's placement;
  - the bell counts another person's transfer line.
- **Left out:** a placement dispatcher that never records what it sent. Its drain never ends, so the run times out, and a timeout is never a kill.
- **Timeout cleanup:** a child that the timeout kills skips the suite's `after` hook, so its database would be left behind. Before each child, the harness gives it a fresh run name, `FEED_WRITERS_RUN` (`r` plus 10 hex digits). The suite names its database after that run name: `feed_writers_acceptance_<run name>_<pid>_<random>`. Run by itself, the suite uses `writers`. After the child ends, the harness drops only databases under that run name. Another runner on the same server uses other run names, so its databases are never touched (GPT review 6391511439). This was checked by hand with two overlapping runs. Run A ran the full suite. Run B was cut off at 1.2 seconds and left one database. B's cleanup dropped only that one, while A's database stayed, and A went on to pass 3/3. The harness runs the suite file itself as the child (`node --test-reporter=tap <suite>`), not a `node --test` runner over it, and kills it with SIGKILL on timeout. A runner killed by the timeout can leave the file running in a grandchild, which can go on creating databases after the cleanup (found by the importer lane on #1069). A direct child killed with SIGKILL leaves no process behind. A child killed during its own `CREATE DATABASE` leaves that statement running on the server, and it can still commit after the sweep has read `pg_database` (CodeRabbit review 6410781398 on #1070). So the sweep first waits up to 10 seconds for this run's `CREATE DATABASE` backends to finish, then terminates any still running (which rolls the creation back), and only then drops. It waits for or stops only statements that create a database under its own run name. This was checked by holding a `SHARE` lock on `pg_database` so this run's create and another run's create both waited. When the lock was released after 2 seconds, the sweep waited, the create committed and the sweep dropped it. When the lock was held for 14 seconds, the sweep stopped this run's create after 10 seconds. Either way nothing of this run was left, and the other run's create committed untouched. If a run's creator is still running once termination has had 5 seconds, the cleanup throws instead of sweeping, so it never looks done while a database can still appear (GPT review 6413366228 on #1074). Each harness checks this with a control. A `SHARE` lock on `pg_database` holds a control run's `CREATE DATABASE` open, and termination is replaced by a no-op. The cleanup must reject. After the lock is released, the create commits and the normal cleanup drops it. With the loud failure removed, the control fails ("Missing expected rejection").
- **Commands,** with a disposable local PostgreSQL 17, on main `83895cf1`:
  - the suite passes 3/3, and each test passes alone;
  - the harness kills 9 of 9, and the control is not counted;
  - 0 leftover `feed_writers_%` databases afterwards.
- **Still needed:** the recruit and transfer-paid kinds from their writers (covered in the next section, SHU-974), and all of the first section's "Still needed" list.

## From the writers: paid transfers and recruit invitations (SHU-974)

This third suite drives the two remaining feed writers that a person's page shows, and reads the result through the gateway. It is still synthetic evidence, not release verification.

- **Suite:** `packages/db/test/postgres-comms-feed-paid-recruit-acceptance.test.ts`, tokens `FEEDPR_ACCEPT_*`, in a database of its own (prefix `feed_paid_recruit_`). The suite asserts that database starts with no person, notification, recruit event or bank confirmation. Each journey drains both dispatchers before it starts and makes its own people, companies and requests, so each passes alone. The operator allows one root admin grant, so the suite makes one recruitment lead in its setup.
- **Writers:**
  - a transfer locked and marked payment received through `TransferLifecycleService`, then a bank result file that finance submits, previews and applies through `PostgresBankResultStore` (which completes the transfer), then `PostgresTransferPaidFeedStore.dispatch`;
  - an invitation sent through the gateway's staff invitations form and accepted through the person's own invitations page (both over `PostgresRecruitInvitationsStore`, which writes `recruit_outbox`), then `PostgresRecruitDispatchStore.dispatch`.
- **Paid transfer** (`FEEDPR_ACCEPT_PAID`):
  - The file has one SUCCESS row and one FAIL row.
  - A preview writes nothing to dispatch. Nothing shows after the apply until the dispatcher runs.
  - The dispatcher writes one row, for the paid line only, and nothing on a second run.
  - After the company is renamed, the paid person's page shows "KWD 1,234.500 for Avenues, Sultan Group has been transferred to your bank account." linked to `/pay`, and the bell shows 1 unread.
  - The failed row's person, the finance user and a bystander see nothing and no count. Reading the page writes nothing.
- **Recruit** (`FEEDPR_ACCEPT_RECRUIT`):
  - The lead's invitation writes one row once the dispatcher runs, and nothing on a second run.
  - After the company is renamed, the invited person's page shows "You're invited to apply for Weekend cashier at Gulf Group." linked to `/recruit/invitations` (the page escapes the apostrophe), and the bell shows 1 unread. The lead, the company owner and a bystander see nothing.
  - When the person accepts, the dispatcher writes one row, and the lead's page shows "An invitation to Weekend cashier at Gulf Group was accepted." linked to that request's invitations, with 1 unread. The person's own page is unchanged, and the owner and the bystander still see nothing.
- **Foreign rows** (`FEEDPR_ACCEPT_FOREIGN`): feed rows left in a reader's feed that point at another person's bank confirmation and recruit event are neither shown nor counted. The owner sees both lines, with a count of 2.
- **Mutations:** `packages/db/test/comms-feed-paid-recruit-acceptance-mutations.mjs` kills 10 of 10, with the same rules as above: an alone gate, a setup-throw control, the pinned assertion text and built line, and a fresh run name per child (`FEED_PAID_RECRUIT_RUN`) so a timed-out child's database is dropped without touching anyone else's. As in the writers harness, the child is the suite file itself, killed with SIGKILL on timeout. This was checked with two overlapping runs. Run B was cut off at 0.9 seconds and left one database, and no B process was still running. B's cleanup dropped only that database while A's stayed, and A went on to pass 3/3 with nothing left behind. The mutants:
  - the paid dispatcher skips the confirmations it claims;
  - a paid line says something else;
  - a paid amount loses its thousands separator;
  - an invitation links somewhere other than the person's invitations;
  - the recruit dispatcher files every event as a sent invitation;
  - an acceptance links to the request list, not the request;
  - a paid line reads anyone's payment;
  - a recruit line reads anyone's event;
  - the bell counts another person's payment;
  - the bell counts another person's recruit event.
- **Left out:**
  - a recruit dispatcher that never marks a row dispatched. Its drain never ends, so the run times out, and a timeout is never a kill;
  - a paid dispatcher that writes an item without the bank's evidence. Through the real writers every confirmation has that evidence (a FAIL row records no confirmation at all), so the mutant changes nothing here. `COMMS_TRANSFER_PAID_FEED_EVIDENCE` in `postgres-comms-transfer-paid-feed.test.ts` covers that check.
- **Commands,** with a disposable local PostgreSQL 17, on main `340356aa`:
  - the suite passes 3/3, and each test passes alone;
  - the harness kills 10 of 10, and the control is not counted;
  - 0 leftover `feed_paid_recruit_%` databases afterwards.
- **Still needed:** all of the first section's "Still needed" list.
