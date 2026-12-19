# A-07 reference data, the tag catalogue: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, run against fixtures. It is **not release verification**. Row A-07 stays "built" in the release matrix until the separate release check signs it off.

The suite was built by the box (#929). This note and the mutation harness were added afterwards. Neither changes the suite.

## Template

1. **Journey and row:** the operator's reference data pages, `/reference-data/:catalogue` with `/:id`, `/preview` and `/confirm`. Operator staff or an admin add an entry, change it or remove it. They review the change and confirm it with the signed intent the review page carries.
   - **Rows covered:** A-07, for the `tag` catalogue only. The tests are `REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING`, `REFDATA_ACCEPT_ADD_CONFIRM_ONCE`, `REFDATA_ACCEPT_CHANGE_REMOVE`, `REFDATA_ACCEPT_DENIED`, `REFDATA_ACCEPT_STALE` and `REFDATA_ACCEPT_ORIGIN`. No other catalogue is exercised: countries, currencies, banks, brands, malls, universities, majors, degrees, degree groups and areas are not covered.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(...)` with `createRuntimeLoginFromEnv(env).application` (`SAFE_WRITE_SIGNING_KEY` set) and `createRuntimeCatalogueFromEnv(env).service`, over a migrated PostgreSQL database.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - The admin is the database's root admin (StudentHub `admin`, scope `subtree`). If the database has no root admin, one is made. If its root admin has another scope, setup stops.
   - Each test uses entries with fresh random names and codes. The hidden intent is read from the review page's HTML.

## What the journeys assert

5. **Add preview** (`REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING`):
   - The Tags list page has the add form.
   - The review page says "Add this entry to Tags.", shows the name and the code in capitals, and carries only the signed `intent`.
   - The `tag` rows matching the entry's name are the same before and after the review (the only state this step checks).
6. **Add confirm** (`REFDATA_ACCEPT_ADD_CONFIRM_ONCE`):
   - Confirming answers 303 to the list. Exactly one `tag` row is written:
     - the code in capitals and the name's lowercase sort key;
     - active, with no removal time;
     - written by the admin: created and updated by the hash of the admin's id.
   - The entry's page shows its name, code, "Active" and the change and removal forms.
   - The name appears exactly once across the list's pages.
   - Confirming the same review again answers 303, and the stored row (selected by its id) is unchanged.
   - Adding the same name in capitals is refused with 409 "Tags already has an entry with that name.", and no `tag` row with the capitalised name exists afterwards.
7. **Change and remove by operator staff** (`REFDATA_ACCEPT_CHANGE_REMOVE`):
   - Staff use the entry page's change form. The review shows the old and new name.
   - The confirm answers 303 to the entry. The row has the new name and code, a later update time and staff as the last writer, and keeps its creator.
   - The removal review names the entry and its code. Confirming it answers 303 to the list.
   - The row is kept: it is marked deleted and given a removal time.
   - The entry's page shows "Removed" with no forms. A change preview for it answers 404.
   - The same name can then be added again, as a new row.
8. **Denied** (`REFDATA_ACCEPT_DENIED`):
   - A company's admin and a person with no grant get 404 on the list, the preview and the confirm.
   - Another operator staff member, and the same admin in another session, confirming the admin's review get 400 "This review has expired or was not made by you here."
   - A signed-out caller gets 401 on all three.
   - After each of these, the `tag` rows with the entry's name are as they were. The admin's own confirm then writes exactly one row with that name.
9. **Stale** (`REFDATA_ACCEPT_STALE`):
   - A change reviewed before another change was confirmed answers 409 "The entry changed while you were reviewing." A removal reviewed before a change answers the same. After each, the entry's row (selected by its original id) is unchanged.
   - Two changes confirmed at once give one 303 and one 409. The row holds the winner's name.
10. **Origin** (`REFDATA_ACCEPT_ORIGIN`): a preview or confirm from another origin, or marked `sec-fetch-site: cross-site`, answers 403 "Reference data must be changed from StudentHub itself.", and the `tag` rows with the entry's name are as they were.

## Output and run

- Test: `packages/db/test/postgres-reference-data-acceptance.test.ts` (tokens `REFDATA_ACCEPT_*`), in the existing `npm run test:db` group. This note doesn't change it.
- Mutations: `packages/db/test/reference-data-acceptance-mutations.mjs` (discovered as a DB mutation script). Its classifier, alone gate and control run are the same as the A-06 harness (`access/company-admin-status-acceptance-evidence.md`):
  - #934 classification;
  - each kill pinned to part of the assertion's own error text and to the built suite line it must be raised on, read from the failure's stack;
  - every child run on a new database of its own, dropped afterwards.
  - Each SQL mutant keeps every bind parameter in use, so the statement still runs and the kill comes from the changed meaning, not from a broken query.
  - Nineteen mutants, all killed (run by the author, locally):
    - the review shows no code;
    - the name is stored without its lowercase sort key;
    - the writer is recorded by session, not person;
    - a confirmed add review confirmed again is refused;
    - staff may not write reference data (the catalogue refuses, so the confirm answers 503);
    - a change returns to the list;
    - a change keeps the last writer;
    - a change keeps the version;
    - the removal review names no code;
    - a removal records no removal time (the table's check refuses the row, so the confirm answers 503);
    - a removed entry reads as active;
    - a removed entry keeps its forms;
    - a stale change is written;
    - a stale removal is written;
    - a review is taken from another session;
    - a company's admin opens reference data;
    - a signed-out request reads as not found;
    - another origin is taken;
    - a cross-site fetch is taken.
- Baseline: one `dbMutationTests` entry in `tools/test-runner/baseline.json`. The suite already had its `dbTests` entry.

## Still needed

- every catalogue other than `tag`: countries, currencies, banks, brands, malls, universities, majors, degrees, degree groups and areas;
- legacy parity on a real legacy copy: the synthetic import is shown below ("Legacy catalogue rows on the pages"); the staging rehearsal is still to come;
- a real browser check;
- the operator's sign-off for the release row.

## Index page, paging and the 503 page

A separate suite, `packages/db/test/postgres-reference-data-index-acceptance.test.ts` (tokens `REFIDX_ACCEPT_*`), on the real gateway with the PostgreSQL catalogue, in a database of its own (prefix `refdata_acceptance_`). Every write the suite causes lands in that database. That includes two table renames that make reads fail, each put back before its journey ends. This is not a claim about anything else on the server.

- **Index** (`REFIDX_ACCEPT_INDEX`):
  - Operator staff open `/reference-data` and see one link per catalogue, all eleven, in order and with their names.
  - A query answers 400, and a signed-out caller gets 401. A company admin and a signed-in person with no role get the unknown-path 404, byte for byte.
  - No table in the suite's database changes.
- **Paging** (`REFIDX_ACCEPT_PAGING`):
  - With 51 area entries (fixture rows), the list shows the first 50 by name and a "Next page" link.
  - The linked page shows the 51st entry only, with no link.
  - A forged cursor answers 400.
- **No signing key** (`REFIDX_ACCEPT_NO_KEY`):
  - A gateway started without `SAFE_WRITE_SIGNING_KEY` still opens the list and the entry page. It renders no add, change or remove form.
  - A posted preview answers the 503 page "Reference data is unavailable right now.", and only the request counter changes.
- **Unavailable** (`REFIDX_ACCEPT_UNAVAILABLE`):
  - With `catalogue_items` renamed away, the list and the entry page answer the 503 page, and the index still opens.
  - With `grants` renamed away, the index answers the 503 page.
  - Once both are back, the list opens with its entry.
- **Mutations:** `packages/db/test/reference-data-index-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Ten mutants, all killed (author-run, locally):
  - the index leaves out the first catalogue;
  - the index takes any query;
  - a company admin is an operator;
  - a page holds 51 entries;
  - the next page link is never shown;
  - the add form is shown without the key;
  - the entry forms are shown without the key;
  - an unreadable catalogue reads as not found;
  - an unreadable entry reads as not found;
  - a failing operator check reads as not found.
- **Timeout cleanup:** each child is the suite file itself, run with SIGKILL as its timeout signal. Each child also gets a run token of its own (`REFIDX_RUN`, `r` and 10 random hex digits): the suite names its database `refdata_acceptance_<token>_<pid>_…`, and every connection the child opens carries the application name `refidx_<token>`. A killed child never reaches its after hook, so the harness then cleans up under that token only. Nothing under another token is touched, even a run on another host whose child had the same pid. In a check with a 1.5 s timeout, the pid-only harness before #1073 left one database behind and the swept one left none. Before the sweep, the harness ends every backend that carries the run's application name (idle or not) and every backend running a `CREATE DATABASE` under the token, and waits until none is left, or fails. A SIGKILL can land while a `CREATE` is running, or after the client sent one the server has not started, and either would otherwise commit after the sweep. The harness checks this on a disposable fixture before every run. A child opens one idle connection and one `CREATE DATABASE` held in flight (a session on its template holds it). The child is killed, the hold is released, and the sweep must leave no database, connection or running `CREATE` under that token. With the termination step removed, an earlier version of that check failed in 3 of 3 local runs and left the database behind. Every exit path of that check, including a failed setup or observation, first kills the child and waits up to 5 s for its exit. Only after a confirmed exit does it release the hold, sweep the token and drop the template. If the exit is not confirmed, the check fails with that error and claims no sweep (this branch is not exercised here). A second control first sees the real `CREATE` in flight and then fails on purpose. It asserts the child is gone and nothing of the run is left. The window between a sent `CREATE` and the server starting it is not reproduced on its own here. Ending the run's idle backends by application name is what covers it.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-reference-data-index-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/reference-data-index-acceptance-mutations.mjs`: 10/10 killed

## Bank payment details and currency details

Until this change, a bank's payment details (SWIFT code, IBAN bank code, ABK code, transfer type) and a currency's details (symbol, decimal places) could be written only through the JSON `/catalogue/...` routes. Those routes need a signed actor assertion, and the production gateway starts with the deny-all assertion middleware. So no one could set these details in production. The entry pages `/reference-data/bank/:id` and `/reference-data/currency/:id` now show them, and an operator admin changes them through the same review and confirm as the other reference data writes. The JSON routes are unchanged. The bank-file payee view (migration 0703) reads the same `catalogue_bank_payment_details` table.

A confirm writes only while the details are still at the version the review showed: none, or the `updatedAt` it showed. The check runs in the same statement as the write (`writeBankPaymentDetails` / `writeCurrencyDetails` with a reviewed version). If the version moved, the confirm answers 409 "Nothing was changed" and writes nothing.

The suite is `packages/db/test/postgres-reference-data-details-acceptance.test.ts` (tokens `REFDET_ACCEPT_*`). It runs on the real gateway with the PostgreSQL catalogue, in a database of its own (prefix `refdata_acceptance_`). Every write the suite causes lands in that database. This is not a claim about anything else on the server.

- **Bank** (`REFDET_ACCEPT_BANK`):
  - The operator admin opens a bank with no details. The page shows "Not set" for all four and one details form.
  - The review shows now and after, with the values normalized (upper case). Only the request counter changes on review.
  - The confirm returns to the entry. It changes only `catalogue_bank_payment_details` and the request counter: one row, as reviewed, with the admin's hashed reference as creator and updater.
  - The page shows the stored values. A second review shows them as "now", signs the version it showed, and once confirmed is stored with a later version.
- **Currency** (`REFDET_ACCEPT_CURRENCY`): the same for a currency. The symbol is trimmed (`د.ك`), decimal places is 3, and the confirm changes only `catalogue_currency_details` and the request counter.
- **Stale review** (`REFDET_ACCEPT_STALE`):
  - Two reviews of a bank with no details: the first is confirmed, and the second answers 409 "Nothing was changed". The stored row is unchanged and only the request counter changes.
  - The same over stored details: two reviews of one version, the first is confirmed, and the second answers 409 with the first write standing.
- **Refusals** (`REFDET_ACCEPT_REFUSED`):
  - Operator staff see the details but get no details form, and their preview answers 403 "Only an operator admin can change these details."
  - A bad SWIFT code (named on the page) and an ABK code over 100 answer 400. A removed bank answers 404.
  - A partial set can't be reviewed. A missing transfer type answers 400 "The form was not as expected.", and an empty IBAN bank code answers 400 with its rule's message. Neither signs a review. The bank-file payee freeze (0703) needs all four codes or none, and the table's columns are all NOT NULL. This refusal is layered: the form's exact key set and then the catalogue's value rules each refuse it, so no single mutant can show it, and none is claimed.
  - A company admin gets 404 for the page and the preview.
  - Only the request counter changes, and no details row exists.
  - A gateway without the signing key shows no form, and its preview answers 503.
- **Signing purpose, unknown actions and a removal race** (`REFDET_ACCEPT_PURPOSE`):
  - A details review is signed for its own purpose (`reference-data-details-v1`). Its signature does not match the add, change and removal purpose (`reference-data-confirm-v1`). So a gateway that predates details reviews, which reads any action other than add or change as a removal, refuses the token. The suite checks the signature mismatch; it does not run an older gateway.
  - The same details payload signed for the add, change and removal purpose answers 400.
  - A review with an unknown action, signed for that purpose, answers 400 "The form was not as expected." The bank stays active, and only the request counter changes.
  - A removal holds the bank's row in an open transaction while a reviewed details confirm runs. The details write waits for it (one session waiting on a lock, read from `pg_stat_activity`). Once the removal commits, the confirm answers 409 and no details row exists. The write reads the bank `FOR SHARE`. Without that, it would not wait.
- **Gateway tests:** `apps/gateway/test/reference-data-details.test.ts` (in-memory catalogue). It covers the forms, the signed review (values plus the version seen), a repeated confirm, changed tokens, every value rule, catalogues without details, a removed bank, the signing purpose and an unknown action (`REFD_PURPOSE`), and a currency symbol input with no length cap (the catalogue's own rule decides the length).
- **Mutations:** `packages/db/test/reference-data-details-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Ten mutants, all killed (author-run, locally):
  - staff get the details form;
  - staff may preview details;
  - the confirm writes whatever is there;
  - the store ignores the reviewed version;
  - the review signs no version;
  - a details confirm returns to the list;
  - decimal places stay text;
  - details are signed for the add, change and removal purpose;
  - an unknown action removes;
  - the details write does not hold the bank (the bank statement only; the currency statement has the same lock, not exercised by a race here).
- **Not shown:** concurrent confirms of one version racing each other (the version check is in the write statement, not exercised under concurrency here); the currency's stale path over stored details (the bank's is shown); and the details in a generated bank file.

## Suggested entries

In legacy onboarding, a candidate could create a university that wasn't listed (`POST /universities`, parity rows OR-26 and O8: "candidate submissions become moderated suggestions"). Legacy did not let candidates create majors. Here the education form already accepts "A school that isn't listed" (`custom_university` with the typed name). Saving one now suggests that name as a university. Operator staff and admins see the suggestions at `/reference-data/submissions`, linked from the index as "Suggested entries", and approve or reject each one through review and confirm. Approving adds the university to the catalogue, so the education form offers it from then on. A suggestion is decided once, by whoever confirms first.

How the suggestion is made:
- The education is saved first, then the name is suggested, as the candidate (`suggestUniversity` in the profile records runtime).
- Only a person holding a candidate grant suggests. The same name already waiting is not suggested twice.
- A suggestion that fails leaves the education saved, with the typed name. It is not retried.
- The candidate's education keeps the typed name after an approval. It is not relinked to the new entry, as no legacy rule says to.

The suite is `packages/db/test/postgres-reference-data-submissions-acceptance.test.ts` (tokens `REFSUB_ACCEPT_*`). It runs on the real gateway with the PostgreSQL catalogue and the profile records runtime, in a database of its own (prefix `refdata_acceptance_`). Every write the suite causes lands in that database. This is not a claim about anything else on the server.

- **Suggest** (`REFSUB_ACCEPT_SUGGEST`):
  - A candidate saves an education at an unlisted school. That makes one pending university suggestion with the candidate's hashed reference. The tables that change are the candidate's record and its audit row, `catalogue_submissions` and the request counter.
  - Saving the same school again does not repeat the waiting suggestion.
  - A school abroad (`studying_abroad`) is not suggested, and neither is a school saved by a staff member.
- **Approve** (`REFSUB_ACCEPT_APPROVE`):
  - Staff see the suggestion in the queue. The review says it will be added, and the review writes only the request counter.
  - The confirm returns to the queue. It writes the entry, the decision and the request counter: one active university, linked from the approved suggestion.
  - The queue no longer lists it. Confirming the same review again, or reviewing the decided suggestion, answers 409 "This suggestion was already decided."
  - A candidate's education form offers the new university.
- **Reject** (`REFSUB_ACCEPT_REJECT`): the review says nothing will be added. The confirm writes the decision and the request counter only, and no university is added.
- **Refusals** (`REFSUB_ACCEPT_REFUSED`):
  - A company admin and a candidate get the unknown-path 404 for the queue and the preview.
  - A bad decision answers 400, and an unknown suggestion answers 404.
  - A review whose decision was changed answers 400.
  - Approving a name that is now listed answers 409 "The catalogue already has an entry with that name."
  - Only the request counter changes, and the suggestion still waits.
  - Without the signing key the queue still lists the suggestions with no decision forms, and a preview answers 503.
- **Mutations:** `packages/db/test/reference-data-submissions-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Six mutants, all killed (author-run, locally):
  - anyone with a grant suggests;
  - a school abroad is suggested;
  - the approve button rejects;
  - a second confirm reads as a listed name;
  - a decided suggestion can be reviewed;
  - decision forms without the key.
- **Not shown:** two staff confirming the same suggestion at the same moment (the store's row lock covers it, with its own db test, `postgres-reference-catalogue`); a failed suggestion after a saved education; and paging past 50 suggestions.

## Legacy catalogue rows on the pages

Synthetic legacy rows, shaped like the eight legacy catalogue tables M-4 reads (country, currency, bank, tag, brand, mall, university, area), are imported through the M-4 operator CLI. The CLI runs plan, then keycheck, then write with the reviewed plan. The real gateway's reference data pages then show the result. No legacy copy is read, and this is not the staging rehearsal.

The suite is `packages/db/test/postgres-reference-data-legacy-acceptance.test.ts` (tokens `REFLEG_ACCEPT_*`). The CLI and the gateway (with the PostgreSQL catalogue) run in a database of the suite's own (prefix `refdata_acceptance_`). Every write the suite causes lands in that database. This is not a claim about anything else on the server. The import runs once, before the journeys. The journeys only read, so each passes alone.

The fixture holds:
- an active row of each kind;
- a deleted bank, currency and university;
- a bank with incomplete codes, and a currency with 9 decimal places (M-4 imports both without their details);
- a blank-name country (set aside);
- a second university with the same name in lower case (merged).

- **Lists** (`REFLEG_ACCEPT_LISTS`): operator staff open each of the eight catalogue pages. Each lists exactly the imported active entries, by their legacy names, with the legacy currency codes, KWD and ODD (None for the rest). Deleted rows, the set-aside country and the merged duplicate are not listed. Reading the pages changes no table, by row count and hash.
- **Details** (`REFLEG_ACCEPT_DETAILS`):
  - The bank's entry page shows its legacy SWIFT code, IBAN bank code and ABK code, upper-cased, and `LCL` as "Local transfer".
  - The currency shows KWD, symbol KD and 3 decimal places.
  - The bank with incomplete codes and the currency with out-of-range decimal places show "Not set".
  - The deleted bank, currency and university show State "Removed".
- **Id map** (`REFLEG_ACCEPT_MAP`):
  - For each kind, the listed entry is the item `legacy_id_maps` names for its legacy row.
  - The merged duplicate maps (outcome `merged`) to the same item as the first row (outcome `imported`).
  - The blank-name country has no id map row.
- **Mutations:** `packages/db/test/reference-data-legacy-acceptance-mutations.mjs`. Prerequisites: Linux with a readable procfs, meaning `/proc` can be listed and `/proc/self/stat` can be read. The harness checks this before it mutates any module or creates any database. If the check fails, it exits 2 with a `PREREQUISITE missing` line, and nothing has been touched. In one local check with the platform reported as darwin, it exited 2 and left no change behind. CI runs on Linux. The harness:
  - uses the #934 classifier, a failing-setup control and alone runs;
  - gives every child run a token of its own (database name and application name) and sweeps under that token only;
  - runs the in-flight `CREATE DATABASE` controls, as in the index harness;
  - is safe to stop with SIGINT or SIGTERM. Each mutant is armed for restore and written in one event-loop turn. A `stopping` flag is checked before any new work, including right after each await before a spawn or `CREATE`. The handler waits for work in flight, then checks that every built module has its original bytes and that no database or template of the harness's runs is left. It exits 130 or 143 when that holds, and 1 when cleanup failed.

  Interruption controls run a detached copy of the harness in its own process group and send it SIGTERM at three points: after a mutant is written, while the in-flight control's `CREATE DATABASE` is about to run, and while a suite child runs. Each time the copy must exit 143 and report the restore and the empty sweep, and the parent then checks the modules' hashes and that nothing under the copy's scope is left. A timeout control kills a copy's child mid-suite and checks that the copy restores the module and sweeps its database. A failed-sweep control makes the sweep fail during an interruption: the copy must exit 1 and say the cleanup failed, never report it as clean. Each copy has a scope of its own (`s` and eight hex digits), and every run token and control template name of the copy carries it; a process with no scope uses `r` tokens, so no scope is a prefix of them. The owner sweeps only names under its copy's scope. An unrelated-names control creates another copy's template and suite database and an unscoped run's template while a copy runs, and checks that the owner's cleanup leaves all three (the control then drops them itself). An observation-failure control makes the owner's wait on a copy fail once the copy's suite child has started: the owner still ends the copy's process group, restores the modules and sweeps the scope, then raises that failure. Every connection the harness itself opens (probes, checks, sweeps, controls) is bounded: 10 s to connect and 30 s per query, and these bounds win over any timeout parameter in DATABASE_URL, which is removed from the URL. Each connection is also closed within 5 s: if `end()` does not finish in time, the socket is destroyed and a named teardown error is raised. A stalled-close control gives a connection an `end()` that never finishes and checks that error and the destroyed socket. Once a copy's group is gone, its owner runs the inventory, the scoped sweep and the verification as three separate steps, and names each one's failure. A failed inventory never skips the sweep. A failed-inventory control kills a copy mid-suite while it has a database of its own, then makes the owner's first inventory fail. The control checks that the only failure raised is that named inventory failure, and that nothing is left under the scope. Further cleanup rules:
  - A control's own expected and asserted rejection is left out of the stop handler's verdict. An interruption control at the point `expected` sends SIGTERM right after such a rejection, and the copy must still exit 143. When the exclusion was removed in one local check, the copy exited 1 instead.
  - The sweep also ends a running `CREATE DATABASE` of a control template under the run or scope. Those CREATEs carry no run application name, so the sweep matches them by their query text.
  - A process group counts as alive only while one of its processes is not a zombie (state Z in `/proc/<pid>/stat`). No control exercises this.
  - The unrelated-names control records each fixture name before it sends the CREATE, because a read timeout can fire even though the server commits it. If a CREATE fails with 42P04 (the name already exists), the name is taken off that list, so teardown never drops a database this run did not create. Ending the setup backend is a step of its own: if it fails, the failure is named and the drops still run. In teardown it first ends the setup connection's backend. Then, on a fresh connection, it drops every name it attempted, one by one. Any drop failure is named and raised after the control's own failure.
  - After the owner kills a copy, the copy has 5 s to close, whether the owner's deadline killed it or a SIGINT/SIGTERM reached the owner's stop handler. If it has not closed by then, the shutdown is reported as failed instead of being waited on. A stalled-close-on-stop control covers this. A copy starts a nested copy whose close never comes, then gets SIGTERM. The copy must exit 1 within 60 s, name the unclosed copy, and leave nothing under either scope. In one local check, the stop path did not start the bound: the copy then hung until its owner's 90 s deadline, and the control failed.
  - Before a copy spawns a copy of its own, it reserves that copy's scope with its owner (`RESERVED <scope>`). The line is written with `fs.writeSync` on fd 1, so it is in the pipe before the spawn starts. A `process.stdout` write to a pipe can be asynchronous, so the harness does not rely on one. Every copy, and every process a copy starts, carries its lineage: the scopes of all its owners plus its own, in REFLEG_MUT_LINEAGE. In cleanup, before it restores modules or sweeps, an owner kills every process whose lineage names its copy's scope, read from /proc, until none is left, and then sweeps each scope those processes carried along with the reserved ones. This closes the window between a nested spawn and its report. A spawn-window control kills a copy right after it spawns a nested copy and before it reports that copy's group, then checks that nothing runs under the nested scope, the modules are byte-identical, and nothing is left under either scope. In one local check without the lineage kill, the nested copy kept running and the control failed.
  - A reservation-delivery control makes a copy reserve a nested scope and then SIGKILL itself in the same turn, before it spawns anything. The owner must still read the reservation. In this environment the control also passed when the line was written with `process.stdout.write`, so it does not tell the two write methods apart here.
  - Descendant discovery fails closed. Each of these counts as unknown:
    - an unlistable /proc;
    - an unreadable `/proc/self/stat`;
    - a process of this user that started after the owner and whose stat, status or environ cannot be read for any reason other than having ended.

    While anything is unknown, the owner names it as a cleanup failure and never reports a clean shutdown. No live writer was seen in that case, so it still restores the modules and sweeps.
  - Discovery keeps every descendant it has found until that descendant is confirmed gone: no longer found by lineage, and no longer alive (signal 0 fails, or it is a zombie). Every such descendant is signalled each round, and those still alive at the end are returned. Each reported group that is still owned gets a bounded liveness check of its own. A group still present then counts as a known survivor. A copy reports `RETIRED <group>` once it has confirmed one of its groups gone, and owners never signal a retired group again, since its pid can be reused. The kill of a copy also records its cause (`deadline`, `mid-suite`, `nested-database` or `spawned`), and each control asserts the cause it meant to trigger, so a kill at the ordinary deadline cannot pass for the intended observation.
  - Each descendant is tracked by its identity, the start time in its `/proc/<pid>/stat`, and that identity is read again before every signal. If the pid now belongs to a different process, it is dropped and never signalled. If the identity cannot be read, it counts as unknown and blocks the cleanup. The final set comes from one more scan, made after the last wait. At the decision, each saved survivor is checked again, and only exits that are still unconfirmed hold the cleanup back. An identity control uses fake tables and a signal recorder, so no real signal is sent; its failures are tracked through its cleanup like every other control's. It checks that a reused pid is signalled once, before the reuse, and then dropped, and that an unreadable identity is never reported gone.
  - An `OWNED` record carries the start time of its group's leader, as `OWNED <group> <scope> <start>`. Before any relayed group is signalled, whether by the stop handler, the cleanup or a liveness round, the owner reads the leader's identity again. If the id now belongs to another process, the group is no longer the one owned: it is dropped and never signalled. If the leader has gone, or the identity cannot be read or was never reported, the group is not signalled, and its members, which carry the lineage, are ended by lineage. An identity that cannot be read is a named failure. At the decision each kept group is judged again: only a group with no live process left, or whose leader is now another process, is dropped. A live group whose identity cannot be read is a survivor of unknown ownership, and a live group whose leader has gone is a survivor with live members (Linux does not reuse a group's id while a member lives). Either one holds the restore and the sweeps back. Group liveness has three answers: alive, gone or unknown. Only a proven absence counts as gone: an unlistable /proc with a signal-0 check failing other than ESRCH, or a process stat that cannot be read, gives unknown, and a group whose liveness is unknown (the copy's own group or a relayed one) is named and holds the cleanup like a live one. The lineage survivors, found before the group waits, are judged again at the decision by their saved start times: a process that has ended, is a zombie or whose pid is now another process's is dropped; one that is still the same, or whose identity cannot be read, holds the cleanup. No control injects an unknown liveness answer, since the check reads the real /proc. A forged-ownership control runs a copy that relays an `OWNED` record for a group whose `RETIRED` never arrives. It uses a fake process table, and signals go to a recorder. The control checks two cases. When the id has been reused, the group is never signalled. When the identity is unreadable, the group is never signalled, and the failure names it. In one local check with the identity comparison removed, the control failed. A live-group control runs the same relay for a real detached Node timer process (its own group, signalled only by the control's own cleanup; its pid is used only after the spawn is confirmed, and the finally checks the lineage of every copy that acquired a scope, even when that case's assertion failed), again with a fake table and a signal recorder. It checks two cases. When the leader's identity turns unreadable after the first signal, the group is signalled once and never again, and the failure names it as a survivor of unknown ownership with restore and sweeps held back. When the leader is missing from the table while the group still has a live member, the group is never signalled and is named as a survivor with live members, with the hold. In one local check each, dropping either kind of group at the decision made the control fail.
  - Report lines (`RESERVED`, `OWNED`, `RETIRED`) are read only after their newline has arrived, and a trailing fragment waits for the next read. A failed write after the spawn (the `OWNED` line, or a line passed up the chain) ends the wait and is named in the cleanup; nothing is thrown from the output handler. A failed reservation before the spawn is still fatal. No control exercises a split line or a failed write.
  - The known-survivor control's fake survivor uses pid 4999999, which is above any `pid_max`. Its signals go to an injected recorder, while the real cleanup that follows uses real signals. The whole control, including its finally, is tracked, so the stop handler waits for it.
  - In the unrelated-names control's teardown, the setup backend is identified by pid and `backend_start` and ended on a connection of its own. The drops run on a second connection, so a termination that fails or times out never holds them up.
  - The known-survivor control's own cleanup first checks the real process table under the copy's scope. If a real process survived there, it removes only the fake table and fails, naming that process.
  - Some processes can be seen alive after the bounded SIGKILL rounds: one that discovery found, or a direct group that outlived SIGKILL. Such a process may still be writing the shared built modules or the scope's databases. The owner then names those processes, and it holds back the restore and every sweep. The modules and databases stay as they are, for an operator. A known-survivor control checks this. A copy is killed mid-suite, and a fake process table shows a later-started, same-user process under its scope that no kill ends. The control asserts that the survivor is the only failure and is named, and that the mutant and the scope's database were both left in place. Afterwards the control restores and sweeps them itself. In one local check where the restore was not held back, the control failed. Processes that started before the owner, or that belong to another user, cannot be descendants and are skipped; one example is init, whose environ is not readable here. Discovery controls check two cases: a missing process table, and a fake table with an unreadable environ. In both, the scope is never reported gone, and an owner whose discovery is unavailable raises the named failure.
  - A copy reports each copy it owns to its owner with an `OWNED <group> <scope>` line, and the owner passes these lines further up. An owner registers every reported group with its stop handler. In cleanup it ends each reported group, waits until the group is gone, and then sweeps and checks that group's scope. A nested-copy control covers this: a copy owns a nested copy, and the owner kills only the copy's own group once the nested copy has a suite database. The owner's cleanup must still end the nested group and leave nothing under either scope. In one local check without that kill, the nested group stayed alive and the control failed.
  - The harness restores the built modules from the bytes it read at start. So it needs exclusive use of the workspace's build output while it runs: a build or another harness changing those modules at the same time would be undone. The owner's probe of a copy is raced against a release that fires when the copy is killed, closes, or the harness stops. A stalled-probe control gives the owner a probe that never answers, while the copy lingers past an 8 s deadline. The deadline must still kill the copy's group and reach the cleanup, with the modules byte-identical and nothing left under the scope. In one local check, the race was removed: the harness then hung at that control until it was killed from outside. All pass in the author's local run, and no `refdata_acceptance_` or `refleg_inflight_template_` database was left after it.

  It mutates the build only: the page, the catalogue store or the M-4 catalogue mapping. Seven mutants, all killed (author-run, locally):
  - the list shows removed entries;
  - M-4 drops the currency code;
  - M-4 imports a deleted bank as active;
  - the entry page never shows details;
  - LCL is shown as another transfer type;
  - M-4 keeps legacy codes as typed;
  - a removed entry shows as active.

  No mutant is claimed for the id map journey. It reads `legacy_id_maps` directly. A mutant that stopped the merge would make the import itself fail in setup, which the classifier never counts as a kill.
- **Not shown:**
  - majors, degrees and degree groups (M-4 reads no legacy table for them);
  - legacy timestamps on the entry pages;
  - a replay of the import;
  - a real browser check.
