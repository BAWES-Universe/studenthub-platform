# A-22 marketing campaigns: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The release row stays "built" in the release matrix until the separate release check signs it off. It supersedes the box card's draft (#945, SHU-912). That draft was rebuilt here in a database of the suite's own, with literal rows, whole-table comparisons and a mutation harness.

## Template

1. **Journey and row:** A-22, the UTM half (the email-campaign half was dropped on 2026-10-04). It is served at `GET /communications/campaigns` (HTML and JSON). `POST` there creates, updates or retires a campaign by its `action` field. It is for StudentHub staff only.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - **Database scope:** the fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `campaigns_acceptance_`).
     - It is created on the `DATABASE_URL` server and proven new and empty (no grant, no campaign) before it is migrated.
     - Every fixture write, the login store and the gateway use it.
     - Every write the suite causes lands in that database. That includes the `root` organization the suite creates and the login store's expired-session sweep when a session is written.
     - This scopes the suite's own connections. It is not a claim about anything else on that server.
   - **Cleanup:**
     - The database's drop is registered the moment the database exists.
     - Teardown closes the login store's pool and then drops only that database, even if closing fails.
     - In each test, the gateway runtime's close is registered right after the runtime is created, and the server's close right after the server is created. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Fixtures:**
     - `root` (the operator organization);
     - operator staff (`staff`, subtree, on `root`) and an operator admin (`admin`, subtree, on `root`), one per journey;
     - the denied callers listed below.
     - Each journey creates its own people and campaigns with fresh UTM values, so it passes alone.
     - Campaigns are written only through the page's own forms: the create form, and the edit and retire forms in a campaign's row, parsed from the HTML.
     - Fixture SQL: four `marketing_campaign_clicks` rows for one campaign. They are on the Kuwait day the page itself reports ("as of …"), 29 days ago, 30 days ago and tomorrow, with 3, 2, 5 and 7 clicks.
     - **Kuwait midnight:** the service takes its Kuwait day when each request is served. So the clicks are seeded on the day the page reports, and the page and the JSON are read afterwards and must report that same day. If either reports another day, a fresh disposable campaign is created, seeded on the new day and read again. This happens once at most, since the date cannot change twice in one attempt. The checks run only on a page and JSON read on the day their clicks were seeded for. The reseed path was exercised locally by forcing the first attempt to count as crossed.
