import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { BankFileManifestSummary, CompanyTransferEntry } from "@studenthub/db/billing";
import { bankFileFilterOf, handleFinanceBankFiles, preparedCursorOf } from "../src/billing/finance-bank-files-http.js";
import { createFinanceTransfersHttp, type BankFileManifestReads, type FinanceTransferReads } from "../src/billing/finance-transfers-http.js";

// A-19 Finance bank files, first slice. Synthetic companies only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const NOV: CompanyTransferEntry = { transferId: "t:nov.1", orgId: "P", companyName: "Sultan <Co>", periodStart: "2026-11-01", periodEnd: "2026-11-30",
  currencyCode: "KWD", status: "locked", lineCount: 3, personCount: 2, companyTotal: "30.000", paymentReceivedOn: null };

// Two manifests of NOV: the newer live (prepared 22:00 UTC, so the next day in Kuwait), payees frozen and facts set; the older voided before anything was frozen.
const LIVE: BankFileManifestSummary = { batchId: "11111111-1111-4111-8111-111111111111", transferVersion: 4, currencyCode: "KWD", lineCount: 3,
  candidateTotal: "27.500", manifestSha256: "ab".repeat(32), preparedAt: "2026-12-01T22:00:00.000Z", voided: null,
  payees: { payeeCount: 3, frozenAt: "2026-12-03T09:00:00.000Z" }, facts: { formatId: "test<only>", formatVersion: "1", serial: 7, effectiveDate: "2026-12-06" } };
const VOIDED: BankFileManifestSummary = { batchId: "22222222-2222-4222-8222-222222222222", transferVersion: 2, currencyCode: "KWD", lineCount: 2,
  candidateTotal: "20.000", manifestSha256: "cd".repeat(32), preparedAt: "2026-11-30T09:00:00.000Z",
  voided: { reason: "transfer_changed", at: "2026-12-01T09:00:00.000Z" }, payees: null, facts: null };

async function rig(t: TestContext, reads?: Partial<FinanceTransferReads>, bankFiles?: BankFileManifestReads | null) {
  const calls: string[] = [];
  const base: FinanceTransferReads = {
    async list(who, filter) { calls.push(`list:${who}:${filter.status ?? "*"}:${filter.page}`); return who === "fin" ? { transfers: filter.page === 1 ? [NOV] : [], page: filter.page ?? 1, more: filter.page === 1 } : null; },
    async transfer() { throw new Error("not read here"); },
  };
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never },
    reads: { ...base, ...reads },
    ...(bankFiles === null ? {} : { bankFiles: bankFiles ?? { async summaries(who, id, after) {
      calls.push(`manifests:${who}:${id}:${after ?? "-"}`);
      if (who !== "fin") return null;
      if (id === "t:nov.1") return after === undefined ? { transferDeleted: false, manifests: [LIVE, VOIDED], next: VOIDED.batchId }
        : after === VOIDED.batchId ? { transferDeleted: false, manifests: [], next: null } : null;
      if (id === "t-gone") return { transferDeleted: true, manifests: [VOIDED], next: null };
      return id === "t-empty" ? { transferDeleted: false, manifests: [], next: null } : null;
    } } }) });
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

