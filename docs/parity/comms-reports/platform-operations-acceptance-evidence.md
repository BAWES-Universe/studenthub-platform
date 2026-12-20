# A-28 platform operations: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-28 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7595149000), in the same shape as the A-27, U-07 and comms evidence. Linear: SHU-942. This row is not A-24 (`/reports/operations`, which has its own evidence). The orchestrator gave it to the comms lane. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-28, served at `/platform/operations`. A StudentHub admin checks whether the platform's background work is healthy: each scheduled job's last run, outcome and schedule, and email delivery. Then they open one job.
2. **Revision:** `422fa122` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes: `GET|HEAD /platform/operations` and `GET|HEAD /platform/operations/jobs/<name>`, as pages and JSON.
   - These run through `createGatewayServer` over `createRuntimeLoginFromEnv`, with cookie sessions and grants in PostgreSQL.
   - The production job-runs and email-outbox stores and the job registry's lateness rule are used. The operations service is never called directly.
5. **Fixture:**
   - **Database:** the page counts every job run, message and attempt in the database, so the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - The suite then checks it holds no job run, message or attempt.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Every row the page counts is one this suite wrote. Nothing in the shared database is read or written.
   - **Clock:** pinned to 2031-03-12 09:00 UTC (12:00 Kuwait).
   - **People:** a root admin, root staff, an admin of a company, a person with no grant, an unknown session and a signed-out visitor.
   - **What is compared for writes:** each job run's id and outcome; each message's id, state, attempt count and next attempt time; and the number of attempts, leases and audit rows. This is compared around one read in the healthy state, around a page read and a job JSON read in the trouble state, and across all the denied requests. It is not compared after every request, and no other table or field is compared.
6. **Normal path** (`OPERATIONS_ACCEPT_NORMAL`):
   - **Never run:**
     - "3 things need attention.", "Checked 12 Mar 2031, 12:00 Kuwait time.".
     - Each job reads "Never run", "None", **Late**, with its link.
     - Waiting 0, overdue 0, attempts 0/0/0/0.
     - Links to job details, email messages and integrations.
   - **Healthy:**
     - Each job succeeded 30 seconds ago.
     - "Everything is running.", each job reads 11:59 Kuwait time, Succeeded, On time.
     - A failed attempt exactly 24 hours ago is not counted.
   - **Trouble:**
     - The heartbeat's latest run failed: **Failed**, still On time because an earlier success counts.
     - The late job check last succeeded exactly one and a half intervals ago, so it is On time and "3 things need attention.". A success a millisecond earlier makes it **Late**.
     - Email delivery's latest run was skipped for an overlap: "Skipped: the previous run was still going", On time.
     - Email waiting reads "3, the oldest queued 12 Mar 2031, 10:00 Kuwait time". The three are:
       - a pending message due 16 minutes ago, which is overdue;
       - a sending message due exactly 15 minutes ago, which is not overdue yet;
       - a pending message due in the future.
     - Overdue is **1**.
     - Attempts in the last 24 hours are sent 1, failed **2**, not sent 1, suppressed 1. A suppressed attempt after now is not counted.
     - "4 things need attention.".
   - **Kept back:** no message heading or text, no address and no recipient appears. There is no form, input, post or flush.
   - **JSON:** exactly the same view: `checkedAt`, `needsAttention: 4`, each job's lateness and last run, and the email counts.
   - **Job pages:**
     - The heartbeat page shows its last run start, "250 ms", Failed, On time, the lateness rule and a link back.
     - The late job check page shows Late and "45 ms".
     - Email delivery shows the skipped outcome.
     - A job's JSON is exactly `{status, checkedAt, job}`.
   - **HEAD** answers like GET with no body.
   - **Compared state unchanged:** the job and outbox fields and counts above are the same after reading the page and a job's JSON.
7. **Denied paths** (`OPERATIONS_ACCEPT_DENIED`):
   - **Not an operator admin:** these all get the gateway's not-found answer for the page and a job:
     - root staff;
     - a company admin;
     - a person with no grant;
     - an unknown session;
     - a signed-out visitor.

     It is byte for byte the shared not-found page for a browser and `{"ok":false,"error":"not_found"}` for an API caller. HEAD gets 404 too.
   - **No action, even for the admin:** POST, PUT, PATCH and DELETE (with a `flush` body) get the not-found answer. There is no flush, rerun or retry.
   - **Paths the page does not serve:** these all get the not-found answer, while the admin still reads the page afterwards:
     - `jobs/payroll`, `jobs/Heartbeat`;
     - `jobs/heartbeat?raw=1`;
     - `jobs/heartbeat/runs`;
     - `jobs/` and `jobs`;
     - an undecodable name;
     - `/platform/operationsx` and `/platform/operations/heartbeat`.
   - **Compared state unchanged:** the same job and outbox fields and counts are the same after all the refusals above.
   - **Grant taken back:** the very next request for the page or a job is the not-found answer.
8. **Existing paths, run unchanged:**
   - `apps/gateway/test/platform-operations.test.ts` and `apps/gateway/test/platform-operations-job.test.ts` (12/12);
   - `packages/db/test/postgres-email-delivery-summary.test.ts` (1/1).
9. **Still needed:**
   - real job runs from the worker and real email delivery against a provider;
   - the legacy cron and mail logs' history, which is not imported here;
   - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-platform-operations-acceptance.test.ts` (tokens `OPERATIONS_ACCEPT_*`). Its `postgres-` name puts it in the existing `npm run test:db` group, so no runner change is needed.
- **Mutations:** `packages/db/test/platform-operations-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - A control run first breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 25 are killed:
    - count a failed latest run only when the job is late;
    - leave overdue email out of the count;
    - leave failed attempts out of the count;
    - call a job late only after twice its interval;
    - call a job late on the boundary;
    - show a job's oldest run as its latest;
    - count a message due exactly 15 minutes ago as overdue;
    - count sent messages as waiting;
    - show the newest waiting message as the oldest;
    - count attempts from exactly 24 hours ago;
    - count attempts after now;
    - show times in UTC;
    - drop the emphasis on a failed run;
    - show a job's duration in seconds;
    - drop lateness from a job's page;
    - let operator staff read operations;
    - let any organization's admin read operations;
    - let any signed-in person read operations;
    - let a visitor with no session read operations;
    - answer other methods like GET;
    - serve a job with a query string;
    - match job names in any case;
    - show the operations page for an unknown job;
    - answer a refused caller with 403 instead of not found;
    - keep a person's grants after they are taken back.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-platform-operations-acceptance.test.js` gives 2/2 on each of two runs. Each run uses a new database of its own and leaves no database behind.
  - `DATABASE_URL=… node packages/db/test/platform-operations-acceptance-mutations.mjs` gives 25/25 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.

The real-browser check of this page is in `comms-platform-browser-evidence.md`.
