import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ANALYTICS_EVENTS, ANALYTICS_FIELDS, ANALYTICS_SINKS, FORBIDDEN_ANALYTICS_FIELDS, NO_CONSENT_RECORDS, analyticsPayload,
  analyticsPolicyHolds, publishAnalyticsEvent, type AnalyticsPayload, type AnalyticsSink, type AnalyticsSinkId,
} from "../src/event-bus.js";
import { WEBHOOK_EVENTS } from "../src/webhooks.js";

// The dormant analytics bus (A-29). Fake sinks only: nothing here, or anywhere in the repository, reaches an analytics
// service.

const event = { event: "Candidate Profile Created", occurredAt: "2026-12-19T10:00:00.000Z", subjectId: "person-1" } as const;
// PostHog switched on, plus a second, test-only sink, so one event offered to two sinks can be checked (consent asked
// once, a failure kept at its sink).
const other = "other" as AnalyticsSinkId;
const on: readonly AnalyticsSink[] = [...ANALYTICS_SINKS.map((sink) => ({ ...sink, enabled: true })), { ...ANALYTICS_SINKS[0]!, id: other, name: "Other", enabled: true }];
function recorder(fail?: AnalyticsSinkId) {
  const calls: [AnalyticsSinkId, AnalyticsPayload][] = [];
  return { calls, adapter: { async deliver(sink: AnalyticsSinkId, payload: AnalyticsPayload) { if (sink === fail) throw new Error("down"); calls.push([sink, payload]); } } };
}
const consent = (has: boolean, asked: string[] = []) => ({ asked, async hasConsent(subject: string) { asked.push(subject); return has; } });

test("EVENT_BUS_DORMANT PostHog is the one analytics sink, it replaces Mixpanel and Segment and is off, no consent record exists, and by default nothing is handed to any sink", async () => {
  assert.deepEqual(ANALYTICS_SINKS.map((s) => [s.id, s.name, s.replaces, s.enabled]), [["posthog", "PostHog", ["INT-17", "INT-18"], false]]);
  assert.ok(Object.isFrozen(ANALYTICS_SINKS) && ANALYTICS_SINKS.every((s) => Object.isFrozen(s) && Object.isFrozen(s.replaces)), "the registry cannot be switched on at run time");
  assert.equal(await NO_CONSENT_RECORDS.hasConsent("person-1"), false);
  const { calls, adapter } = recorder(), asked: string[] = [];
  // Off sinks are skipped before consent is even looked up, even with an adapter and consent given.
  const result = await publishAnalyticsEvent(event, { adapter, consent: consent(true, asked) });
  assert.deepEqual(result, { status: "checked", payload: event, sinks: [{ sink: "posthog", outcome: "sink_off" }] });
  assert.deepEqual([calls, asked], [[], []], "no sink is handed the event and no consent is looked up");
  // The defaults: the dormant registry, no consent records, no adapter.
  assert.deepEqual(await publishAnalyticsEvent(event), result);
  // A sink that is on but has no adapter is still off.
  assert.deepEqual(await publishAnalyticsEvent(event, { sinks: on, consent: consent(true) }),
    { status: "checked", payload: event, sinks: [{ sink: "posthog", outcome: "sink_off" }, { sink: other, outcome: "sink_off" }] });
});

test("EVENT_BUS_CONSENT with a sink on, a subject without a consent record gets nothing sent; consent is asked once per event", async () => {
  const { calls, adapter } = recorder(), asked: string[] = [];
  assert.deepEqual(await publishAnalyticsEvent(event, { sinks: on, adapter, consent: consent(false, asked) }),
    { status: "checked", payload: event, sinks: [{ sink: "posthog", outcome: "no_consent" }, { sink: other, outcome: "no_consent" }] });
  assert.deepEqual([calls, asked], [[], ["person-1"]]);
  assert.deepEqual(await publishAnalyticsEvent(event, { sinks: on, adapter }), { status: "checked", payload: event, sinks: [{ sink: "posthog", outcome: "no_consent" }, { sink: other, outcome: "no_consent" }] },
    "the default consent is no records at all");
  assert.deepEqual(calls, []);
  // Only with a consent record, and a sink on, does a (fake) sink get the identifier-only payload; a failure stays at its sink.
  const yes = recorder("posthog"), asked2: string[] = [];
  assert.deepEqual(await publishAnalyticsEvent(event, { sinks: on, adapter: yes.adapter, consent: consent(true, asked2) }),
    { status: "checked", payload: event, sinks: [{ sink: "posthog", outcome: "failed" }, { sink: other, outcome: "sent" }] });
  assert.deepEqual([yes.calls, asked2], [[[other, event]], ["person-1"]]);
  assert.deepEqual(Object.keys(yes.calls[0]![1]), ["event", "occurredAt", "subjectId"]);
});

