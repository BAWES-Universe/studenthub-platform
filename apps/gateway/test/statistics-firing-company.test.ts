import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { FiringHitMapService } from "../../../packages/reports/src/firing-hit-map.js";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";
import type { BrowserLoginApplication } from "../src/web-ui.js";

const ORIGIN = "https://studenthub.example";
const companies = [{ orgId: "alpha:1", name: "Alpha <&> Co" }, { orgId: "beta.two", name: "Beta" }];
const counts = [{ orgId: "alpha:1", month: "2026-11", total: 3 }, { orgId: "alpha:1", month: "2026-10", total: 1 },
  { orgId: "alpha:1", month: "2026-09", total: 3 }];

async function rig(t: TestContext, options: { configured?: boolean; map?: "missing"; staffThrows?: boolean } = {}) {
  const reads: string[] = [], staffChecks: string[] = [];
  const isStaff = async (id: string) => { staffChecks.push(id); if (options.staffThrows) throw Error("staff unavailable"); return id === "staff"; };
  const firing = new FiringHitMapService({ async firings() { return { companies, counts }; } }, { isStaff: async () => true }, () => new Date("2026-11-20T06:00:00Z"));
  const firingHitMap = async (viewer: string) => { reads.push(viewer); return options.map === "missing" ? undefined : firing.page(viewer); };
  const statistics = options.configured === false ? { page: async () => undefined } : { page: async () => undefined, firingHitMap };
  const service = { isStaff, statistics } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, ORIGIN, async s => ({ staff: "staff", other: "other" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session = "staff", accept = "application/json", method = "GET") => fetch(base + path,
    { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, reads, staffChecks };
}

test("FIRINGDET_SHOW a company detail renders all its values and the exact JSON projection", async t => {
  const x = await rig(t);
  const response = await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "text/html");
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.match(html, /<h1>Alpha &lt;&amp;&gt; Co<\/h1>/, "FIRINGDET_SHOW the company heading is escaped");
  assert.match(html, /records as of 2026-11-20/); assert.match(html, /<th scope="row">2026-11<\/th><td>3 <small>\(more than twice the average\)<\/small>/);
  assert.match(html, /<th scope="row">2026-10<\/th><td>1 <small>\(more than the average\)<\/small>/);
  assert.equal((html.match(/<tbody><tr>|<\/tr><tr>/g) ?? []).length, 12);
  assert.match(html, /<dt>12-month total<\/dt><dd>7<\/dd><dt>Average a month<\/dt><dd>0\.58<\/dd>/);
  assert.match(html, /href="\/workspace\/statistics\/firings">Back to placements ended per company<\/a>/);
  const json = await x.call("/workspace/statistics/firings/alpha%3A1");
  assert.equal(json.headers.get("content-type"), "application/json");
  const body = await json.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), ["status", "day", "months", "company"], "FIRINGDET_SHOW JSON has only the detail projection");
  assert.equal((body.company as { name: string }).name, "Alpha <&> Co");
  assert.deepEqual(x.reads, ["staff", "staff"]);
});

test("FIRINGDET_READONLY the detail is GET-only and contains no spike-email controls", async t => {
  const x = await rig(t);
  const html = await (await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "text/html")).text();
  assert.doesNotMatch(html, /<form|<button|name="email"/, "FIRINGDET_READONLY detail has no form or control");
  for (const method of ["POST", "PUT", "DELETE"]) {
    const r = await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "application/json", method);
    assert.equal(r.status, 405); assert.equal(r.headers.get("allow"), "GET");
  }
  for (const session of ["", "other", "unknown"]) assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1", session, "application/json", "POST")).status, 404);
  assert.deepEqual(x.reads, ["staff"]);
});

