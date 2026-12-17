# Work and hours

This directory holds TypeScript services and ports for placements, candidate work
sessions, employer decisions, appeals, internal staff time, daily stand-up and
staff leave requests and expense claims.
[src/index.ts](src/index.ts) re-exports all twelve source modules; callers use
relative source imports (with `.js` specifiers), rather than a work workspace
package name. The root [build configuration](../../tsconfig.build.json) emits
them under `dist/packages/work`. The [parity notes](../../docs/parity/work/README.md)
record the legacy comparison and settled work rules.

## Modules and callers

The gateway's [work wiring](../../apps/gateway/src/wiring/work.ts) constructs
`PlacementService`, `SessionService`, `DecisionService`, `HoursViews`,
`AppealService`, `StaffTimeService`, `StandupService`, `StaffRequestService` and
`WorkScope` from the barrel. It injects database stores, grants, store-manager scope, IDs and notice
hooks. The table identifies source imports and service calls separately:

| Module / main exports | Callers and adapters |
| --- | --- |
| [common.ts](src/common.ts): dates, IDs, text and grant helpers | Shared by the services. Gateway [HTTP](../../apps/gateway/src/work/http.ts), [person pages](../../apps/gateway/src/work/pages.ts), [review pages](../../apps/gateway/src/work/review-pages.ts), [staff pages](../../apps/gateway/src/work/staff-pages.ts) and [exports](../../apps/gateway/src/work/exports.ts) import helpers through the barrel. [Organization candidates](../../apps/gateway/src/organizations/candidates-page.ts) and [store documents](../../apps/gateway/src/work/store-documents-page.ts) also import `kuwaitDate`. |
| [placement.ts](src/placement.ts): `PlacementService`, `PlacementStore`, `Assignment`, placement parsing and warnings | Work wiring constructs the service; HTTP, person, review and staff pages call it. [Store candidates](../../apps/gateway/src/work/store-candidates-page.ts) and organization candidates import assignment types and `ASSIGNMENT_LIST_LIMIT`. Wiring's `recruitPlacementPort` delegates to `placeFromRecruit`. |
| [sessions.ts](src/sessions.ts): `SessionService`, `SessionStore`, `WorkSession`, location/instant parsing | Work wiring constructs the service; HTTP and person pages call it. Review/staff pages and exports import session types through the barrel. |
| [decisions.ts](src/decisions.ts): `DecisionService`, `DecisionStore`, `WorkScope`, `ManagedStoresPort` | Work wiring constructs service and scope; HTTP and review pages call decisions. `HoursViews` and `AppealService` use the scope. |
| [views.ts](src/views.ts): `HoursViews`, `HoursViewStore`, range/cursor parsers and decision projections | Work wiring constructs views; HTTP, person, review and staff pages call them. Exports import range helpers and view types. |
| [appeals.ts](src/appeals.ts): `AppealService`, `AppealStore`, status vocabulary and cursor parsing | Work wiring constructs the service; HTTP, person and staff pages call it; review pages call removal and restoration. |
| [staff-time.ts](src/staff-time.ts): `StaffTimeService`, `StaffTimeStore`, `isOperatorAdmin` | Work wiring constructs the service; [staff-time pages](../../apps/gateway/src/work/staff-time-pages.ts) call it. [Comms wiring](../../apps/gateway/src/comms/wiring.ts) imports `isOperatorAdmin` directly. Stand-up uses that helper internally. |
| [standup.ts](src/standup.ts): `StandupService`, `StandupStore`, answer/question limits | Work wiring constructs the service; [stand-up pages](../../apps/gateway/src/work/standup-pages.ts) call it and import limits/types. Staff-time pages embed the stand-up UI through that gateway module. |
| [staff-requests.ts](src/staff-requests.ts): `StaffRequestService`, `StaffRequestStore`, operator staff leave requests and expense claims | The module header describes requests by the operator's own staff and review by operator admins (expense reads and reimbursement recording also allow operator finance). Work wiring constructs the service with `PostgresWorkStaffRequestStore` from [postgres-work-staff-requests.ts](../db/src/postgres-work-staff-requests.ts), exported by the [database work entry point](../db/src/work/index.ts). [Staff request pages](../../apps/gateway/src/work/staff-request-pages.ts) and [review pages](../../apps/gateway/src/work/staff-request-review-pages.ts) call it. |
| [payable.ts](src/payable.ts): `PayableWorkSource`, input/lineage types, `PAYABLE_INPUT_VERSION`, `splitSeconds` | [Generation](../payroll/src/generation.ts) imports the input/lineage/source types directly and calls `payableInputs` and `lineage`; [staff generation](../payroll/src/staff-generation.ts) imports the source type and wraps those calls. The database adapter is `PostgresWorkPayableSource`. |
| [legacy.ts](src/legacy.ts): candidate-hour/feedback mapping, placement derivation, day reconciliation | [M-5 candidate importer](../../tools/legacy-import/src/m5-candidate.ts) imports the mapping functions through the barrel. `legacy-staff.ts` imports `legacyInstant` internally. |
| [legacy-staff.ts](src/legacy-staff.ts): staff ID, session, question, answer and hours mapping | [M-5 staff importer](../../tools/legacy-import/src/m5-staff.ts) imports these functions through the barrel. |

