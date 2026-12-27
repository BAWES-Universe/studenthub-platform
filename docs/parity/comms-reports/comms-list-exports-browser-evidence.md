# A-26 staff list exports: synthetic browser acceptance evidence

This is synthetic evidence that the staff country and university list exports work in a real browser. Real Chromium opens Lists, presses the export buttons by mouse and by keyboard, and downloads the files as a person would, against the real gateway and PostgreSQL. It is **not release verification**. Row A-26 stays where the release matrix has it until the separate release check signs it off. The request and download rules, the audit and the expiry are covered in `list-exports-acceptance-evidence.md`. This note covers only what a browser adds.

## Template

1. **Journey and row:** A-26 `/workspace/lists`.
   - A staff member opens Lists and presses "Export countries" or "Export universities".
   - The browser sends the form itself, with its own `Origin` and `Sec-Fetch-Site`, to `POST /exports/catalogue-country` or `/exports/catalogue-university`.
   - The Export ready page says how many rows were exported and links "Download CSV".
   - The link starts a real browser download of `GET /exports/<id>`.
2. **Revision:** `main` at the time of writing. CI runs it at the PR head.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)`, served over HTTPS on `localhost` with the disposable certificate from `tools/browser-acceptance/prepare-tls.mjs`.
   - The CA is trusted only in a throwaway browser `HOME`. TLS verification stays on.
   - The callback URL is on the same origin, so the export route's Origin check sees the browser's real Origin, as in production.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`, and the browser carries them as the `__Host-studenthub_session` cookie.
   - **Database scope:** the run gets a database of its own (`helpers/isolated-import-database`, prefix `comms_lists_browser_`).
     - It is created on a loopback PostgreSQL server only, and proven fresh before use.
     - The loopback rule is checked before the first connection by `tools/browser-acceptance/src/loopback-database.ts`, as in `comms-id-cards-browser-evidence.md`.
     - It is migrated, then used by the gateway and the fixture.
     - It is dropped at the end. The drop is registered before the database is created.
     - Because it is fresh, the catalogue holds only this run's entries, so each downloaded file is compared whole.
   - **People:**
     - two operator staff members (`staff` on `root`, subtree);
     - a candidate;
     - profiles that choose the entries below.
   - **Fixture:**
     - Countries: Kuwait (KW), chosen by 3 people; Bahrain (BH), chosen by 1; `=SUM(A1), "quoted"`, a formula-looking name with a comma and quotes and no code, chosen by 1; Qatar (QA), chosen by nobody; Oman, deleted, chosen by 2.
     - Universities: Kuwait University (KU), chosen by 4; Gulf University for Science and Technology (GUST), chosen by 1; Closed College, deleted, chosen by 2.
     - One person answered neither.
   - **Browser:** Chromium from the Playwright pin. The runner refuses any other build, unless `COMMS_BROWSER_EXECUTABLE` names one for a local run. The evidence then records `pinnedChromium: false`.
