# A-29 platform events: dormant event bus and synthetic acceptance evidence

This slice builds row A-29 as a **dormant** event bus with every analytics service off, and proves it against fixtures. It is **not release verification**, and it does not switch anything on.

The decisions that would switch analytics on are still open: D-OP1 (whether events leave StudentHub at all) and D5 (which service, Segment or Mixpanel, or neither). The orchestrator gave this row to the comms lane with that default: build the consent-aware bus and the policy page with every sink off, fake sinks in tests only, identifiers only, no ticket or chat text, nothing connected. Enabling stays gated on D-OP1 and D5. This evidence does not approve dispatch, activation or release.

## What is built

- **Bus** (`packages/comms/src/event-bus.ts`):
  - Two registered sinks, Segment (INT-18) and Mixpanel (INT-17), both `enabled: false` and frozen. No adapter is shipped.
  - The events are the legacy webhook events (`WEBHOOK_EVENTS`) except "Test event".
  - An event may carry only `event`, `occurredAt` (ISO UTC to the millisecond) and `subjectId` (a plain id). Personal and free-text fields (name, email, age, gender, university, country, description, ticket and chat text, civil ID, phone and others) are refused by name, case-insensitively; any other field is refused as not allowed. A load-time check proves no field is both allowed and refused.
  - `publishAnalyticsEvent` hands an event to a sink only if the sink is on, has an adapter, and the subject has a consent record. Consent is asked once per event. There are no consent records (`NO_CONSENT_RECORDS`), so by default nothing is ever sent.
- **Page** (`apps/gateway/src/platform/events-page.ts`), `GET|HEAD /platform/events`, page and JSON, for operator admins only:
  - "Analytics is off" notice, both services marked Off and linked to their integration entry, the consent rule, what an event may carry, what is refused by name, and every event.
  - `?preview=<event>` runs a made-up event (fixed time, `example-subject-id`) through the bus and shows each service's result ("Not sent: this service is off"). The page has no form and changes nothing.

## Access

The page is read and previewed on `admin:platform`, which the platform enforces as an admin grant at an operator organization, like A-27 and A-28. The navigation contract once asked for `admin:platform` *with* a consent/event capability for every action. No such capability exists: roles are a closed union, and the grant catalogue has no event or consent entry. The page writes nothing and shows only policy metadata and made-up previews, so the contract now asks for that capability only for writes (switching a sink on, recording consent). Those arrive with decisions D-OP1 and D5, and the slice that builds them owns the capability, its denial journey and its mutant.

## Template

1. **Journey and row:** A-29, served at `/platform/events`. A StudentHub admin reads what the event bus would send, to whom, and under what consent rule, and previews an event.
2. **Revision:** `4b5d9e1` (main when built). The runs below are at the PR head on that base.
3. **Named reviewer:** GPT Dot on #393.
4. **Real entry point:** `createGatewayServer` over `createRuntimeLoginFromEnv`, cookie sessions in `login_sessions`, grants in PostgreSQL, over a migrated fixture. The page service is never called directly.
5. **Fixture:**
   - **Database scope:** the suite runs in a database of its own, made by `packages/db/test/helpers/isolated-import-database.ts` (prefix `events_acceptance_`, or the harness's `ACCEPTANCE_RUN_DATABASE`). Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes, then drops the database in a `finally`. Nothing in the shared database is read or written.
   - Personas: a root admin, operator staff, an admin of a new company under the root organization, a person with no grant, an unknown session and a signed-out visitor.
   - Every table in the suite's database is snapshotted before and after each journey. The gateway's per-person write counter (`person_request_counts`) is left out of the whole-table compare and checked on its own: empty before, and only the admin's refused writes after.
6. **Normal path** (`EVENTS_ACCEPT_NORMAL`): page and JSON, 200, `no-store`, `Vary: Accept`; both services off; consent required with 0 records; exactly the three identifier fields; the refused list; all 37 events. HEAD answers like GET with no body. Nothing is stored.
7. **Preview** (`EVENTS_ACCEPT_PREVIEW`): each of the 37 events previews as its name, the fixed time and the made-up id, and each service reports "not sent: off". Nothing is stored.
8. **Denied paths** (`EVENTS_ACCEPT_DENIED`): operator staff, another company's admin, a person with no grant, an unknown session and a signed-out visitor get the gateway's not-found answer for the page and a preview (page, JSON and HEAD). POST, PUT, PATCH and DELETE get not-found even for the admin. "Test event", a lower-cased or padded event name, an empty preview, any other query key, several previews, a sub-path and `/platform/eventsx` get not-found. A revoked admin loses the page on the very next request and gets it back when the grant is restored. Nothing is stored.
9. **Unit and handler tests:** `packages/comms/test/event-bus.test.ts` (6/6: `EVENT_BUS_DORMANT`, `_CONSENT`, `_FIELDS`, `_VALUES`, `_TIME`, `_NO_SDK`; `_TIME` publishes times that match the pattern but name no instant (month 13, hour 25) and requires a `bad_time` refusal with no consent lookup and no delivery; the last walks the repository and fails on any analytics SDK import or package dependency) and `apps/gateway/test/platform-events.test.ts` (4/4). The gateway wiring and route-order tests pass with the new route.
10. **Still needed:** decisions D-OP1 and D5; a consent store and a real adapter if they say yes; the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-platform-events-acceptance.test.ts` (tokens `EVENTS_ACCEPT_*`), in `npm run test:db` and in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/platform-events-acceptance-mutations.mjs`, in the same shape as the other lane harnesses: each journey must first pass alone, a setup-failure control and a hung-run control must not count as kills, and dropping a run's database must spare its neighbours. A mutant counts only when the named journey fails with its own pinned `AssertionError`. All 20 are killed (19 on the acceptance journeys, 1 on the bus's unit test, which first passes alone):
  - switch Segment on; let an event carry another field; show an off service as on; drop the analytics-off notice; say consent records exist; let the page JSON be cached;
  - preview with a personal field in the sample; preview with a real-looking time; say an off service sent the event;
  - let operator staff, any organization's admin, or a visitor with no session read the page; answer other methods like GET; take any query; take several previews; show the page for an event the bus refused; match event names in any case; answer a refused caller with 403; keep a person's grants after they are taken back;
  - (unit, `EVENT_BUS_TIME`) format a time that names no instant without checking it parses.
- **Exclusive workspace:** the harness rewrites built modules in `dist/` in place, including the page's access check, and restores each one before the next mutant. Run it only in a disposable checkout that nothing else builds from or serves. If a run is interrupted, rebuild (`npm run build`) before using that checkout again, and restart any gateway started from it.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-platform-events-acceptance.test.js` gives 3/3, and each journey passes alone.
  - `DATABASE_URL=… node packages/db/test/platform-events-acceptance-mutations.mjs` gives 20/20 killed.
- **Scope:** no analytics SDK, credential, host or outside call. No migration. Production data is not used. Universe is untouched. The matrix row's built gate stays open with a note until the review cites this PR at its head.

The real-browser check of this page is in `comms-platform-browser-evidence.md`.