Persistence is outside this directory. The database
[work entry point](../db/src/work/index.ts) exports the structurally compatible
stores: placement/session/decision/hours views in
[postgres-work-store.ts](../db/src/postgres-work-store.ts), appeals/payable in
[postgres-work-appeals.ts](../db/src/postgres-work-appeals.ts),
[staff time](../db/src/postgres-work-staff-time.ts),
[stand-up](../db/src/postgres-work-standup.ts) and
[import](../db/src/postgres-work-import.ts). These adapters declare their own
record shapes; they are not imports of this package's service implementations.
Importer mapping and database writing are separate steps.

## Dates, identity and authorization

[common.ts](src/common.ts) defines `WORK_TIME_ZONE = "Asia/Kuwait"`,
`kuwaitDate`, real-calendar `isIsoDate`, UUID/principal validation and bounded
`cleanText`. Candidate work is dated by its start in Kuwait, including a session
that ends after midnight ([sessions.ts](src/sessions.ts)). Timer operations use
the injected server clock; manual instants require an explicit offset or `Z`.

`WorkGrant` has organization, role and scope. Staff roles are `staff`/`admin`;
company roles are `org-owner`/`recruiter`. A grant covers its organization, or a
descendant through `scope: "subtree"`; self scope does not include descendants.
Operator staff means staff/admin on `root` with subtree scope. Operator recruiters
have a separate placement-through-recruit exception. `FINANCE_ROLES` is exported
vocabulary, not a check enforced by `PayableWorkSource`
([common.ts](src/common.ts), [placement.ts](src/placement.ts),
[payable.ts](src/payable.ts)).

[WorkScope](src/decisions.ts) combines current grants, organization ancestry and
managed stores: a manager covers only their store, not company-wide access.
Long-lived scopes reload grants; `forActor` snapshots them for one operation,
then reads ancestry on the transaction's client. Appeal staff operations require
staff coverage, rather than company/manager decision coverage
([appeals.ts](src/appeals.ts)).

Own-person methods such as `mine` and candidate clock operations take the
authenticated person's ID; they do not authenticate it themselves. Gateway
[HTTP](../../apps/gateway/src/work/http.ts) and
[person pages](../../apps/gateway/src/work/pages.ts) resolve that identity from
the session and require same-origin writes. Parsers and typed service arguments
are distinct boundaries: validate untrusted ranges, cursors, coordinates and
placement bodies before calling methods that accept already parsed types.

## Placements and candidate sessions

[PlacementService](src/placement.ts) places a person at a store with inclusive
start/end dates (`null` end is open-ended). Staff place, end/extend, and accept or
reject requests. Company users and managers can request/cancel within their
scope. `placeFromRecruit` also permits an operator recruiter after the recruit
lane's upstream authorization; replaying the same card returns its existing
placement, while reuse for a different person/store is refused.

