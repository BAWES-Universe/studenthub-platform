# U-04 staff messages and the notifications feed: synthetic browser acceptance evidence

This is synthetic evidence that the staff send page and a person's notifications feed work in a real browser. Real Chromium drives the pages' own forms against the real gateway and PostgreSQL. It is **not release verification**. Row U-04 stays where the release matrix has it until the separate release check signs it off. The page-level acceptance for the same journey is in `staff-messages-acceptance-evidence.md`; this note covers only what a browser adds.

## Template

1. **Journey and row:** U-04.
   - StudentHub staff use `/workspace/people/<person>/message` to send a profile photo request, a civil ID request or a free-text message.
   - The person sees each one in `/notifications`, marks one read, or marks all read.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** a database of the run's own (`helpers/isolated-import-database`, prefix `comms_feed_browser_`). It is created on a loopback PostgreSQL server only, proven fresh, migrated, used by the gateway and the fixture, and dropped at the end. The drop is registered before the database is created. The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, on the endpoint the driver would really use: the URL host must be localhost, 127.0.0.1 or ::1, the URL may set no query parameter but `sslmode` (so no `?host=`, `?hostaddr=`, `?port=` or `?service=` override), PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and PGSERVICEFILE must be unset. `dist/tools/browser-acceptance/test/loopback-database.test.js` covers each refusal. It also runs the ID cards runner as an awaited async child against a listener that counts connections on the test's own event loop: a control run with an allowed URL naming the listener connects and the counter rises, then runs with a `?host=` override and with PGSERVICE set are refused by the guard with zero connections counted.
   - **People:** operator staff (`staff`, subtree, on `root`), and a person of its own for each case (`candidate`, self), so each case stands alone.
   - **Browser:** Chromium from the Playwright pin (1.64.1). The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run, which the evidence records as `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-feed.mjs`):
   - `staff-send-three-kinds`:
     - Staff open the form three times and send each kind: they pick the radio button, type the message for "Send a message", and click Send.
     - Each answer is the 201 "Sent" page with a "Send another" link back to the form.
     - The three are stored in order, the message exactly as typed (`Tea & <cake> …`). There are three unread feed rows.
   - `staff-send-same-form-twice`: two tabs hold the same form (the same send key), as a double submit or a resent form would. The first submit is sent (201). The second is the 200 "Already sent" page. One message and one feed row are stored.
   - `staff-send-refusals`: an empty message, and a civil ID request with a message, each give the 400 "Not sent" page with the rule ("A message needs 1 to 1000 characters; a request has no message."). Nothing is stored and nothing reaches the feed.
   - `staff-send-keyboard`: keyboard only. Space picks the first choice, the arrow keys move to "Send a message", Tab reaches the message and then Send, and Enter sends (201).
   - `feed-lines-newest-first`:
     - After three sends, the person's bell reads "Notifications 3".
     - The feed lists the message, the civil ID request and the photo request, newest first, each linking to where to act (`/notifications`, `/profile/civil-id`, `/profile/documents`), each with Mark read.
     - The message's `<b>…</b>` and `&` show as text, not markup.
   - `feed-mark-one-read`: Mark read on the civil ID line lands back on `/notifications`. The bell drops to 1, that line is still listed with no button, the other line is still unread, and the stored civil ID row is read while the photo row is not.
   - `feed-mark-all-read`: Mark all read lands back on the feed. The bell has no count, no Mark read is left, both lines are still listed, and nothing is unread.
   - `feed-other-person-apart`: a second person sees only their own line and their own count. The first person's line is untouched.
   - `send-layout-390`, `send-layout-1280`, `feed-layout-390`, `feed-layout-1280`:
     - Each page answers 200 on its own path (the feed with both of its lines), so a sign-in or error page cannot pass.
     - Neither page overflows sideways at 390 or 1280 pixels wide.
     - On the send page, the three choices are visible, in order, each on a line of its own and never broken across lines. The message label sits above its box, the box fits the width, and the page has a margin.
     - On the feed, no button and not the bell wraps onto a second line (measured on the text's line boxes, so the count badge does not count).
     - A screenshot is kept for each.
   - `non-staff-not-found`: a person who is not staff gets the 404 "Not found" page with no form for the send page, and nothing is sent. Signed out, the feed answers 401.
6. **Layout fix found by this check:** the first run showed that the send page and its answer pages were bare.
   - The text started at the window's edge.
   - At 390 pixels the three choices ran on as one paragraph ("Ask for their civil / ID" broke across lines), and the message label ran into the box and the Send button.
   - The pages now use the shared page margin (`profile-main`), each choice is a paragraph of its own, and the label sits above a five-line box. This is markup only, in `apps/gateway/src/comms/staff-messages-http.ts`, with no route, data or style sheet change.
   - The send layout cases fail if the choices run together again. Negative check: against the old markup, `send-layout-390` failed ("no choice breaks across lines") and `send-layout-1280` failed ("each choice starts below the one before").
   - Not changed: the pages still have no staff header or navigation, because the comms pages render through `pageDocument`, not a staff shell. That would need a shared seam outside this lane.
7. **Output:** `evidence.json` and `evidence.md`, plus one PNG for each case that takes one.
   - The evidence records each case's status, screenshot and first error line, the candidate SHA, the Playwright and Chromium versions, and whether Chromium was the pinned build.
   - No cookies, session values, HTML, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked or a cleanup step fails, including a browser context that will not close after a case.
8. **Still needed:**
   - an Arabic reader's review of the feed's wording (the Arabic feed itself is now in `comms-arabic-profile-browser-evidence.md`, synthetic);
   - legacy parity on real rows and the imported data shape (as in the acceptance note);
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-feed.mjs`. Its setup has the same shape as `comms-admin.mjs`. It does not change the other runners.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`.
  - The step runs after the admin checks, and also when they fail, as long as the TLS step passed.
  - Its evidence goes to `comms-browser-acceptance-artifacts/feed/` in the same upload.
  - The workflow also runs on changes to `apps/gateway/src/notifications-http.ts`, `packages/notifications/**` and the notifications store.
- **Local run (author):** 13/13 passed against PostgreSQL 17, with the preinstalled Chromium 158.0.8127.88 via `COMMS_BROWSER_EXECUTABLE`. That is not the pinned 156.0.8078.4, which the proxy here cannot download, so the evidence says `pinnedChromium: false`. CI runs the pinned build. No `comms_feed_browser_` database was left.
- **Negative checks (author, not committed):** each was run against a changed build, then the build was restored.
  - With mark all read made a no-op in the built notifications store, `feed-mark-all-read` failed ("the bell has no count").
  - With the feed line's text no longer escaped in the built page, `feed-lines-newest-first` failed ("the three lines, newest first, the message shown as typed").
  - In each run every other case passed.
- **Commands:**
  - `npm run build`
  - `prepare-tls.mjs` prints JSON with `HOME`, `BROWSER_ACCEPTANCE_TLS_CERT`, `BROWSER_ACCEPTANCE_TLS_KEY` and the test CA paths. It does not set them, so export them in the same shell before the runner.
  - The exported `HOME` is a throwaway one, so Playwright would look for its browsers there. As CI does, set an absolute `PLAYWRIGHT_BROWSERS_PATH` first, install the pinned Chromium into it, and run with the same path:

    ```sh
    export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright-comms"  # your real HOME, outside the checkout
    npx --no-install playwright install chromium
    eval "$(node tools/browser-acceptance/prepare-tls.mjs "$(mktemp -d)" | node -e 'const v=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const[k,x]of Object.entries(v))console.log(`export ${k}=${JSON.stringify(x)}`)')"
    COMMS_BROWSER_DATABASE_URL=postgres://…@localhost:5432/… node tools/browser-acceptance/comms-feed.mjs
    ```
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has succeeded, or `"dropped": false` if the drop failed, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_feed_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- Product change: the staff send page and its answer pages (markup only, see the layout fix above). No routes, migrations or matrix rows changed. No production data, credentials or hosts are used.
- **Cleanup failures:** a browser context that fails to close after a case is a cleanup failure, which makes the run invalid (`valid: false`) and exits 1. `tools/browser-acceptance/comms-close-control.mjs` proves this for this runner in CI. It makes every context's close reject after really closing it, then requires exit 1, `valid: false`, no blocker, every case PASS, the browser closed and the run's database dropped. See `comms-list-exports-browser-evidence.md`.
