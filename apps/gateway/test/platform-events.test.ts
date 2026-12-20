import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { ANALYTICS_EVENTS, ANALYTICS_SINKS } from "../../../packages/comms/src/event-bus.js";
import { createGatewayServer } from "../src/index.js";
import { analyticsSinksFromEnv } from "../../../packages/comms/src/posthog-sink.js";
import { createPlatformEvents, PREVIEW_NEVER_DELIVERS, PREVIEW_SAMPLE } from "../src/platform/events-page.js";
import { INTEGRATION_REGISTER } from "../src/platform/integration-register.js";

// Synthetic sessions and grants only. The bus is the committed one, dormant, unless a test switches PostHog on with
// synthetic settings (no key is real, and nothing is sent: the preview never delivers).
const SESSIONS: Record<string, { grants: { orgId: string; role: string }[] }> = {
  ["a".repeat(43)]: { grants: [{ orgId: "root", role: "admin" }] },
  ["s".repeat(43)]: { grants: [{ orgId: "root", role: "staff" }] },
  ["o".repeat(43)]: { grants: [{ orgId: "org-a", role: "admin" }] },
  ["n".repeat(43)]: { grants: [] },
};
const ADMIN = "a".repeat(43);

const POSTHOG_ON = { ANALYTICS_POSTHOG: "on", POSTHOG_HOST: "https://eu.i.posthog.com", POSTHOG_PROJECT_KEY: `phc_${"synthetic".repeat(3)}` };

async function rig(t: TestContext, env?: Record<string, string>) {
  const reads = { grants: 0 };
  const events = createPlatformEvents({
    ...(env ? { sinks: analyticsSinksFromEnv(env) } : {}),
    sessions: { get: async (id: string) => SESSIONS[id] ? { id, personId: `person-${id[0]}` } as never : undefined },
    authz: { listGrantsForPrincipal: async (personId: string) => { reads.grants++; const s = SESSIONS[personId.slice(7).repeat(43)]; return (s?.grants ?? []).map((g, i) => ({ id: `g${i}`, principalId: personId, scope: "subtree", ...g })) as never; } },
  });
  const server = createGatewayServer(undefined, undefined, undefined, { platformEvents: events } as never);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "text/html", method = "GET") =>
    fetch(base + path, { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) }, redirect: "manual" });
  return { call, reads };
}

test("EVENTS_REGISTER PostHog is the one sink, off as committed, and the legacy services it replaces are marked replace on the register", () => {
  assert.deepEqual(ANALYTICS_SINKS.map(s => [s.id, s.enabled]), [["posthog", false]]);
  const replaced = ANALYTICS_SINKS.flatMap(s => s.replaces.map(id => INTEGRATION_REGISTER.find(i => i.id === id)));
  assert.deepEqual(replaced.map(e => [e?.id, e?.name, e?.disposition]), [["INT-17", "Mixpanel", "replace"], ["INT-18", "Segment", "replace"]]);
});

test("EVENTS_PAGE an operator admin sees PostHog off, the consent rule, the fields and every event, with nothing to change", async (t) => {
  const { call } = await rig(t);
  const r = await call("/platform/events", ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const html = await r.text();
  assert.match(html, /<h1>Events<\/h1>/);
  assert.match(html, /Analytics is off\. PostHog is the analytics service the owner chose, and it is switched off here\. No event leaves StudentHub/);
  assert.match(html, /<tr><th scope="row">PostHog<\/th><td><strong>Off<\/strong><\/td><td><a class="text-link" href="\/platform\/integrations\/INT-17">INT-17<\/a>, <a class="text-link" href="\/platform\/integrations\/INT-18">INT-18<\/a><\/td><\/tr>/);
  assert.match(html, /<th scope="col">Replaces<\/th>/);
  assert.doesNotMatch(html, /Segment|Mixpanel/, "the legacy services are reached through the register, not named as sinks");
  assert.match(html, /StudentHub has no consent records yet/);
  for (const event of ANALYTICS_EVENTS) assert.ok(html.includes(`href="/platform/events?preview=${encodeURIComponent(event)}">${event}</a>`), event);
  assert.doesNotMatch(html, /<form|<input|method="post"/i);
  const json = await (await call("/platform/events", ADMIN, "application/json")).json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), ["status", "sinks", "consent", "allowedFields", "forbiddenFields", "events"]);
  assert.deepEqual(json.consent, { required: true, records: 0 });
  assert.deepEqual(json.allowedFields, ["event", "occurredAt", "subjectId"]);
});

