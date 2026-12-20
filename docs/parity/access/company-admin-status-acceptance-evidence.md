# A-06 company admin, status changes: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, run against fixtures. It is **not release verification**. Row A-06 stays "built" in the release matrix until the separate release check signs it off.

The suite was built by the box (#932). This note and the mutation harness were added afterwards. Neither changes the suite.

## Template

1. **Journey and row:** the staff and admin Company admin page, `/workspace/companies/:orgId/admin`, with `/preview` and `/confirm`. An operator opens a company's admin page, previews a change and confirms it with the single-use token the review page carries.
   - **Rows covered:** A-06, in part. The suite covers the status override from start to finish. For the other fields it covers only which ones the page offers to admin and to staff, and that staff are refused one admin-only field (hourly rate). The tests are `COADMIN_ACCEPT_PREVIEW_STORES_NOTHING`, `COADMIN_ACCEPT_CONFIRM_ONCE`, `COADMIN_ACCEPT_STAFF_LIMIT`, `COADMIN_ACCEPT_DENIED_SCOPE`, `COADMIN_ACCEPT_STALE` and `COADMIN_ACCEPT_ORIGIN`.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(... createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set, over a migrated PostgreSQL database.
   - Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - Each test makes its own company under StudentHub, with a staff member (`staff`, this company only) and an owner (`org-owner`).
   - The admin is the database's root admin (StudentHub `admin`, scope `subtree`). If the database has no root admin, one is made. If its root admin has another scope, setup stops.
   - The confirm form's hidden fields, including the token, are read from the review page's HTML.

## What the journeys assert

5. **Admin page and preview** (`COADMIN_ACCEPT_PREVIEW_STORES_NOTHING`):
   - The admin sees the company's name and "Status: Not set".
   - The page has the status, hourly rate, bonus commission, currency and deletion forms, and an empty status history.
   - A status preview to Active shows the field, "Not set" as the current value and "Active" as the new value.
   - The preview writes nothing to the status override, status events, audit or notification rows.
6. **Confirm once** (`COADMIN_ACCEPT_CONFIRM_ONCE`):
   - The review form carries exactly the field, the company, the value and the seven token fields.
   - Confirming answers 303 back to the company admin page.
   - The confirm writes exactly these rows, with nothing for another company:
     - one override row (Active);
     - one status event (from none to Active);
     - one audit row, keyed by that event's receipt;
     - one `organization.status_changed` notification to the company's owner, with the receipt as its dedupe key.
   - The page then shows "Status: Active" and one "Not set → Active" history line.
   - Replaying the same token answers 409 "The company changed while you were reviewing" and writes nothing.
7. **Staff limit** (`COADMIN_ACCEPT_STAFF_LIMIT`):
   - Staff are offered status and approved to hire. They are not offered hourly rate, bonus commission, currency or deletion.
   - A status change by staff writes one event (none to Under review). Its audit row names the staff member as actor, and the page shows the history line.
   - Staff previewing hourly rate get the gateway's 404. So do staff confirming an admin's hourly rate token. Neither request writes status or commercial terms rows.
8. **Denied** (`COADMIN_ACCEPT_DENIED_SCOPE`):
   - These callers get the 404 page on the page, the preview and the confirm, and write nothing:
     - an admin of another company;
     - the company's own owner.
   - Staff confirming the admin's token get 409 and write nothing.
   - A signed-out preview or confirm gets 401 "Let's get you signed in." and writes nothing.
9. **Stale and concurrent** (`COADMIN_ACCEPT_STALE`):
   - A token reviewed before another change was confirmed answers 409 and writes nothing.
   - Two confirms of different values sent at once give exactly one 303 and one 409. One event, one audit row and the winner's override are written.
10. **Origin** (`COADMIN_ACCEPT_ORIGIN`): a preview or confirm from another origin, or marked `sec-fetch-site: cross-site`, answers 403 "This change must be made from StudentHub itself." and writes nothing.

## Output and run

- Test: `packages/db/test/postgres-company-admin-status-acceptance.test.ts` (tokens `COADMIN_ACCEPT_*`), in the existing `npm run test:db` group. This note doesn't change it.
- Mutations: `packages/db/test/company-admin-status-acceptance-mutations.mjs` (discovered as a DB mutation script).
  - It uses the exact failure classifier from #934. A mutant counts as killed only when all of these hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named journey;
    - the failure is that journey's own `testCodeFailure` with `ERR_ASSERTION`;
    - its error text holds the pinned part;
    - the assertion was raised on the pinned suite line.
  - The suite's assertions have no messages of their own. So each pin is a part of the assertion's own error text plus the built suite line it must be raised on. The line is found by its text, after the journey's own `test(`.
  - A setup failure, a timeout, a signal, a spawn error or another test's failure is not a kill. A control run, whose setup throws, checks this.
  - Before scoring, each journey runs alone, unmutated, filtered by name. It must exit 0 with exactly one passing test.
  - Every run gets a new, migrated database of its own, which is dropped afterwards. The suite signs every write in as the root admin, and the gateway allows one person 120 writes per 10 minutes. On one shared database the harness would hit that limit part way through and fail with 429 for the wrong reason.
  - Fifteen mutants, all killed (run by the author, locally):
    - a status change records no event;
    - the event records the new status as the old one (the database refuses the row, so the confirm answers 503);
    - the change is told to the company's staff, not its owner;
    - the audit row is keyed by the token, not the receipt;
    - the audit row names the company, not the staff member, as actor;
    - a confirm returns to the workspace;
    - a status is shown by its code, not its name;
    - the history shows a change backwards;
    - staff are offered admin-only fields;
    - staff are not offered approved to hire;
    - staff confirm an admin-only field (the gateway relays it, and the service answers 409, not the gateway's 404);
    - the company's owner opens the admin page;
    - a signed-out request reads as not found;
    - another origin is taken;
    - a cross-site fetch is taken.
  - Two more mutants were tried and survive, because another layer refuses the same request. They are left out of the harness:
    - the store's own state check taking a stale confirm (the safe write's digest check still answers 409);
    - the page relaying staff's preview of an admin-only field (the commercial terms service still refuses staff).
  - The concurrency lock is not mutated. Removing it would make the race in `COADMIN_ACCEPT_STALE` depend on timing, not on the code.
- Baseline: one `dbMutationTests` entry in `tools/test-runner/baseline.json`. The suite already had its `dbTests` entry.

## Still needed

- legacy parity: legacy company status values compared with the override and the history. A dormant opt-in (`ORGANIZATION_SNAPSHOTS=imported`) and its synthetic evidence are in `docs/parity/organizations/imported-snapshots-acceptance-evidence.md`; a real legacy copy and the activation gate are still to come;
- a real browser check;
- the operator's sign-off for the release row.

## Approved to hire, commercial terms and deletion

A separate suite, `packages/db/test/postgres-company-admin-terms-acceptance.test.ts` (tokens `COTERMS_ACCEPT_*`), on the same page (`/workspace/companies/:orgId/admin`) and the real gateway. Each change goes from the rendered review page to its confirm form.

- **Database scope:** the suite runs in a database of its own (prefix `access_acceptance_`), which teardown drops after closing the login store and each gateway runtime. Every write the suite causes lands in that database. That covers the fixture people, companies and grants, three currency catalogue rows, a sub-organization, a pay contract and a store, `login_sessions`, `person_request_counts`, `organization_approved_to_hire`, `organization_commercial_terms`, `organization_deletions` and `authorization_mutation_audit`. This is not a claim about anything else on the server. Each check below compares that company's rows in the three company admin tables, and its audit rows for their three operations.
- **Approved to hire** (`COTERMS_ACCEPT_APPROVED`):
  - The company's staff member reviews "Not set" → "Yes", and the preview stores nothing.
  - Confirming answers 303 back to the page. It writes one `organization_approved_to_hire` row (approved) and one audit row for the field, and the page shows Yes.
  - Replaying the same confirm answers 409 with the conflict page and stores nothing.
  - The root admin then reviews "Yes" → "No" and confirms; the row says not approved.
- **Commercial terms** (`COTERMS_ACCEPT_TERMS`):
  - The root admin reviews and confirms the hourly rate (12.5), the bonus commission (7, shown as 7%) and the currency (KWD). That writes one row and one audit row per term. The page then has exactly one text box per term, with that term's id, and its value is the stored value (the id and the value are read from the same box).
  - An empty hourly rate box reviews as "Not set" and clears the stored value to NULL.
  - A non-number rate, a two-letter currency and a currency deleted from the catalogue (EUR) each answer 400 with the refusal page and store nothing.
- **Deletion** (`COTERMS_ACCEPT_DELETE`):
  - A company with a staff member and an owner can't be reviewed for deletion. The answer is 409 "This company can’t be deleted yet" with "People still have access to it.", and nothing is stored.
  - A company that was reviewed while it had no members, and then gained a staff member before the confirm, is refused the same way at the confirm, and nothing is stored.
  - A company with no members reviews with the warning that names it. The confirm answers 303 to `/workspace` and writes one `organization_deletions` row and one audit row whose request ref is the deletion's receipt. Its admin page is then 404, and replaying the confirm is refused and stores nothing.
- **Deletion blockers** (`COTERMS_ACCEPT_BLOCKERS`):
  - A company with no members is given a sub-organization, an active pay contract and an active store (fixture rows). The deletion review answers 409 and names all three reasons in order: "It still has sub-organizations.", "It still has live pay contracts.", "It still has stores." Nothing is stored.
  - After the sub-organization is deleted (an `organization_deletions` row), only the pay contract and the store are named. The pay contract made inactive still blocks. Once it is deleted only the store is named.
  - Once the store is deleted too, the deletion is offered (200, the review page).
- **Denied** (`COTERMS_ACCEPT_DENIED`):
  - The admin reviews a currency change and a deletion while the company has no members. Its staff member and owner are given access afterwards.
  - The staff member gets the unknown-page 404 when they preview the hourly rate, bonus commission, currency or deletion, and when they confirm the admin's currency or deletion review. The owner gets the 404 on the page itself.
  - A foreign-origin or cross-site confirm by the admin answers 403. Nothing is stored by any of these.
  - The admin's own confirm then answers 303.
- **Mutations:** `packages/db/test/company-admin-terms-acceptance-mutations.mjs`, using the #934 classifier, a failing-setup control and a check that each journey passes alone and unmutated (`# pass 1`) first. Thirteen mutants, all killed (author-run, locally):
  - approved to hire is admin only;
  - an empty box is not a clear;
  - any currency code is known;
  - the page loses a stored term (the text box renders empty);
  - a deleted sub-organization still blocks;
  - an inactive pay contract no longer blocks;
  - a deleted store still blocks;
  - the stores reason is not named;
  - a blocked deletion reads as a plain conflict;
  - the confirm skips the blockers;
  - a deleted company returns to its admin page;
  - staff may confirm the admin's deletion;
  - a cross-site change is accepted.
- **Layered refusals, not pinned by one mutant:** the staff previews of the hourly rate and of deletion are refused both by the page (admin-only fields) and by the service's own permission check. Removing either one alone still leaves a 404, so no single mutant can show it and none is claimed.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-admin-terms-acceptance.test.js`: 5/5
  - `DATABASE_URL=… node packages/db/test/company-admin-terms-acceptance-mutations.mjs`: 13/13 killed

## Unavailable states

A separate suite, `packages/db/test/postgres-company-admin-unavailable-acceptance.test.ts` (tokens `COUNAVAIL_ACCEPT_*`), on the same page and the real gateway, in a database of its own (prefix `access_acceptance_`).

- **Database scope:** every write the suite causes lands in that database, which teardown drops. That covers the fixture people, companies, grants and currency rows, `login_sessions`, `person_request_counts`, the company admin tables, `organization_status_events` and `authorization_mutation_audit`. It also covers two table renames that make reads fail; each is put back before its journey ends. This is not a claim about anything else on the server.
- **No signing key** (`COUNAVAIL_ACCEPT_NO_KEY`):
  - A gateway started with `SAFE_WRITE_SIGNING_KEY` shows no notice, and all six change forms are on.
  - A gateway started without the key still opens the page (200) and shows the stored status. It shows "Some changes are unavailable right now.", and every change form's button is disabled; the staff member sees the notice and their two forms, off.
  - Previews of the status, approved to hire, hourly rate and deletion each answer the 503 "Company admin unavailable" page. So does a confirm carrying a review that a keyed gateway rendered.
  - Nothing is stored in the company admin tables, the status overrides or their audit rows.
- **Unreadable status history** (`COUNAVAIL_ACCEPT_HISTORY`): after a status change, `organization_status_events` is renamed away. The page still opens, shows the status, and says "Status history couldn’t be loaded." without listing a change. Once the table is back, the change is listed.
- **Failing operator check** (`COUNAVAIL_ACCEPT_READS_FAIL`): with `grants` renamed away, the page, a preview and a confirm of an earlier review each answer the 503 page, and nothing is stored. Once `grants` is back, the same review confirms and is stored once.
- **Mutations:** `packages/db/test/company-admin-unavailable-acceptance-mutations.mjs`, with the #934 classifier, a failing-setup control and each journey run alone first. Eight mutants, all killed (author-run, locally):
  - the notice is never shown;
  - a form without its service stays on;
  - a preview without its service is a bad request;
  - a confirm without its service is a bad request;
  - an unreadable history is not mentioned;
  - an unreadable history breaks the page;
  - a failing operator check reads as not found;
  - the page's 503 reads as not found.
- **What this does not show:** a gateway without a web origin (the other cause of the notice), and a single service missing while the others work; the gateway wiring offers no way to start it like that without changing product code.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-admin-unavailable-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/company-admin-unavailable-acceptance-mutations.mjs`: 8/8 killed