5. **Cases** (`tools/browser-acceptance/comms-list-exports.mjs`, 6):
   - **Layout:** `lists-layout-390` and `lists-layout-1280`, and the Export ready page inside the two export journeys (390 and 1280).
     - Each page answers 200 with its own heading, and does not overflow sideways.
     - The heading keeps the shared page margin.
     - No word in a heading, paragraph, button or link breaks across lines. This is measured word by word, and a break right after a hyphen counts as a normal break.
     - Every button and link is at least 24 pixels square.
     - Lists offers both lists, under "Countries" and "Universities".
   - **`export-countries-390`:**
     - Pressing "Export countries" lands on `/exports/catalogue-country` with "4 countries exported.".
     - "Download CSV" downloads `countries.csv` from `/exports/<id>`.
     - The file is exactly: a byte order mark, the header `ID,Name,Code,Total Candidate`, then the formula line `"'=SUM(A1), ""quoted""",,1` (defused and escaped), `Bahrain,BH,1`, `Kuwait,KW,3` and `Qatar,QA,0`, each with its id, in CRLF lines. Oman is absent.
     - The lines come in the export's name order. That order depends on the database's collation: the formula-looking name sorts first under C and under ICU `en-US` (both checked), but a collation that ignores punctuation, such as glibc `en_US`, could place it among the S names. So the runner reads the order from the database with the export's own `ORDER BY`, and first checks that it covers exactly the fixture's entries.
     - Exactly one export is recorded: the staff member's, `catalogue-country`, 4 rows, `created`.
   - **`export-universities-keyboard-1280`:**
     - Tab reaches "Export universities", and Enter answers "2 universities exported.".
     - Tab reaches "Download CSV", and Enter downloads `universities.csv`.
     - The file is exactly: the BOM, the header, then `Gulf University for Science and Technology,GUST,1` and `Kuwait University,KU,4`, each with its id. Closed College is absent.
   - **`download-only-requester`:**
     - The other staff member and the candidate open both of the staff member's download links, and get 404 with the shared not-found page ("We can’t find that page.").
     - The staff member's own link still answers 200.
   - **`refused-not-found`:** the candidate gets 404 and "Not found" on Lists, with nothing to submit, and no export is recorded.
6. **Findings fixed by this check:** the first run failed four cases on the page margin and one on the download page.
   - **No margin.** On Lists and on the Export ready page, the text started at the window's edge. Both `<main>` elements now carry the shared `profile-main` class. The Export ready and Export refused pages are shared by every export kind, so this applies to them all. These changes are in `apps/gateway/src/reports/list-exports-http.ts` and `apps/gateway/src/index.ts`.
   - **A JSON error in the browser.** A person who opened an export link that was not theirs, or had expired, saw the raw text `{"error":"not_found"}`. A browser now gets the shared not-found page, the same page as any unknown address. JSON callers still get the JSON error. This change is in the `GET /exports/<id>` branch of `apps/gateway/src/index.ts`.
   - **Tests kept in step:**
     - `postgres-reports-list-exports-acceptance` now checks that a browser's missed download gets that page, byte for byte the one an unknown address gets, and that JSON is unchanged.
     - Its harness has a new mutant, "answer a browser's missed download with JSON", and kills 15/15.
     - The E1 main-host golden table in `apps/gateway/test/universe-embed-http.test.ts` is re-pinned for row 21 (`GET /exports/example`, text/html), with a comment. Its JSON row and every gate state are unchanged.
   - **Negative check:** before the fixes, the run failed with "the page keeps its margin" on the four layout pages, and `download-only-requester` failed on the not-found page. With the fixes, the run was 6/6.
