# Recruit domain

This directory holds recruitment rules, input parsers and projections. Its public
barrel, [src/index.ts](src/index.ts), re-exports the eleven modules below.
It has no package manifest: the repository [build configuration](../../tsconfig.build.json)
compiles it, and callers use relative imports.

The gateway's [recruit wiring](../../apps/gateway/src/wiring/recruit.ts) imports
domain decisions and supplies them as callbacks to the PostgreSQL stores in
[@studenthub/db/recruit](../db/src/recruit/index.ts). Those stores define their
own structural types; they do not directly import this domain directory.
The HTTP modules import parsers, views and types through the barrel. Consequently,
a pure decision returning true is one part of authorization, not permission to
skip a store's request, subject or transaction checks.

## Modules and actual consumers

The HTTP links name direct gateway consumers. The store links name the adapters
that receive rules through the wiring above, rather than direct domain imports.
The [domain tests](test/) exercise each module independently.

| Domain source | Responsibility and representative exports | Gateway consumer / injected store |
| --- | --- | --- |
| [requests.ts](src/requests.ts) | Request statuses, transitions, grants, field parsing, views and cursors: `parseRequestFields`, `requestCreateDecision`, `requestView`, `decodeRequestCursor`. Also supplies shared `RecruitGrantRow` and `isRecruitId`. | [requests-http.ts](../../apps/gateway/src/recruit/requests-http.ts) / [requests store](../db/src/recruit/postgres-recruit-requests-store.ts); its shared guards and decisions are reused by other modules and wiring. |
| [pipeline.ts](src/pipeline.ts) | Card stages, assignment/lead/recruiter decisions, request-status effects and grouped history: `pipelineAuthority`, `pipelineTransitionAllowed`, `requestStatusAfterPipeline`, `pipelineView`. | [pipeline-http.ts](../../apps/gateway/src/recruit/pipeline-http.ts) / [pipeline store](../db/src/recruit/postgres-recruit-pipeline-store.ts); wiring also shares authority and status rules with requests, invitations, interviews and request applications. |
| [request-applications.ts](src/request-applications.ts) | Open-request browsing, applications, decisions and event descriptors: `parseOpenRequestQuery`, `requestTakesApplications`, `requestApplicationTransitionAllowed`, `openRequestView`. | [request-applications-http.ts](../../apps/gateway/src/recruit/request-applications-http.ts) / [request-applications store](../db/src/recruit/postgres-recruit-request-applications-store.ts). |
| [jobs.ts](src/jobs.ts) | Job board and job applications: `parseJob`, `parseApplication`, `jobCandidateDecision`, `jobStaffDecision`, `jobView`. | [jobs-http.ts](../../apps/gateway/src/recruit/jobs-http.ts) / [jobs store](../db/src/recruit/postgres-recruit-jobs-store.ts); wiring also uses the candidate decision for pipeline subjects, invitations and request applications. |
| [invitations.ts](src/invitations.ts) | Person/staff invitation transitions, acceptance effects, parsing and projection: `invitationTransitionAllowed`, `acceptCardEffect`, `invitationOutbox`, `invitationView`. | [invitations-http.ts](../../apps/gateway/src/recruit/invitations-http.ts) / [invitations store](../db/src/recruit/postgres-recruit-invitations-store.ts); request applications also receive `acceptCardEffect`. |
| [interviews.ts](src/interviews.ts) | Scheduling, evaluations, company/internal-note decisions and separate viewer projections: `parseInterview`, `parseEvaluation`, `interviewCompanyDecision`, `interviewView`, `personInterviewView`. | [interviews-http.ts](../../apps/gateway/src/recruit/interviews-http.ts) / [interviews store](../db/src/recruit/postgres-recruit-interviews-store.ts); wiring also uses the company decision for request matches and request applications. |
| [checklist.ts](src/checklist.ts) | Checklist administration, typed request/card notes and progress: `checklistAdminDecision`, `recruitNotesDecision`, `parseChecklistItem`, `parseNote`, `checklistProgress`. | [checklist-http.ts](../../apps/gateway/src/recruit/checklist-http.ts) / [checklist store](../db/src/recruit/postgres-recruit-checklist-store.ts); invitations reuse the notes decision for staff access. |
| [employer-view.ts](src/employer-view.ts) | Work-relevant profile projection, age and request-link sight: `employerMaySee`, `employerPersonView`, `ageOn`; also the `ManagedStores` type and `NO_STORE_MANAGERS` fallback. | [employer-view-http.ts](../../apps/gateway/src/recruit/employer-view-http.ts), backed by the requests store's `person` read. Wiring supplies the access store's real managed-store port, not the fallback. |
| [fulltimers.ts](src/fulltimers.ts) | Accountless full-time candidates: `parseFulltimer`, `parseFulltimerQuery`, `fulltimerStaffDecision`, `fulltimerNameKey`, `normalizePhone`. | [fulltimers-http.ts](../../apps/gateway/src/recruit/fulltimers-http.ts) / [fulltimers store](../db/src/recruit/postgres-recruit-fulltimers-store.ts); [recruit-fulltimers importer](../../tools/legacy-import/src/recruit-fulltimers.ts) directly imports the parser and name/phone normalizers. |
| [search.ts](src/search.ts) | Staff people-search authorization, query parsing, tokens and facet/result projections: `peopleSearchDecision`, `parsePeopleSearch`, `searchTokens`, `facetView`. | [search-http.ts](../../apps/gateway/src/recruit/search-http.ts) / [people-search store](../db/src/recruit/postgres-recruit-people-search-store.ts). |
| [legacy-maps.ts](src/legacy-maps.ts) | Explicit legacy value translations returning mapped/unmapped results. | The [full-timer importer](../../tools/legacy-import/src/recruit-fulltimers.ts) directly imports `legacyFulltimerGender` and `legacyYesNo`. The other maps are exported and covered by [legacy-maps.test.ts](test/legacy-maps.test.ts); this base has no other external runtime caller of them. |