test("FIRINGDET_INHERITS selects the requested company from one map read and refuses invalid requests before reading", async t => {
  const x = await rig(t);
  const beta = await x.call("/workspace/statistics/firings/beta.two");
  assert.equal(beta.status, 200); assert.equal(((await beta.json()) as { company: { orgId: string } }).company.orgId, "beta.two", "FIRINGDET_INHERITS selects the asked orgId");
  assert.deepEqual(x.reads, ["staff"]);
  for (const path of ["/workspace/statistics/firings/nope", "/workspace/statistics/firings/alpha%3A1?x=1"]) assert.equal((await x.call(path)).status, 404, path);
  assert.deepEqual(x.reads, ["staff", "staff"], "FIRINGDET_INHERITS malformed query reads no map");
  for (const path of ["/workspace/statistics/firings/%", "/workspace/statistics/firings/a%20b", `/workspace/statistics/firings/${"x".repeat(129)}`]) assert.equal((await x.call(path)).status, 404, path);
  assert.deepEqual(x.reads, ["staff", "staff"]);
  const missing = await rig(t, { map: "missing" }); assert.equal((await missing.call("/workspace/statistics/firings/alpha%3A1")).status, 404); assert.deepEqual(missing.reads, ["staff"]);
  for (const accept of ["text/html", "application/json"]) {
    const a = await x.call("/workspace/statistics/firings/nope", "staff", accept), b = await x.call("/workspace/statistics/firings/alpha%3A1?x=1", "staff", accept);
    assert.equal(a.headers.get("content-type"), b.headers.get("content-type")); assert.equal(await a.text(), await b.text());
  }
});

test("FIRINGDET_DENY every authorization refusal is not found without a map read", async t => {
  const x = await rig(t);
  assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1", "other")).status, 404, "FIRINGDET_DENY non-staff cannot open detail");
  for (const accept of ["text/html", "application/json"]) for (const session of ["", "other", "unknown"])
    assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1", session, accept)).status, 404, `${accept} ${session}`);
  assert.deepEqual(x.reads, [], "FIRINGDET_DENY refused viewers never read the map");
  const throwing = await rig(t, { staffThrows: true }); assert.equal((await throwing.call("/workspace/statistics/firings/alpha%3A1")).status, 404); assert.deepEqual(throwing.reads, []);
  const absent = await rig(t, { configured: false }); assert.equal((await absent.call("/workspace/statistics/firings/alpha%3A1")).status, 404); assert.deepEqual(absent.reads, []);
});

test("FIRINGDET_PASSTHROUGH the full map links each company and deeper paths pass through", async t => {
  const x = await rig(t);
  const html = await (await x.call("/workspace/statistics/firings", "staff", "text/html")).text();
  assert.match(html, /href="\/workspace\/statistics\/firings\/alpha%3A1">Alpha &lt;&amp;&gt; Co<\/a>/);
  assert.match(html, /<th scope="row">Alpha &lt;&amp;&gt; Co<\/th><td class="danger">/, "FIRINGDET_PASSTHROUGH existing map row remains unchanged");
  assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1/x")).status, 418);
});

test("FIRINGDET_UNAVAILABLE detail and full map share the gateway error boundary", async t => {
  const loginRig = createSyntheticLoginRig(createLoginApplication), session = "s".repeat(43);
  await loginRig.sessions.put({ id: session, personId: "staff" });
  const reports = { isStaff: async () => true, page: async () => undefined, firingHitMap: async () => { throw Error("offline"); } };
  const login = { ...loginRig.app, staffMessages: { isStaff: async () => true, send: async () => undefined, idCards: { isStaff: async () => true, statistics: reports } } } as unknown as BrowserLoginApplication;
  const server = createGatewayServer(undefined, undefined, undefined, login);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string");
  for (const accept of ["text/html", "application/json"]) {
    const responses: Response[] = await Promise.all(["/workspace/statistics/firings", "/workspace/statistics/firings/alpha%3A1"].map((path): Promise<Response> => fetch(`http://127.0.0.1:${address.port}${path}`,
      { headers: { cookie: `__Host-studenthub_session=${session}`, accept } })));
    assert.deepEqual(responses.map(r => r.status), [503, 503]);
    assert.equal(responses[0]!.headers.get("content-type"), responses[1]!.headers.get("content-type"));
    assert.equal(await responses[0]!.text(), await responses[1]!.text(), `FIRINGDET_UNAVAILABLE same ${accept} error body`);
  }
});
