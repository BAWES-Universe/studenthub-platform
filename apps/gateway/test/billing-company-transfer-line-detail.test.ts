import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { CompanyTransferDetail } from "@studenthub/db/billing";
import { createInvoicesHttp, handleInvoices, type TransferInvoiceReads } from "../src/billing/invoices-http.js";

const SESSION = "s".repeat(43), UNKNOWN = "u".repeat(43);
const DETAIL: CompanyTransferDetail = {
  transferId: "transfer:1", orgId: "org:1", companyName: "Acme <Company>", periodStart: "2026-10-01", periodEnd: "2026-10-31",
  currencyCode: "KWD", status: "distributing", lineCount: 2, personCount: 2, companyTotal: "22.750", paymentReceivedOn: null,
  lines: [
    { lineId: "line:first", personName: "Other Person", storeName: "Other Store", worked: null, companyTotal: "12.250", paid: true },
    { lineId: "line:2", personName: "Amal <Synthetic>", storeName: "Shop <One>", worked: { hours: "5", minutes: 15 }, companyTotal: "10.500", paid: false },
  ],
};

async function rig(t: TestContext, options: { transfer?: TransferInvoiceReads["companyTransfer"]; configured?: boolean; noTransferRead?: boolean } = {}) {
  const calls: string[] = [];
  const never = (name: string) => async () => { calls.push(name); return null; };
  const reads: TransferInvoiceReads = {
    listForOrganization: never("list"), document: never("pdf"), statement: never("statement"), companyTransfers: never("transfers"),
    companyTransfer: options.noTransferRead ? undefined : options.transfer ?? (async (principal, orgId, transferId) => {
      calls.push(`transfer:${principal}:${orgId}:${transferId}`);
      return principal === "reader" && orgId === DETAIL.orgId && transferId === DETAIL.transferId ? DETAIL : null;
    }),
  };
  const service = options.configured === false ? undefined : createInvoicesHttp({
    sessions: { get: async id => id === SESSION ? { personId: "reader" } as never : undefined }, reads,
  });
  const server = createServer(async (req, res) => { if (!await handleInvoices(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(origin + path, {
    method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) },
  });
  return { call, calls };
}

const PATH = "/organization/org%3A1/transfers/transfer%3A1/lines/line%3A2";

test("ORGLINEDET_SHOW a company transfer line is the escaped HTML page or the narrow JSON resource", async t => {
  const x = await rig(t);
  const page = await x.call(PATH, SESSION, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const value of ["<h1>Amal &lt;Synthetic&gt;</h1>", "Acme &lt;Company&gt;, 1 October 2026 to 31 October 2026", "5 h 15 min",
    "KWD 10.500", "Not paid yet", 'href="/organization/org%3A1/transfers/transfer%3A1"']) assert.ok(html.includes(value), `ORGLINEDET_SHOW page contains ${value}`);
  assert.ok(html.includes("Shop &lt;One&gt;"), "ORGLINEDET_SHOW every text value is escaped");
  assert.doesNotMatch(html, /<Company>|<Synthetic>|<One>/, "ORGLINEDET_SHOW every text value is escaped");
  assert.doesNotMatch(html, /salary|12\.250|22\.750/i, "ORGLINEDET_SHOW the person's salary and transfer totals stay hidden");
  const response = await x.call(PATH, SESSION);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { transfer: { transferId: DETAIL.transferId, orgId: DETAIL.orgId, companyName: DETAIL.companyName,
    periodStart: DETAIL.periodStart, periodEnd: DETAIL.periodEnd, currencyCode: DETAIL.currencyCode, status: DETAIL.status }, line: DETAIL.lines[1] },
  "ORGLINEDET_SHOW JSON has only its transfer identity and unchanged selected line");
});

test("ORGLINEDET_READONLY the line detail has no controls and only permits GET", async t => {
  const x = await rig(t);
  const html = await (await x.call(PATH, SESSION, "text/html")).text();
  assert.doesNotMatch(html, /<form|<button|<input|<select|<textarea/i, "ORGLINEDET_READONLY page has no form or control");
  const response = await x.call(PATH, SESSION, "application/json", "POST");
  assert.equal(response.status, 405); assert.equal(response.headers.get("allow"), "GET");
  assert.deepEqual(x.calls, ["transfer:reader:org:1:transfer:1"], "ORGLINEDET_READONLY POST performs no read or write");
});

test("ORGLINEDET_INHERITS a line comes only from one authorized transfer read and invalid or foreign lines are identical not found", async t => {
  const x = await rig(t);
  const selected = await x.call(PATH, SESSION);
  assert.equal(selected.status, 200);
  assert.deepEqual((await selected.json() as { line: unknown }).line, DETAIL.lines[1], "ORGLINEDET_INHERITS one transfer read selects the requested line");
  assert.deepEqual(x.calls, ["transfer:reader:org:1:transfer:1"], "ORGLINEDET_INHERITS one transfer read selects the requested line");
  const unknown = await x.call("/organization/org%3A1/transfers/transfer%3A1/lines/missing", SESSION);
  const foreign = await x.call("/organization/org%3A1/transfers/transfer%3A1/lines/line%3Aforeign", SESSION);
  assert.equal(unknown.status, 404); assert.deepEqual(await unknown.json(), await foreign.json());
  const before = x.calls.length;
  for (const path of ["/organization/%E0%A4%A/transfers/transfer%3A1/lines/line%3A2", "/organization/bad%20org/transfers/transfer%3A1/lines/line%3A2",
    "/organization/org%3A1/transfers/%E0%A4%A/lines/line%3A2", "/organization/org%3A1/transfers/bad%20id/lines/line%3A2",
    "/organization/org%3A1/transfers/transfer%3A1/lines/%E0%A4%A", "/organization/org%3A1/transfers/transfer%3A1/lines/bad%20id"])
    assert.equal((await x.call(path, SESSION)).status, 404, path);
  assert.equal(x.calls.length, before, "ORGLINEDET_INHERITS malformed ids never call transfer");
  const noRead = await rig(t, { noTransferRead: true });
  assert.equal((await noRead.call(PATH, SESSION)).status, 404);
  assert.equal((await x.call(PATH + "/x", SESSION)).status, 418);
  assert.equal((await x.call("/organization/org%3A1/transfers/transfer%3A1/x", SESSION)).status, 418);
});

test("ORGLINEDET_DENY missing and unknown sessions are unauthorized while a refused viewer is indistinguishable from missing", async t => {
  const x = await rig(t);
  const noSession = await x.call(PATH), unknownSession = await x.call(PATH, UNKNOWN), refused = await x.call("/organization/org%3A1/transfers/missing/lines/line%3A2", SESSION);
  assert.equal(noSession.status, 401); assert.deepEqual(await noSession.json(), await unknownSession.json());
  assert.equal(refused.status, 404);
  const html401 = await x.call(PATH, undefined, "text/html"), html404 = await x.call("/organization/org%3A1/transfers/missing/lines/line%3A2", SESSION, "text/html");
  assert.equal(html401.status, 401); assert.equal(html404.status, 404);
});

test("ORGLINEDET_UNAVAILABLE a throwing or absent transfer service gives the standard unavailable response", async t => {
  const throwing = await rig(t, { transfer: async () => { throw new Error("private stack marker"); } });
  const response = await throwing.call(PATH, SESSION);
  assert.equal(response.status, 503, "ORGLINEDET_UNAVAILABLE thrown transfer is unavailable, not not-found");
  assert.deepEqual(await response.json(), { error: "invoices_unavailable" });
  const absent = await rig(t, { configured: false });
  const unavailable = await absent.call(PATH, SESSION);
  assert.equal(unavailable.status, 503); assert.deepEqual(await unavailable.json(), { error: "invoices_unavailable" });
});

test("ORGLINEDET_PASSTHROUGH deeper and pre-existing paths retain their existing ownership", async t => {
  const x = await rig(t);
  assert.equal((await x.call("/organization/org%3A1/transfers/transfer%3A1", SESSION)).status, 200);
  assert.equal((await x.call(PATH + "/x", SESSION)).status, 418);
  assert.equal((await x.call("/organization/org%3A1/transfers/transfer%3A1/x", SESSION)).status, 418);
});
