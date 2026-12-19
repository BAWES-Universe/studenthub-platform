import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { ANALYTICS_EVENTS, ANALYTICS_SINKS } from "../../../packages/comms/src/event-bus.js";
import { createGatewayServer } from "../src/index.js";
import { createPlatformEvents, PREVIEW_SAMPLE } from "../src/platform/events-page.js";
import { INTEGRATION_REGISTER } from "../src/platform/integration-register.js";

// Synthetic sessions and grants only. The bus is the committed one, dormant.
const SESSIONS: Record<string, { grants: { orgId: string; role: string }[] }> = {
  ["a".repeat(43)]: { grants: [{ orgId: "root", role: "admin" }] },
  ["s".repeat(43)]: { grants: [{ orgId: "root", role: "staff" }] },
  ["o".repeat(43)]: { grants: [{ orgId: "org-a", role: "admin" }] },
  ["n".repeat(43)]: { grants: [] },
};
const ADMIN = "a".repeat(43);

async function rig(t: TestContext) {
  const reads = { grants: 0 };
  const events = createPlatformEvents({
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

test("EVENTS_REGISTER each analytics sink is an integration still waiting for a decision on the register", () => {
  for (const sink of ANALYTICS_SINKS) {
    const entry = INTEGRATION_REGISTER.find(i => i.id === sink.integration);
    assert.equal(entry?.name, sink.name, `${sink.id} is ${sink.integration} on the register`);
    assert.equal(entry?.disposition, "pending", `${sink.integration} is still waiting for a decision, so the sink stays off`);
    assert.equal(sink.enabled, false);
  }
});

test("EVENTS_PAGE an operator admin sees both services off, the consent rule, the fields and every event, with nothing to change", async (t) => {
  const { call } = await rig(t);
  const r = await call("/platform/events", ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const html = await r.text();
  assert.match(html, /<h1>Events<\/h1>/);
  assert.match(html, /Analytics is off\. No event leaves StudentHub/);
  assert.match(html, /<tr><th scope="row">Segment<\/th><td><strong>Off<\/strong><\/td><td><a class="text-link" href="\/platform\/integrations\/INT-18">INT-18<\/a><\/td><\/tr>/);
  assert.match(html, /<tr><th scope="row">Mixpanel<\/th><td><strong>Off<\/strong><\/td><td><a class="text-link" href="\/platform\/integrations\/INT-17">INT-17<\/a><\/td><\/tr>/);
  assert.match(html, /StudentHub has no consent records yet/);
  for (const event of ANALYTICS_EVENTS) assert.ok(html.includes(`href="/platform/events?preview=${encodeURIComponent(event)}">${event}</a>`), event);
  assert.doesNotMatch(html, /<form|<input|method="post"/i);
  const json = await (await call("/platform/events", ADMIN, "application/json")).json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), ["status", "sinks", "consent", "allowedFields", "forbiddenFields", "events"]);
  assert.deepEqual(json.consent, { required: true, records: 0 });
  assert.deepEqual(json.allowedFields, ["event", "occurredAt", "subjectId"]);
});

test("EVENTS_PREVIEW a preview runs a made-up event through the bus: identifiers only, and neither service is handed it", async (t) => {
  const { call } = await rig(t);
  const r = await call(`/platform/events?preview=${encodeURIComponent("Candidate Profile Created")}`, ADMIN, "application/json");
  assert.equal(r.status, 200);
  const json = await r.json() as { preview: unknown };
  assert.deepEqual(json.preview, { event: "Candidate Profile Created", payload: { event: "Candidate Profile Created", ...PREVIEW_SAMPLE },
    sinks: [{ sink: "segment", outcome: "sink_off" }, { sink: "mixpanel", outcome: "sink_off" }] });
  const html = await (await call(`/platform/events?preview=${encodeURIComponent("Ticket Added")}`, ADMIN)).text();
  assert.match(html, /<h2 id="preview-title">Preview: Ticket Added<\/h2>/);
  assert.match(html, /<tr><th scope="row">Segment<\/th><td>Not sent: this service is off<\/td><\/tr>/);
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
