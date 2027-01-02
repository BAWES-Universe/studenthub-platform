# U-01 context home: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row U-01 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7609320075), in the same shape as the C-02 and U-07 evidence. Linear: SHU-951. The comms lane picked this row from the release matrix and reserved it in `contracts/reservations.md`. This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** U-01, the context home. A signed-in person opens `/workspace`, sees the organizations and roles they hold, and selects one of them with `org_id` and `role`.
2. **Revision:** `d97b78e4` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Route: `GET /workspace`, with no query (the list) or with exactly `org_id` and `role` (a selection), as JSON and as a page.
   - It runs through `createGatewayServer` over `createRuntimeLoginFromEnv`, with cookie sessions in `login_sessions` and grants, organizations and deletions in PostgreSQL. The navigation is the production wiring: `createContextNavigation` with the organization reader and the deletion store.
   - The unreachable-database check uses a second runtime gateway pointed at the same database name on 127.0.0.1 port 1, where no PostgreSQL listens. That URL drops any `host`, `hostaddr` or `port` query parameter copied from `DATABASE_URL`, so it cannot reach a live database.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store and the gateway use only that database's exact URL.
     - Teardown closes the login store and drops the database in a `finally`, so the database is dropped even if setup or the close fails.
     - Nothing in the shared database is read or written.
   - **Cleanup:** each gateway registers its cleanup the moment a resource is acquired: the login runtime's close right after it is created, before the gateway is built, then the server's close. The steps run in reverse order, every step runs, and the first failure is rethrown.
   - **Organizations:**
     - Alpha, whose name carries markup, an ampersand and quotes;
     - Child, under Alpha;
     - Beta;
     - Private;
     - Gone, deleted before the run;
     - Late, deleted during the normal journey and used by nothing else.
   - **People, each with a session:**
     - Noor: candidate and staff at Alpha (Alpha only, not its child), recruiter at Beta, staff at Gone;
     - Lina: staff at Alpha with its subtree, and staff at Late;
     - Sara: admin at Private;
     - Omar: no grant.
   - There is also an unknown session and a signed-out visitor.
6. **Normal path** (`CONTEXT_ACCEPT_NORMAL`):
   - **The list:**
     - Noor's JSON is exactly `{ contexts: [Alpha candidate, Alpha staff, Beta recruiter], active: null }`, in name order. Gone and anything of anyone else's are left out.
     - Each context carries the organization's id and stored name, and the role.
     - JSON answers are `no-store` with `Vary: Accept`.
   - **The page:** "Your workspaces" lists the same contexts in the same order, with each href and name escaped and none current. Workspaces is the current page. The raw markup, Gone and Private do not appear.
   - **Each selection:**
     - The JSON keeps the same list. Its `active` is the selected context.
     - The organization card is `{ kind: "not_applicable" }` for a candidate. For staff it is the `staff` view, and for a recruiter the `employer` view, of that organization only (its id, no parent, its registry name).
     - The page title is "<Role> workspace". Only that option is current. The intro reads "You’re viewing StudentHub as <role> at <escaped name>."
   - **Subtree:** Lina's list is Alpha staff, Child staff and Late staff. Selecting Child shows it with Alpha as its parent.
   - **No grant:** Omar's JSON is `{ contexts: [], active: null }`. The page says "No workspaces assigned" and links to his profile.
   - **Revocation:** once Beta is revoked, Noor's very next request for it gets 403 `context_forbidden`. The list drops it, and her Alpha staff selection still works. Granted again, Beta can be selected.
   - **Deletion:** once Late is deleted, Lina's list drops it on the next request, and selecting it gets 403.
7. **Denied paths** (`CONTEXT_ACCEPT_DENIED`):
   - **Sign in:** signed out and an unknown session get the same 401 sign-in page, byte for byte, for the list and for a selection. As JSON they get `{"error":"unauthorized"}`.
   - **Malformed selections:** each gets 400 `invalid_context_selection` as JSON. As a page it gets the same "This workspace isn’t available." page as a refusal. The cases are:
     - an organization only;
     - a role only;
     - a repeated organization;
     - a repeated role;
     - an extra parameter;
     - an empty organization;
     - an empty role;
     - upper-case keys;
     - two organizations.
   - **Forbidden selections:** each gets 403 `context_forbidden` as JSON, and the same unavailable page, which names no organization. The cases are:
     - Noor selecting Private as admin, and as staff;
     - Alpha as admin;
     - Beta as staff;
     - Child as staff and as candidate (no subtree grant);
     - an unknown organization;
     - a role that does not exist;
     - Gone;
     - Omar selecting Alpha;
     - Sara selecting Alpha;
     - Lina selecting Beta.
   - **Other methods:** POST, PUT, DELETE, PATCH and HEAD on `/workspace`, and GET on `/workspace/`, each get 404 with the same bytes and content type as the gateway's wildcard for that method.
   - **Unreachable database:** the list and a selection get 503 `{"error":"context_unavailable"}` as JSON. As a page it is the private "We couldn’t load that just now." page, with no organization.
   - **What is compared:** every row of `grants`, `authorization_mutation_audit`, `organization_deletions`, `login_sessions` and `organizations`, whole and unfiltered (`row::text`), is the same before and after the denied checks. No other table or side effect is compared. Each answer is checked only for the status and the response fields named above (body, content type, cache and vary headers where listed).

## Output and run

- **Test:** `packages/db/test/postgres-shell-context-home-acceptance.test.ts` (tokens `CONTEXT_ACCEPT_*`). Its `postgres-` name puts it in the serial `npm run test:db` group. Both files are listed in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/shell-context-home-acceptance-mutations.mjs`.
- **Tools on the home page (added 31 Dec 2026):** `packages/db/test/postgres-shell-workspace-tools-acceptance.test.ts` (tokens `TOOLS_ACCEPT_*`) reads the home of 14 people in 21 workspaces, opens every tool listed and expects 200, checks that a tool left out is refused, and repeats it with work and the catalogue off and with each served part of the gateway missing in turn. Mutations: `packages/db/test/shell-workspace-tools-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - Before any mutant, each journey is run alone, unmutated, with the same name filter the mutants use. It must pass as exactly one test, so a mutant is never scored against a journey that already fails on its own.
  - A control run then breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - All 14 are killed:
    - list contexts of deleted organizations;
    - list contexts in grant order;
    - show organization names unescaped in the list;
    - mark no context as current;
    - mark every role at the selected organization as current;
    - show the selected organization's name unescaped;
    - select a deleted organization (all three deletion checks removed together, since each alone is backed by another);
    - accept a selection with an extra parameter;
    - accept an empty organization or role;
    - ignore the resolver's refusal;
    - refuse a missing session as forbidden;
    - show a malformed selection a different page;
    - serve the context home on any method;
    - let the context answer vary by cookie only.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-shell-context-home-acceptance.test.js` gives 2/2, and 2/2 again on a second run. With `--test-name-pattern="^CONTEXT_ACCEPT_NORMAL "` and `"^CONTEXT_ACCEPT_DENIED "` each gives 1/1. Each run is in a new database of its own that is dropped afterwards.
  - `DATABASE_URL=… node packages/db/test/shell-context-home-acceptance-mutations.mjs` gives 14/14 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials or hosts are used.
  - Universe is untouched.
