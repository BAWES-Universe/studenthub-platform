# A-23 webhooks: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures: assertions on the page's HTML and JSON answers and on stored rows. It is **not release verification**, not a browser check and not proof of webhook delivery. The release row A-23 stays open in the release matrix until the separate release check signs it off.

## Template

1. **Journey and row:** A-23, the webhooks page (legacy staff `WebhookController`, "Manage Webhook as Admin"). It is served at `GET /communications/webhooks` (HTML and JSON). `POST` there creates, updates, removes or test-calls a webhook by its `action` field. It is for the operator admin only.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. `WEBHOOK_SIGNING_KEY` is set in the gateway's env where a journey needs calls to be sent (a canonical base64 key of 32 bytes), and left unset or malformed where it checks the not-sending path.
   - **Database scope:** the fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `webhooks_acceptance_`, label from `WEBHOOKS_ACCEPT_RUN`, default `a23`).
     - It is created on the `DATABASE_URL` server and proven new and empty (no grant, no webhook) before it is migrated.
     - Every fixture write, the login store and the gateway use it.
     - This scopes the suite's own connections. It is not a claim about anything else on that server.
   - **Cleanup:**
     - The database's drop is registered the moment the database exists.
     - Teardown closes the login store's pool and then drops only that database, even if closing fails.
     - In each test, every gateway runtime's close is registered right after the runtime is created, and the server's close right after the server is created. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Fixtures:**
     - `root` (the operator organization);
     - one operator admin (`admin`, subtree, on `root`), made once in `before()`, because only one root admin can exist (`one_root_admin_grant`);
     - the denied callers listed below.
     - Each journey creates its own webhooks on endpoints that carry the suite's tag and a fresh suffix, so it passes alone.
     - Webhooks are written only through the page's own forms: the create form, and the edit, remove and test forms in a webhook's row, parsed from the HTML (inputs and the selected option of each select). Refusal cases change field values on those parsed forms.
     - No fixture SQL writes webhooks or calls.