7. **Output:** `evidence.json` and `evidence.md`, plus PNGs.
   - It records each case's status, screenshot and first error line, the candidate SHA, the Playwright and Chromium versions, and whether Chromium was the pinned build.
   - No cookies, session values, HTML, CSV files, traces or HAR are recorded.
   - Every case starts NOT_RUN. The run exits 1 if any case does not pass, setup is blocked, or a cleanup step fails.
   - A blocker or a cleanup failure makes the whole run invalid (`valid: false`, and "Run invalid" first in `evidence.md`). A browser context that fails to close after a case counts as a cleanup failure. The negative control `tools/browser-acceptance/comms-close-control.mjs` proves it for this runner and the other five comms runners: it runs each runner with the preload `controls/context-close-rejects.mjs`, which makes every context's close reject after really closing it, and leaves `browser.close()` to succeed. The run must exit 1 with `valid: false`, no blocker, and a cleanup failure naming the context close, even though every case passed. The rest of the cleanup must still run: the browser closes and its close resolves, and none of the run's databases is left. With the old swallowing `.catch(() => {})` put back, the control fails on "the run exits 1".
   - Every comms runner bounds its cleanup waits with one helper (`within`): each browser context close in a case and each outer cleanup step must settle within 60 s, or it is recorded as a cleanup failure and the rest of the cleanup still runs. The close control's `context-close-hangs` entry proves it for all eleven runners: with the preload `controls/context-close-hangs.mjs`, every context close never settles, and the child gets a 1 s bound (`COMMS_BROWSER_CLEANUP_BOUND_MS`, accepted only from 100 to 600000 ms). The run must exit 1, invalid, with the bounded close as its cleanup failure, every case passed, the browser closed and its database dropped. With main's admin runner from before the bound, the same control failed: the run never ended, and the supervisor's deadline killed it and dropped its database.
   - The bound ends only the wait, never the run's hold on its database. After the bounded cleanup and before the report, every runner settles its database (`recordedRunDatabase().settle` in `tools/browser-acceptance/src/run-database.ts`). If the drop was not proved in time, the runner waits up to 120 s more for the same drop, which is still in flight (`COMMS_BROWSER_DROP_SETTLE_MS`, 100 to 600000 ms, set only by controls). Then it checks the catalog for the exact name, with a bounded client on the server's maintenance database `postgres`. Without proof, the run fails with "the run database <name> is not proved dropped" and marks its record `"handoff": true` with `"server"`, the server's system identifier. That hands the database over by its exact name, on that server only. The next direct run of a runner with the same prefix and output folder honours every such record made on the same server before it starts, so an output folder reused against another PostgreSQL never clears a handover that belongs elsewhere. A record whose server could not be identified (`"server": null`) is left for a person: it drops exactly that name, checks it is gone, and rewrites the record with `"dropped": true` (`honourHandedOverDatabases`; never by prefix alone, and only names starting with the runner's own `<prefix>run_`). Under the close control, the supervisor drops the database itself, with its own ownership evidence. `evidence.json` says how the database ended in `runDatabase`: `dropped`, `dropped-late`, `verified-absent`, `handed-over` or `none`.
   - **Direct-run drop control:** `tools/browser-acceptance/comms-drop-control.mjs` (CI: the `direct-drop` row of the `comms-close-control` matrix, on the list exports runner) makes three direct runs into one folder, with no supervisor naming the database. The preload `controls/run-drop-delayed.mjs` holds back only the run's own DROP DATABASE. In the first run the drop is 3 s late, past a 1 s bound: the run exits 1 with `runDatabase: "dropped-late"`, its record says dropped, and the database is gone. In the second run the drop is never sent: the run exits 1, hands the database over (`handoff: true`, `dropped: false`), and the database really is still there. The third run, with nothing held back, passes, honours exactly that name, and leaves every record dropped and every database gone. Beside it, a decoy is a real database of the runner's prefix whose handover record names another server, and both it and its record are left untouched. A SIGINT or SIGTERM to the control stops the current run through the same cleanup, as the close control does. With the runner from before the settle step, the control failed on its first check. `run-database.test` covers each settle outcome with fake drops.
8. **Still needed:**
   - a person opening the downloaded files in Excel (legacy wrote Excel; this writes CSV with a BOM);
   - an Arabic reading of the pages;
   - legacy parity of the counts on real rows (as in the acceptance note);
   - the operator's sign-off for the release row.

## Output and run

