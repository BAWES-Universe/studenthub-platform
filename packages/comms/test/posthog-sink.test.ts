import assert from "node:assert/strict";
import test from "node:test";
import { ANALYTICS_SINKS, publishAnalyticsEvent, type AnalyticsPayload } from "../src/event-bus.js";
import { POSTHOG_CAPTURE_PATH, analyticsSinksFromEnv, createPostHogAdapter, postHogSettingsFromEnv } from "../src/posthog-sink.js";

// PostHog's switch and adapter (A-29, owner decisions D-OP1/D5). A recording fetch only: nothing here reaches PostHog.

const KEY = `phc_${"A1b2".repeat(8)}`, HOST = "https://eu.i.posthog.com";
const ON = { ANALYTICS_POSTHOG: "on", POSTHOG_HOST: HOST, POSTHOG_PROJECT_KEY: KEY };
const payload = { event: "Candidate Profile Created", occurredAt: "2026-12-19T10:00:00.000Z", subjectId: "person-1" } as const satisfies AnalyticsPayload;

test("POSTHOG_OFF unset, empty or off leaves PostHog off, whatever host and key are set", () => {
  for (const flag of [undefined, "", "off"]) {
    const env = { ...ON, ANALYTICS_POSTHOG: flag };
    assert.equal(postHogSettingsFromEnv(env), undefined, String(flag));
    assert.equal(analyticsSinksFromEnv(env), ANALYTICS_SINKS, `${String(flag)}: the committed, off registry`);
  }
  assert.deepEqual(analyticsSinksFromEnv({}).map((s) => s.enabled), [false]);
});

test("POSTHOG_ON on with a valid https origin and project key switches PostHog on, and only PostHog", () => {
  assert.deepEqual(postHogSettingsFromEnv(ON), { origin: HOST, projectKey: KEY });
  const sinks = analyticsSinksFromEnv(ON);
  assert.deepEqual(sinks.map((s) => [s.id, s.replaces, s.enabled]), [["posthog", ["INT-17", "INT-18"], true]]);
  assert.ok(Object.isFrozen(sinks) && Object.isFrozen(sinks[0]));
  assert.equal(ANALYTICS_SINKS[0]!.enabled, false, "the committed registry is unchanged");
});

test("POSTHOG_BAD_SETTING any other switch value, or on with a bad host or key, stops start-up naming the setting, never its value", () => {
  const cases: [Record<string, string | undefined>, string][] = [
    [{ ...ON, ANALYTICS_POSTHOG: "true" }, "ANALYTICS_POSTHOG must be on or off"],
    [{ ...ON, ANALYTICS_POSTHOG: "ON" }, "ANALYTICS_POSTHOG must be on or off"],
    ...["", "http://eu.i.posthog.com", "https://eu.i.posthog.com/", "https://eu.i.posthog.com/ingest", "https://user:pw@eu.i.posthog.com", "https://eu.i.posthog.com?x=1", "https://eu.i.posthog.com#x", "not a url"]
      .map((host): [Record<string, string | undefined>, string] => [{ ...ON, POSTHOG_HOST: host }, "POSTHOG_HOST must be an https origin"]),
    [{ ...ON, POSTHOG_HOST: undefined }, "POSTHOG_HOST must be an https origin"],
    ...[undefined, "", "phx_" + "a".repeat(30), "phc_short", `phc_${"a".repeat(30)} `, `${KEY}\n`]
      .map((key): [Record<string, string | undefined>, string] => [{ ...ON, POSTHOG_PROJECT_KEY: key }, "POSTHOG_PROJECT_KEY must be a PostHog project key"]),
  ];
  for (const [env, message] of cases) {
    assert.throws(() => postHogSettingsFromEnv(env), (error: Error) => {
      assert.ok(error.message.startsWith(message), `${JSON.stringify(env)}: ${error.message}`);
      for (const value of Object.values(env)) if (value && value !== "on") assert.ok(!error.message.includes(value), "the value is never in the error");
      return true;
    });
    assert.throws(() => analyticsSinksFromEnv(env));
  }
});

function recordingFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  return { calls, fetch: async (url: string, init: RequestInit) => { calls.push({ url, init }); return { ok: status >= 200 && status < 300, status }; } };
}

test("POSTHOG_CAPTURE the adapter posts the identifier-only payload to the capture endpoint, with no person profile, no redirects and a timeout", async () => {
  const { calls, fetch } = recordingFetch();
  await createPostHogAdapter(postHogSettingsFromEnv(ON)!, { fetch }).deliver("posthog", payload);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, `${HOST}${POSTHOG_CAPTURE_PATH}`);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { "content-type": "application/json" });
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal, "the request has a timeout");
  assert.deepEqual(JSON.parse(String(init.body)), { api_key: KEY, event: "Candidate Profile Created", distinct_id: "person-1",
    timestamp: "2026-12-19T10:00:00.000Z", properties: { $process_person_profile: false } });
});

test("POSTHOG_FAILURE a non-2xx answer, or a sink that is not PostHog, is a failure the bus keeps at its sink", async () => {
  const bad = recordingFetch(503);
  await assert.rejects(createPostHogAdapter(postHogSettingsFromEnv(ON)!, { fetch: bad.fetch }).deliver("posthog", payload), /PostHog capture answered 503/);
  const none = recordingFetch();
  await assert.rejects(createPostHogAdapter(postHogSettingsFromEnv(ON)!, { fetch: none.fetch }).deliver("other" as "posthog", payload), /only to PostHog/);
  assert.equal(none.calls.length, 0);
  // Through the bus, with consent: the failure is the sink's outcome, not a thrown error.
  const result = await publishAnalyticsEvent(payload, { sinks: analyticsSinksFromEnv(ON), consent: { async hasConsent() { return true; } },
    adapter: createPostHogAdapter(postHogSettingsFromEnv(ON)!, { fetch: bad.fetch }) });
  assert.deepEqual(result, { status: "checked", payload, sinks: [{ sink: "posthog", outcome: "failed" }] });
});

test("POSTHOG_NO_CONSENT switched on, with the real adapter, the bus still sends nothing without a consent record", async () => {
  const { calls, fetch } = recordingFetch();
  const result = await publishAnalyticsEvent(payload, { sinks: analyticsSinksFromEnv(ON), adapter: createPostHogAdapter(postHogSettingsFromEnv(ON)!, { fetch }) });
  assert.deepEqual(result, { status: "checked", payload, sinks: [{ sink: "posthog", outcome: "no_consent" }] });
  assert.equal(calls.length, 0);
});
