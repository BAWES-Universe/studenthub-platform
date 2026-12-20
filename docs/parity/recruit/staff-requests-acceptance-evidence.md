# A-08 staff requests, stories and My requests: synthetic acceptance evidence

This is synthetic acceptance evidence for the served part of one release row, against fixtures. It is **not release verification**. The remaining legacy behaviour is exclusion EX-08 (the story status workflow). The owner decided EX-08 on 2026-12-20: stories are not in use today, so the workflow is not built in v1, and legacy stories migrate as opaque rows (PR #393 comment 7884498589). A-08's `built` gate is marked done on that basis; its `verified` gate stays open.

## Legacy comparison

Legacy staff `StoryController.php` against what is served:

| Legacy action | Served at | Here |
| --- | --- | --- |
| `list` (status filter, keyword, currency) | `GET /recruit/staff/requests?status=` | `A08_ACCEPT_QUEUE` |
| `view` | `GET /recruit/staff/requests/:id` (the story view is the request's pipeline) | `A08_ACCEPT_QUEUE`, `A08_ACCEPT_STORY` |
| `assign` (`staff_id`) | `POST /recruit/staff/requests/:id/assign` (`recruiterId`) | `A08_ACCEPT_STORY` |
| `active-story`, `all-old-stories` | `GET /recruit/staff/my-requests` and `?state=past`; a lead adds `recruiter=` | `A08_ACCEPT_STORY` |
| `change-story-status`, `is-story-updated` (free story status, activity, time spent, one story at a time) | not served | exclusion EX-08, decided 2026-12-20: not built in v1 |
| `create-story` (splitting a request's headcount into stories) | not served: R2 replaced stories with one pipeline per request | named in EX-08's disposition ("R2 replaced stories with the checked pipeline"), decided 2026-12-20: not built in v1 |

Keyword and currency filters on the legacy list have no counterpart in the served queue. That is recorded here; this suite does not judge it.

## Template

1. **Journey and row:** A-08, staff side.
   - The queue is for staff and the lead. A recruiter's pipeline view covers only the requests assigned to them.
   - Staff and the lead assign recruiters.
   - My requests is the caller's own while they may recruit. The lead may name another recruiter.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - **Database scope:** the fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`, label `a08`). Before setup, a check asserts that it holds no grant and no request.
   - **Cleanup:**
     - Teardown closes the login store's pool and then drops only that database, even if closing fails.
     - In each test, the runtime's and the server's closes are registered as each is created. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Fixtures:**
     - `root` (StudentHub) is the operator organization.
     - People and grants:
       - the lead: admin, subtree, on `root`;
       - staff: staff, subtree, on `root`;
       - two recruiters: recruiter, subtree, on `root`;
       - a candidate: candidate, self, on `root`;
       - a person with no grant;
       - a company owner: org-owner, self, on each test's own company.
     - Each test creates its own company with one store. The owner creates the requests (a draft stays a draft) and moves them through the recruit lane's own store.
     - Assignments are made through the gateway, as a form or as JSON. The recruiter adds a person to the pipeline through the gateway.
   - **Two checks on every 200 answer:**
     - Every page and JSON answer the suite reads through its `shown` helper must answer 200 with `cache-control: no-store`.
     - It must hold no fixture person's email address.
   - **The compared tables:** these seven tables are compared by row count and a hash of every row:
     - `recruit_requests`
     - `recruit_request_events`
     - `recruit_pipeline_cards`
     - `recruit_pipeline_events`
     - `recruit_invitations`
     - `grants`
     - `principals`
5. **Queue** (`A08_ACCEPT_QUEUE`):
   - **The fixture:** one company asks for a draft, "Cashier &lt;A&amp;B&gt;" (open), "Packer" (moved to filling) and "Closer" (closed, cancelled).
   - **The queue:** for staff and for the lead, it has exactly its three fields, and each queued request exactly its nine.
     - The company's rows are Closer, Packer, Cashier, newest first, with the draft left out. Each row has its status, close reason, company, store, headcount 2 and company id.
     - There is no filter and one page.
   - **Filters:**
     - `status=open`, `filling` and `closed` each give exactly that request, and only requests of that status.
     - `status=draft` gives none of the company's requests.
     - `status=lost`, a status given twice, an unknown key and a malformed cursor each answer 400 `invalid_request`.
   - **The HTML queue:**
     - Each row links the request's story, with its title escaped (never raw).
     - A draft is not linked, and the queue links My requests.
   - **The stories:**
     - Staff open each queued request's story. None is assigned yet.
     - `canAssign` is true for the open and filling ones and false for the closed one. Only the open story's HTML has the assign form.
   - **Nothing written:** the compared tables hash the same before and after.
6. **Story and My requests** (`A08_ACCEPT_STORY`):
   - **Before assigning:** staff may assign but not move cards, and no one is assigned. The recruiter choices include both recruiters and staff, and never the lead, the owner, the candidate or the person with no grant.
   - **Assigning:**
     - Staff assign the first recruiter from the story's form. The answer is 303 back to the story.
     - The recruiter and the first assignment time are stored.
   - **The recruiter's view:**
     - The story names the recruiter (with their name) and the stored assignment time. `canMove` is true and `canAssign` false.
     - The recruiter adds the candidate to the pipeline (200).
   - **My requests:**
     - It has exactly its seven fields, and each request exactly its eleven.
     - It is the recruiter's own (`mine`, `active`, `seesAllRequests: false`). It lists the request with its assignment time, headcount 2 and cards `{ suggested: 1, contacted: 0, interviewing: 0, offered: 0, placed: 0 }`.
     - The `past` tab is empty.
     - The HTML links the story and shows "1 suggested of 2".
   - **Other recruiters and the lead:**
     - The second recruiter's own list is empty.
     - The lead reads the first recruiter's list by `recruiter=`: not `mine`, with the recruiter's name and `seesAllRequests: true`. The page title names whose requests they are.
   - **Reassigning:**
     - Staff reassign the request to the second recruiter (200). The new recruiter is stored and the first assignment time is kept.
     - The first recruiter's story read answers 404, and their list is empty. The second recruiter's list holds the request.
   - **Closing:**
     - The owner closes the request as fulfilled. It leaves the active tab and is listed under `past` with status closed, fulfilled.
     - Reassigning the closed request answers 409 `request_closed`.
     - Assigning the candidate to another open request answers 409 `recruiter_ineligible`.
     - The compared tables hash the same before and after both refusals.
7. **Denied** (`A08_ACCEPT_DENIED`). The fixture assigns the first recruiter to the test's request.
   - **The company owner, the candidate and the person with no grant:**
     - The queue, the story, their own My requests and another recruiter's list each answer exactly `404 {"error":"not_found"}` as JSON.
     - As HTML each answers 404, and the request's title does not appear.
     - An assignment answers the same JSON 404.
   - **Recruiters:**
     - A recruiter's queue answers the same 404.
     - The second recruiter and staff naming the first recruiter's list each answer the same 404.
     - The second recruiter cannot open the first recruiter's story (404).
     - A recruiter's assignment, even of their own request, answers the same 404.
   - **Signed out and unknown sessions:** the queue, the story and My requests each answer exactly `401 {"error":"unauthorized"}`.
   - **Writes from another site:** a staff assignment from another origin, or from this origin marked cross-site, answers exactly `403 {"error":"origin_rejected"}`.
   - **Nothing written:** the compared tables hash the same across all of these, and the request keeps its recruiter.

## Mutation harness

`node packages/db/test/recruit-staff-requests-acceptance-mutations.mjs` (needs `DATABASE_URL` and a built tree).

**How each mutant is run:**
- Each mutation rewrites one built module, and must bind exactly once.
- The named test is then run alone.
- The module is restored before the next mutation.

**What counts as a kill:** the child exits normally with status 1, exactly one test fails (the named one), and its TAP block says `failureType: 'testCodeFailure'` with an `AssertionError`. That error must carry the mutant's pinned message.

**Controls:**
- The unmutated suite and the restored suite must each report `# pass 3`.
- A control breaks the fixture's empty-database check. It must fail as `hookFailed` and is not counted as a kill.

| Mutant | Test | Pinned assertion |
| --- | --- | --- |
| queue drafts | QUEUE | staff: every company's requests, newest first, drafts left out |
| queue the oldest request first | QUEUE | staff: every company's requests, newest first, drafts left out |
| accept a filter given twice | QUEUE | the queue refuses status=open&status=closed |
| print a title's markup raw in the queue | QUEUE | each row opens the request's story, its title escaped |
| offer to assign a closed request | QUEUE | they may assign it unless it is closed |
| restart the assignment time on a reassignment | STORY | the first assignment time kept |
| reassign a closed request | STORY | a closed request cannot be reassigned |
| assign someone who is not a recruiter | STORY | only a recruiter or staff member can be assigned |
| keep a closed request in the active tab | STORY | a closed request leaves the active tab |
| count contacted people as suggested | STORY | the person suggested of the two needed |
| tell a recruiter they see every request | STORY | the person suggested of the two needed |
| let a recruiter read another recruiter's requests | DENIED | second GET another recruiter's requests: not found |
| show recruiters the queue | DENIED | a recruiter GET the queue: not found |
| let anyone assign | DENIED | owner assigns: not found |
| accept a cross-site assignment | DENIED | an assignment from a cross-site fetch with this origin: refused |

**Run:** 15/15 killed, and the control was not counted.