test("EVENT_BUS_FIELDS only the event name, the time and the subject's id get through; personal and free-text fields are refused by name, anything else as not allowed", async () => {
  assert.deepEqual([...ANALYTICS_FIELDS], ["event", "occurredAt", "subjectId"]);
  assert.ok(analyticsPolicyHolds(), "no field is both allowed and forbidden");
  assert.equal(analyticsPolicyHolds(["event", "Email"], ["email"]), false, "the policy check is case-insensitive");
  // What legacy sent on profile and ticket events (§6.1, CM-F12), each refused by name, in any case.
  for (const field of ["name", "email", "age", "gender", "university", "country", "description", "ticketDescription", "text", "message", "chat", "civilId", "phone", "EMAIL", "Name"]) {
    assert.deepEqual(analyticsPayload({ ...event, [field]: "x" }), { status: "refused", reason: "forbidden_field", field }, field);
  }
  for (const field of FORBIDDEN_ANALYTICS_FIELDS) assert.equal((analyticsPayload({ ...event, [field]: "x" }) as { reason?: string }).reason, "forbidden_field", field);
  // A forbidden field is named even when an unknown field comes first.
  assert.deepEqual(analyticsPayload({ ...event, plan: "pro", email: "a@b.c" }), { status: "refused", reason: "forbidden_field", field: "email" });
  for (const field of ["plan", "personId", "traits", "properties", "Event"]) assert.deepEqual(analyticsPayload({ ...event, [field]: "x" }), { status: "refused", reason: "field_not_allowed", field }, field);
  // The refusal is the publish answer too, and no sink, consent or adapter is touched.
  const { calls, adapter } = recorder(), asked: string[] = [];
  assert.deepEqual(await publishAnalyticsEvent({ ...event, email: "a@b.c" }, { sinks: on, adapter, consent: consent(true, asked) }), { status: "refused", reason: "forbidden_field", field: "email" });
  assert.deepEqual([calls, asked], [[], []]);
});

test("EVENT_BUS_VALUES each allowed field is checked: a legacy event name, a UTC time to the millisecond, and a plain id", () => {
  assert.deepEqual([...ANALYTICS_EVENTS], WEBHOOK_EVENTS.filter((e) => e !== "Test event"), "legacy's event names, less the webhook test call");
  for (const name of ANALYTICS_EVENTS) assert.deepEqual(analyticsPayload({ ...event, event: name }), { ...event, event: name });
  for (const bad of ["Test event", "candidate profile created", "", 7]) assert.deepEqual(analyticsPayload({ ...event, event: bad }), { status: "refused", reason: "unknown_event", field: "event" }, String(bad));
  for (const bad of ["2026-12-19T10:00:00Z", "2026-12-19T13:00:00.000+03:00", "2026-02-30T10:00:00.000Z", "2026-12-19", 0]) assert.deepEqual(analyticsPayload({ ...event, occurredAt: bad }), { status: "refused", reason: "bad_time", field: "occurredAt" }, String(bad));
  for (const bad of ["", "a b", "person@example.com", "-x", "x".repeat(129), 5]) assert.deepEqual(analyticsPayload({ ...event, subjectId: bad }), { status: "refused", reason: "bad_subject", field: "subjectId" }, String(bad));
  for (const field of ANALYTICS_FIELDS) {
    const partial: Record<string, unknown> = { ...event }; delete partial[field];
    assert.deepEqual(analyticsPayload(partial), { status: "refused", reason: "missing_field", field }, field);
  }
  assert.ok(Object.isFrozen(analyticsPayload(event)));
});

test("EVENT_BUS_TIME a time that matches the pattern but names no instant is refused as a bad time, and publishing it touches no consent and no sink", async () => {
  for (const bad of ["2026-13-01T00:00:00.000Z", "2026-00-10T00:00:00.000Z", "2026-12-19T25:00:00.000Z", "2026-12-19T10:61:00.000Z", "2026-12-19T24:00:00.000Z"]) {
    const { calls, adapter } = recorder(), asked: string[] = [];
    const result = await publishAnalyticsEvent({ ...event, occurredAt: bad }, { sinks: on, adapter, consent: consent(true, asked) }).catch((error: unknown) => ({ threw: String(error) }));
    assert.deepEqual(result, { status: "refused", reason: "bad_time", field: "occurredAt" }, `${bad} is a bad time`);
    assert.deepEqual([calls, asked], [[], []], `${bad}: no consent lookup and no delivery`);
  }
});

test("EVENT_BUS_NO_SDK no source file imports an analytics SDK (PostHog's included: the adapter is plain fetch) and no package depends on one", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const sdk = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:@segment\/[^"']+|analytics-node|mixpanel(?:-browser)?|@mixpanel\/[^"']+|posthog-(?:node|js)|@posthog\/[^"']+)["']/;
  const seen: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (["node_modules", "dist", ".git", "artifacts", ".next", "coverage"].includes(entry) || entry.startsWith(".")) continue;
      const file = path.join(dir, entry);
      if (statSync(file).isDirectory()) { walk(file); continue; }
      if (/\.(?:ts|mts|js|mjs|cjs)$/.test(entry)) { seen.push(file); assert.doesNotMatch(readFileSync(file, "utf8"), sdk, path.relative(root, file)); }
      if (entry === "package.json") {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, string> | undefined>;
        for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies])
          for (const name of Object.keys(deps ?? {})) assert.doesNotMatch(name, /^(?:@segment\/|analytics-node$|mixpanel|@mixpanel\/|posthog-(?:node|js)$|@posthog\/)/, `${path.relative(root, file)} depends on ${name}`);
      }
    }
  };
  walk(root);
  assert.ok(seen.some((f) => f.endsWith(path.join("packages", "comms", "src", "event-bus.ts"))), "the scan reached the bus itself");
});
