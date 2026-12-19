import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { WrongHourlyTransfer } from "@studenthub/db/billing";
import { createFinanceTransfersHttp, type FinanceTransferReads } from "../src/billing/finance-transfers-http.js";
import { handleFinanceWrongHourly } from "../src/billing/finance-wrong-hourly-http.js";

// Transfers with wrong hourly (legacy admin suspicious-transfer-list). Synthetic companies only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const NOV: WrongHourlyTransfer = { transferId: "t:nov.1", orgId: "P", companyName: "Sultan <Co>", periodStart: "2026-11-01", periodEnd: "2026-11-30",
  currencyCode: "KWD", status: "locked", lineCount: 3, personCount: 2, companyTotal: "30.000", paymentReceivedOn: null,
  wrongLines: [{ lineId: "L:<1>", storeName: "Avenues & Co", recordedRate: "1.000", currentRate: "1.250", currentCurrency: "U<SD>" }] };

async function rig(t: TestContext, wrongHourly?: FinanceTransferReads["wrongHourly"] | null) {
  const calls: string[] = [];
  const reads: FinanceTransferReads = {
    async list() { throw new Error("not read here"); },
    async transfer() { throw new Error("not read here"); },
    ...(wrongHourly === null ? {} : { wrongHourly: wrongHourly ?? (async (who, filter) => {
      calls.push(`wrong:${who}:${filter.status ?? "*"}:${filter.page}`);
      return who === "fin" ? { transfers: filter.page === 1 ? [NOV] : [], page: filter.page ?? 1, more: filter.page === 1, asOf: "2026-12-19" } : null;
    }) }),
  };
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never }, reads });
  const server = createServer(async (req, res) => { if (!await handleFinanceWrongHourly(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") =>
    fetch(origin + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

test("FINANCE_WRONG_HOURLY_LIST Finance sees each transfer with a line at a different hourly rate, those lines and both rates, linking to the transfer and the line, naming no person", async (t) => {
  const x = await rig(t);
  const answer = await x.call("/finance/wrong-hourly", FIN);
  assert.equal(answer.status, 200); assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.deepEqual(await answer.json(), { transfers: [NOV], page: 1, more: true, asOf: "2026-12-19" });
  const page = await x.call("/finance/wrong-hourly", FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const text of ["<h1>Transfers with wrong hourly</h1>",
    '<h2><a href="/finance/transfers/t%3Anov.1">Sultan &lt;Co&gt;, 1 November 2026 to 30 November 2026</a></h2>',
    "1 of 3 lines with a different hourly rate.",
    '<tr><td><a href="/finance/transfers/t%3Anov.1/lines/L%3A%3C1%3E">L:&lt;1&gt;</a></td><td>Avenues &amp; Co</td><td>KWD 1.000</td><td>U&lt;SD&gt; 1.250</td></tr>',
    "<th>Line</th><th>Store</th><th>Hourly rate on the line</th><th>Hourly rate in effect today</th>",
    '<a href="/finance/wrong-hourly" aria-current="page">All</a>', '<a href="/finance/wrong-hourly?status=locked">',
    '<a href="/finance/wrong-hourly?page=2">Older</a>', "check it on the transfer", "Rates in effect on 19 December 2026, Kuwait time.", '<a href="/finance/transfers">All transfers</a>']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<Co>|<1>|<SD>|Person|Newer|30\.000|method="post"/);
  const locked = await (await x.call("/finance/wrong-hourly?status=locked&page=2", FIN, "text/html")).text();
  assert.ok(locked.includes('<a href="/finance/wrong-hourly?status=locked">Newer</a>'), locked);
  assert.ok(locked.includes('aria-current="page">'), locked);
  assert.ok(locked.includes("No transfers here."), locked);
  assert.deepEqual(x.calls, ["wrong:fin:*:1", "wrong:fin:*:1", "wrong:fin:locked:2"]);
});

test("FINANCE_WRONG_HOURLY_GATE sign in first; anyone the reads refuse, and a bad filter or path, get the same not found; writes are not allowed", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/wrong-hourly")).status, 401);
  assert.equal(x.calls.length, 0);
  const refused = await x.call("/finance/wrong-hourly", OTHER), bad = await x.call("/finance/wrong-hourly?status=paid", FIN);
  assert.equal(refused.status, 404); assert.equal(bad.status, 404);
  assert.deepEqual(await refused.json(), await bad.json());
  const refusedHtml = await x.call("/finance/wrong-hourly", OTHER, "text/html"), badHtml = await x.call("/finance/wrong-hourly?page=0", FIN, "text/html");
  assert.equal(refusedHtml.status, 404);
  assert.equal(await refusedHtml.text(), await badHtml.text(), "a refused reader's page is the same as a bad filter's");
  const before = x.calls.length;
  for (const path of ["/finance/wrong-hourly?stage=sent", "/finance/wrong-hourly?page=1&page=2", "/finance/wrong-hourly/t-nov"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await x.call("/finance/wrong-hourly", FIN, "application/json", method)).status, 405, method);
  assert.equal(x.calls.length, before);
  assert.equal((await x.call("/finance/wrong-hourlyx", FIN)).status, 418);
  assert.equal((await x.call("/finance/transfers", FIN)).status, 418);
});

test("FINANCE_WRONG_HOURLY_GATE unavailable when switched off, not wired or the reads fail", async (t) => {
  const off = createServer(async (req, res) => { await handleFinanceWrongHourly(req, res, undefined); });
  await new Promise<void>((r) => off.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => off.close(() => r())));
  assert.equal((await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/finance/wrong-hourly`)).status, 503);
  const unwired = await (await rig(t, null)).call("/finance/wrong-hourly", FIN);
  assert.equal(unwired.status, 503);
  assert.deepEqual(await unwired.json(), { error: "wrong_hourly_unavailable" });
  const failed = await (await rig(t, async () => { throw new Error("database down"); })).call("/finance/wrong-hourly", FIN);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: "wrong_hourly_unavailable" });
});