5. **Create** (`WEBHOOKS_ACCEPT_CREATE`):
   - **The page:** it shows the title and the new-webhook form. Without a signing key it says "Calls are not sent from this environment: no signing key is set. They stay queued." The empty create form is `event` empty, `endpoint` empty and `method` POST. Its event list is legacy's event names, each once, in order.
   - **Creating:** the admin creates a webhook with a padded endpoint whose host is in capitals and whose query holds `&` and `<c>`, method `put`. The answer is 303 back to the page.
     - The stored row equals, literally: the event, the endpoint as the URL parser writes it (host in lower case, `<c>` percent-encoded), method `PUT`, version 1, no legacy id, the admin as creator and last changer, not removed, update time equal to creation time.
   - **JSON:** the same webhook (id, event, endpoint, method, version 1, not removed, created and updated at the same Kuwait minute, both by the admin's name, no legacy id); status `ok`, not sending, the maximum attempts, methods POST and PUT, no calls and no signing keys.
   - **The row:** it starts with the event, the escaped endpoint, `PUT`, who set it up and changed it and when, "No calls yet" and an edit form; it has no signing key and no test button. The edit form carries exactly the stored values and version 1.
   - **The same endpoint for another event** is a second webhook (303).
   - **Refusals:** each answers 400 with its message:
     - an event not on the list, and no event: "Choose an event from the list.";
     - an `http://` endpoint, `localhost`, a private address (`10.1.2.3`), an `.internal` name, a user name and password, a `#` part, and an endpoint over 2048 characters: the endpoint message;
     - the `GET` method: "The method must be POST or PUT.";
     - the first webhook again, typed in capitals: "A live webhook already sends that event to that endpoint.".
   - **JSON caller:** a duplicate from a JSON caller answers 400 `{ "status": "invalid", "field": "duplicate" }`.
   - **Malformed forms:** each answers 400 `{ "status": "invalid", "field": "form" }`: an extra field, a repeated field, an unknown action, an edit with no version, a body over 20 KB, and a non-form content type.
   - The compared tables (below) hash the same before and after all of these.
6. **Edit and remove** (`WEBHOOKS_ACCEPT_EDIT_REMOVE`):
   - **Editing:** the admin edits a webhook's event, endpoint and method through its edit form (303). The stored row keeps its id, creator and creation time, is at version 2 with the new values and a later update time, and nothing is stored for the old endpoint. The page's edit form now carries version 2.
   - **Stale forms:** the version-1 edit form answers 409 with "Another admin changed this webhook after you opened the form. Nothing was saved; review it and try again.", and the page shows the webhook as it is now. The version-1 remove form answers 409 (JSON: `{ "status": "conflict", "field": "stale" }`). The compared tables hash the same.
   - **Duplicate edit:** editing it onto a neighbouring live webhook's event and endpoint answers 400 with the duplicate message. The compared tables hash the same.
   - **Removing:** the current remove form answers 303. The row is kept, never deleted, at version 3, removed by the admin at its last update. JSON shows it removed at version 3. Its page row is exactly the values, who and when, "Removed" and "No calls yet", with no edit, remove or test form, under the "Removed" heading, after the live webhooks.
   - **Refusals after removal:** an edit of the removed webhook and removing it again answer 400 with "That webhook has been removed and cannot change."; an edit of an unknown id or a malformed id, and removing an unknown id, answer 400 with "That webhook no longer exists.". The compared tables hash the same.
   - **Reuse:** the removed webhook's event and endpoint can be created again (303); the removed one stays on record beside the new live one.
7. **Test calls** (`WEBHOOKS_ACCEPT_TEST_CALL`):
   - **With a signing key:** no warning is logged; the page has no not-sending notice and shows the webhook's signing key, which equals `webhookKey(master, id)` in base64url; JSON says sending and gives the same key.
   - **Queuing:** a test from the row's form answers 303; a test as JSON answers 201 with the call's id. Two calls are stored, each literally: the webhook and its version 1, event "Test event", a `test:` key, the body `{ event: "Test event", occurredAt, data: { test: true } }`, pending, 0 attempts, due at once, no claim and no result yet, queued by the admin, not finished.
   - **The log:** JSON lists both calls, newest first (the JSON test's id first), each pending, 0 attempts, no result, marked as a test. The page row shows "Latest calls (2)" and each call as "Test event (test)", "Queued", "0 of 5" and "Not tried yet".
   - **Refused tests:** after the webhook is removed, a test of it answers 400 with the removed message; a test of an unknown or malformed id answers 400 with the unknown message. Nothing is queued (compared tables hash the same). The removed webhook shows no signing key on the page or in the JSON.
   - **Without a key:** the same database through gateways with no key, a malformed key and a 16-byte key: only the malformed ones log `webhook_signing_key_invalid`, and no log line holds the key. Each page says calls are not sent and shows no signing key or test button; JSON says not sending with no keys. A test answers 400 with "Calls are not sent from this environment (no signing key is set), so a test call would never go out." (JSON `{ "status": "invalid", "field": "not_sending" }`), and nothing is queued: no call ever exists for that webhook.
8. **Denied paths** (`WEBHOOKS_ACCEPT_DENIED`):
   - **Who is denied:**
     - signed out;
     - an unknown session;
     - a person with no grant;
     - a candidate;
     - operator staff (`staff`, subtree, on `root`);
     - a recruiter over `root`'s subtree;
     - a company's admin (subtree on a company under `root`);
     - an admin without the subtree (company admin, self scope, plus `root` staff, self scope).
   - **What they get:** for each of them, reading, creating, editing, removing, test-calling, creating from another site and `DELETE` all answer 404 with the same bytes as the signed-out page ("Not found", nothing of the suite's webhooks). JSON answers 404 `{ "status": "not_found" }`.
   - **The admin from another site:** create, edit, remove and test each answer 403 `{ "status": "forbidden" }` from another origin, as a cross-site fetch and with no origin.
   - The compared tables hash the same before and after. For the admin, `DELETE` answers 405, and the same remove from the page's own origin is then taken.
9. **Compared tables:** `comms_webhooks`, `comms_webhook_deliveries`, `grants` and `login_sessions`. Each is compared whole and unfiltered: the row count and an order-independent hash of every row's text. The claims above about unchanged storage cover these tables only.
10. **Still needed:**
    - a real browser check of the page and its forms, now in `comms-admin-browser-evidence.md` (synthetic);
    - delivery itself (the worker sending, signing, retrying and giving up calls) is covered by the existing webhook delivery tests, not this suite;
    - product events that queue calls (none exist yet; the two legacy rows were retired by the owner on 2026-12-06, SHU-858);
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-comms-webhooks-acceptance.test.ts` (tokens `WEBHOOKS_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- **Mutations:** `packages/db/test/comms-webhooks-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - **Each run:** a fresh migrated database for each child, and a fresh run name (`WEBHOOKS_ACCEPT_RUN`). The child is the suite file itself (not a `node --test` runner), killed with SIGKILL at 300 s. After it ends, the harness waits for this run's `CREATE DATABASE` statements, terminates any left, fails loudly if one still runs, and drops the run's databases.
  - **Interrupted runs (SIGINT or SIGTERM):**
    - A mutant is armed and written in one turn of the event loop: its restore is registered before the bytes change and the write is synchronous. The signal handler runs only between turns, so it sees either the original module or the mutant with its restore armed, never a write in flight.
    - The handler sets `stopping` and puts the mutated module back first. Every step checks `stopping` before it starts anything new (a mutant, a run's database, a suite child), so nothing starts after the signal.
    - It then waits for the work already under way (every run, mutant and control is tracked); each stops at its next check and drops its own databases in its finally. A cleanup step that fails is named and raised, never swallowed.
    - Acknowledging the signal (`SIGNAL … acknowledged`) is separate from a clean stop. The handler then verifies the cleanup: no cleanup step failed, the armed module holds its original bytes again, and the server has no database of this process's runs or their suites. Only then does it print `CLEANUP verified` and exit 130 or 143. Otherwise it prints `CLEANUP FAILED`, naming each failed step and each database left, and exits 1.
    - **Interruption controls:** a copy of the harness sends itself SIGTERM during its first mutant at three points: just before the mutant is written, just before a run's database is created, and just before a suite child starts. Each must exit 143, print the handler's line, start no suite child after a signal at the write or the create, leave every built module byte-identical to its sha256 before the run, and leave no database of the harness's own. A negative check (the handler not waiting for work under way) left the run's database behind and fails this control.
    - **Interruption before a nested copy starts:** a fourth point, `snapshot`, makes a copy run one nested control itself and send itself SIGTERM while that control takes its database snapshot, just before it would start its own copy. `stopping` is checked again right before the spawn, so the copy must start no nested copy (no `NESTED` line), stop clean (exit 143) and change nothing. Without that recheck the nested copy started, and the control would fail.
    - **The parent owns each copy's cleanup:** a copy runs detached (its own process group) and is killed with its group at 300 s. Before starting it, the parent keeps the original bytes of every built module. Whatever happens, in a finally it kills the copy's group (the suite child the copy started included), writes back any module whose bytes differ, and sweeps the copy's databases (its runs' by its pid, its suites' by the run names it printed, waiting for in-flight CREATE DATABASE first). A failed step is named and raised. Each copy is tracked like a run, and an interrupted parent's check for leftover databases covers each copy's pid. Checked locally: with the copy's timeout cut to 1.9 s, it was killed while its mutant was written and its suite child and both databases existed. The parent failed the control, and afterwards every module matched its pre-run sha256, the suite process was gone and no database was left.
    - **Cleanup-failure control:** the same copy, interrupted while a suite child runs, with the run's database drop made to fail. It must exit 1 (not 143), acknowledge the signal, not report the cleanup as verified, print one line naming the failed drop and the database it left, and still leave every built module byte-identical. The parent's cleanup of the copy then drops that database.
  - **Classifier:** the exact failure classifier from #934, with the error text and the built suite line pinned. A mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error is the targeted assertion, raised on its line.
  - **Gates and controls:** the unmutated suite passes 4/4; each journey runs alone, unmutated, as exactly one passing test; a failing setup is reported as a hook failure and not counted as a kill; a `CREATE DATABASE` that outlives termination fails the cleanup (its poll clears the holder transaction's `pg_stat_activity` snapshot before each count, so a create that starts after the first poll is still seen).
  - **With #1082's helper:** the suite (4/4) and the whole harness (12/12, every control, the three interruption points included; checked at amend-2) also pass locally with #1082's `helpers/isolated-import-database.ts` at 464325a0 (the drop handed over before CREATE DATABASE) applied over this head, which covers the early database-creation window.
  - **Results:** twelve mutants, all killed (author-run, locally):
    - the service lets operator staff manage webhooks;
    - a write from another origin is taken;
    - a private address is taken as an endpoint;
    - the method is not normalized;
    - an edit ignores the version its form was made from;
    - a stale form is answered 400, not 409;
    - a removal does not record who removed it;
    - a test call is queued with no signing key;
    - a removed webhook can be test-called;
    - a test call is answered 200, not 201;
    - the call log loses the test mark;
    - a removed webhook keeps its signing key.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-comms-webhooks-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/comms-webhooks-acceptance-mutations.mjs`: 12/12 killed
- No product source, routes, wiring, packages, migrations or matrix rows changed. No production data, credentials or hosts are used.