- **Runner:** `tools/browser-acceptance/comms-list-exports.mjs`, with the same setup shape as `comms-id-cards.mjs`.
- **CI:** one more step in `.github/workflows/comms-browser-acceptance.yml`. It runs after the ID cards checks, and also when earlier checks fail, as long as the TLS step passed. Its evidence goes to `comms-browser-acceptance-artifacts/list-exports/`. The close-failure control runs in a job of its own for each comms runner (`comms-close-control`, a matrix of six), so a stalled control can delay neither another control nor the runs. Every step has a time limit, and each job's limit is the sum of its steps' limits. Before it spawns a run, the control picks that run's exact database name with `packages/db/test/helpers/owned-run-database.mjs` and passes it in `COMMS_BROWSER_RUN_DATABASE`, which the runner hands to `isolatedImportDatabase`. Every process of the run, Chromium included, carries that variable, so the control finds them in `/proc` whatever process group they are in. A positive check requires that the scan sees the browser outside the child's own group during the run. Every way out of a run goes through one shared cleanup in `tools/browser-acceptance/src/supervised-run.ts`: the run's own exit, its deadline (10 minutes; reports 20.5, for its midnight wait), and SIGINT or SIGTERM. The cleanup has two steps. First it kills every process of the run and waits until none is left. Then it handles the database, failing closed. It drops the database by exact name only when it has positive evidence that this run created it. That evidence is a new marker file, which the runner writes right after its CREATE commits (`tools/browser-acceptance/src/run-database.ts`, through `isolatedImportDatabase`'s `onCreated`). Before dropping, it ends any backend still running the CREATE, and afterwards it checks that the database is gone. Without that evidence nothing is dropped: if a database of the name exists anyway, it is left in place and the run fails. Each step has its own bound of 60 s. A failed step does not skip the other, and each step's result is reported on its own. The deadline ends the wait by itself, even if the child never closes. `supervised-run.test` proves this with a child that never closes and a reap that rejects: the supervisor process exits 1 within its bounds. Its database connections are bounded on the client side. A kill, a process left after the run exits, or a database the runner itself left still fails that runner. The control never removes anything: `tools/browser-acceptance/src/run-directory.ts` creates the run's own directory beneath the output folder and leaves what is already there, which `run-directory.test` checks with pre-existing files in a temporary folder. The workflow now also runs on changes to `packages/exports/**`, `apps/gateway/src/exports-http.ts`, `apps/gateway/src/index.ts` (which serves the export answer and download) and `tools/browser-acceptance/src/**`.
- **Local run (author):** 6/6 against PostgreSQL 17, with the preinstalled Chromium (`pinnedChromium: false`; CI runs the pinned build). No `comms_lists_browser_` database was left.
- **Other suites run after the fixes (author):**
  - the whole gateway test folder: 1211/1211;
  - `postgres-reports-list-exports-acceptance`, `postgres-company-directory-acceptance` and `postgres-work-store-approvals-acceptance` (the other suites that call `/exports/`);
  - the list exports acceptance harness: 15/15.
- **Commands:** as in `comms-feed-browser-evidence.md`, with `node tools/browser-acceptance/comms-list-exports.mjs` as the runner and `COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS` for the output folder.
  - **After an interrupted run** (this only matters locally: CI's PostgreSQL service is thrown away with the job): the moment its `CREATE DATABASE` commits, every run writes its database's exact name to a new file of its own, `run-database-<tag>.json`, in its output folder. It adds `"dropped": true` once its own drop has been proved, or `"dropped": false` if it could not prove it. `"dropped": false` means only that no drop was proved, not that the database is certain to still exist, by writing a new file and renaming it over the record, so the last readable record survives an interruption (`tools/browser-acceptance/src/run-database.ts`, `recordedRunDatabase`). A run only ever writes its own new record: an existing file of that name is never overwritten.
    - Supervision is for future runs only: a run started under `comms-close-control.mjs` gets a fresh database name and ownership marker, and the supervisor drops that database only with the run's own evidence. It does not recover a run that was already interrupted. For that, use the exact-name steps below.
    - By hand, first check that the server is the disposable loopback one the run used (`assertLoopbackDatabase` on the same `COMMS_BROWSER_DATABASE_URL`). Then, only for a record without `"dropped": true`, drop exactly the name it gives with `DROP DATABASE "<name>" WITH (FORCE)`, once no run is going.
    - Never drop by prefix. A `comms_lists_browser_…` database with no record, or with a record that is missing, empty or unreadable, is not provably this runner's: report it and leave it in place.
- **Scope:** markup, plus the not-found page for a browser's missed download. No migrations, matrix rows, production data, credentials or outside hosts.
