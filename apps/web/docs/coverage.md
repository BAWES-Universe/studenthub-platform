# StudentHub coverage and integration map

This is a synthetic product proposal against [5123bb99](https://github.com/BAWES-Universe/studenthub-platform/tree/5123bb99354ba15e0711ef14db1a0d261af1d202). The [legacy inventory, SHU-142](../../../docs/parity/ui-journeys.md) estimates 410 routes and screens across five clients. The [target contract, SHU-235](../../../docs/parity/target-screen-navigation-contract.md) consolidates 382 Section B rows into 77 target families and eight exclusions. Mapping those groups establishes traceability. It does not establish replacement parity.

## What the evidence supports

| Key | Status | Evidence boundary |
| --- | --- | --- |
| C | clickable in preview | 40 target families have a proposed interaction in the [preview](../src/navigation.tsx). Only the named portion is represented. |
| V | verified existing behavior | 28 families point to gateway behavior confirmed in pinned source. Each V links to a relevant handler. These destinations are outside the preview. |
| S | specified in design system | Six families use the proposed interaction patterns below. They remain unbuilt in this preview. |
| D | explicit owner decision | Three families retired under [SHU-213](https://linear.app/bawes/issue/SHU-213). Exclusions are counted separately. |

**Prototype-tested** applies only to individually recorded browser steps in the PR evidence. The C count comes from implementation inspection. **Live-proven** is zero. No gateway, identity provider, storage, bank or staging service participated. Source-confirmed means the named read, command or guard exists at the pin. Availability, grants and deployment are separate questions.

## How to read the matrix

- ID is the target family in SHU-235 §3. Scope abbreviates the target permission. The exact grant, dependencies and server policy in §§1–3 govern. Slice names the owning issue. Selecting a role in preview controls switches synthetic actors. M-01 through M-03 are represented within the Employer branch view. There is no separate manager persona.
- The final column inverts the grouped ledger in §6. Rows are one-based and inclusive. The appendices are [ADM 001–105](../../../docs/parity/ui-journeys/admin.md), [MOB 001–066](../../../docs/parity/ui-journeys/candidate-mobile.md), [WEB 001–069](../../../docs/parity/ui-journeys/candidate-web.md), [EMP 001–051](../../../docs/parity/ui-journeys/employer.md) and [STAFF 001–091](../../../docs/parity/ui-journeys/staff.md). A group can touch several destinations, including retired sub-actions. A dash means no group points to that family.
- S patterns use the shared [components](../src/ui.tsx). Certificates use a labelled list, empty state and receipt inspector. Account and webhook changes require scoped inspection, review, confirmation and a receipt. Reports use period and scope filters, dated totals and keyboard-accessible drill-down to authorized rows. Revenue keeps currencies separate. On phones, details replace the list and return to the initiating record. Apply the bilingual states, accessibility and safe-write rules of SHU-235 §4 to each.

## Screen matrix

### Shared shell

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| U-01 | Effective grant | SHU-91 | C | Role landing queues with actions, no separate dashboard | ADM-B001, MOB-B001..002, MOB-B065, WEB-B032, WEB-B033, WEB-B034, WEB-B061, EMP-B001, STAFF-B001 |
| U-02 | Signed out | SHU-151 | C | Job link → simulated sign-in → requested job | ADM-B006..007, MOB-B054..056, MOB-B057..062, WEB-B001..007, WEB-B034, WEB-B069, EMP-B005..011, STAFF-B014..016 |
| U-03 | Principal | SHU-151 | C | My account → language, appearance, workspace and sign-out | MOB-B053, MOB-B054..056, WEB-B051, WEB-B066, WEB-B067, EMP-B012..013, STAFF-B067, STAFF-B080 |
| U-04 | Principal | SHU-188 | C | Notification feed → authorized record | MOB-B021, MOB-B065, WEB-B033, WEB-B034, WEB-B035, WEB-B063, EMP-B050 |
| U-05 | Thread participant | SHU-186 | D | Retire legacy chat. Keep structured contact outcomes | MOB-B022..023, WEB-B052..053, EMP-B037..038 |
| U-06 | Participant or staff:support | SHU-187 | C | New work or pay query → Support / Cases | MOB-B024..026, WEB-B060 |
| U-07 | Public error | SHU-91 | C | Denied, unavailable, expired and hidden records | ADM-B002..005, ADM-B100, MOB-B063, WEB-B030..031, EMP-B049, STAFF-B030, STAFF-B091 |
| U-08 | Principal with grants | SHU-91 | C | Switch workspace, company and branch | WEB-B033, EMP-B015..016, EMP-B050 |

### Job seeker and worker

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| C-01 | candidate:self | SHU-92 | C | Profile summary and preferences | MOB-B006, MOB-B027..042, MOB-B057..062, WEB-B008..015, WEB-B026..029, WEB-B049 |
| C-02 | candidate:self | SHU-143 | C | Profile → Edit biography and preferred shifts | MOB-B027..042, MOB-B051, WEB-B008..015, WEB-B020, WEB-B022..024, WEB-B026..029, WEB-B069, STAFF-B061 |
| C-03 | candidate:self | SHU-144 | [V](../../gateway/src/profile-records-http.ts) | `/profile/background` and `/profile/records` | MOB-B043..045, WEB-B016..019, WEB-B026..029 |
| C-04 | candidate:self | SHU-145 | C | Profile and application → reuse enrollment evidence by state only | MOB-B046..049, MOB-B066, WEB-B021, WEB-B022..024 |
| C-05 | candidate:self | SHU-146 | [V](../../gateway/src/civil-id-http.ts) | `/profile/civil-id` submission and review state | MOB-B046..049, MOB-B050, WEB-B025 |
| C-06 | candidate:self | SHU-180 | C | Discover → request terms, filters and saved jobs | MOB-B012..013, WEB-B040..041 |
| C-07 | candidate:self | SHU-180 | C | Applications → review, apply, withdraw or accept an offer | MOB-B007, MOB-B012..013, WEB-B042..043, WEB-B064 |
| C-08 | candidate:self | SHU-179 | [C](../../gateway/src/recruit/invitations-http.ts) | Preview: candidate accepts or declines a work invitation. Gateway `/recruit/invitations` remains the wiring target. | MOB-B008..009, MOB-B053, WEB-B036..037 |
| C-09 | candidate:self | SHU-181 | [V](../../gateway/src/recruit/interviews-http.ts) | `/recruit/my-interviews` | MOB-B010..011, WEB-B038..039 |
| C-10 | candidate:self | SHU-169 | C | Shifts → placement and schedule | MOB-B019, MOB-B053, WEB-B055 |
| C-11 | candidate:self + assignment:active | SHU-170 | C | Shift detail → clock and submit hours | MOB-B004, MOB-B016..018, WEB-B056..058 |
| C-12 | candidate:self | SHU-171 | C | Shifts → recorded sessions by job | MOB-B014..015, MOB-B053, WEB-B054, WEB-B056..058 |
| C-13 | candidate:self | SHU-173 | C | Shift or earnings → correction or appeal | WEB-B059 |
| C-14 | candidate:self | SHU-185 | C | Earnings → calculation, payment state and support | MOB-B003, WEB-B044..045, WEB-B062 |
| C-15 | candidate:self | SHU-143 | [V](../../gateway/src/bank-details.ts) | `/profile/bank` → review and confirm | MOB-B052, WEB-B050 |
| C-16 | candidate:self | SHU-148 | S | Profile → certificate list and individual receipt | MOB-B053, WEB-B054 |

### Company and employer

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| O-01 | Invitee or pending org:owner | SHU-161 | [V](../../gateway/src/access/company-registration.ts) | `/companies/register` → registration status | EMP-B005..011, EMP-B047 |
| O-02 | org:member | SHU-159 | [V](../../gateway/src/organizations/overview-page.ts) | `/organization/:id` overview | EMP-B015..016 |
| O-03 | org:owner | SHU-160 | [V](../../gateway/src/organizations/edit-page.ts) | `/organization/:id/edit` → preview and confirm | EMP-B014 |
| O-04 | org:member, owner writes | SHU-162 | [V](../../gateway/src/access/company-team.ts) | `/workspace/companies/:id/team` and invitations | ADM-B043..051, EMP-B019..021, STAFF-B046..048 |
| O-05 | org:member, owner writes | SHU-165 | C | Company and store chooser only. See A-06 for management | ADM-B043..051, EMP-B002, EMP-B017..018, STAFF-B025..028 |
| O-06 | org:owner or staff:org-admin | SHU-167 | [V](../../gateway/src/organizations/notes-page.ts) | `/organization/:id/notes` → history and editor | ADM-B103, STAFF-B034, STAFF-B044, STAFF-B049, STAFF-B057 |
| O-07 | org:member + relationship | SHU-158 | C | Team → assigned workers and coverage | EMP-B002, EMP-B022..023, EMP-B024, EMP-B045..046 |
| O-08 | org:recruiter | SHU-176 | C | Hiring → save draft, review, open, shortlist | EMP-B003, EMP-B032..034, EMP-B036, EMP-B048 |
| O-09 | org:recruiter | SHU-179 | [V](../../gateway/src/recruit/requests-http.ts) | `/recruit/requests/:id/matches` read view | EMP-B022..023, EMP-B032..034 |
| O-10 | org:recruiter | SHU-181 | [V](../../gateway/src/organizations/interviews-page.ts) | `/organization/:id/interviews` | EMP-B032..034, EMP-B035 |
| O-11 | org:recruiter reads, store:manager decides | SHU-172 | C | Timesheets → prepare, return for correction or approve | EMP-B025..031 |
| O-12 | org:finance | SHU-182 | [C](../../gateway/src/pay-contracts-http.ts) | Preview: bilingual contract sheet from a placement, linked into invoices. Gateway `/organization/:id/contracts` remains the wiring target. Binding terms are an open decision. | EMP-B039..040 |
| O-13 | org:finance | SHU-183 | [V](../../gateway/src/billing/invoices-http.ts) | `/organization/:id/transfers` → amounts owed | EMP-B004, EMP-B041..044 |
| O-14 | org:finance + report grant for reports | SHU-185 | C | Invoices → issued lines, payments and dispute. No statement export | ADM-B043..051, EMP-B004 |

### Store manager

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| M-01 | store:manager at storeId | SHU-153 | C | Hiring → selected branch coverage | — |
| M-02 | store:manager at storeId | SHU-158 | C | Team → branch roster | — |
| M-03 | store:manager at storeId | SHU-172 | C | Timesheets → branch decision | EMP-B025..031 |
| M-04 | store:manager at storeId | SHU-169 | [V](../../gateway/src/work/review-pages.ts) | `/store/:id/assignment-changes` | EMP-B002, EMP-B024, STAFF-B081 |
| M-05 | store:manager + relationship | SHU-158 | [V](../../gateway/src/work/store-documents-page.ts) | `/workspace/stores/:id/candidates/:person/documents` | — |

### Staff and administration

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| A-01 | staff:candidate-admin or admin:read-only | SHU-147 | [V](../../gateway/src/routes/profile.ts) | `/workspace/people` → directory and person | ADM-B032..036, ADM-B041..042, ADM-B101, ADM-B104, STAFF-B017..023, STAFF-B041..042, STAFF-B044, STAFF-B057, STAFF-B078, STAFF-B090 |
| A-02 | staff:candidate-admin | SHU-149 | [V](../../gateway/src/person-lifecycle.ts) | `/workspace/people/:id/lifecycle` → warnings and tags | ADM-B032..036, STAFF-B017..023, STAFF-B033, STAFF-B041..042, STAFF-B061, STAFF-B076, STAFF-B077, STAFF-B090 |
| A-03 | staff:candidate-admin | SHU-145 | [V](../../gateway/src/routes/profile.ts) | `/workspace/people/:id/documents` → authorized open | ADM-B032..036, ADM-B102, ADM-B105, STAFF-B017..023, STAFF-B090 |
| A-04 | staff:candidate-admin | SHU-148 | [V](../../gateway/src/reports/id-cards-http.ts) | `/workspace/id-cards` → issue or renew | STAFF-B017..023, STAFF-B088, STAFF-B090 |
| A-05 | staff:org-admin or admin:read-only | SHU-163 | C | Companies → search hierarchy and recent selections | ADM-B043..051, ADM-B101, STAFF-B008, STAFF-B031..032, STAFF-B079, STAFF-B090 |
| A-06 | staff:org-admin | SHU-164 | C | Companies → manage company and store records | ADM-B043..051, ADM-B102, ADM-B103, ADM-B105, STAFF-B025..028, STAFF-B031..032, STAFF-B034, STAFF-B045, STAFF-B046..048, STAFF-B049, STAFF-B069, STAFF-B090 |
| A-07 | staff:org-admin with catalogue capability | SHU-166 | C | Reference data → bilingual labels, archive and restore | ADM-B043..051, ADM-B094..099, STAFF-B024, STAFF-B029, STAFF-B036, STAFF-B037, STAFF-B059, STAFF-B069, STAFF-B090 |
| A-08 | staff:recruiter, recruiting lead assigns | SHU-177 | C | Dispatch → assign. Requests → Applicants → Contact log | ADM-B074..080, ADM-B101, STAFF-B009, STAFF-B012, STAFF-B035, STAFF-B038..040, STAFF-B051, STAFF-B062, STAFF-B090 |
| A-09 | scoped staff:recruiter | SHU-178 | [C](../../gateway/src/recruit/search-http.ts) | Preview: searchable candidate pool with the gateway facets. `/recruit/staff/people` remains the wiring target. | STAFF-B003, STAFF-B007, STAFF-B090 |
| A-10 | staff:recruiter | SHU-179 | [C](../../gateway/src/recruit/jobs-http.ts) | Preview: invite a shortlisted person to one client request, with conflict checks and live status. Distinct from assigning a request to a recruiter. Gateway handlers remain the wiring target. | ADM-B074..080, STAFF-B011, STAFF-B044, STAFF-B050, STAFF-B051, STAFF-B052, STAFF-B058, STAFF-B060, STAFF-B065, STAFF-B066, STAFF-B090 |
| A-11 | staff:recruiter | SHU-181 | C | Applicants → schedule interview. No evaluation editor | STAFF-B082, STAFF-B085, STAFF-B090 |
| A-12 | staff:candidate-admin or scoped work | SHU-171 | C | Dispatch and Attendance → assign, record absence, cover, verify | ADM-B032..036, STAFF-B070, STAFF-B071, STAFF-B072, STAFF-B081, STAFF-B090 |
| A-13 | Staff + staff-work-review | SHU-173 | C | Corrections → review requested hours and resolve | ADM-B021..023, STAFF-B073, STAFF-B087, STAFF-B090 |
| A-14 | staff:self | SHU-171 | [V](../../gateway/src/routes/work.ts) | `/me/work`, `/me/work/leave` and `/me/work/expenses` | ADM-B021..023, ADM-B024..028, STAFF-B002, STAFF-B013, STAFF-B073, STAFF-B075 |
| A-15 | Staff/admin + account-admin | SHU-154 | S | Accounts → session and account controls. Access covers grants | ADM-B011..016, STAFF-B043 |
| A-16 | staff:act-as or admin:act-as | SHU-156 | [V](../../gateway/src/access/staff-view.ts) | `/admin/access/people/:id/view` → timed read-only session | ADM-B011..016, MOB-B064 |
| A-17 | staff:finance | SHU-182 | [C](../../gateway/src/billing/finance-contracts-http.ts) | Preview: contract provenance on payroll and client invoices. Gateway `/finance/contracts` remains the wiring target. | STAFF-B053..056, STAFF-B086 |
| A-18 | staff:finance | SHU-183 | C | Salary inputs → import or enter, preview, submit | ADM-B056..061, STAFF-B053..056 |
| A-19 | staff:finance | SHU-184 | C | Pay runs → approval, file readiness, dispatch and result | ADM-B017..020, ADM-B062..070, STAFF-B053..056 |
| A-20 | staff:finance or admin:read-only + read-settled | SHU-185 | C | Ledger and Receipts → reconciliation and corrective entries | ADM-B017..020, ADM-B021..023, ADM-B062..070, ADM-B071..073, STAFF-B053..056, STAFF-B068, STAFF-B075 |
| A-21 | staff:support | SHU-187 | C | Cases and Follow-up → owner, next step and escalation trail | ADM-B089..090, STAFF-B064, STAFF-B083 |
| A-22 | staff:marketing | SHU-189 | D | Retire legacy email campaign workflow | ADM-B081..084, STAFF-B004..006 |
| A-23 | webhook-admin | SHU-190 | S | Webhooks → endpoint history, test and confirmation | ADM-B085..086 |
| A-24 | staff:reporting or admin:read-only | SHU-193 | S | Operations reports → scoped totals and drill-down | ADM-B024..028, ADM-B074..080, STAFF-B002, STAFF-B010, STAFF-B041..042, STAFF-B043, STAFF-B063 |
| A-25 | staff:reporting or admin:read-only | SHU-194 | S | Statistics → dated comparison and breakdown | ADM-B008..010, STAFF-B010, STAFF-B063, STAFF-B084 |
| A-26 | Export + resource grant | SHU-196 | [V](../../gateway/src/reports/list-exports-http.ts) | `/workspace/lists` → specific country and university exports | STAFF-B010, STAFF-B070 |
| A-27 | admin:platform | SHU-197 | [V](../../gateway/src/platform/integrations-page.ts) | `/platform/integrations` | ADM-B088, ADM-B091 |
| A-28 | admin:platform | SHU-198 | C | Exceptions → triage, escalate, resolve and reopen | ADM-B087, ADM-B089..090, STAFF-B089 |
| A-29 | admin:platform, separate consent grant | SHU-199 | [V](../../gateway/src/platform/events-page.ts) | `/platform/events` → policy and synthetic preview | MOB-B064 |
| A-30 | Staff + candidate-evaluation | SHU-234 | D | Retire legacy question bank and department report | ADM-B037..040, STAFF-B074, STAFF-B085 |
| A-31 | Reporting or read-only + finance projection | SHU-195 | S | Revenue → period, org and currency detail | ADM-B008..010 |

### Grant administration

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| G-01 | admin:grant-admin | SHU-150 | C | Access → role and scope explainer. No version editor | ADM-B092..093 |
| G-02 | admin:grant-admin + target scope | SHU-150 | C | People and Access → invite, preview, revoke or restore | ADM-B092..093, STAFF-B025..028 |
| G-03 | admin:grant-admin | SHU-150 | C | Access → effective permissions. Audit log → receipt | ADM-B092..093 |

### Exclusions and replacements

EX rows are actions within source groups. For exact subrows see §5. S on an exclusion means proposed omission pending explicit disposition.

| ID | Responsible scope | Slice | Status | Destination and limit | SHU-142 source groups |
| --- | --- | --- | --- | --- | --- |
| EX-01 | Product owner | SHU-213 | D | Remove unused discounts and catalogue | MOB-B005, WEB-B047..048, ADM-B052..055, WEB-B065 |
| EX-02 | Product owner | SHU-213 | D | Remove unused wallet | MOB-B020, WEB-B046 |
| EX-03 | Product owner | SHU-213 | D | Remove inspector login. Use reporting grants if needed | ADM-B029..031 |
| EX-04 | Product owner | SHU-213 | S | Omit HTTP cache flush. Keep statistics separate | ADM-B008 sub-action |
| EX-05 | Product owner | SHU-213 | S | Replace legacy credentials with U-02 and audited staff view | ADM-B006..007, MOB-B054..062, MOB-B064..065, WEB-B003..007, WEB-B069, EMP-B005..011, EMP-B050 |
| EX-06 | Product owner | SHU-213 | S | Omit scraper. Use C-05 | MOB-B050 sub-action, WEB-B068 |
| EX-07 | Product owner | SHU-213 | S | Omit Plugn external menu entry | EMP-B051 dead-link register |
| EX-08 | Product owner | SHU-213 | D | Retain opaque story rows. A-08 handles active work | STAFF-B051 sub-action (story/change-story-status), STAFF-B012 active and old story lists |

## Decision history and boundaries

The 4 October 2026 [SHU-213 decision](https://linear.app/bawes/issue/SHU-213) retired unused legacy journeys, including applications, interviews, chat, tickets, staff self-service, campaigns, evaluations and some invitations. It also covered EX-01 through EX-03. The 27 October [SHU-207 decision](https://linear.app/bawes/issue/SHU-207) keeps staff-posted jobs and candidate applications, with brokerage first. Criteria are informational. Introduce no gender or age filtering. Reject writes against closed, draft or unavailable openings. The December brief requests support, delegation and application tracking as new interactions. Historic retirements do not imply absent code at this pin. A-11 is an optional scheduling proposal. The 20 December decision preserves legacy story data as opaque rows without the story workflow. PostHog activation belongs to deployment. The preview sends no analytics.

The [model](../src/model.tsx) uses one focal candidate, placement, shift and pair of financial states per request. This collapses real one-to-many relationships for inspection. [Fixture projections](../src/adapter.tsx) and in-memory receipts are examples. Live queries must use independent identifiers, versions, pagination, scoped totals and authoritative projections. Keep full records and the fixture role switcher out of any deployed client connected to real data.

The preview uses Kuwait time and integer fils for KWD. For SHU-235 §4, carry offset-aware instants, the selected IANA zone, date-only business periods and currency from the server. Keep IDs and numeric values isolated in RTL. Review translated event templates and keyboard return paths after wiring. A timed-out write needs a receipt lookup before retrying. Preserve draft text and require a fresh review on conflict.

## Gateway handoff

Paths below are gateway routes unless prefixed with a hash. Source names are relative to [apps/gateway/src](../../gateway/src). Each paragraph separates source observations from follow-up work.

### Entry, sessions and files

- **U-01, U-02, U-08.** [login-runtime.ts:368–369](../../gateway/src/login-runtime.ts#L368-L369) picks the callback origin's `/profile` only when allowlisted. [web-ui.ts:147–151](../../gateway/src/web-ui.ts#L147-L151) builds `/login/universe?return_to=…` or shows unavailable. [login-application.ts:317–327](../../gateway/src/login-application.ts#L317-L327) checks an exact allowed return and stores it in login state. [Line 414](../../gateway/src/login-application.ts#L414) returns there. The preview simulates ordinary entry and `#/jobs/R-1042` separately. For wiring, keep a fixed allowlisted return and bind a short-lived, single-use internal destination to server login state. Reauthorize the record after callback. On ordinary entry resolve available workspaces. Never pass through arbitrary redirect URLs or take a role from a link. Standalone StudentHub entry must coexist with the credential authority. No Brick account or separate product launch is part of the preview.
- **SHU-91.** [Workspace navigation](../../../docs/workspace-navigation.md) defines `GET /workspace` returning `{contexts, active}` with no selection, even for a single pair. Select via `?org_id=…&role=…`. Invalid selection gives 400, missing session 401, forbidden context 403, unavailable dependencies 503. Keep own-profile access with no grants. Never fall back to an elevated context. The fixture uses sample entry shortcuts. Wiring needs SHU-235's versioned capability and navigation manifest, plus fresh authorization for every resource and command. Replace context on switch, clear prior projections and pending action tokens, and revalidate before showing restored history. Preserve no-store and same-origin CSP. Do not cache signed-in data in a service worker.
- **U-03, U-04.** [access/admin-access.ts:59–71](../../gateway/src/access/admin-access.ts#L59-L71) covers `GET /account` and `POST /account/sign-out-everywhere`. [index.ts:232–234](../../gateway/src/index.ts#L232-L234) handles `GET /notifications`, `POST /notifications/:id/read` and `POST /notifications/read-all`. Replace local session state and activity summaries with those scoped projections. Resolve linked records afresh.
- **C-01–05, C-15.** [index.ts:377–429](../../gateway/src/index.ts#L377-L429) serves the approved own `/profile` projection. [routes/profile.ts](../../gateway/src/routes/profile.ts) connects edits, records, bank and people. Wire approved fields only, keep read-only provenance and use `/profile/edit/preview` then `/profile/edit/confirm` for supported edits. A failed completeness check at [web-ui.ts:507](../../gateway/src/web-ui.ts#L507) cannot establish a missing document.
- **Documents.** [candidate-documents-runtime.ts:21–50](../../gateway/src/candidate-documents-runtime.ts#L21-L50) returns no service when all document settings are absent. Incomplete configuration fails initialization. Wire a server capability for unconfigured storage, verified absence, authorized evidence and transient errors separately. Keep `DOCUMENT_*` settings and credentials on the server. Use the configured store and signed delivery under renewed authorization. A fixture enrollment flag transfers no bytes. Profile-only submission depends on the opening's actual evidence policy.

### Hiring, work and support

- **O-08, A-08.** [requests-http.ts:13–20](../../gateway/src/recruit/requests-http.ts#L13-L20) lists `/recruit/requests?org=…`, `/recruit/requests/new?org=…`, `POST /recruit/requests/create` with `{orgId, request}` and `POST /recruit/requests/:id/transition`. A saved draft sets `request.draft`. Open it with `{to:"open"}`. [pipeline-http.ts:8–12](../../gateway/src/recruit/pipeline-http.ts#L8-L12) separates assignment at `POST /recruit/staff/requests/:id/assign` from card moves. [A-08 evidence](../../../docs/parity/recruit/staff-requests-acceptance-evidence.md) distinguishes the authorized staff queue from `/recruit/staff/my-requests`. Reassignment removes the old recruiter's row. Direct unassigned detail returns 404, signed-out access 401. Dispatch models lead assignment only when separately authorized.
- **C-06, C-07, A-08–11.** [Request applications](../../gateway/src/recruit/request-applications-http.ts#L55-L82) use `/recruit/open-requests`, `?applied=1`, and `POST /recruit/open-requests/:id/apply` with `{}`. Replays return 200 and the same application ID with `created:false`. Respect `canDecide` on `/recruit/requests/:id/applications`. A decision posts to `/recruit/request-applications/:id/accept` or `/reject`. The [database test](../../../packages/db/test/postgres-recruit-request-applications.test.ts#L101-L120) maps acceptance to a contacted card and filling request. That transition establishes neither message delivery nor placement. Keep [native job applications](../../gateway/src/recruit/jobs-http.ts#L7-L15) under `/recruit/jobs` separate. A suggestion, application, shortlist, communication attempt, offer, acceptance and placement each need a server mapping. The preview's single progression cannot be posted verbatim.
- **C-10–13, O-11, M-01–05, A-12–14, A-21.** [Work handlers](../../gateway/src/routes/work.ts) span `/work/assignment`, `/work/track`, `/work/history`, `/work/appeals`, `/work/logs` and `/work/corrections`. Store selection uses `/workspace/my-stores`. Roster and file delivery use `/workspace/stores/:id` descendants, decisions use `/store/:id/time-approvals`. Bind to an active placement, store and day. The preview hands verified shifts to finance. Absence cover needs a separate assignment. A support case needs its own scoped record, ownership history and resolution. [Staff messaging](../../gateway/src/comms/staff-messages-http.ts) has distinct send and delivery history. Logging an attempt sends nothing.

### Directories, access and assistance

- [index.ts:256](../../gateway/src/index.ts#L256) and [routes/profile.ts:15](../../gateway/src/routes/profile.ts#L15) serve `/workspace/companies` and `/workspace/people`. The 535 fixture directory entries exercise lookup and hierarchy. Directory visibility confers no workspace or data grant. Use [organization pages](../../gateway/src/organizations/pages.ts) and [access handlers](../../gateway/src/routes/access.ts) for scoped reads and writes. G-01–03 map to `/admin/access/catalogue`, `/admin/access/people/:id`, preview and single-use confirmation. Separate organization administration, grant administration and candidate access.
- Employer represents several scenarios. Live navigation must separate org recruiting, store-manager decisions and org finance, each granted independently. Delegate preparation cannot entail approval, publishing or billing. The support and operations fixtures likewise need separate scope checks. An admin role conveys no implicit recruiting or payroll authority.
- [Assistant](../src/Assistant.tsx) proposes actions, records human approval and executes a draft, saved jobs or review list. Cancellation and revocation invalidate pending actions. Wiring needs actor and delegator IDs, exact scope and record versions, expiry, revocation checks on execution, idempotency and durable receipts. Keep manual controls available. Never delegate payment approval, invoice issue or private export.

### Money

- [Billing handlers](../../gateway/src/routes/billing.ts) include `/finance/contracts`, `/finance/transfers`, `/finance/bank-files`, `/finance/bank-results` and `/finance/settled`. [Own pay](../../gateway/src/billing/pay-history-http.ts#L10-L13) covers paid lines. Pending, late and reversed projections need explicit contracts. Bank-result import is distinct from salary input import. Keep source hours, rate, adjustments, currency, period and versions through independent approval, file readiness, dispatch, acknowledgment and reconciliation. Revalidate late changes. Require an authorized compensating entry for a settled correction. No file leaves the fixture.
- [invoices-http.ts:13–36](../../gateway/src/billing/invoices-http.ts#L13-L36) covers `/organization/invoices/:orgId`, PDF, statements, transfers and finance-only credit by void. Its read policy includes owners and sub-company scope. Reconcile that with O-14's narrower finance context and the requested branch isolation before integration. Do not reuse the void command for partial credits. Billing needs separate provenance, permissions and settlement from salary. Employer data contains only authorized client charges, receipts and credits. Keep bank data, actual salary and margin out of employer projections.

## Outcome gate

[SHU-116](https://linear.app/bawes/issue/SHU-116) requires real recruitment adapters and browser evidence. [SHU-351](https://linear.app/bawes/issue/SHU-351) requires proof that the intended reader sees the result. For each handoff above, pair the UI with its server command and test the next authorized read, a forbidden or stale read, replay and recovery. Check sibling rules, indexed lookups and bounded queries. Resolve major review findings or link follow-up work. The synthetic preview alone cannot close either gate.