## Requests, applications and placement

[requests.ts](src/requests.ts) defines `draft`, `open`, `filling`, `filled` and
`closed`. Its explicit transition list permits draft to open/closed, open to
filling/closed, filling to filled/closed, and filled to filling/closed.
Closed is terminal; a close body needs `fulfilled` or `cancelled`.
Native creation requires a store. Imported company-level request rows can have
null store fields; the gateway's [storeText](../../apps/gateway/src/recruit/http-common.ts)
renders these as “Company-wide”.

[pipeline.ts](src/pipeline.ts) defines suggested, contacted, interviewing,
offered, placed and withdrawn cards. Placed and withdrawn are terminal.
Requests accept new cards only while open or filling. The first card moves an
open request to filling; reaching headcount in placed cards moves filling to
filled. The [pipeline store](../db/src/recruit/postgres-recruit-pipeline-store.ts)
calls its placement port inside the transaction for a person hire, keyed by card
ID, and refuses person placement on a request without a store. That no-store
restriction does not apply to full-timer placement; full-timer cards use their
own subject path. The gateway [runtime](../../apps/gateway/src/login-runtime.ts)
passes the work placement port to recruit wiring; the wiring's default port
refuses with `work_unavailable`.

Jobs and requests have distinct application models:

- [jobs.ts](src/jobs.ts): jobs are draft, active or closed; only active jobs take
  applications. Applications move interested to shortlisted/rejected, or
  shortlisted to rejected. The job view presents age/gender criteria as
  information. The [jobs store](../db/src/recruit/postgres-recruit-jobs-store.ts)
  enforces candidate access and one application per person/job.
- [request-applications.ts](src/request-applications.ts): open/filling requests
  take applications, which move once from applied to accepted or rejected.
  The [request-applications store](../db/src/recruit/postgres-recruit-request-applications-store.ts)
  permits the company's request readers or pipeline authority to decide;
  acceptance first requires an open/filling request and an available person
  (the candidate-grant check). In the same transaction it creates a contacted
  card if none exists, advances suggested to contacted, keeps a card already at
  contacted or later, and refuses a withdrawn card, using
  [acceptCardEffect](src/invitations.ts).
  Operator staff can read applications. Its candidate board does not filter
  requests by gender or skills.

## Invitations, interviews and checklist

