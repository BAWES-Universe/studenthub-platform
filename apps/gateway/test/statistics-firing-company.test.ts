import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import type { FiringHitMap } from "../../../packages/reports/src/firing-hit-map.js";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import type { BrowserLoginApplication } from "../src/web-ui.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

const MAP: FiringHitMap & { readonly spikeEmail: boolean } = {
  day: "2026-11-20", months: ["2026-11", "2026-10"], spikeEmail: true,
  companies: [
    { orgId: "alpha:1", name: "Alpha <One>", cells: [{ month: "2026-11", total: 3, level: "danger" }, { month: "2026-10", total: 1, level: null }], total: 4, average: 0.33 },
    { orgId: "beta", name: "Beta & Co", cells: [{ month: "2026-11", total: 1, level: "warning" }, { month: "2026-10", total: 0, level: null }], total: 1, average: 0.08 },
  ],
};

async function rig(t: TestContext, options: { map?: FiringHitMap | undefined; configured?: boolean; throwsStaff?: boolean } = {}) {
  const reads: string[] = [], staffChecks: string[] = [];
  const firingHitMap = async (viewer: string) => { reads.push(viewer); return Object.hasOwn(options, "map") ? options.map : MAP; };
  const statistics = { page: async () => undefined, ...(options.configured === false ? {} : { firingHitMap }) };
  const isStaff = async (viewer: string) => { staffChecks.push(viewer); if (options.throwsStaff) throw Error("no"); return viewer === "staff"; };
  const service = { isStaff, statistics } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async session => ({ staff: "staff", other: "other" } as Record<string, string>)[session])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session = "staff", accept = "application/json", method = "GET") => fetch(base + path, { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
  return { call, reads, staffChecks };
}

test("FIRINGDET_SHOW selected company is rendered and JSON contains only the detail contract", async t => {
  const x = await rig(t);
  const response = await x.call("/workspace/statistics/firings/alpha%3A1");
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.deepEqual(body, { status: "ok", day: MAP.day, months: MAP.months, company: MAP.companies[0] }, "FIRINGDET_SHOW JSON has only the selected company and map dates");
  const html = await (await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "text/html")).text();
  assert.match(html, /<h1>Alpha &lt;One&gt;<\/h1>/, "FIRINGDET_SHOW company heading is escaped");
  assert.match(html, /2026-11<\/th><td>3 <small>\(more than twice the average\)<\/small>/);
  assert.match(html, /2026-10<\/th><td>1<\/td>/); assert.match(html, /2026-11-20/);
  assert.match(html, /12-month total<\/dt><dd>4/); assert.match(html, /Average a month<\/dt><dd>0\.33/);
  assert.match(html, /href="\/workspace\/statistics\/firings"/);
  assert.equal(x.reads.length, 2);
});

test("FIRINGDET_READONLY detail has no controls and only permits GET", async t => {
  const x = await rig(t);
  const html = await (await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "text/html")).text();
  assert.doesNotMatch(html, /<form|<button|<input|spike email/i, "FIRINGDET_READONLY detail renders no spike email form or control");
  for (const method of ["POST", "PUT", "DELETE"]) { const r = await x.call("/workspace/statistics/firings/alpha%3A1", "staff", "application/json", method); assert.equal(r.status, 405); assert.equal(r.headers.get("allow"), "GET"); }
  const denied = await x.call("/workspace/statistics/firings/alpha%3A1", "other", "application/json", "POST");
  assert.deepEqual([denied.status, await denied.text()], [404, JSON.stringify({ status: "not_found" })]);
});

test("FIRINGDET_INHERITS detail selects in memory once and rejects absent or malformed ids and queries", async t => {
  const x = await rig(t);
  assert.equal((await x.call("/workspace/statistics/firings/beta")).status, 200);
  assert.equal(x.reads.length, 1, "FIRINGDET_INHERITS query reaches firingHitMap once");
  const missing = await x.call("/workspace/statistics/firings/missing");
  assert.equal(missing.status, 404, "FIRINGDET_INHERITS missing company is not found");
  assert.equal(x.reads.length, 2);
  for (const path of ["/workspace/statistics/firings/%E0%A4%A", "/workspace/statistics/firings/bad%20id", "/workspace/statistics/firings/beta?x=1"]) assert.equal((await x.call(path)).status, 404, path);
  assert.equal(x.reads.length, 2, "malformed ids and queries read nothing");
  const empty = await rig(t, { map: undefined }); assert.equal((await empty.call("/workspace/statistics/firings/beta")).status, 404);
});

test("FIRINGDET_DENY refused callers and missing services never read the map", async t => {
  for (const [session, throwsStaff] of [["", false], ["other", false], ["unknown", false], ["staff", true]] as const) {
    const x = await rig(t, { throwsStaff });
    for (const accept of ["application/json", "text/html"]) assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1", session, accept)).status, 404,
      "FIRINGDET_DENY nonstaff detail is not found");
    assert.deepEqual(x.reads, [], "FIRINGDET_DENY nonstaff detail is not found");
  }
  const x = await rig(t, { configured: false }); assert.equal((await x.call("/workspace/statistics/firings/alpha%3A1")).status, 404); assert.deepEqual(x.reads, []);
});

test("FIRINGDET_PASSTHROUGH full map links each company and deeper paths pass through", async t => {
  const x = await rig(t);
  const html = await (await x.call("/workspace/statistics/firings", "staff", "text/html")).text();
  assert.match(html, /href="\/workspace\/statistics\/firings\/alpha%3A1">View Alpha &lt;One&gt; ended placements<\/a>/);
  assert.match(html, /href="\/workspace\/statistics\/firings\/beta">View Beta &amp; Co ended placements<\/a>/);
  assert.equal((await x.call("/workspace/statistics/firings/beta/x")).status, 418);
});

test("FIRINGDET_UNAVAILABLE detail and full map share the real gateway error boundary", async t => {
  const loginRig = createSyntheticLoginRig(createLoginApplication), session = "s".repeat(43);
  await loginRig.sessions.put({ id: session, personId: "staff" });
  const statistics = { page: async () => undefined, firingHitMap: async () => { throw Error("private stack and company"); } };
  const idCards = { isStaff: async () => true, statistics } as unknown as IdCardsHttpService;
  const login = { ...loginRig.app, staffMessages: { idCards }, web: { origin: "https://studenthub.invalid", profiles: { readOwn: async () => ({ kind: "not_found" }) } } } as unknown as BrowserLoginApplication;
  const server = createGatewayServer(undefined, undefined, undefined, login);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string"); const base = `http://127.0.0.1:${address.port}`, cookie = `__Host-studenthub_session=${session}`;
  for (const accept of ["application/json", "text/html"]) {
    const headers = { accept, cookie }, detail = await fetch(`${base}/workspace/statistics/firings/alpha%3A1`, { headers }), full = await fetch(`${base}/workspace/statistics/firings`, { headers });
    assert.equal(detail.status, 503); assert.equal(detail.status, full.status); assert.equal(detail.headers.get("content-type"), full.headers.get("content-type"));
    const detailBody = await detail.text(), fullBody = await full.text(); assert.equal(detailBody, fullBody, `FIRINGDET_UNAVAILABLE ${accept} uses the shared error response`);
    assert.doesNotMatch(detailBody, /private stack|Alpha <One>/); if (accept === "application/json") assert.deepEqual(JSON.parse(detailBody), { ok: false, error: "service_unavailable" }); else assert.match(detailBody, /StudentHub isn.t responding right now/);
  }
});
