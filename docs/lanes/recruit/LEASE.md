# Recruit lane: lease

**Owner:** Claude (contributor lane, hand-built). **Reviewer:** Codex on the box (cross-family). **Since:** 2026-11-17, base main `016ccd2`.
**Plan of record:** full migration, everything together and pay included, live on 1 Feb 2027 (moved by Khalid on 31 Dec 2026, fallback 1 Mar 2027); verified release candidate on 24 Jan 2027. Recruit code done by 8 to 15 Dec.
**Supersedes:** the box queue rows of PR #412 (never merged; those card ids are not queued and will not be).
**Spec:** recruit inventory `docs/parity/discover-apply-and-recruit.md` (PR #58), decisions of 2026-10-27 (legacy production is the benchmark, nothing a user can do today is removed).

## Paths held by this lease

New, owned outright:
- `packages/recruit/**` (pure domain: statuses, state machines, legacy maps, guards, projections; no package manifest, compiled by the root build and imported by relative path, like `packages/notifications`)
- `packages/db/src/recruit/**`, `packages/db/test/postgres-recruit-*.test.ts` (the db runner discovers `postgres-*` only)
- `packages/db/migrations/0450_*.sql` to `0499_*.sql`
- `apps/gateway/src/recruit/**`, `apps/gateway/test/recruit-*.test.ts`, `apps/gateway/test/recruit-*-mutations.mjs`
- `apps/gateway/src/routes/recruit.ts`, `apps/gateway/src/wiring/recruit.ts`, `apps/gateway/src/contributions/recruit.ts`
- `docs/lanes/recruit/**`, `docs/parity/recruit/**`

Shared seams, additive lines only (one contiguous block each, no other line changed):
- `packages/db/package.json`: one `./recruit` export; `packages/db/src/index.ts`: one `export * from "./recruit/index.js"` line (the root golden equals the union of the areas)
- `apps/gateway/test/db-subpaths.test.ts`: the `recruit` area, its expected exports and the area count
- `apps/gateway/test/wiring-runtime.test.ts`: the recruit application keys and the pool count (the recruit area uses one shared pool, so the count moves by one for the whole lane)
- `apps/gateway/src/routes/index.ts`: one import line and the recruit route entries
- `apps/gateway/test/routes-order.test.ts`: the recruit route names and the new length
- `apps/gateway/src/routes/context.ts`: one optional `recruit` service field
- `apps/gateway/src/login-runtime.ts`: one `wireRecruit` call and its close
- `apps/gateway/src/contributions/index.ts`: `RECRUIT_CONTRIBUTION` in the merge list
- `apps/gateway/src/ui/profile-copy.ts`: recruit navigation label keys only

Lease extension, 2026-11-17 (coordinator, for decision SHU-200 employer document links), additive only:
- `packages/private-documents/src/employer-delivery.ts` (new file beside `staff-delivery.ts`; no existing private-documents line changes), `packages/private-documents/test/employer-delivery.test.mjs`, `packages/private-documents/test/employer-delivery-mutations.mjs`
- `apps/gateway/test/contributions.test.ts` and `apps/gateway/test/profile-kit.test.ts`: the recruit navigation entry and the copy count it moves
- Store-manager sight codes against the access lane's A4 read port (`managedStores(principalId)` on `PostgresAccessStoreManagersStore`), which the recruit wiring passes on the recruit pool; the db test `REC5_STORE_MANAGER` covers own-store sight, sibling and other-company refusal and a revoked store grant
- Paused people (access lane A6, `paused(personIds)` on `PostgresAccessPausesStore`): a required `paused` port on the requests, interviews and request-applications stores hides a paused person from the company and store managers (profile, request page, interviews, applicants); operator staff and the pipeline authority still see them (`REC5_PAUSED`, `REC6_PAUSED`, `REC7B_PAUSED`)

Lease extension, 2026-12-03 (orchestrator, recruit import store), additive only. The recruit lane thread closed on 11-19; the cutover lane builds both sides of the recruit import, one PR per slice with its store and importer together, each reviewed by GPT on the desk (#393):
- `packages/db/src/recruit/import-store*.ts` (new), its two export lines in `packages/db/src/recruit/index.ts`, and the `PostgresRecruitImportStore` name in the recruit area of `apps/gateway/test/db-subpaths.test.ts`
- `packages/db/test/postgres-recruit-import-*.test.ts` (new)
- the next free migrations from 0459 upward, for import keys and digests only (0459: full-timer digest; 0461: request digest)
- Imported rows are history: the import store writes no outbox event, audit row or notice. No other recruit line changes.

Lease extension, 2026-12-03b (orchestrator, recruit import keys and company-level requests; GPT design AMEND on #393 7366653719), additive except where named. The recruit lane thread closed on 11-19; the cutover lane owns this slice:
- migration 0460 (after 0459, full-timer digest): text legacy keys `legacy_request_uuid`, `legacy_suggestion_uuid`, `legacy_invitation_uuid`, `legacy_interview_uuid`, `legacy_evaluation_uuid` beside the bigint ones; `recruit_requests.store_id` nullable only with a legacy request key; `enforce_recruit_request` replaced with null-safe comparisons
- the recruit stores' readers (`packages/db/src/recruit/postgres-recruit-*-store.ts`) join stores with LEFT JOIN, and `store_name` / `store_id` are nullable in their records, in `packages/recruit/src` row and view types and in `apps/gateway/src/recruit/*-http.ts`, where pages show "Company-wide" (`storeText`)
- `person()` gives a store manager no sight of a storeless request; the pipeline refuses `placed` on one (`request_has_no_store`) before the work lane is asked
- `packages/db/test/postgres-recruit-import-*.test.ts` (new), and the two typed helpers in `postgres-recruit-requests.test.ts` and `postgres-recruit-invitations.test.ts` that read `store_name`, and the two gateway mutation needles that quote a store cell (`recruit-interview-detail-mutations.mjs`, `recruit-my-requests-mutations.mjs`)
- Native creation is unchanged and still names a store. Imported rows are history: no outbox event, audit row or notice.

Lease extension, 2026-12-03c (orchestrator, imported recruit history is read-only; GPT design AMEND on #393 7390971541, point 2), additive except where named. The cutover lane owns this slice:
- migration 0462: an imported request (`legacy_request_uuid`) is read-only like a closed one; a native card, application, invitation or job never joins it, and an imported card (`legacy_suggestion_uuid`) sits only on an imported request and never changes; a native interview never joins an imported card; no native note joins an imported request and a note on one is not edited or removed; provenance (each row's legacy key) is fixed at insert on cards, applications, invitations, interviews, jobs and notes, and no card, application or invitation moves onto an imported request (GPT AMEND on #393 7400650075)
- the recruit stores refuse first with their usual answers: the pipeline (add card, move, assign; its page reads `imported` and offers nothing), request transitions, applications (never on the board, no apply or decision), invitations (no invite or change, not in the open-matches queue), interviews (no schedule) and jobs (`request_locked`); `apps/gateway/src/recruit/pipeline-http.ts` shows the imported notice, and `apps/gateway/test/recruit-pipeline-card-detail.test.ts` reads `imported` only on an imported request (a native response keeps its shape); notes (`postgres-recruit-checklist-store.ts`: no add, edit or removal on an imported request; `apps/gateway/src/recruit/checklist-http.ts` and its test: the notes page shows them read-only, with no add or remove and no step left to do); the request page (`apps/gateway/src/recruit/requests-http.ts`, `get` in the requests store) and the interviews page (`#forRequest`) offer no status change or schedule form on an imported request, with tests
- `packages/db/test/postgres-recruit-imported-history.test.ts` (new), and the #836 and R1 import tests now write imported cards on imported requests and expect the refusals
- Native requests and their rows are unchanged. Opening imported history to new work needs its own migration and agreement.

Lease extension, 2026-12-03d (orchestrator, recruit import R2: legacy suggestions and each request's recruiter; GPT design AMEND on #393 7390971541), additive except where named. The cutover lane owns this slice:
- migration 0463: `recruit_pipeline_cards.legacy_digest`, `legacy_status` (1, 2 or 3, matching the stage) and `legacy_at`, present only on imported cards; `recruit_requests.legacy_recruiter_principal_id` (ON DELETE SET NULL) and `legacy_recruiter_at`, present only on imported requests, which carry no live assignee; `enforce_recruit_request` (0462) is replaced so a legacy recruiter is cleared only by that person's deletion (ON DELETE SET NULL)
- `legacySuggestionStage` in `packages/recruit/src/pipeline.ts` is replaced (it had no caller): 1 suggested, 2 withdrawn ("Rejected by company"), 3 offered ("Accepted by company", not a placement), 0 held; `pipelineView` gives each imported card its legacy status and time and no move, and `apps/gateway/src/recruit/pipeline-http.ts` shows them; `packages/recruit/test/pipeline.test.ts` and the gateway card test and its mutation needle follow
- `importSuggestions` / `reconcileSuggestions`, and the legacy recruiter written at insert by `importRequests` (history only, no live assignee, no access; GPT AMEND on #393 7400650075), in `packages/db/src/recruit/import-store.ts`, with their type exports
- `packages/db/test/postgres-recruit-import-suggestions.test.ts` (new); the imported-card fixtures in the 0460 and 0462 tests carry a digest and legacy status

Lease extension, 2026-12-06 (orchestrator, recruit import R4: legacy invitations), additive except where named. The cutover lane owns this slice:
- migration 0464: `recruit_invitations.legacy_digest` and `legacy_status` (1 sent or seen, 2 declined, 3 accepted, matching the status), present only on imported invitations (`legacy_invitation_uuid`); an imported invitation sits only on an imported request and never changes, by any column
- `importInvitations` / `reconcileInvitations` in `packages/db/src/recruit/import-store.ts`, with their type exports; no outbox row, event, card or notice is written
- the invitations store marks a person's invitations on an imported request (`mine`: `imported`) and returns a request's invitations with `imported` (`forRequest` now returns `{ invitations, imported }`); `invitationView` gives an imported invitation no answer and `imported: true` (a native one has no such key); `apps/gateway/src/recruit/invitations-http.ts` shows imported invitations as read-only history and, on an imported request, offers no invite or withdraw (the store already refused both)
- `packages/db/test/postgres-recruit-import-invitations.test.ts` (new), the `forRequest` caller in `postgres-recruit-invitations.test.ts` and the gateway invitations test stub

Lease extension, 2026-12-06b (orchestrator, recruit import R7b: legacy request applications, before R6 because every legacy interview names its application), additive except where named. The cutover lane owns this slice:
- migration 0465: `recruit_request_applications.legacy_digest` and `legacy_status` (0 applied, 1 interview scheduled or 2 accepted shown as accepted, 3 rejected), present only on imported applications (`legacy_application_uuid`); an imported application sits only on an imported request and never changes, by any column
- `importApplications` / `reconcileApplications` in `packages/db/src/recruit/import-store.ts`, with their type exports; no outbox row, event, pipeline card or notice is written
- the request-applications store marks a person's imported application (`application_imported` on the board and one request) and returns `imported` with a request's applications (`forRequest`); `openRequestView` gives an imported application `imported: true` (a native one has no such key); `apps/gateway/src/recruit/request-applications-http.ts` shows imported applications as read-only history to the person and, on an imported request, to staff (no decision was ever offered there)
- `packages/db/test/postgres-recruit-import-applications.test.ts` (new), and the gateway and view tests for applications

Lease extension, 2026-12-06c (orchestrator, recruit import R6: legacy request interviews, after R7b because every legacy interview names its application), additive except where named. The cutover lane owns this slice:
- migration 0466: `recruit_interviews.application_id`, `legacy_digest` and `legacy_status` (0 requested by the company or 1 scheduled shown as scheduled, 2 rejected by staff or 3 cancelled shown as cancelled); `card_id`, `duration_minutes` and `mode` lose NOT NULL, with a shape check that keeps a native interview exactly as before and an imported one free of every native field; an imported interview hangs only on an imported application, never changes, and takes no evaluation
- `importInterviews` / `reconcileInterviews` in `packages/db/src/recruit/import-store.ts`, with their type exports; no outbox row, event, card, evaluation or notice is written
- the interviews store returns `imported` (legacy interviews, paused people hidden from callers who are not internal) with an imported request's interviews (`forRequest`); `apps/gateway/src/recruit/interviews-http.ts` shows them as a read-only section with legacy's labels; `apps/gateway/src/recruit/request-applications-http.ts` names an imported application's later time `legacyUpdatedAt` in JSON
- `packages/db/test/postgres-recruit-import-interviews.test.ts` and `apps/gateway/test/recruit-interviews-imported-mutations.mjs` (new), and the gateway tests for interviews and applications

Lease extension, 2026-12-06d (orchestrator, recruit import R7: the legacy job board, after R9 was found already on main), additive except where named. The cutover lane owns this slice:
- migration 0467: `recruit_jobs.legacy_digest` and `legacy_status` (10 or 0 draft shown as draft, 1 active and 2 closed shown as closed), and `recruit_job_applications.legacy_digest` and `legacy_status` (legacy's status word), present only on imported rows, with no free text and no author on them; an imported job sits only on an imported request, an imported application only on an imported job, a native application never on an imported job; both are read-only by any column, and an application's provenance is fixed
- `importJobs` / `reconcileJobs` / `importJobInterests` / `reconcileJobInterests` in `packages/db/src/recruit/import-store.ts`, with their type exports; no outbox row, event or notice is written
- the jobs store returns `imported` and `legacy_status` on jobs and applications, refuses an edit of an imported job (`request_locked`) and a decision on an imported application (`refused`); `jobView` marks an imported job (`imported`, `legacyStatus`; a native job has no such keys) and never offers it to apply; `apps/gateway/src/recruit/jobs-http.ts` shows imported jobs and applications as read-only history (no edit form, no decision, "In legacy: ...", "Last updated in legacy", `legacyUpdatedAt` in JSON in place of `decidedAt`)
- `packages/db/test/postgres-recruit-import-jobs.test.ts` and `apps/gateway/test/recruit-jobs-imported-mutations.mjs` (new), and the job tests and mutants in `packages/recruit/test` and `apps/gateway/test`

Lease extension, 2026-12-07 (orchestrator, recruit import C1: the legacy request checklist steps, GPT design agreement on #393 7469765789), additive except where named. The cutover lane owns this slice:
- migration 0468: `recruit_checklist_items` takes status `history` (alongside `active` and `deleted`), `legacy_digest` and `legacy_required`; a shape check keeps a native step exactly as before and an imported step history only (never active, never required, sort order 0); an imported step is read-only by any writer and never removed, its provenance is fixed, and only an imported note (a later slice) may name it
- `importChecklist` / `reconcileChecklist` in `packages/db/src/recruit/import-store.ts`, with the `RecruitImportChecklistStep` export; no outbox row, event or notice is written
- `packages/db/test/postgres-recruit-import-checklist.test.ts` (new)


Lease extension, 2026-12-07 (orchestrator, recruit import C2: which legacy checklist steps were ticked on which request, GPT design agreement on #393 7469765789), additive. The cutover lane owns this slice:
- migration 0710: `recruit_legacy_checklist_ticks` (new), one read-only row per legacy note that names a step: the imported request, the imported history step, the note's uuid and a digest, and nothing else (no text, type, time or author); a tick names an imported request and an imported history step only, and no writer changes or removes it
- `importChecklistTicks` / `reconcileChecklistTicks` in `packages/db/src/recruit/import-store.ts`, with the `RecruitImportChecklistTick` exports; no native note, outbox row, event or notice is written
- `packages/db/test/postgres-recruit-import-checklist-ticks.test.ts` (new)
- C3 (read model, same lease): `requestNotes` in `packages/db/src/recruit/postgres-recruit-checklist-store.ts` returns `legacySteps` on an imported request only, and `apps/gateway/src/recruit/checklist-http.ts` shows them on the imported notes page; `apps/gateway/test/recruit-checklist-ticks-mutations.mjs` (new)

Lease extension, 2026-12-11 (orchestrator, recruit import S1: legacy stories as read-only history on the imported card, GPT design agreement on #393 7608575872), additive. The cutover lane owns this slice:
- migration 0711: `recruit_legacy_stories` (new), one read-only row per legacy story: the imported card, that card's imported request, legacy's raw status (0 to 7, Story.php's constants) and `is_old` (0 or 1, a conservative admission rule pending export provenance, not legacy constants), time spent, number of employees, both times, the recruiter as history (ON DELETE SET NULL), and a digest; it names an imported card and that card's own imported request only, no writer changes or removes it except that a deleted recruiter is forgotten, and no raw value moves a card's stage or a request's status
- `importStories` / `reconcileStories` in `packages/db/src/recruit/import-store.ts`, with the `RecruitImportStory` exports; no card, request, pipeline event, note, outbox row or notice is written
- `packages/db/test/postgres-recruit-import-stories.test.ts` (new), and its line in `packages/db/test/helpers/pay-aware-fixture-reset.ts`

Read only: `packages/search/**` (Typesense adapter), `packages/notifications/**` and `packages/db/src/notifications/**` (outbox), `packages/organizations/**`, `packages/pay-contracts/**`, `tools/legacy-import/**`.

Excludes: workflows, `.github/coordinator/**`, `apps/gateway/src/index.ts`, `web-ui.ts`, any payroll path (GPT pay lease), any other lane's package.

## Slices

| Slice | Outcome | Legacy | Migration |
|---|---|---|---|
| R1 | A company raises a request, tracks it with one status convention (draft, open, filling, filled, closed) and an activity list; staff see all requests | `Request.php`, company and staff `RequestController` | 0450 |
| R2 | Staff assign a recruiter and move people through a checked pipeline (suggested, contacted, interviewing, offered, placed, withdrawn), with request checklists; placing hands over to work assignment exactly once | `Story.php`, `StoryController`, `RequestChecklist` | 0451 to 0452 (built) |
| R3 | Staff and employers search people looking for work, server side, with facets; no index key in a browser | staff and company `AlgoliaController` | none (built) |
| R4 | Suggestions to the company (accept, reject) and invitations to people (seen, accept, decline), events to the notification outbox | `Suggestion`, `Invitation` controllers, `cron/every-minute` | 0453 (built) |
| R5 | Employers see the people suggested, invited or assigned to their requests and stores, as legacy (decision SHU-200: documents through signed, audited links) | company candidate views | 0454 (document view audit) |
| R6 | Interviews and versioned evaluations, with internal and shared notes kept apart | `RequestInterview`, `InterviewEvaluation`, `CandidateEvaluation` | 0455 |
| R7 | Job board as legacy: staff publish, people browse and apply once, "My applications"; closed or draft jobs refuse applications (decision SHU-207) | `Job`, `JobInterest`, candidate `JobController` | 0456 (built) |
| R7b | Candidates browse open requests and apply once (as with the job board, company and staff accounts get nothing); the company or the request's recruiter accepts an applicant onto the pipeline (then interviews, R6) or rejects them | `RequestApplication`, candidate and company `RequestController` | 0458 (built) |
| R9 | Full-timer track kept as a second candidate type on the same pipeline (legacy benchmark rule) | `FulltimerController` | 0457 (built) |
| Import | Legacy rows map into the new tables; rows that do not map land in the reconciliation report | all of the above | none |

Individual hirers (R8) are not in legacy and not in this release.

## Rules

- Every commit carries a `Claude-Session` trailer. No card ids in PR bodies.
- Each slice lands as its own reviewable commit range; the PR leaves draft when R1 to R4 pass CI, and stays leased until the lane is released in `contracts/reservations.md`.
- Every recruit write decides inside its own transaction: the caller's grants (and a subject's candidate grant) are read `FOR SHARE`, referenced rows (request, step, card, store, catalogue item, job) are read `FOR SHARE` or `FOR UPDATE`, then the write runs. A revocation or soft delete either commits first and the write is refused, or waits until the write commits. An assigned recruiter keeps authority over a request only while they still hold a recruiter grant. Each store's db suite has a `*_REVOKE_RACE` test built on `packages/db/test/recruit-races.ts`.
- A write that authorises through organization ancestry (requests, interviews) first takes the organization tree lock shared, so a reparent waits for it. Every move forward re-checks the card's subject (candidate grant, or a live full-timer); withdrawing is always possible. No hire is recorded on a closed request, and "placed" is offered for a person only once a work placement is wired. FK `ON DELETE SET NULL` on actors and authors is allowed through the immutability triggers; nothing else moves.