[invitations.ts](src/invitations.ts) lets the person mark a sent invitation
seen, or accept/decline a sent or seen invitation; staff can withdraw those open
invitations. Acceptance creates a contacted card, moves a suggested card to
contacted, keeps a later card, and refuses a withdrawn card. “Seen” produces no
outbox descriptor; sent/withdrawn address the person, and answers address the
assigned recruiter or inviter.

[interviews.ts](src/interviews.ts) allows scheduling against contacted,
interviewing or offered cards. Only scheduled interviews transition to completed
or cancelled. A first evaluation completes a scheduled interview; a completed
one permits a correction, with an optional expected version to reject stale
forms. Cancelled interviews cannot be evaluated. Internal notes are included
only when `interviewView` is called with internal sight; `personInterviewView`
exposes time, place and outcome without ratings or notes.

[checklist.ts](src/checklist.ts) models admin-maintained English/Arabic steps,
required flags and ordering. A step counts as done when a request note names
it; `checklistProgress` counts remaining required steps. Notes have six explicit
types and may reference a checklist item or pipeline card.

The outbox functions in [invitations.ts](src/invitations.ts),
[interviews.ts](src/interviews.ts), [jobs.ts](src/jobs.ts) and
[request-applications.ts](src/request-applications.ts) return event descriptions.
The corresponding injected stores in the module table persist them; these
domain helpers do not deliver messages.

## Employer view, full-timers and search

[employer-view.ts](src/employer-view.ts) projects work-relevant profile fields,
education, experience and skills; it derives age instead of returning birth
date. `employerMaySee` accepts a non-withdrawn card or invitation link.
The [requests store](../db/src/recruit/postgres-recruit-requests-store.ts)
first establishes company/store/staff access and pause visibility; the
[HTTP application](../../apps/gateway/src/recruit/employer-view-http.ts) then
requires staff sight or that live link. Documents use a separate delivery port
with authorization and audit callbacks. The gateway
[route](../../apps/gateway/src/routes/recruit.ts) attaches candidate documents
when configured; an unwired port is shown as unavailable.

[fulltimers.ts](src/fulltimers.ts) covers people without a platform account:
name keys fold case and spacing, phones normalize punctuation and an
international 00 prefix, and tags/skills/experience are deduplicated.
The [fulltimers store](../db/src/recruit/postgres-recruit-fulltimers-store.ts)
checks duplicate names/phones and archives records rather than deleting their
pipeline history. The [pipeline store](../db/src/recruit/postgres-recruit-pipeline-store.ts)
requires a live full-timer when adding or advancing their card; a full-timer
placement records the hire without a person work assignment.

[search.ts](src/search.ts) provides operator staff/admin/recruiter search,
not general employer search. Its facets are area, nationality, university,
availability, driving licence and gender. The
[people-search store](../db/src/recruit/postgres-recruit-people-search-store.ts)
queries platform PostgreSQL tables for active/open-to-offers people, complete
profiles by default, with disjunctive facet counts. This path does not call the
separate search adapter. `searchTokens` takes at most eight Unicode name tokens;
`facetView` preserves selected values even with zero results.

## Authorization and limits

These are concrete domain guards; the gateway [wiring](../../apps/gateway/src/wiring/recruit.ts)
supplies operator organization IDs and injects them into the stores:

- [requests.ts](src/requests.ts): company staff/admin, owners and recruiters can
  create/read through a direct or covering subtree grant, excluding operator
  target organizations. Company recruiters cannot change status. The staff
  queue requires staff/admin with an operator subtree grant.
- [pipeline.ts](src/pipeline.ts): operator staff/admin assign; an operator admin
  is a lead. A request's assigned recruiter must still have operator
  recruiter/staff eligibility to exercise pipeline authority.
- [jobs.ts](src/jobs.ts): operator subtree staff/admin manage jobs; a candidate
  grant enables the candidate board. [interviews.ts](src/interviews.ts) excludes
  operator grants from the company-side decision, and its actual internal-note
  predicate includes operator subtree recruiters as well as staff/admin.
- [checklist.ts](src/checklist.ts): operator subtree admins maintain steps;
  staff/admin/recruiters read/write notes. [fulltimers.ts](src/fulltimers.ts)
  and [search.ts](src/search.ts) allow those same three operator roles.

