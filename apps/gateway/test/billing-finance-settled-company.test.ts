import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { FinanceSettledPage } from "@studenthub/db/billing";
import { createFinanceSettledHttp, handleFinanceSettled, type FinanceSettledReads } from "../src/billing/finance-settled-http.js";

const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const PAGE: FinanceSettledPage = {
  balances: [
    { orgId: "first", companyName: "First", currencyCode: "USD", invoiced: "9", paid: "1", credited: "2", outstanding: "6" },
    { orgId: "c:1", companyName: "Sultan <Kids>", currencyCode: "K&W", invoiced: "3<4", paid: "2>1", credited: "0&0", outstanding: "1\"2" },
    { orgId: "c:1", companyName: "Sultan <Kids>", currencyCode: "USD", invoiced: "5", paid: "2", credited: "1", outstanding: "2" },
    { orgId: "gone", companyName: "Gone & Co", currencyCode: "EUR", invoiced: "7", paid: "7", credited: "0", outstanding: "0" },
  ],
  invoices: [{ transferId: "t", invoiceNumber: "SECRET-INVOICE", orgId: "c:1", companyName: "Sultan <Kids>", currencyCode: "KWD", invoiceDate: "2026-01-01", total: "3", status: "unpaid", lineCount: 1, paidOn: null, creditNumber: null, creditedOn: null }],
  page: 8, more: true, deletedOrgIds: ["gone"],
};

async function rig(t: TestContext, options: { reads?: Partial<FinanceSettledReads>; service?: boolean } = {}) {
  const calls: string[] = [];
  const reads: FinanceSettledReads = { async settled(who, filter) { calls.push(`${who}:${filter.status ?? "*"}:${filter.page}`); return who === "fin" ? PAGE : null; }, ...options.reads };
  const service = options.service === false ? undefined : createFinanceSettledHttp({
    sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never }, reads,
  });
  const server = createServer(async (req, res) => { if (!await handleFinanceSettled(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(origin + path, {
    method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept },
  });
  return { call, calls };
}

test("SETTLEDCO_SHOW company balances render escaped and JSON stays narrow", async (t) => {
  const x = await rig(t);
  const response = await x.call("/finance/settled/c%3A1", FIN, "text/html");
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.ok(html.includes("<h1>Sultan &lt;Kids&gt;</h1>"), "SETTLEDCO_SHOW company name is escaped");
  for (const text of ['href="/organization/invoices/c%3A1"', "K&amp;W", "3&lt;4", "2&gt;1", "0&amp;0", "1&quot;2", "USD", "Back to settled"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<form|<input|<button|SECRET-INVOICE/);
  const body = await (await x.call("/finance/settled/c%3A1", FIN)).json();
  assert.deepEqual(body, { orgId: "c:1", companyName: "Sultan <Kids>", deleted: false, balances: PAGE.balances.slice(1, 3) }, "SETTLEDCO_SHOW JSON contains only the company balance contract");
  const gone = await (await x.call("/finance/settled/gone", FIN, "text/html")).text();
  assert.doesNotMatch(gone, /href="\/organization\/invoices\/gone"/, "SETTLEDCO_SHOW deleted company has no invoice link");
  assert.ok(gone.includes("Gone &amp; Co (deleted company)"));
});

test("SETTLEDCO_READONLY detail only serves GET", async (t) => {
  const x = await rig(t);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await x.call("/finance/settled/c%3A1", FIN, "application/json", method);
    assert.equal(response.status, 405); assert.equal(response.headers.get("allow"), "GET");
  }
  assert.deepEqual(x.calls, []);
});

test("SETTLEDCO_INHERITS selects the asked company from one settled page-one read", async (t) => {
  const x = await rig(t);
  const body = await (await x.call("/finance/settled/c%3A1", FIN)).json();
  assert.deepEqual(body.balances, PAGE.balances.slice(1, 3), "SETTLEDCO_INHERITS only the asked company's balances are served");
  assert.deepEqual(x.calls, ["fin:*:1"]);
  for (const path of ["/finance/settled/missing", "/finance/settled/bad%20id", "/finance/settled/%E0%A4%A", "/finance/settled/c%3A1?x=1"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.deepEqual(x.calls, ["fin:*:1", "fin:*:1"], "SETTLEDCO_INHERITS malformed IDs and queries never reach settled");
});

test("SETTLEDCO_INHERITS a valid one-character company id is read normally", async (t) => {
  const balance = { orgId: "P", companyName: "Plain", currencyCode: "USD", invoiced: "4", paid: "1", credited: "0", outstanding: "3" };
  const x = await rig(t, { reads: { async settled(who, filter) { x.calls.push(`${who}:${filter.status ?? "*"}:${filter.page}`); return { ...PAGE, balances: [balance] }; } } });
  const response = await x.call("/finance/settled/P", FIN);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).balances, [balance]);
  assert.deepEqual(x.calls, ["fin:*:1"]);
  const write = await x.call("/finance/settled/P", FIN, "application/json", "POST");
  assert.equal(write.status, 405); assert.equal(write.headers.get("allow"), "GET");
});

test("SETTLEDCO_DENY detail inherits authentication and refusal responses", async (t) => {
  const x = await rig(t);
  const noSession = await x.call("/finance/settled/c%3A1"), badSession = await x.call("/finance/settled/c%3A1", "unknown");
  assert.equal(noSession.status, 401); assert.deepEqual(await noSession.json(), await badSession.json());
  const refusedJson = await x.call("/finance/settled/c%3A1", OTHER);
  const refusedHtml = await x.call("/finance/settled/c%3A1", OTHER, "text/html");
  assert.equal(refusedJson.status, 404); assert.equal(refusedHtml.status, 404);
  assert.deepEqual(x.calls, ["company-fin:*:1", "company-fin:*:1"]);
});

test("SETTLEDCO_PASSTHROUGH existing and unrelated paths keep their handling", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/settled", FIN)).status, 200);
  assert.equal((await x.call("/finance/settled?status=paid&page=2", FIN)).status, 200);
  assert.equal((await x.call("/finance/settled/c%3A1/x", FIN)).status, 404);
  for (const path of ["/finance/transfers", "/finance/bank-results", "/finance/bank-results/x"]) assert.equal((await x.call(path, FIN)).status, 418, path);
});

test("SETTLEDCO_UNAVAILABLE detail reports thrown and absent services as unavailable", async (t) => {
  const thrown = await rig(t, { reads: { async settled() { throw new Error("private stack marker"); } } });
  const response = await thrown.call("/finance/settled/c%3A1", FIN);
  assert.equal(response.status, 503, "SETTLEDCO_UNAVAILABLE a thrown settled read is 503");
  assert.deepEqual(await response.json(), { error: "settled_unavailable" });
  const absent = await rig(t, { service: false });
  assert.equal((await absent.call("/finance/settled/c%3A1", FIN)).status, 503);
});
