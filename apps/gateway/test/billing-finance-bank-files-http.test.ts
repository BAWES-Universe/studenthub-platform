import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { CompanyTransferEntry } from "@studenthub/db/billing";
import { bankFileFilterOf, handleFinanceBankFiles } from "../src/billing/finance-bank-files-http.js";
import { createFinanceTransfersHttp, type FinanceTransferReads } from "../src/billing/finance-transfers-http.js";

// A-19 Finance bank files, first slice. Synthetic companies only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const NOV: CompanyTransferEntry = { transferId: "t:nov.1", orgId: "P", companyName: "Sultan <Co>", periodStart: "2026-11-01", periodEnd: "2026-11-30",
  currencyCode: "KWD", status: "locked", lineCount: 3, personCount: 2, companyTotal: "30.000", paymentReceivedOn: null };

async function rig(t: TestContext, reads?: Partial<FinanceTransferReads>) {
  const calls: string[] = [];
  const base: FinanceTransferReads = {
    async list(who, filter) { calls.push(`list:${who}:${filter.status ?? "*"}:${filter.page}`); return who === "fin" ? { transfers: filter.page === 1 ? [NOV] : [], page: filter.page ?? 1, more: filter.page === 1 } : null; },
    async transfer() { throw new Error("not read here"); },
  };
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never },
    reads: { ...base, ...reads } });
  const server = createServer(async (req, res) => { if (!await handleFinanceBankFiles(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") =>
    fetch(origin + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

test("FINANCE_BANK_FILES_LIST Finance sees the transfers waiting for a bank file, sent or being paid out, each linking to its lines and bank payments", async (t) => {
  const x = await rig(t);
  assert.deepEqual(await (await x.call("/finance/bank-files", FIN)).json(), { stage: "waiting", transfers: [NOV], page: 1, more: true });
  const page = await x.call("/finance/bank-files", FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const text of ['<a href="/finance/transfers/t%3Anov.1">1 November 2026 to 30 November 2026</a>', "<td>Sultan &lt;Co&gt;</td><td>2</td><td>3</td><td>KWD</td>",
    '<a href="/finance/bank-results/transfers/t%3Anov.1">Bank payments</a>', '<a href="/finance/bank-files" aria-current="page">Waiting for a bank file</a>',
    '<a href="/finance/bank-files?stage=sent">Sent to the bank</a>', '<a href="/finance/bank-files?page=2">Older</a>', "<caption>Waiting for a bank file</caption>",
    "isn't switched on yet", '<a href="/finance/bank-results">Bank result files</a>']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<Co>|Newer|30\.000|method="post"/);
  const sent = await (await x.call("/finance/bank-files?stage=sent&page=2", FIN, "text/html")).text();
  assert.ok(sent.includes('<a href="/finance/bank-files?stage=sent">Newer</a>'), sent);
  assert.ok(sent.includes('<a href="/finance/bank-files?stage=sent" aria-current="page">Sent to the bank</a>'), sent);
  assert.ok(sent.includes("No transfers here."), sent);
  await x.call("/finance/bank-files?stage=paying", FIN);
  assert.deepEqual(x.calls, ["list:fin:locked:1", "list:fin:locked:1", "list:fin:payment_sent:2", "list:fin:distributing:1"]);
});

test("FINANCE_BANK_FILES_GATE sign in first; anyone the finance reads refuse, and a bad filter or path, get the same not found; writes are not allowed", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/bank-files")).status, 401);
  const refused = await x.call("/finance/bank-files", OTHER), bad = await x.call("/finance/bank-files?stage=paid", FIN);
  assert.equal(refused.status, 404); assert.equal(bad.status, 404);
  assert.deepEqual(await refused.json(), await bad.json());
  const before = x.calls.length;
  for (const path of ["/finance/bank-files?stage=complete", "/finance/bank-files?status=locked", "/finance/bank-files?page=0", "/finance/bank-files?stage=sent&stage=paying",
    "/finance/bank-files/t-nov", "/finance/bank-files/t-nov/export"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.equal(x.calls.length, before);
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await x.call("/finance/bank-files", FIN, "application/json", method)).status, 405, method);
  assert.equal(x.calls.length, before);
  assert.equal((await x.call("/finance/bank-filesx", FIN)).status, 418);
  assert.equal((await x.call("/finance/transfers", FIN)).status, 418);
  assert.deepEqual(bankFileFilterOf(new URLSearchParams("")), { stage: "waiting", page: 1 });
});

test("FINANCE_BANK_FILES_GATE unavailable when switched off or the reads fail", async (t) => {
  const off = createServer(async (req, res) => { await handleFinanceBankFiles(req, res, undefined); });
  await new Promise<void>((r) => off.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => off.close(() => r())));
  assert.equal((await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/finance/bank-files`)).status, 503);
  const x = await rig(t, { async list() { throw new Error("database down"); } });
  const failed = await x.call("/finance/bank-files", FIN);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: "bank_files_unavailable" });
});
