import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import { DISPOSITION_LABELS, ROTATION_LABELS, type PlatformIntegrationsView } from "../src/platform/integrations-page.js";

const ADMIN = "a".repeat(43);
const integration = {
  id: "INT-101",
  name: "A&B <outside> service",
  disposition: "pending" as const,
  rotationState: "operator-check" as const,
  notes: `Owner says "wait" & don't connect <yet>.`,
};
const other = { id: "INT-102", name: "Secret other", disposition: "keep" as const, rotationState: "none" as const, notes: "Other notes" };
const view: PlatformIntegrationsView = { counts: { keep: 1, replace: 0, drop: 0, pending: 1 }, integrations: [integration, other] };

async function rig(t: TestContext, answer: PlatformIntegrationsView | null = view, options: { service?: boolean; throws?: boolean } = {}) {
  const reads: (string | undefined)[] = [];
  const service = options.service === false ? undefined : { open: async (session: string | undefined) => {
    reads.push(session);
    if (options.throws) throw new Error("private integration failure");
    return answer;
  } };
  const server = createGatewayServer(undefined, undefined, undefined, service ? { platformIntegrations: service } as never : undefined);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session: string | undefined = ADMIN, accept = "text/html", method = "GET") => fetch(base + path, {
    method, redirect: "manual", headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) },
  });
  return { call, reads };
}

async function snapshot(response: Response) {
  return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
}

test("INTEGRATIONDET_SHOW a served integration has its escaped read-only HTML and exact JSON", async (t) => {
  const { call, reads } = await rig(t);
  const response = await call(`/platform/integrations/${integration.id}`);
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.headers.get("vary"), "Accept");
  const html = await response.text();
  assert.match(html, /<h1>A&amp;B &lt;outside&gt; service<\/h1>/, "INTEGRATIONDET_SHOW escapes the heading name");
  assert.ok(html.includes(DISPOSITION_LABELS.pending)); assert.ok(html.includes(ROTATION_LABELS[integration.rotationState]));
  assert.match(html, /Owner says &quot;wait&quot; &amp; don&#39;t connect &lt;yet&gt;\./);
  assert.match(html, /role="status">This integration is waiting for a decision and is not connected until the decision is made\./, "INTEGRATIONDET_SHOW includes the pending warning");
  assert.match(html, /href="\/platform\/integrations"/); assert.doesNotMatch(html, /<form|<input|<button/);
  assert.doesNotMatch(html, /credential[_ -]?(?:name|value)|Secret other/i);
  const jsonResponse = await call(`/platform/integrations/${integration.id}`, ADMIN, "application/json");
  assert.equal(jsonResponse.status, 200); assert.equal(jsonResponse.headers.get("content-type"), "application/json");
  const body = await jsonResponse.json();
  assert.deepEqual(body, { status: "ok", integration }, "INTEGRATIONDET_SHOW JSON has only status and the unchanged integration");
  const head = await call(`/platform/integrations/${integration.id}`, ADMIN, "application/json", "HEAD");
  assert.equal(head.status, 200); assert.equal(await head.text(), "");
  assert.deepEqual(reads, [ADMIN, ADMIN, ADMIN]);
});

test("INTEGRATIONDET_READONLY detail methods other than GET and HEAD fall through", async (t) => {
  const { call, reads } = await rig(t);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.deepEqual(await snapshot(await call(`/platform/integrations/${integration.id}`, ADMIN, "text/html", method)),
      await snapshot(await call("/no/such/page", ADMIN, "text/html", method)), `INTEGRATIONDET_READONLY ${method} is the unknown-path answer`);
  }
  assert.equal(reads.length, 0);
});

test("INTEGRATIONDET_INHERITS selects by id once and malformed, queried, missing ids fall through", async (t) => {
  const { call, reads } = await rig(t);
  const found = await call(`/platform/integrations/${other.id}`, ADMIN, "application/json");
  assert.deepEqual(await found.json(), { status: "ok", integration: other }, "INTEGRATIONDET_INHERITS selects the asked id");
  assert.deepEqual(reads, [ADMIN]);
  for (const [path, calls] of [["/platform/integrations/INT-999", 1], ["/platform/integrations/x", 0], ["/platform/integrations/INT-101?x=1", 0], ["/platform/integrations/%E0%A4%A", 0]] as const) {
    for (const accept of ["text/html", "application/json"]) {
      const before: number = reads.length;
      assert.deepEqual(await snapshot(await call(path, ADMIN, accept)), await snapshot(await call("/no/such/page", ADMIN, accept)), `INTEGRATIONDET_INHERITS ${path} ${accept} is unknown`);
      assert.equal(reads.length - before, calls, `INTEGRATIONDET_INHERITS ${path} read count`);
    }
  }
});

test("INTEGRATIONDET_DENY refused callers and a missing service inherit the unknown path", async (t) => {
  for (const accept of ["text/html", "application/json"]) {
    const denied = await rig(t, null);
    assert.deepEqual(await snapshot(await denied.call(`/platform/integrations/${integration.id}`, undefined, accept)), await snapshot(await denied.call("/no/such/page", undefined, accept)), `INTEGRATIONDET_DENY ${accept}`);
    assert.equal(denied.reads.length, 1);
    const absent = await rig(t, view, { service: false });
    assert.deepEqual(await snapshot(await absent.call(`/platform/integrations/${integration.id}`, undefined, accept)), await snapshot(await absent.call("/no/such/page", undefined, accept)));
  }
});

test("INTEGRATIONDET_PASSTHROUGH existing and unrelated paths retain their behavior and register links", async (t) => {
  const { call } = await rig(t);
  const register = await call("/platform/integrations"); assert.equal(register.status, 200);
  assert.match(await register.text(), /href="\/platform\/integrations\/INT-101">View A&amp;B &lt;outside&gt; service<\/a>/, "INTEGRATIONDET_PASSTHROUGH register links to detail");
  for (const path of ["/platform/operations", "/platform/integrations/INT-101/x", "/other"]) {
    const actual = await call(path), expected = await call(path === "/platform/operations" ? path : "/no/such/page");
    if (path !== "/platform/operations") assert.deepEqual(await snapshot(actual), await snapshot(expected));
    else assert.equal(actual.status, expected.status);
  }
});

test("INTEGRATIONDET_UNAVAILABLE a throwing read behaves like the throwing register read", async (t) => {
  const { call } = await rig(t, view, { throws: true });
  const detail = await snapshot(await call(`/platform/integrations/${integration.id}`));
  const register = await snapshot(await call("/platform/integrations"));
  assert.deepEqual(detail, register, "INTEGRATIONDET_UNAVAILABLE detail matches register failure");
  assert.notEqual(detail.status, 200); assert.doesNotMatch(detail.body, /private integration failure|Secret other/);
});
