# O-03 A company owner's edit page: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-03 stays "built" in the release matrix until the separate release check signs it off.

It follows the O-05 and O-06 evidence in this folder and uses GPT's strict mutant verdict, with each mutant pinned to its expected assertion. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-03, `/organization/:orgId/edit`. A company's owner opens the company's details. The registry name is read-only. They change one field at a time (common name, Arabic name, description, Arabic description, website) through a preview and a confirm.
2. **Revision:** main at `d97b78e4`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points:** these run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set to 32 random bytes. They are HTML only:
   - `GET`/`HEAD /organization/<org>/edit[?saved=<field>]`
   - `POST /organization/<org>/edit/preview`
   - `POST /organization/<org>/edit/confirm`

   Cookie sessions are in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `org_edit_acceptance_`. The helper registers the drop as soon as the database exists and proves the database is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. Each test's gateway registers its cleanup before the login runtime is acquired: the runtime's close is queued the moment it exists, before the gateway is built, so a later setup failure cannot leak it; resources close in reverse order and every step runs. The suite asserts it starts with no grant and no profile.
   - **Organizations:**
     - root is StudentHub, the operator;
     - Sultan Co (registry name "Sultan Trading W.L.L.") sits under root, with its sub-company Sultan Kids;
     - Outside Co is another company under root;
     - Gone Co has a row in `organization_deletions`.
   - **Sultan Co's profile:** the common name is "Sultan Co", the Arabic name is "سلطان", the description is "Retail <stores> & cafes.", there is no Arabic description, and the website is `https://sultan.example`. The other companies each have a profile with their own name and website.
   - **Readers:**
     - Sultan Co's owner, with a subtree grant (also an owner of Gone Co);
     - a second owner scoped to Sultan Co itself;
     - StudentHub staff and admin;
     - Sultan Co's recruiter and finance user;
     - Outside Co's owner;
     - a person holding a candidate grant.
   - **Authorization under test** is only the real wiring:
     - the page opens through the navigation's org-owner context;
     - the write goes through the profile safe write, where `organizationOwnerDecision` (an owner grant on the company itself) runs inside `PostgresOrganizationProfileStore`.
6. **Normal path** (`ORG_EDIT_ACCEPT_NORMAL`):
   - **The page:** for both owners, `<main>` is matched whole. It shows the registry name read-only and one form per field holding its current value, with the description escaped. HEAD answers 200, `no-store`, with no body. The seven watched tables (listed below) hash unchanged after opening the page.
   - **A change:**
     - The owner previews a new website. The review is matched whole: field, current value and new value. It carries the change and the seven token fields, and the seven watched tables hash unchanged after the preview.
     - Confirming answers 303 to `/organization/P/edit?saved=website`, `no-store`.
     - The profile then holds the new website, with every other field unchanged. `authorization_mutation_audit` holds one `organization.profile.safe_write` row.
     - The page shows "Saved. Website: https://sultan.test" and the new value in its form.
   - **Replay:** confirming the same token again answers 409 "The company changed while you were reviewing." The seven watched tables hash unchanged after the replay.
   - **Two owners:** each owner previews a different Arabic description. The second owner confirms first. The first owner's now stale confirm gets the same 409, and the second owner's value stands. The seven watched tables hash unchanged after the stale preview.
   - **Watched tables,** compared by hash: `organization_profiles`, `authorization_mutation_audit`, `organizations`, `organization_deletions`, `principals`, `grants` and `login_sessions`.
7. **Denied paths** (`ORG_EDIT_ACCEPT_DENIED`):
   - **Same 404 page:** each of the following gets 404 with the same bytes as a company that does not exist. That page is pinned once from staff's answer for an unknown company.
     - StudentHub staff and admin, the recruiter, the finance user, Outside Co's owner and the person, on Sultan Co's page;
     - the self-scoped owner on Sultan Kids;
     - Sultan Co's owner on Outside Co and on Gone Co (deleted);
     - staff on the operator's own page;
     - an unknown company, and two malformed company ids.
   - **Previews:** staff, admin, the recruiter, finance and Outside Co's owner previewing a change get that same 404. So does the owner's preview for Gone Co.
   - **Observed, not judged here:** Sultan Co's owner, with a subtree grant, can open Sultan Kids' edit page, which answers 200 with its registry name and forms. The write still refuses a preview with the same 404, because only an owner grant on the company itself may write its details.
   - **Sign-in:** signed out and an unknown session get the same 401, on the page and on a preview.
   - **400 "The change wasn’t saved":**
     - the query strings `?x=1`, `?saved=legal_name` and `?saved=website&saved=website`;
     - a preview of the legal name, a missing value, an extra field, a 2,001-character value and a JSON body.
   - **Cross-site:** a cross-site preview gets 403 "This change must be made from StudentHub itself."
   - **Tampering with a token:**
     - the token with a changed value gets 409;
     - a form naming another company gets 400;
     - the token posted to Sultan Kids' confirm gets 409;
     - Outside Co's owner using it gets 404;
     - the other owner of Sultan Co using it gets 409.
   - **Other methods:** PUT and DELETE get the same status and body as an unknown route.
   - **Nothing changed:** the seven watched tables hash unchanged across the denied test.
8. **Switched off** (`ORG_EDIT_ACCEPT_OFF`): without `SAFE_WRITE_SIGNING_KEY`, the profile write is not wired.
   - The owner still sees the details, with "Editing is unavailable right now." and all ten inputs and buttons disabled.
   - A preview answers 503 "Editing unavailable".
   - The seven watched tables hash unchanged across the test.
9. **Existing paths, run unchanged:** `apps/gateway/test/organization-edit-page.test.ts`.
10. **Observed in the mutation run:**
    - Making `organizationProfileStateDecision` always true does not let the stale preview through. The safe write also compares the token's `expectedBeforeDigest` with the current value, so the stale confirm is still refused. That mutant is equivalent, and it is left out.
    - A token posted to another company's confirm is refused by the token check (409) before the owner check.
11. **Still needed:**
    - a decision on whether a parent company's owner should get a sub-company's edit page at all (observed above);
    - legacy parity against legacy's company edit screen on real rows;
    - the imported data shape;
    - an Arabic reader and a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-org-edit-acceptance.test.ts` (tokens `ORG_EDIT_ACCEPT_*`), in the existing `test:db` group by its name.
- **Mutations:** `packages/db/test/org-edit-acceptance-mutations.mjs`.
  - **What counts as killed:** all of these must hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - the failure carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the empty-database check in `before`) and checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - keep the old value when a profile exists;
    - keep the website in the description column;
    - open the page in the recruiter's context;
    - show an empty saved value;
    - review against the wrong current value;
    - let an owner of any company write its details;
    - accept a cross-site change;
    - accept any query string;
    - take a form naming another company;
    - answer signed-out callers as not found;
    - leave editing on without a safe-write key.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-org-edit-acceptance.test.js`: 3/3, and each test passes alone
  - `DATABASE_URL=… node packages/db/test/org-edit-acceptance-mutations.mjs`: 11/11 killed, control not counted
  - 0 leftover `org_edit_acceptance_%` databases
- No product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.