5. **Create** (`CAMPAIGN_ACCEPT_CREATE`):
   - **The page:** it shows the title, the new-campaign form, and "Signups: Not available" and "Revenue: Not available" with what each waits on.
   - **Creating:** staff create a campaign whose content holds markup and quotes. The answer is 303 back to the page.
     - The stored row equals, literally: the five UTM values, investment `12.500`, the staff member as creator, an update time equal to the creation time, and not retired.
   - **The row:** it shows the escaped values, `12.500`, 5 recent clicks (today and 29 days ago) and 10 in all (not tomorrow's), and an edit form. The edit form carries exactly the stored values.
   - **JSON:** it gives the same campaign record (`clicks: { recent: 5, total: 10 }`), status `ok`, a 30-day window and the two not-available figures.
   - **A bare campaign:** a campaign with a padded source, an empty content, a blank term and an empty investment is stored trimmed, with nothing for content and term and investment `0.000`. Its row shows dashes and no clicks.
6. **Edit and retire** (`CAMPAIGN_ACCEPT_EDIT_RETIRE`):
   - **Editing:** an operator admin edits a staff member's campaign through its edit form (303).
     - The stored row keeps its id, creator and creation time, and takes the new values and investment `99.125`.
     - Its update time is now later than its creation time. The old campaign value is gone.
   - **Retiring:** the admin then retires it (303). The row is retired at its last update time.
     - Its page row is exactly the values, `99.125`, 0 and 0, and "Retired", with no edit or retire form.
     - It is listed after a live campaign whose name sorts after it.
   - **Refusals:** the old edit form and retiring again each answer 400 with "That campaign has been retired and cannot change.". The compared tables (below) hash the same before and after.
7. **Duplicates** (`CAMPAIGN_ACCEPT_DUPLICATE`):
   - **Live duplicates:** creating the same live UTM values, or editing another campaign into them, answers 400 with "A live campaign already has those UTM values.". The compared tables hash the same before and after.
   - **Empty content and term:** two campaigns without content or term but otherwise equal count as the same, and only one is stored.
   - **Racing creates:** two simultaneous creates of new values give one 303 and one 400 duplicate, and one campaign is stored.
   - **Reuse after retiring:** after the first campaign is retired, its values can be created again. Two campaigns with those values are then stored, the old one retired and the new one live.
   - **Following a link** (`CAMPAIGN_ACCEPT_CLICK`, added with click counting):
     - The campaign's row gives its link, `/?utm_id=<campaign id>`. A signed-out visitor who opens it gets a 302 to `/`, and that page answers 200.
     - Staff then see exactly one more click. An unknown campaign's link also gives the page, and the compared tables hash the same.
     - The other ways a link names its campaign (the legacy id, the UTM values), clicks arriving together, prefetches and a failing count are covered in `postgres-reports-campaigns.test.ts` and `campaigns-http.test.ts`.
     - **A slow count never holds up the visitor.** The click is counted best effort and tried once. The visitor waits at most `CLICK_WAIT_MS` (500 ms) for it and then gets the page anyway; a late outcome, even a failure, is ignored and never retried. In the database each click runs under its own `statement_timeout` (`CLICK_STATEMENT_TIMEOUT_MS`, 2 s), so a click held up there is cancelled (57014), writes nothing and returns its session clean.
       - `campaigns-http.test.ts` ("a slow count never holds up the visitor") holds the count open with a deferred: the redirect comes at the deadline, with one try, the deadline timer cleared, and no unhandled rejection when the count later fails; a count that answers quickly sends the page at once; a count that throws before starting costs nothing.
       - `postgres-reports-campaigns.test.ts` ("a click held up in the database") holds the day's row lock from another session: the click is cancelled near its 200 ms deadline, the count is unchanged, and the one pooled session comes back with no open transaction and no timeout left set.
       - **Clicks never crowd out staff pages.** The store's pool is shared with the staff pages, so at most `CLICKS_IN_FLIGHT_MAX` (2) clicks hold or wait for a session at once; a click past that is dropped, uncounted, before it asks the pool. `postgres-reports-campaigns.test.ts` ("clicks past the cap are dropped") holds a one-session pool: five extra clicks come back `false` at once, only the two capped clicks wait, and they count once the session is free.
       - Mutants, each killed: waiting on the count without a bound; the timer not cleared; a second try; a synchronous throw not caught; no statement timeout in the store; no rollback before the session goes back; no in-flight cap; the cap never released.
       - **An unknown `utm_id` is not matched by its UTM values** (kept on purpose): an id that names no campaign is a stale or mistyped link, and crediting it by values would give the click to whichever campaign holds those values now, possibly a later one reusing a retired campaign's tags. This is the same reason an id still finds a retired campaign.
8. **Invalid forms** (`CAMPAIGN_ACCEPT_INVALID`):
   - **Field messages:** each of these answers 400 with the field's own message:
     - no source;
     - a blank medium;
     - a campaign of 101 characters;
     - a control character in content;
     - a term of 101 characters;
     - a negative investment;
     - four decimal places;
     - ten digits;
     - and an edit with no campaign.
   - **Unknown campaign:** updating an unknown or malformed id, and retiring an unknown id, answer 400 with "That campaign no longer exists.".
   - **JSON caller:** a JSON caller gets `{ "status": "invalid", "field": "invalid_campaign" }`.
   - **Malformed forms:** these each answer 400 with `{ "status": "invalid", "field": "form" }`:
     - an extra field;
     - a repeated field;
     - an unknown action;
     - a body over 8 KB;
     - and a non-form content type.
   - The compared tables hash the same before and after.
9. **Denied paths** (`CAMPAIGN_ACCEPT_DENIED`):
   - **Who is denied:**
     - signed out;
     - an unknown session;
     - a person with no grant;
     - a candidate;
     - a company's admin (subtree on a company under `root`);
     - staff without the subtree;
     - and a recruiter over `root`'s subtree.
   - **What they get:** for each of them, reading, creating, retiring, creating from another site and `DELETE` all answer 404 with the same bytes as the signed-out page ("Not found", no campaign). JSON answers 404 `{ "status": "not_found" }`.
   - The compared tables hash the same before and after.
   - For staff, `DELETE` answers 405.
10. **Origin** (`CAMPAIGN_ACCEPT_ORIGIN`):
    - **Refused writes:** for staff, a create or a retire answers 403 `{ "status": "forbidden" }` in each of these cases:
      - from another origin;
      - as a cross-site fetch;
      - with no origin.
    - The compared tables hash the same before and after. The same create from the page's own origin is then taken and stored once.
11. **Compared tables:** `marketing_campaigns`, `marketing_campaign_clicks`, `grants` and `login_sessions`. Each is compared whole and unfiltered: the row count and an order-independent hash of every row's text. The claims above about unchanged storage cover these tables only.
12. **Still needed:**
    - a real browser check of the page and its forms, now in `comms-admin-browser-evidence.md` (synthetic);
    - signups and revenue per campaign (access and pay lanes);
    - imported legacy campaigns (`legacy_utm_uuid`);
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-campaigns-acceptance.test.ts` (tokens `CAMPAIGN_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- **Mutations:** `packages/db/test/campaigns-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - **Classifier:** it uses the exact failure classifier from #934. A mutant counts as killed only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails;
    - that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`;
    - its error line is the assertion the mutant targets.
  - **Not a kill:** a setup or hook failure, a timeout, a signal, a spawn error or another test's failure. A control run with a failing setup checks this.
  - **Alone gate:** before scoring, each journey runs alone, unmutated and filtered by name, and must exit 0 with exactly one passing test.
  - **Results:** 24 mutants, all killed (author-run, locally, 31 Dec at the click-count amend). The list below names the original twenty; the four click mutants are in `campaigns-acceptance-mutations.mjs` (a visit not counted, a visit counted twice, the tags kept on the address, the page link naming no campaign):
    - recent clicks include the 30th day back;
    - all-time clicks include future days;
    - UTM values are shown unescaped;
    - an empty investment is stored as 1;
    - retired campaigns are not listed last;
    - retiring only touches the update time;
    - a retired row keeps its edit form;
    - an edit of a retired campaign is attempted;
    - a duplicate create is not caught;
    - a required field may be empty;
    - a field may be 101 characters;
    - control characters are taken;
    - an investment may have four decimal places;
    - unknown form fields are taken;
    - a repeated field is taken;
    - any role over the operator's subtree counts as staff;
    - a company's admin counts as staff;
    - staff without the subtree count as staff;
    - another origin is taken;
    - a cross-site fetch is taken;
    - a visit is not counted;
    - a visit counts twice;
    - the campaign's tags stay on the address;
    - the page's link names no campaign.
- **Commands,** with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-campaigns-acceptance.test.js`: 7/7
  - `DATABASE_URL=… node packages/db/test/campaigns-acceptance-mutations.mjs`: 24/24 killed
- The original suite changed no product source. Click counting later added the route, the store method and the link on the page. No production data, credentials or hosts are used.