Placement chooses and records an existing contract using the contract resolver;
it does not create one. Ambiguous matches require an explicit choice. Missing
civil ID, expiry before the start, and no matching contract are warnings.
Placement refuses removed stores, missing people, paused people and overlaps.
The pause check holds the person's access lock in the transaction. A company's
request for a paused person returns `person_not_found`. Shortening a placement
cannot strand later recorded, non-imported sessions; ending today or earlier
cannot strand an open session. These rules and the store ports are in
[placement.ts](src/placement.ts).

[SessionService](src/sessions.ts) provides `today`, `start`, `stop`, `discard`
and `addManual`. Start/stop require location, retain both coordinate pairs and
apply no geofence. Start uses today's active assignment and creates a pending
timer session. Stop/discard name the displayed open session: a stale ID returns
`session_changed`. Discard soft-deletes it. Store conflict handling covers one
open session per person, overlap and the assignment period.

Manual entries require both instants, a strictly later end no later than now,
and an assignment on the start's Kuwait date. They are pending, have no location,
and carry `late_entry`; notes are bounded to 1,000 characters. `WorkSession`
tracks source (`timer`, `manual`, `correction`, `import`), status, locations,
decision, deletion and correction links. Duration is whole seconds supplied by
the store, with `null` while open ([sessions.ts](src/sessions.ts)).

## Decisions, views and appeals

[DecisionService](src/decisions.ts) approves/rejects sessions or days within
`WorkScope`. Only closed sessions in force may be decided. Individual sessions
can be re-decided; day decisions change only pending sessions. Batches validate
all items before applying changes and have `MAX_BATCH = 200` (session input
length is checked before deduplication; day keys are deduplicated first).
Ratings, when present, are integers 1–5; reason/note limits are 255/2,000.
Undo records its own decision and returns the session to pending, with no undo
window. Decision events and notice hooks run in the transaction; re-decision
and undo withdraw the previous notice when applicable.

[HoursViews](src/views.ts) reads sessions in force, supplies cursor pagination,
and computes whole-filter totals separately for approved, pending and rejected
seconds plus open count. `mine`/`mineSession` restrict by person;
`company`/`storeSession` apply company or managed-store scope; `all` and
`staffSession` require operator staff. `personDecisionView` exposes outcome,
reason, time and only a public note; it omits rating. `employerDecisionView`
also includes rating, note visibility and decider. `parseRange` allows up to
366 inclusive dates (the difference must be less than 366 days). Hours pages
contain 100 rows; `parseCursor`/`formatCursor` use `YYYY-MM-DD~uuid`.

[AppealService](src/appeals.ts) allows a person to raise an appeal only on their
own ended, rejected session in force, with no other unresolved appeal on that
session. States are `submitted`, `awaiting_review`, `in_progress`, `resolved`.
The appellant and covering staff can read detail; only the appellant marks
updates read. Staff list, reply and change status; reopening checks for another
open appeal. Reasons on raising an appeal allow 2,000 characters; update title
and detail limits are 255 and 5,000. Appeal lists have a 50-row limit and use
creation-time/ID cursors; optional date filters use `parseRange`.

Staff `correct` replaces a closed session with a new approved session and an
approval decision, keeping the original out of totals; correct the live member
of a chain, not an already replaced one. `addMissing` adds time against an
appeal without replacing existing time. Both require a reason (255), valid
instants, an assignment covering the start date and no overlap. No employer
re-approval or person notification is emitted by these entry operations. Staff
can `remove`/`restore` closed sessions with the checks documented in
[appeals.ts](src/appeals.ts); removal is soft and requires a reason.

## Internal staff time and stand-up

[StaffTimeService](src/staff-time.ts) is separate from candidate placements:
operator staff start/end their own session for today, using server time and
whole minutes. Repeated start returns today's open session. Staff read their
own days; operator admins may read everyone's days and the inactive list.
Days use `parseRange`, have `STAFF_DAY_PAGE_SIZE = 100`, and paginate by work
date/staff ID. Inactive means no session on the specified date, not no closed
minutes. `isOperatorAdmin` requires admin on `root` with subtree scope.

