import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { FinanceSettledPage } from "@studenthub/db/billing";
import { createFinanceSettledHttp, handleFinanceSettled, type FinanceSettledReads } from "../src/billing/finance-settled-http.js";

const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const balances = [
  { orgId: "c:1", companyName: "Sultan <&>", currencyCode: "K<WD", invoiced: "3<&", paid: "2<&", credited: "1<&", outstanding: "0<&" },
  { orgId: "other", companyName: "Other", currencyCode: "USD", invoiced: "9", paid: "0", credited: "0", outstanding: "9" },
  { orgId: "c:1", companyName: "Sultan <&>", currencyCode: "USD", invoiced: "4", paid: "3", credited: "0", outstanding: "1" },
] as const;
const PAGE: FinanceSettledPage = { balances, invoices: [], page: 7, more: true, deletedOrgIds: [] };

async function rig(t: TestContext, options: { page?: FinanceSettledPage | null; throws?: boolean; configured?: boolean } = {}) {
  const calls: Array<{ who: string; filter: unknown }> = [];
  const reads: FinanceSettledReads = { async settled(who, filter) {
    calls.push({ who, filter });
    if (options.throws) throw new Error("private stack");
    if (who !== "fin") return null;
    return options.page === undefined ? PAGE : options.page;
  } };
  const service = createFinanceSettledHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never }, reads });
  const server = createServer(async (req, res) => { if (!await handleFinanceSettled(req, res, options.configured === false ? undefined : service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(origin + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

test("SETTLEDCO_SHOW one company is rendered and serialized without invoice data", async (t) => {
  const x = await rig(t);
  const response = await x.call("/finance/settled/c%3A1", FIN);
  assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), "application/json"); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { orgId: "c:1", companyName: "Sultan <&>", deleted: false, balances: [balances[0], balances[2]] }, "SETTLEDCO_SHOW JSON contains only the selected balance contract");
  const htmlResponse = await x.call("/finance/settled/c%3A1", FIN, "text/html");
  const html = await htmlResponse.text();
  assert.equal(htmlResponse.status, 200); assert.equal(htmlResponse.headers.get("cache-control"), "no-store");
  for (const value of ["<h1>Sultan &lt;&amp;&gt;</h1>", 'href="/organization/invoices/c%3A1"', "K&lt;WD", "3&lt;&amp;", "2&lt;&amp;", "1&lt;&amp;", "0&lt;&amp;", "USD", 'href="/finance/settled"']) assert.ok(html.includes(value), `SETTLEDCO_SHOW renders ${value}`);
  assert.doesNotMatch(html, /<form|<input|Sultan <&>|Other|invoiceNumber/, "SETTLEDCO_SHOW page is escaped and has no controls or invoices");
  const deletedPage = { ...PAGE, deletedOrgIds: ["c:1"] };
  const deleted = await rig(t, { page: deletedPage });
  const deletedHtml = await (await deleted.call("/finance/settled/c%3A1", FIN, "text/html")).text();
  assert.doesNotMatch(deletedHtml, /href="\/organization\/invoices\//, "SETTLEDCO_SHOW a deleted company has no invoice link");
  assert.ok(deletedHtml.includes("Sultan &lt;&amp;&gt; (deleted company)"), "SETTLEDCO_SHOW deleted label renders");
});

test("SETTLEDCO_READONLY detail permits GET only and contains no form", async (t) => {
  const x = await rig(t);
  for (const method of ["POST", "PUT", "DELETE"]) { const r = await x.call("/finance/settled/c%3A1", FIN, "application/json", method); assert.equal(r.status, 405); assert.equal(r.headers.get("allow"), "GET", "SETTLEDCO_READONLY allow is GET exactly"); }
  assert.equal(x.calls.length, 0, "SETTLEDCO_READONLY writes never reach reads");
});

test("SETTLEDCO_INHERITS selects balances from exactly one unfiltered page-one read", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/settled/c%3A1", FIN)).status, 200);
  assert.deepEqual(x.calls, [{ who: "fin", filter: { page: 1 } }], "SETTLEDCO_INHERITS one page-one settled read");
  assert.equal((await x.call("/finance/settled/missing", FIN)).status, 404, "SETTLEDCO_INHERITS absent balance is not found");
  const before = x.calls.length;
  for (const path of ["/finance/settled/%E0%A4%A", "/finance/settled/a%20b", "/finance/settled/c%3A1?x=1", "/finance/settled/c%3A1/x"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.equal(x.calls.length, before, "SETTLEDCO_INHERITS malformed paths never call settled");
});

test("SETTLEDCO_DENY detail inherits authentication and refusal responses", async (t) => {
  const x = await rig(t);
  const noCookie = await x.call("/finance/settled/c%3A1"), badCookie = await x.call("/finance/settled/c%3A1", "x"), refused = await x.call("/finance/settled/c%3A1", OTHER);
  assert.equal(noCookie.status, 401); assert.deepEqual(await noCookie.json(), await badCookie.json()); assert.equal(refused.status, 404);
  const html = await x.call("/finance/settled/c%3A1", OTHER, "text/html"); assert.equal(html.status, 404); assert.ok((await html.text()).includes("Not found"));
});

test("SETTLEDCO_PASSTHROUGH deeper and unrelated paths retain dispatch", async (t) => {
  const x = await rig(t);
  for (const [session, method] of [[undefined, "GET"], ["x", "GET"], [FIN, "GET"], [FIN, "POST"], [undefined, "PUT"]] as const) {
    const response = await x.call("/finance/settled/c%3A1/x", session, "application/json", method);
    assert.equal(response.status, 404, `SETTLEDCO_PASSTHROUGH deeper ${method} path is not found`);
    assert.deepEqual(await response.json(), { error: "not_found" });
  }
  assert.equal(x.calls.length, 0, "SETTLEDCO_PASSTHROUGH deeper paths never reach reads");
  for (const path of ["/finance/transfers", "/finance/bank-results"]) assert.equal((await x.call(path, FIN)).status, 418, `SETTLEDCO_PASSTHROUGH ${path}`);
});

test("SETTLEDCO_UNAVAILABLE thrown and missing services use settled unavailable", async (t) => {
  const thrown = await rig(t, { throws: true }); const a = await thrown.call("/finance/settled/c%3A1", FIN); assert.equal(a.status, 503, "SETTLEDCO_UNAVAILABLE throw is 503"); assert.deepEqual(await a.json(), { error: "settled_unavailable" }, "SETTLEDCO_UNAVAILABLE throw is 503");
  const missing = await rig(t, { configured: false }); const b = await missing.call("/finance/settled/c%3A1", FIN); assert.equal(b.status, 503); assert.deepEqual(await b.json(), { error: "settled_unavailable" });
});
