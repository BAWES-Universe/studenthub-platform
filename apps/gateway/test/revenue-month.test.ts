import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import type { RevenuePage } from "../../../packages/reports/src/revenue.js";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";
import type { BrowserLoginApplication } from "../src/web-ui.js";

const ROW = { currency: "KWD", month: "2026-10", transfers: 2, companyTotal: "300.500", candidateTotal: "200.250", grossProfit: "100.250", received: "300.500" } as const;
const OTHER = { currency: "USD", month: "2026-10", transfers: 9, companyTotal: "900.000", candidateTotal: "800.000", grossProfit: "100.000", received: "700.000" } as const;
const PAGE: RevenuePage = { day: "2026-11-23", months: ["2026-10"], received: [], monthly: [OTHER, ROW], reconciliation: [], missing: [] };

async function rig(t: TestContext, options: { allowed?: boolean; page?: RevenuePage; throwAuth?: boolean; noService?: boolean } = {}) {
  const calls: string[] = [];
  const revenue = options.noService ? undefined : {
    async mayViewRevenue(person: string) { calls.push(`allow:${person}`); if (options.throwAuth) throw Error("auth"); return options.allowed ?? true; },
    async page(person: string) { calls.push(`page:${person}`); return options.page === undefined && "page" in options ? undefined : options.page ?? PAGE; },
  };
  const service = { isStaff: async () => true, revenue } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => s === "good" ? "admin" : undefined)) { res.writeHead(418); res.end("passthrough"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path = "/reports/revenue/KWD/2026-10", accept = "application/json", method = "GET", session = "good") => fetch(base + path,
    { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
  return { call, calls };
}

test("REVENUEMONTH_SHOW returns one escaped monthly row in HTML and the exact JSON projection", async t => {
  const x = await rig(t, { page: { ...PAGE, day: "<day>", monthly: [{ ...ROW, currency: "KWD", companyTotal: "<300&" }] } });
  const response = await x.call();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ok", day: "<day>", month: { ...ROW, companyTotal: "<300&" } }, "REVENUEMONTH_SHOW JSON has only status, day and the unchanged row");
  const htmlResponse = await x.call(undefined, "text/html"), html = await htmlResponse.text();
  assert.equal(htmlResponse.status, 200); assert.equal(htmlResponse.headers.get("cache-control"), "no-store");
  for (const text of ["October 2026", "KWD", "&lt;day&gt;", "2", "&lt;300&amp;", "200.250", "100.250", "300.500"]) assert.match(html, new RegExp(text));
  assert.match(html, /<a href="\/reports\/revenue">Back to revenue<\/a>/, "REVENUEMONTH_SHOW detail page links back to revenue");
});

test("REVENUEMONTH_READONLY authorizes first, offers no controls and permits only GET", async t => {
  const x = await rig(t);
  const html = await (await x.call(undefined, "text/html")).text();
  assert.doesNotMatch(html, /<form|<input|<button|<select|<textarea/i);
  const deniedMethod = await x.call(undefined, "application/json", "POST");
  assert.equal(deniedMethod.status, 405); assert.equal(deniedMethod.headers.get("allow"), "GET");
  const denied = await x.call(undefined, "application/json", "POST", "bad");
  assert.equal(denied.status, 404); assert.equal(await denied.text(), JSON.stringify({ status: "not_found" }));
});

test("REVENUEMONTH_INHERITS selects currency and month from one page call and refuses invalid detail requests before reading", async t => {
  const x = await rig(t);
  const body = await (await x.call()).json() as { month: typeof ROW };
  assert.deepEqual(body.month, ROW, "REVENUEMONTH_INHERITS selects both the asked currency and month");
  assert.deepEqual(x.calls, ["allow:admin", "page:admin"]);
  for (const path of ["/reports/revenue/EUR/2026-10", "/reports/revenue/KWD/2025-01"]) assert.equal((await x.call(path)).status, 404);
  assert.equal(x.calls.filter(c => c.startsWith("page:")).length, 3);
  for (const path of ["/reports/revenue/kwd/2026-10", "/reports/revenue/KWDD/2026-10", "/reports/revenue/KWD/2026-13", "/reports/revenue/KWD/2026-10?x=1"]) assert.equal((await x.call(path)).status, 404);
  assert.equal(x.calls.filter(c => c.startsWith("page:")).length, 3, "REVENUEMONTH_INHERITS malformed details never call page");
  const empty = await rig(t, { page: undefined });
  assert.equal((await empty.call()).status, 404);
});

test("REVENUEMONTH_DENY every authorization refusal is identical and never reads the page", async t => {
  for (const options of [{ allowed: false }, { throwAuth: true }, { noService: true }]) {
    const x = await rig(t, options);
    for (const accept of ["application/json", "text/html"]) {
      const refused = await x.call(undefined, accept), unknown = await x.call(undefined, accept, "GET", "bad");
      assert.equal(refused.status, 404, "REVENUEMONTH_DENY never calls page"); assert.equal(unknown.status, 404, "REVENUEMONTH_DENY never calls page"); assert.equal(await refused.text(), await unknown.text());
    }
    assert.equal(x.calls.some(c => c.startsWith("page:")), false, "REVENUEMONTH_DENY never calls page");
  }
  const signedOut = await rig(t); assert.equal((await signedOut.call(undefined, "application/json", "GET", "")).status, 404);
  assert.equal(signedOut.calls.some(c => c.startsWith("page:")), false, "REVENUEMONTH_DENY signed out never calls page");
});

test("REVENUEMONTH_PASSTHROUGH keeps the revenue page and other paths while adding month links", async t => {
  const x = await rig(t);
  const html = await (await x.call("/reports/revenue", "text/html")).text();
  assert.match(html, /<th scope="row">October 2026<\/th><td>9<\/td><td>900\.000<\/td>/, "existing revenue row markup stays intact");
  assert.match(html, /href="\/reports\/revenue\/KWD\/2026-10"/, "operator admin revenue page links to the month");
  assert.equal((await x.call("/reports/operations")).status, 404, "the earlier statistics handler keeps its operations response");
  for (const path of ["/reports/revenue/KWD", "/reports/revenue/KWD/2026-10/x"]) assert.equal((await x.call(path)).status, 418);
});

test("REVENUEMONTH_UNAVAILABLE detail and revenue throws reach the same gateway error boundary", async t => {
  const loginRig = createSyntheticLoginRig(createLoginApplication), session = "s".repeat(43);
  await loginRig.sessions.put({ id: session, personId: "admin" });
  const revenue = { mayViewRevenue: async () => true, page: async () => { throw Error("unavailable"); } };
  const idCards = { isStaff: async () => true, revenue } as unknown as IdCardsHttpService;
  const login = { ...loginRig.app, staffMessages: { isStaff: async () => true, send: async () => undefined, idCards } } as unknown as BrowserLoginApplication;
  const server = createGatewayServer(undefined, undefined, undefined, login);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { cookie: `__Host-studenthub_session=${session}` };
  for (const accept of ["application/json", "text/html"]) {
    const detail = await fetch(`${base}/reports/revenue/KWD/2026-10`, { headers: { ...headers, accept } });
    const revenuePage = await fetch(`${base}/reports/revenue`, { headers: { ...headers, accept } });
    assert.equal(detail.status, 503); assert.equal(detail.status, revenuePage.status);
    assert.equal(detail.headers.get("content-type"), revenuePage.headers.get("content-type"));
    assert.equal(await detail.text(), await revenuePage.text(), `REVENUEMONTH_UNAVAILABLE ${accept} uses the shared error response`);
  }
});
