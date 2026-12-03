import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { CompanyTransferDetail } from "@studenthub/db/billing";
import { createInvoicesHttp, handleInvoices, type TransferInvoiceReads } from "../src/billing/invoices-http.js";

const FIN = "f".repeat(43), OTHER = "o".repeat(43), UNKNOWN = "u".repeat(43);
const DETAIL: CompanyTransferDetail = {
  transferId: "transfer:one", orgId: "org:one", companyName: "Company <One>", periodStart: "2026-10-01", periodEnd: "2026-10-31",
  currencyCode: "K<W>D", status: "distributing", lineCount: 2, personCount: 2, companyTotal: "999.000", paymentReceivedOn: "2026-11-02",
  lines: [
    { lineId: "line:one", personName: "Amal <Person>", storeName: "Store <North>", worked: { hours: "5<script>", minutes: 15 }, companyTotal: "10.500&", paid: true },
    { lineId: "line-two", personName: "Noor", storeName: "Store Two", worked: null, companyTotal: "2.250", paid: false },
  ],
};

async function serve(t: TestContext, options: { transfer?: (viewer: string, orgId: string, transferId: string) => Promise<CompanyTransferDetail | null>; configured?: boolean } = {}) {
  const calls: string[] = [];
  const reads: TransferInvoiceReads = {
    async listForOrganization() { calls.push("list"); return null; }, async document() { calls.push("pdf"); return null; }, async statement() { calls.push("statement"); return null; },
    async companyTransfers() { calls.push("transfers"); return null; },
    async companyTransfer(viewer, orgId, transferId) { calls.push(`transfer:${viewer}:${orgId}:${transferId}`); return options.transfer ? options.transfer(viewer, orgId, transferId) : viewer === "fin" && orgId === DETAIL.orgId && transferId === DETAIL.transferId ? DETAIL : null; },
  };
  const service = options.configured === false ? undefined : createInvoicesHttp({ sessions: { get: async id => id === FIN ? { personId: "fin" } as never : id === OTHER ? { personId: "other" } as never : undefined }, reads });
  const server = createServer(async (req, res) => { if (!await handleInvoices(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") => fetch(origin + path,
    { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

const PATH = "/organization/org%3Aone/transfers/transfer%3Aone/lines/line%3Aone";

test("ORGLINEDET_SHOW a company transfer reader sees exactly one escaped line as HTML or its narrow JSON representation", async t => {
  const x = await serve(t);
  const page = await x.call(PATH, FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const expected of ["<h1>Amal &lt;Person&gt;</h1>", "Company &lt;One&gt;, 1 October 2026 to 31 October 2026", "Store &lt;North&gt;",
    "5&lt;script&gt; h 15 min", "K&lt;W&gt;D 10.500&amp;", "<dd>Paid</dd>", 'href="/organization/org%3Aone/transfers/transfer%3Aone">Back to transfer']) {
    assert.ok(html.includes(expected), `ORGLINEDET_SHOW page includes ${expected}`);
  }
  assert.doesNotMatch(html, /999\.000|<Person>|<North>|<script>|person.*salary/i, "ORGLINEDET_SHOW never reveals the transfer total, raw text, or person's salary");
  const unpaid = await (await x.call("/organization/org%3Aone/transfers/transfer%3Aone/lines/line-two", FIN, "text/html")).text();
  assert.ok(unpaid.includes("<dd>Not paid yet</dd>"), "ORGLINEDET_SHOW an unpaid line is not shown as paid");
  const response = await x.call(PATH, FIN);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { transfer: { transferId: DETAIL.transferId, orgId: DETAIL.orgId, companyName: DETAIL.companyName, periodStart: DETAIL.periodStart,
    periodEnd: DETAIL.periodEnd, currencyCode: DETAIL.currencyCode, status: DETAIL.status }, line: DETAIL.lines[0] }, "ORGLINEDET_SHOW JSON has only the transfer identity and unchanged selected line");
});

test("ORGLINEDET_READONLY the line detail is GET-only and contains no form or control", async t => {
  const x = await serve(t);
  const html = await (await x.call(PATH, FIN, "text/html")).text();
  assert.doesNotMatch(html, /<form|<input|<button|<select|<textarea/i, "ORGLINEDET_READONLY page has no form or control");
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await x.call(PATH, FIN, "application/json", method);
    assert.equal(response.status, 405); assert.equal(response.headers.get("allow"), "GET", `ORGLINEDET_READONLY ${method} allows GET exactly`);
  }
  assert.deepEqual(x.calls, ["transfer:fin:org:one:transfer:one"], "ORGLINEDET_READONLY non-GET requests perform no transfer read");
});

test("ORGLINEDET_INHERITS selects the requested line from one existing transfer read and hides missing or malformed ids", async t => {
  const x = await serve(t);
  const selected = await x.call("/organization/org%3Aone/transfers/transfer%3Aone/lines/line-two", FIN);
  assert.equal(selected.status, 200); assert.deepEqual((await selected.json() as { line: unknown }).line, DETAIL.lines[1], "ORGLINEDET_INHERITS the asked line is selected");
  for (const path of ["/organization/org%3Aone/transfers/transfer%3Aone/lines/other", "/organization/org%3Aone/transfers/other/lines/line%3Aone"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.deepEqual(x.calls, ["transfer:fin:org:one:transfer:one", "transfer:fin:org:one:transfer:one", "transfer:fin:org:one:other"], "ORGLINEDET_INHERITS exactly one transfer read per valid detail request and no other read");
  const before = x.calls.length;
  for (const path of ["/organization/bad%20org/transfers/transfer%20one/lines/line-two", "/organization/org%20one/transfers/bad%20transfer/lines/line-two",
    "/organization/org%20one/transfers/transfer%20one/lines/bad%20line", "/organization/%E0%A4%A/transfers/t/lines/l", "/organization/o/transfers/%E0%A4%A/lines/l", "/organization/o/transfers/t/lines/%E0%A4%A"]) {
    assert.equal((await x.call(path, FIN)).status, 404, path);
  }
  assert.equal(x.calls.length, before, "ORGLINEDET_INHERITS malformed ids never call transfer");
  assert.equal((await x.call(`${PATH}/x`, FIN)).status, 418); assert.equal((await x.call("/organization/org%3Aone/transfers/transfer%3Aone/x", FIN)).status, 418);
});

test("ORGLINEDET_DENY line authorization and not-found responses exactly inherit the transfer page", async t => {
  const x = await serve(t);
  for (const accept of ["application/json", "text/html"]) {
    const noSession = await x.call(PATH, undefined, accept), badSession = await x.call(PATH, UNKNOWN, accept);
    assert.equal(noSession.status, 401); assert.equal(await noSession.text(), await badSession.text(), `ORGLINEDET_DENY unknown cookie is the same 401 for ${accept}`);
    const refused = await x.call(PATH, OTHER, accept), transfer404 = await x.call("/organization/org%3Aone/transfers/missing", FIN, accept);
    // Ask for a line which cannot belong to this transfer, then compare the existing transfer page's not found.
    const missingLine = await x.call("/organization/org%3Aone/transfers/transfer%3Aone/lines/missing", FIN, accept);
    const [refusedBody, transferBody, lineBody] = await Promise.all([refused.text(), transfer404.text(), missingLine.text()]);
    assert.equal(missingLine.status, 404); assert.equal(lineBody, transferBody, `ORGLINEDET_DENY line and transfer 404 are byte-identical for ${accept}`);
    assert.equal(refused.status, 404); assert.equal(refusedBody, transferBody, `ORGLINEDET_DENY refused read is the same 404 for ${accept}`);
  }
});

test("ORGLINEDET_UNAVAILABLE transfer failures and missing configuration use the existing invoices-unavailable response", async t => {
  const broken = await serve(t, { transfer: async () => { throw new Error("secret stack"); } });
  const response = await broken.call(PATH, FIN);
  assert.equal(response.status, 503, "ORGLINEDET_UNAVAILABLE a thrown transfer read is 503 without leakage");
  assert.deepEqual(await response.json(), { error: "invoices_unavailable" }, "ORGLINEDET_UNAVAILABLE a thrown transfer read is 503 without leakage");
  const absent = await serve(t, { configured: false });
  const unavailable = await absent.call(PATH, FIN);
  assert.equal(unavailable.status, 503); assert.deepEqual(await unavailable.json(), { error: "invoices_unavailable" });
});