[StandupService](src/standup.ts) lets operator staff answer today's next
unanswered question while their day is in progress. Store insertion checks
working state, question availability, order and one answer per question/day
atomically. Answers preserve the question wording. Operator admins add/edit/
retire questions, read answers by date/staff and list those who answered
nothing. Retirement preserves answers. Question/answer limits are 255/4,000
characters; admin answer pages use `STANDUP_ANSWER_PAGE_SIZE = 100` and a
staff/time/ID cursor. `today` returns at most 100 own answers without a next
cursor.

## Payable projection

[payable.ts](src/payable.ts) defines a read port, not an implementation or a
money calculation. `PAYABLE_INPUT_VERSION` is
`studenthub.work.payable-input.v1`. `PayableInput` groups work by assignment
and inclusive Kuwait-date period, with approved seconds, audit pending/rejected
seconds, an open-session count and the approved session list. Each session
includes correction link, stable lineage root, approval decision and change
time. `PayableWorkSource.lineage` follows a root outside period boundaries to
its current in-force session, which may be absent or no longer approved.
`splitSeconds` formats non-negative safe-integer seconds into hours/minutes/
seconds.

[PostgresWorkPayableSource](../db/src/postgres-work-appeals.ts) implements this
projection: it excludes deleted/replaced sessions, groups assignments that have
sessions in the period, and includes only approved closed sessions in the
approved list. It supports organization/subtree, person and contract filters,
and orders inputs by organization/person/assignment. Neither the port nor this
adapter takes an actor or checks grants: callers must authorize their use.
The type consumers are linked in the module table; this README makes no claim
of a public payable endpoint or live financial acceptance.

## Legacy mapping

[legacy.ts](src/legacy.ts) performs pure row mapping; it does not access a
mirror or write records. `legacyInstant` interprets legacy wall times as UTC+3.
`mapLegacyWorkingHour` refuses open/bad-time/bad-status rows, derives duration
from the endpoints and reports stored-total/date mismatches. It maps legacy
statuses 0/1/2, treats `Manual Log` as manual, and flags missing location on
non-manual rows. `mapLegacyFeedback` skips pending feedback and maps decided
rows; invalid ratings become null with an issue. `derivePlacements` derives
store stretches from logged days, with an optional current store kept open.
`reconcileDays` reports differences between legacy closed seconds/status counts
and supplied platform day totals, without repairs.

[legacy-staff.ts](src/legacy-staff.ts) maps staff sessions, questions, answers
and hours-per-day. `legacyStaffId` accepts positive integer IDs. Sessions with
no stored minutes remain open; otherwise matching `updated_at` is used as the
end, or stored minutes determine the end with `minutes_mismatch`. Questions
are trimmed and bounded; answers preserve copied question/answer text and
report invalid text rather than truncating it. Hours must be whole values
0–24; missing hours are reported rather than defaulted. Staff-principal
resolution and persistence belong to the
[staff importer](../../tools/legacy-import/src/m5-staff.ts), not these mappers.
The [candidate importer](../../tools/legacy-import/src/m5-candidate.ts) likewise
owns ID resolution and decides when to supply the optional current placement.

## Local verification

Run from the repository root. Commands are defined in
[package.json](../../package.json); the direct Node command uses emitted tests
from [test/](test/). Results for this documentation change:

| Command | Result |
| --- | --- |
| `npm ci` | Passed in the isolated worktree. |
| `npm run build` | Passed; emits the work sources and tests. |
| `npm run typecheck` | Passed. |
| `node --test dist/packages/work/test/*.test.js` | Passed: 93 tests, no failures or skips. |
| `npm test` | Not run: the full repository suite was outside this documentation check; the work tests above were run directly. |
| `npm run test:db` | Not run: no disposable PostgreSQL 17 instance was provisioned for this change. Database adapter behavior above is source evidence. |

The existing [mutation harness](test/work-mutations.mjs) exercises work and
gateway rules; it was not run for this documentation-only change. These local
checks do not establish hosted CI or live acceptance. Gateway
[work wiring](../../apps/gateway/src/wiring/work.ts) requires the explicit work
lane enable switch and safe-write configuration before constructing services;
their existence in source does not show that a deployed lane is enabled.
