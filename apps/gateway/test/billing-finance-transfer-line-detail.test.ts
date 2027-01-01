import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { FinanceTransferDetail } from "@studenthub/db/billing";
import { createFinanceTransfersHttp, handleFinanceTransfers, type FinanceTransferReads } from "../src/billing/finance-transfers-http.js";

const FIN = "f".repeat(43), COMPANY = "c".repeat(43), UNKNOWN = "u".repeat(43);
const DETAIL: FinanceTransferDetail = {
  transferId: "t:oct.1", orgId: "org<&", companyName: "Sultan <Co>", periodStart: "2026-10-01", periodEnd: "2026-10-31",
  currencyCode: "K<W", status: "distributing", lineCount: 2, personCount: 2, companyTotal: "30.000", paymentReceivedOn: "2026-11-22",
  candidateTotal: "25.000", paidTotal: "10.000", paidCount: 1, version: 1, lines: [
    { lineId: "L-1", personId: "w1", personName: "Amal <Synthetic>", storeName: "Store & One", candidateTotal: "10.000", companyTotal: "12.000", paid: true },
    { lineId: "L-2", personId: "w2", personName: "Badr", storeName: "Second", candidateTotal: "15.000", companyTotal: "18.000", paid: false },
  ],
};

async function rig(t: TestContext, options: { transfer?: FinanceTransferReads["transfer"]; configured?: boolean } = {}) {
  const calls: string[] = [];
  const reads: FinanceTransferReads = {
    async list(who, filter) { calls.push(`list:${who}:${filter.page}`); return { transfers: [], page: 1, more: false }; },
    async transfer(who, id) { calls.push(`transfer:${who}:${id}`); return options.transfer ? options.transfer(who, id) : who === "fin" && id === DETAIL.transferId ? DETAIL : null; },
  };
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => id === FIN ? { personId: "fin" } as never
    : id === COMPANY ? { personId: "company-fin" } as never : undefined }, reads });
  const server = createServer(async (req, res) => {
    if (!await handleFinanceTransfers(req, res, options.configured === false ? undefined : service)) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(origin + path, {
    method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept },
  });
  return { call, calls };
}

test("FINLINEDET_SHOW line HTML and JSON show only the selected escaped line and its transfer context", async (t) => {
  const x = await rig(t);
  const page = await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const text of ["<h1>Amal &lt;Synthetic&gt;</h1>", "Sultan &lt;Co&gt;, 1 October 2026 to 31 October 2026",
    "<dd>Store &amp; One</dd>", "<dd>K&lt;W 10.000</dd>", "<dd>K&lt;W 12.000</dd>", "<dd>Paid</dd>",
    '<a href="/finance/transfers/t%3Aoct.1">Back to transfer</a>', '<a href="/finance/bank-results/transfers/t%3Aoct.1">Bank payments for this transfer</a>'])
    assert.ok(html.includes(text), `FINLINEDET_SHOW renders ${text}`);
  assert.doesNotMatch(html, /Amal <Synthetic>|Sultan <Co>|Store & One|<form|<button|<input|Second|15\.000/);
  const response = await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { transfer: { transferId: DETAIL.transferId, orgId: DETAIL.orgId, companyName: DETAIL.companyName,
    periodStart: DETAIL.periodStart, periodEnd: DETAIL.periodEnd, currencyCode: DETAIL.currencyCode, status: DETAIL.status }, line: DETAIL.lines[0] },
  "FINLINEDET_SHOW JSON has only transfer identity and the unchanged selected line");
  assert.deepEqual(x.calls, ["transfer:fin:t:oct.1", "transfer:fin:t:oct.1"]);
});

test("FINLINEDET_READONLY the line endpoint permits GET only and renders no controls", async (t) => {
  const x = await rig(t);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN, "text/html", method);
    assert.equal(response.status, 405); assert.equal(response.headers.get("allow"), "GET");
  }
  assert.deepEqual(x.calls, []);
});

test("FINLINEDET_INHERITS selects the asked line from one transfer read and rejects hidden or malformed ids", async (t) => {
  const x = await rig(t);
  const selected = await x.call("/finance/transfers/t%3Aoct.1/lines/L-2", FIN);
  assert.deepEqual((await selected.json()).line, DETAIL.lines[1], "FINLINEDET_INHERITS serves the line id that was asked");
  const missing = await x.call("/finance/transfers/t%3Aoct.1/lines/L-other", FIN);
  const refused = await x.call("/finance/transfers/other/lines/L-1", FIN);
  assert.equal(missing.status, 404); assert.equal(refused.status, 404);
  assert.deepEqual(await missing.json(), await refused.json());
  const before = x.calls.length;
  for (const path of ["/finance/transfers/%E0%A4%A/lines/L-1", "/finance/transfers/a%20b/lines/L-1", "/finance/transfers/t%3Aoct.1/lines/%E0%A4%A",
    "/finance/transfers/t%3Aoct.1/lines/a%20b", `/finance/transfers/t%3Aoct.1/lines/${"a".repeat(257)}`])
    assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.equal(x.calls.length, before, "FINLINEDET_INHERITS malformed ids never reach transfer reads");
  assert.deepEqual(x.calls, ["transfer:fin:t:oct.1", "transfer:fin:t:oct.1", "transfer:fin:other"], "FINLINEDET_INHERITS uses only one transfer read per valid request and never list");
});

test("FINLINEDET_DENY authentication and transfer authorization reveal neither transfer nor line", async (t) => {
  const x = await rig(t);
  for (const accept of ["text/html", "application/json"]) {
    assert.equal((await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", undefined, accept)).status, 401);
    assert.equal((await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", UNKNOWN, accept)).status, 401);
    const company = await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", COMPANY, accept);
    assert.equal(company.status, 404);
    assert.doesNotMatch(await company.text(), /Amal|Synthetic|10\.000/);
  }
  const denied = await x.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN);
  const unavailable = await x.call("/finance/transfers/nope/lines/L-1", FIN);
  assert.equal(unavailable.status, 404);
  assert.equal(denied.status, 200, "authorized fixture remains visible");
  assert.deepEqual(x.calls, ["transfer:company-fin:t:oct.1", "transfer:company-fin:t:oct.1", "transfer:fin:t:oct.1", "transfer:fin:nope"]);
});

test("FINLINEDET_UNAVAILABLE transfer failures and missing service use the transfer unavailable response", async (t) => {
  const thrown = await rig(t, { transfer: async () => { throw new Error("secret stack"); } });
  const response = await thrown.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN);
  assert.equal(response.status, 503, "FINLINEDET_UNAVAILABLE thrown reads are 503");
  assert.deepEqual(await response.json(), { error: "transfers_unavailable" }, "FINLINEDET_UNAVAILABLE thrown reads are 503");
  const absent = await rig(t, { configured: false });
  const absentResponse = await absent.call("/finance/transfers/t%3Aoct.1/lines/L-1", FIN);
  assert.equal(absentResponse.status, 503); assert.deepEqual(await absentResponse.json(), { error: "transfers_unavailable" });
});

test("FINLINEDET_PASSTHROUGH deeper transfer paths remain not found and unrelated paths pass through", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/transfers/t%3Aoct.1/lines/L-1/x", FIN)).status, 404);
  assert.equal((await x.call("/finance/transfers/t%3Aoct.1/x", FIN)).status, 404);
  assert.equal((await x.call("/finance/bank-results/transfers/t%3Aoct.1", FIN)).status, 418);
  assert.equal((await x.call("/finance/settled", FIN)).status, 418);
  assert.deepEqual(x.calls, []);
});
