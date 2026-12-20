# A-29 platform events: dormant event bus and synthetic acceptance evidence

This row is built as a **dormant** event bus, and proven against fixtures. It is **not release verification**, and nothing here sends an event.

**Owner decision, 2026-12-20:** "for analytics we will use posthog" (Khalid, project chat, cmsg_017YX3Qwzqx67eG7uwzZ7o6w73wVMqD19AMYMgwiPgtUPw; recorded for decisions D-OP1/D5 on desk #393, comment 7884498589). PostHog is the one analytics sink. It replaces legacy's Mixpanel (INT-17) and Segment (INT-18), which are no longer sinks and are marked `replace` on the integration register. The bus was first built with both of those off (PR #1129), before the decision.

PostHog is off as committed. Only the deployment's own settings switch it on, and even then nothing is sent: an event needs its subject's consent record, and StudentHub keeps none yet. No StudentHub code publishes through the PostHog adapter. Calling it from real journeys, and recording consent, are later steps with their own gates. This evidence does not approve dispatch, activation or release.

## What is built

- **Bus** (`packages/comms/src/event-bus.ts`):
  - One registered sink, PostHog, `enabled: false` and frozen, with `replaces: ["INT-17", "INT-18"]`.
  - The events are the legacy webhook events (`WEBHOOK_EVENTS`) except "Test event".
  - An event may carry only `event`, `occurredAt` (ISO UTC to the millisecond) and `subjectId` (a plain id). Personal and free-text fields (name, email, age, gender, university, country, description, ticket and chat text, civil ID, phone and others) are refused by name, case-insensitively; any other field is refused as not allowed. A load-time check proves no field is both allowed and refused.
  - `publishAnalyticsEvent` hands an event to a sink only if the sink is on, has an adapter, and the subject has a consent record. Consent is asked once per event. There are no consent records (`NO_CONSENT_RECORDS`), so by default nothing is ever sent.
- **PostHog switch and adapter** (`packages/comms/src/posthog-sink.ts`):
  - `ANALYTICS_POSTHOG=on` switches PostHog on, and then `POSTHOG_HOST` (an https origin with no path, query or credentials) and `POSTHOG_PROJECT_KEY` (a `phc_` project key) must both be valid. Unset, empty or `off` leaves it off, whatever else is set.
  - Any other switch value, or `on` with a missing or bad host or key, stops the gateway from starting. The error names the setting, never its value. No key is in the repository.
  - `createPostHogAdapter` posts one checked payload to `<host>/i/v0/e/`: `event`, `timestamp`, the subject's id as `distinct_id`, and `properties: { $process_person_profile: false }`, so PostHog builds no person profile. Redirects are refused, the request has a timeout, and a non-2xx answer is a failure that the bus keeps at its sink. It takes `fetch` as a dependency, and no StudentHub code calls it yet.
  - No analytics SDK is used (PostHog's included); a unit test walks the repository for SDK imports and dependencies.
- **Page** (`apps/gateway/src/platform/events-page.ts`), `GET|HEAD /platform/events`, page and JSON, for operator admins only:
  - The state notice: "Analytics is off. PostHog is the analytics service the owner chose, and it is switched off here…", or, once the settings switch it on, "PostHog is switched on. No event is sent yet: an event needs its subject's consent record, and StudentHub has none."
  - PostHog marked Off or On, with a Replaces column linking INT-17 and INT-18; the consent rule, what an event may carry, what is refused by name, and every event. The host and key are never shown.
  - `?preview=<event>` runs a made-up event (fixed time, `example-subject-id`) through the bus with this deployment's sinks, no consent records and an adapter that refuses to deliver, and shows the result: "Not sent: this service is off", or "Not sent: no consent record" when PostHog is on. The page has no form and changes nothing.
  - The gateway passes its environment to the page's wiring (one argument in `apps/gateway/src/wiring/ops.ts` and `login-runtime.ts`).

## Access

The page is read and previewed on `admin:platform`, which the platform enforces as an admin grant at an operator organization, like A-27 and A-28. The navigation contract once asked for `admin:platform` *with* a consent/event capability for every action. No such capability exists: roles are a closed union, and the grant catalogue has no event or consent entry. The page writes nothing and shows only policy metadata and made-up previews, so the contract now asks for that capability only for writes (switching a sink on, recording consent). Those arrive with the consent slice, and the slice that builds them owns the capability, its denial journey and its mutant. The PostHog switch is a deployment setting, not a write on this page.

## Template

1. **Journey and row:** A-29, served at `/platform/events`. A StudentHub admin reads what the event bus would send, to whom, and under what consent rule, and previews an event.
2. **Revision:** first built on `4b5d9e1`; the PostHog sink on `da17f3e` with the platform browser check. The runs below are at the PR head on that base.
3. **Named reviewer:** GPT Dot on #393.
4. **Real entry point:** `createGatewayServer` over `createRuntimeLoginFromEnv`, cookie sessions in `login_sessions`, grants in PostgreSQL, over a migrated fixture. The page service is never called directly.
5. **Fixture:**
   - **Database scope:** the suite runs in a database of its own, made by `packages/db/test/helpers/isolated-import-database.ts` (prefix `events_acceptance_`, or the harness's `ACCEPTANCE_RUN_DATABASE`). Every fixture write, the login store and the gateway use only that database's exact URL. Teardown closes, then drops the database in a `finally`. Nothing in the shared database is read or written.
   - Personas: a root admin, operator staff, an admin of a new company under the root organization, a person with no grant, an unknown session and a signed-out visitor.
   - Every table in the suite's database is snapshotted before and after each journey. The gateway's per-person write counter (`person_request_counts`) is left out of the whole-table compare and checked on its own: empty before, and only the admin's refused writes after.
6. **Normal path** (`EVENTS_ACCEPT_NORMAL`): page and JSON, 200, `no-store`, `Vary: Accept`; PostHog off, linked to INT-17 and INT-18, and Mixpanel and Segment not named as sinks; consent required with 0 records; exactly the three identifier fields; the refused list; all 37 events. HEAD answers like GET with no body. Nothing is stored.
7. **Preview** (`EVENTS_ACCEPT_PREVIEW`): each of the 37 events previews as its name, the fixed time and the made-up id, and PostHog reports "not sent: off". Nothing is stored.
   - **PostHog switched on** (`EVENTS_ACCEPT_POSTHOG_ON`): with synthetic settings in the gateway's environment, the page says PostHog is on and the JSON says `enabled: true`. Every one of the 37 previews reads "no consent record". The key and host never appear in a page or JSON answer. Every outbound `fetch` in the process is recorded, and none leaves for anything but the local gateway. Refused callers still get not-found. Nothing is stored.
   - **Bad setting** (`EVENTS_ACCEPT_BAD_SETTING`): a switch of `yes`, an http host, or a malformed key each stop `createRuntimeLoginFromEnv` with an error that starts with the setting's name and holds no value.
8. **Denied paths** (`EVENTS_ACCEPT_DENIED`): operator staff, another company's admin, a person with no grant, an unknown session and a signed-out visitor get the gateway's not-found answer for the page and a preview (page, JSON and HEAD). POST, PUT, PATCH and DELETE get not-found even for the admin. "Test event", a lower-cased or padded event name, an empty preview, any other query key, several previews, a sub-path and `/platform/eventsx` get not-found. A revoked admin loses the page on the very next request and gets it back when the grant is restored. Nothing is stored.
9. **Unit and handler tests:** `packages/comms/test/posthog-sink.test.ts` (7/7: `POSTHOG_OFF`, `_ON`, `_BAD_SETTING`, `_CAPTURE`, `_FAILURE`, `_NO_CONSENT`, with a recording fetch), `packages/comms/test/event-bus.test.ts` (6/6: `EVENT_BUS_DORMANT`, `_CONSENT`, `_FIELDS`, `_VALUES`, `_TIME`, `_NO_SDK`; `_TIME` publishes times that match the pattern but name no instant (month 13, hour 25) and requires a `bad_time` refusal with no consent lookup and no delivery; the last walks the repository and fails on any analytics SDK import or package dependency) and `apps/gateway/test/platform-events.test.ts` (5/5, with `EVENTS_POSTHOG_ON`). The bus tests use PostHog plus a second, test-only sink, so one event offered to two sinks is still covered (consent asked once, a failure kept at its sink). The gateway wiring and route-order tests pass with the new route.
10. **Still needed:** a consent store and a way to record consent; calling the bus from real journeys; a PostHog project and its settings in the deployment; the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-platform-events-acceptance.test.ts` (tokens `EVENTS_ACCEPT_*`), in `npm run test:db` and in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/platform-events-acceptance-mutations.mjs`, in the same shape as the other lane harnesses: each journey must first pass alone, a setup-failure control and a hung-run control must not count as kills, and dropping a run's database must spare its neighbours. A mutant counts only when the named journey fails with its own pinned `AssertionError`. All 33 are killed (27 on the acceptance journeys; 6 on unit tests, each of which first passes alone):
  - switch PostHog on as committed; link the Replaces cell to one entry only; let an event carry another field; show an off service as on; drop the analytics-off notice; say consent records exist; let the page JSON be cached;
  - preview with a personal field in the sample; preview with a real-looking time; say an off service sent the event;
  - let operator staff, any organization's admin, or a visitor with no session read the page; answer other methods like GET; take any query; take several previews; show the page for an event the bus refused; match event names in any case; answer a refused caller with 403; keep a person's grants after they are taken back;
  - (`EVENTS_ACCEPT_POSTHOG_ON`) ignore the deployment's settings in the ops wiring; drop the settings at the runtime; preview as if consent were given; let refused callers read the page once PostHog is on;
  - (`EVENTS_ACCEPT_BAD_SETTING`) take any switch value as on; take a plain http host; take any project key; name the host's value in its error;
  - (unit, `EVENT_BUS_TIME`) format a time that names no instant without checking it parses;
  - (unit, `POSTHOG_CAPTURE` and `POSTHOG_FAILURE`) let PostHog build a person profile; follow redirects to another host; send the subject's id under another name; treat an error answer as delivered.
- **Exclusive workspace:** the harness rewrites built modules in `dist/` in place, including the page's access check, and restores each one before the next mutant. Run it only in a disposable checkout that nothing else builds from or serves. If a run is interrupted, rebuild (`npm run build`) before using that checkout again, and restart any gateway started from it.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-platform-events-acceptance.test.js` gives 5/5, and each journey passes alone.
  - `DATABASE_URL=… node packages/db/test/platform-events-acceptance-mutations.mjs` gives 33/33 killed.
- **Scope:** no analytics SDK, credential or outside call; the only host named is PostHog's, in synthetic test settings. No migration. Production data is not used. Universe is untouched. The matrix row's built gate stays as closed by #1129, with a note on the owner's choice.

The real-browser check of this page is in `comms-platform-browser-evidence.md`.