The stores are the enforcement boundary: for example, the
[request-applications store](../db/src/recruit/postgres-recruit-request-applications-store.ts)
checks grants under shared locks and locks the request/application/card in its
write transaction. Domain functions alone neither load nor lock grants.

| Source | Selected parser/page limits |
| --- | --- |
| [requests.ts](src/requests.ts) | Title 255, description 5,000, compensation/location 500 characters; headcount 1–10,000; priority 0–10; page size 50. Paired calendar dates must be ordered. Cursors carry a microsecond UTC timestamp and UUID. |
| [jobs.ts](src/jobs.ts) | Page size 25; up to 30 unique skills of 100 characters; application note 2,000; description 10,000; age bounds 14–99 when supplied. |
| [request-applications.ts](src/request-applications.ts) | Page size 25; query text 100 characters; pages 1–999; only the declared query keys, position types and applied flag. |
| [checklist.ts](src/checklist.ts) | Names 100 characters; note text 5,000; sort order 0–1,000. |
| [interviews.ts](src/interviews.ts) | Duration 5–480 minutes, default 30; location 500; each note 5,000; rating 1–5, absent for no-show. Scheduling accepts Kuwait wall-clock or offset instants, no more than 1 day past or 366 days ahead. |
| [fulltimers.ts](src/fulltimers.ts) | Page size 50; name 255; tags 30 × 100, skills 50 × 100, experience 30 × 500; coordinates paired and bounded; birth date from 1900 through the supplied today. |
| [search.ts](src/search.ts) | Page size 25; query text 200; at most 20 distinct values per facet; page at most 400. |

The parsers above reject unknown input keys. HTTP body limits are separate:
[http-common.ts](../../apps/gateway/src/recruit/http-common.ts) provides bounded
JSON/form reading and the same-origin write guard; each HTTP consumer chooses
its body limit.

## Legacy mappings

Unknown legacy values return an explicit unmapped result, retaining the raw value:

- [requests.ts](src/requests.ts): pending → open; started/re_work → filling;
  delivered → filled; finished_by_recruitment → closed/fulfilled;
  cancelled → closed/cancelled.
- [pipeline.ts](src/pipeline.ts): the unused `legacySuggestionStage` helper maps
  suggestion 1 → suggested and accepted (3) → placed. The accepted → placed
  helper is not an approved mapping for the R2 import.
- [checklist.ts](src/checklist.ts): the six recognized legacy note labels map to
  the six note types; generated/other labels remain unmapped.
- [legacy-maps.ts](src/legacy-maps.ts): invitations 1 → sent/seen according to
  the seen flag, 2 → declined, 3 → accepted; interviews 0/1 → scheduled or
  completed when evaluated, 2/3 → cancelled. Job status 0/10 → draft,
  1 → active, 2 → closed; gender 1/2/3/4 → male/female/other/any.
  Compensation and job-interest strings have explicit lookup tables.
  Request applications 0 → applied, 1/2 → accepted, 3 → rejected.
  Full-timer gender 1/2/3 → male/female/other; yes/no 1/2 → true/false;
  null stays unknown for the nullable full-timer maps.

These are executable mappings, not evidence of a live migration. At this base,
the external runtime map caller found is the full-timer importer named in the
module table; the other mappings have unit coverage rather than an inferred
importer integration.

## Verification

Run from the repository root; scripts are defined in [package.json](../../package.json).
Results below describe this documentation change, not live acceptance:

- `npm ci`: passed.
- `npm run build`: passed.
- `npm run typecheck`: passed.
- `node --test dist/packages/recruit/test/*.test.js` (Git Bash, after build):
  passed, 42 tests.
- `npm test`: not run; this README-only change used the focused recruit domain
  suite instead of the repository-wide runner.
- `npm run test:db`: not run; no disposable PostgreSQL instance was provisioned
  for this documentation change.

The root [test runner](../../tools/test-runner/run.mjs) and
[baseline](../../tools/test-runner/baseline.json) define the broader unit,
mutation and database suites. CI and independent review remain PR gates.