test("EVENTS_PREVIEW a preview runs a made-up event through the bus: identifiers only, and PostHog is not handed it", async (t) => {
  const { call } = await rig(t);
  const r = await call(`/platform/events?preview=${encodeURIComponent("Candidate Profile Created")}`, ADMIN, "application/json");
  assert.equal(r.status, 200);
  const json = await r.json() as { preview: unknown };
  assert.deepEqual(json.preview, { event: "Candidate Profile Created", payload: { event: "Candidate Profile Created", ...PREVIEW_SAMPLE },
    sinks: [{ sink: "posthog", outcome: "sink_off" }] });
  const html = await (await call(`/platform/events?preview=${encodeURIComponent("Ticket Added")}`, ADMIN)).text();
  assert.match(html, /<h2 id="preview-title">Preview: Ticket Added<\/h2>/);
  assert.match(html, /<tr><th scope="row">PostHog<\/th><td>Not sent: this service is off<\/td><\/tr>/);
});

test("EVENTS_POSTHOG_ON with PostHog switched on by the deployment's settings, the page says so, and a preview still sends nothing: no consent record", async (t) => {
  const { call } = await rig(t, POSTHOG_ON);
  const html = await (await call("/platform/events", ADMIN)).text();
  assert.match(html, /<p class="status-warn" role="status">PostHog is switched on\. No event is sent yet: an event needs its subject's consent record, and StudentHub has none\.<\/p>/);
  assert.match(html, /<tr><th scope="row">PostHog<\/th><td>On<\/td>/);
  assert.ok(!html.includes(POSTHOG_ON.POSTHOG_PROJECT_KEY), "the key is never shown");
  assert.doesNotMatch(html, /eu\.i\.posthog\.com/, "nor the host");
  const json = await (await call(`/platform/events?preview=${encodeURIComponent("Candidate Profile Created")}`, ADMIN, "application/json")).text();
  assert.ok(!json.includes(POSTHOG_ON.POSTHOG_PROJECT_KEY) && !json.includes("posthog.com"), "nor in JSON");
  assert.deepEqual((JSON.parse(json) as { preview: { sinks: unknown } }).preview.sinks, [{ sink: "posthog", outcome: "no_consent" }]);
  await assert.rejects(PREVIEW_NEVER_DELIVERS.deliver("posthog", { event: "Ticket Added", ...PREVIEW_SAMPLE }), /never delivers/);
});

test("EVENTS_DENIED anyone but an operator admin, other methods and other queries get the gateway's not-found answer", async (t) => {
  const { call, reads } = await rig(t);
  for (const session of ["s".repeat(43), "o".repeat(43), "n".repeat(43), "u".repeat(43), undefined]) assert.equal((await call("/platform/events", session)).status, 404, String(session?.[0]));
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call("/platform/events", ADMIN, "text/html", method)).status, 404, method);
  const before = reads.grants;
  for (const path of ["/platform/events?preview=Test%20event", "/platform/events?preview=nope", "/platform/events?preview=", "/platform/events?x=1",
    "/platform/events?preview=Ticket%20Added&preview=Ticket%20Added", "/platform/events/", "/platform/eventsx"]) assert.equal((await call(path, ADMIN)).status, 404, path);
  assert.ok(reads.grants - before <= 3, "a malformed query is refused before the grants are read");
});