test("FINANCE_BANK_FILES_PREPARED Finance sees a transfer's prepared files a page at a time, newest first, in Kuwait time, with no line, person or account", async (t) => {
  const x = await rig(t);
  assert.deepEqual(await (await x.call("/finance/bank-files/transfers/t%3Anov.1", FIN)).json(),
    { transferId: "t:nov.1", transferDeleted: false, manifests: [LIVE, VOIDED], next: VOIDED.batchId });
  const page = await x.call("/finance/bank-files/transfers/t%3Anov.1", FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const text of ["<h1>Prepared bank files</h1>", "<caption>Prepared files, newest first</caption>", "Times are Kuwait time.",
    "<tr><td>2 December 2026 at 01:00</td><td>4</td><td>3</td><td>27.500 KWD</td><td><code>abababababab</code></td><td>Live</td><td>Frozen on 3 December 2026 at 12:00 (3)</td>"
      + "<td>test&lt;only&gt; 1, serial 7, effective 6 December 2026</td></tr>",
    "<tr><td>30 November 2026 at 12:00</td><td>2</td><td>2</td><td>20.000 KWD</td><td><code>cdcdcdcdcdcd</code></td><td>Voided on 1 December 2026 at 12:00: the transfer changed</td><td>Not frozen</td><td>Not set</td></tr>",
    '<a href="/finance/bank-files/transfers/t%3Anov.1?after=22222222-2222-4222-8222-222222222222">Older</a>', '<a href="/finance/transfers/t%3Anov.1">The transfer</a>', "aren't switched on here yet"]) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf("27.500") < html.indexOf("20.000"), "newest first, as the store gives them");
  assert.doesNotMatch(html, /test<only>|method="post"|<form|Newest|was deleted/);
  const older = await (await x.call("/finance/bank-files/transfers/t%3Anov.1?after=22222222-2222-4222-8222-222222222222", FIN, "text/html")).text();
  assert.ok(older.includes('<a href="/finance/bank-files/transfers/t%3Anov.1">Newest</a>'), older);
  assert.ok(older.includes("No more prepared files."), older);
  const gone = await x.call("/finance/bank-files/transfers/t-gone", FIN, "text/html");
  assert.equal(gone.status, 200);
  assert.ok((await gone.text()).includes("<strong>This transfer was deleted.</strong> Its prepared files are kept here as history."));
  assert.equal((await (await x.call("/finance/bank-files/transfers/t-gone", FIN)).json()).transferDeleted, true);
  const list = await (await x.call("/finance/bank-files", FIN, "text/html")).text();
  assert.ok(list.includes('<a href="/finance/bank-files/transfers/t%3Anov.1">Prepared files</a>'), list);
  assert.ok((await (await x.call("/finance/bank-files/transfers/t-empty", FIN, "text/html")).text()).includes("No file has been prepared for this transfer."));
  assert.deepEqual(x.calls.filter((c) => c.startsWith("manifests")),
    ["manifests:fin:t:nov.1:-", "manifests:fin:t:nov.1:-", "manifests:fin:t:nov.1:22222222-2222-4222-8222-222222222222", "manifests:fin:t-gone:-", "manifests:fin:t-gone:-", "manifests:fin:t-empty:-"]);
  const B = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(["", `after=${B}`, "after=", "after=22222222-2222-4222-8222-22222222222Z", "after=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", `after=${B}&after=${B}`, "page=2", `after=${B}&x=1`]
    .map((q) => preparedCursorOf(new URLSearchParams(q))), [{ after: undefined }, { after: B }, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test("FINANCE_BANK_FILES_PREPARED anyone the store refuses, an unknown transfer, a bad id or a query, and an unwired store, get the same not found; writes are not allowed", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1")).status, 401);
  const refused = await x.call("/finance/bank-files/transfers/t%3Anov.1", OTHER), unknown = await x.call("/finance/bank-files/transfers/t-dec", FIN);
  assert.equal(refused.status, 404); assert.equal(unknown.status, 404);
  assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1?after=11111111-1111-4111-8111-111111111111", FIN)).status, 404, "a cursor the store refuses");
  assert.deepEqual(await refused.json(), await unknown.json());
  const before = x.calls.length;
  for (const path of ["/finance/bank-files/transfers/t%3Anov.1?x=1", "/finance/bank-files/transfers/t%3Anov.1?page=2", "/finance/bank-files/transfers/t%3Anov.1?after=nope", "/finance/bank-files/transfers/-bad", "/finance/bank-files/transfers/t%3Anov.1/export",
    "/finance/bank-files/transfers/", "/finance/bank-files/transfers"]) assert.equal((await x.call(path, FIN)).status, 404, path);
  assert.equal(x.calls.length, before);
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1", FIN, "application/json", method)).status, 405, method);
  assert.equal(x.calls.length, before);
  const unwired = await rig(t, undefined, null);
  assert.equal((await unwired.call("/finance/bank-files/transfers/t%3Anov.1", FIN)).status, 404);
});
