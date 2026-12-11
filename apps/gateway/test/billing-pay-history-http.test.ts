import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { LegacyPayHistoryEntry, PayHistoryDetail, PayHistoryEntry } from "@studenthub/db/billing";
import { createPayHistoryHttp, handlePayHistory, type PayHistoryReads } from "../src/billing/pay-history-http.js";
import { createInvoicesHttp } from "../src/billing/invoices-http.js";

// Synthetic people, companies and amounts only.
const ME = "m".repeat(43), OTHER = "o".repeat(43);
const OCT: PayHistoryEntry = { lineId: "line-1", companyName: "Alpha <Trading>", storeName: "Mall shop", periodStart: "2026-10-01", periodEnd: "2026-10-31", currencyCode: "KWD", total: "120.500", status: "paid" };
const DETAIL: PayHistoryDetail = { ...OCT, worked: { hours: "73", minutes: 15, hourlyRate: "0.500" } };

const OLD: LegacyPayHistoryEntry = { companyName: "Beta <Co>", storeName: "Old shop", periodStart: "2025-06-01", periodEnd: "2025-06-30", currencyCode: "KWD", total: "44.125", status: "paid", source: "legacy" };

async function rig(t: TestContext, legacy = false) {
  const calls: string[] = [];
  const reads: PayHistoryReads = {
    ...(legacy ? { async legacyList(person: string, page: number) { calls.push(`legacy:${person}:${page}`); return person === "me" ? { page, pageCount: 3, total: 21, entries: page <= 3 ? [OLD] : [] } : { page, pageCount: 1, total: 0, entries: [] }; } } : {}),
    async list(person, page) { calls.push(`list:${person}:${page}`); return person === "me" ? { page, pageCount: 2, total: 11, entries: page === 1 ? [OCT] : [] } : { page, pageCount: 1, total: 0, entries: [] }; },
    async detail(person, lineId) { calls.push(`detail:${person}:${lineId}`); return person === "me" && lineId === "line-1" ? DETAIL : null; },
  };
  const service = createPayHistoryHttp({ sessions: { get: async (id: string) => ({ [ME]: { personId: "me" }, [OTHER]: { personId: "other" } } as Record<string, { personId: string }>)[id] as never }, reads });
  const server = createServer(async (req, res) => { if (!await handlePayHistory(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "application/json", method = "GET") =>
    fetch(base + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

test("PAY_HISTORY_HTTP a person lists their own pay as JSON or a page, newest first, with paging and a details link", async (t) => {
  const x = await rig(t);
  const json = await (await x.call("/pay", ME)).json() as { page: number; entries: { total: string }[] };
  assert.deepEqual([json.page, json.entries.map(e => e.total)], [1, ["120.500"]]);
  const page = await x.call("/pay", ME, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  assert.match(html, /Alpha &lt;Trading&gt;/); assert.doesNotMatch(html, /<Trading>/);
  assert.match(html, /1 October 2026 to 31 October 2026/); assert.match(html, /KWD 120\.500/);
  assert.match(html, /href="\/pay\/line-1">Details/); assert.match(html, /Page 1 of 2/); assert.match(html, /href="\/pay\?page=2">Older/);
  await x.call("/pay?page=2", ME);
  assert.deepEqual(x.calls.filter(c => c.startsWith("list:")), ["list:me:1", "list:me:1", "list:me:2"]);
  assert.match(await (await x.call("/pay", OTHER, "text/html")).text(), /No pay has been received yet/);
  const past = await (await x.call("/pay?page=2", ME, "text/html")).text();
  assert.match(past, /There is no pay on page 2/); assert.match(past, /href="\/pay">Back to my pay/);
  assert.doesNotMatch(past, /No pay has been received yet/, "a page past the end is not an empty history");
});

test("PAY_HISTORY_HTTP one line shows its worked time and the candidate's rate", async (t) => {
  const x = await rig(t);
  const json = await (await x.call("/pay/line-1", ME)).json() as PayHistoryDetail;
  assert.deepEqual(json, DETAIL);
  const html = await (await x.call("/pay/line-1", ME, "text/html")).text();
  for (const text of ["Pay details", "73 h 15 min", "KWD 0.500", "KWD 120.500", 'href="/pay">Back to my pay']) assert.ok(html.includes(text), text);
});

test("PAY_HISTORY_HTTP sign in first; another person's line, a missing line and a malformed path are the same not found", async (t) => {
  const x = await rig(t);
  assert.equal((await x.call("/pay")).status, 401);
  assert.equal((await x.call("/pay/line-1", "x".repeat(43))).status, 401, "an unknown session");
  const theirs = await x.call("/pay/line-1", OTHER), none = await x.call("/pay/line-9", ME);
  assert.equal(theirs.status, 404); assert.deepEqual(await theirs.text(), await none.text());
  const before = x.calls.length;
  for (const bad of ["/pay/%E0%A4%A", "/pay/a%20b", `/pay/${"a".repeat(129)}`, "/pay?page=0", "/pay?page=-1", "/pay?page=x", "/pay?page=1000000"]) assert.equal((await x.call(bad, ME)).status, 404, bad);
  assert.equal(x.calls.length, before, "malformed paths never reach the store");
  assert.equal((await x.call("/pay", ME, "application/json", "POST")).status, 405);
  for (const other of ["/pay-contracts/mine", "/pay/line-1/extra", "/payroll"]) assert.equal((await x.call(other, ME)).status, 418, other);
});

test("PAY_HISTORY_HTTP unavailable without a service, and a store failure is a 503, not a leak", async (t) => {
  const failing = createPayHistoryHttp({ sessions: { get: async () => ({ personId: "me" }) as never },
    reads: { list: async () => { throw new Error("db down: secret"); }, detail: async () => null } });
  for (const service of [undefined, failing]) {
    const server = createServer(async (req, res) => { await handlePayHistory(req, res, service); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    t.after(() => new Promise<void>(r => server.close(() => r())));
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/pay`, { headers: { cookie: `__Host-studenthub_session=${ME}` } });
    assert.equal(r.status, 503); assert.doesNotMatch(await r.text(), /secret/);
  }
});

test("PAY_HISTORY_ROUTE the gateway's route table reaches the pay history handler next to invoices", async (t) => {
  const { ROUTES } = await import("../src/routes/index.js");
  const { runRoutes } = await import("../src/routes/context.js");
  const web = await import("../src/web-ui.js");
  const payHistory = createPayHistoryHttp({ sessions: { get: async () => ({ personId: "me" }) as never },
    reads: { list: async (_, page) => ({ page, pageCount: 1, total: 1, entries: [OCT] }), detail: async () => DETAIL } });
  const invoices = createInvoicesHttp({ sessions: { get: async () => ({ personId: "me" }) as never }, reads: { listForOrganization: async () => null, document: async () => null, statement: async () => null } });
  const server = createServer(async (request, response) => {
    const ctx = { request, response, login: { invoices, payHistory } as never, authz: undefined as never, documents: undefined, catalogue: undefined, profileRecords: undefined,
      organizationDocuments: undefined, writeHtml: web.writeHtml, pageDocument: web.pageDocument, renderError: web.renderError };
    if (!await runRoutes(ROUTES, ctx)) { response.writeHead(418); response.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers = { cookie: `__Host-studenthub_session=${ME}` };
  const list = await fetch(`${base}/pay`, { headers });
  assert.equal(list.status, 200); assert.equal(((await list.json()) as { entries: unknown[] }).entries.length, 1);
  const detail = await fetch(`${base}/pay/line-1`, { headers });
  assert.equal(detail.status, 200); assert.deepEqual(await detail.json(), DETAIL);
  assert.equal((await fetch(`${base}/organization/invoices/P`, { headers })).status, 404, "invoices still answer their own paths");
});

test("PAY_HISTORY_HTTP_LEGACY pay from the previous system shows in its own labelled section and pager, apart from native pay", async (t) => {
  const x = await rig(t, true);
  const html = await (await x.call("/pay", ME, "text/html")).text();
  const [native, legacy] = html.split('<section aria-labelledby="legacy-pay">');
  assert.ok(legacy, "a section of its own");
  assert.match(native!, /KWD 120\.500/); assert.doesNotMatch(native!, /44\.125/, "never in the native table");
  assert.ok(legacy!.startsWith('<h2 id="legacy-pay">Earlier pay (from the previous system)</h2>'), "labelled as the previous system's");
  assert.ok(legacy!.includes("<tr><td>1 June 2025 to 30 June 2025</td><td>Beta &lt;Co&gt;</td><td>Old shop</td><td>KWD 44.125</td><td>Recorded as paid</td></tr>"), "the earlier line, escaped, recorded as paid, with no details link");
  assert.match(legacy!, /Page 1 of 3/); assert.match(legacy!, /href="\/pay\?legacy=2">Older/);
  assert.match(native!, /Page 1 of 2/, "the native pager keeps its own count");
  // Each pager keeps the other where it was.
  const second = await (await x.call("/pay?legacy=2", ME, "text/html")).text();
  assert.match(second, /href="\/pay\?page=2&amp;legacy=2">Older/, "native older keeps the earlier page");
  assert.match(second, /href="\/pay\?legacy=1">Newer/); assert.match(second, /href="\/pay\?legacy=3">Older/);
  const both = await (await x.call("/pay?page=2&legacy=2", ME, "text/html")).text();
  assert.match(both, /href="\/pay\?page=2&amp;legacy=1">Newer/, "earlier newer keeps the native page");
  assert.match(both, /href="\/pay\?page=2&amp;legacy=3">Older/);
  const past = await (await x.call("/pay?legacy=4", ME, "text/html")).text();
  assert.match(past, /There is no earlier pay on page 4/); assert.match(past, /href="\/pay">Back to my pay/);
  // JSON keeps its shape unless the earlier pay is asked for.
  const plain = await (await x.call("/pay", ME)).json() as Record<string, unknown>;
  assert.equal("legacy" in plain, false, "no legacy key by default");
  const asked = await (await x.call("/pay?legacy=1", ME)).json() as { legacy: { total: number; entries: LegacyPayHistoryEntry[] } };
  assert.deepEqual([asked.legacy.total, asked.legacy.entries], [21, [OLD]]);
  assert.deepEqual(x.calls.filter(c => c.startsWith("legacy:")), ["legacy:me:1", "legacy:me:2", "legacy:me:2", "legacy:me:4", "legacy:me:1"], "read for the page always, for JSON only when asked");
  // Someone with no earlier pay sees no section; a malformed earlier page never reaches the store.
  assert.doesNotMatch(await (await x.call("/pay", OTHER, "text/html")).text(), /previous system/);
  const before = x.calls.length;
  for (const bad of ["/pay?legacy=0", "/pay?legacy=x", "/pay?legacy=1000000"]) assert.equal((await x.call(bad, ME)).status, 404, bad);
  assert.equal(x.calls.length, before, "malformed earlier pages never reach the store");
});

test("PAY_HISTORY_HTTP_LEGACY_ONLY only earlier pay: the native part says nothing came through this system yet; unwired, ?legacy is not found", async (t) => {
  const onlyOld = createPayHistoryHttp({ sessions: { get: async () => ({ personId: "me" }) as never },
    reads: { list: async (_, page) => ({ page, pageCount: 1, total: 0, entries: [] }), detail: async () => null, legacyList: async (_, page) => ({ page, pageCount: 1, total: 1, entries: [OLD] }) } });
  const server = createServer(async (req, res) => { await handlePayHistory(req, res, onlyOld); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const html = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/pay`, { headers: { cookie: `__Host-studenthub_session=${ME}`, accept: "text/html" } })).text();
  assert.match(html, /No pay has been received in this system yet\./); assert.doesNotMatch(html, /No pay has been received yet/);
  assert.match(html, /KWD 44\.125/);
  const x = await rig(t);
  assert.equal((await x.call("/pay?legacy=1", ME)).status, 404, "no earlier pay wired, no such page");
});

test("PAY_HISTORY_HTTP_LEGACY_DOWN a failed earlier-pay read leaves native pay showing, marked unavailable, never as no history", async (t) => {
  const calls: string[] = [];
  const service = (native: boolean) => createPayHistoryHttp({ sessions: { get: async () => ({ personId: "me" }) as never },
    reads: { list: async (_, page) => native ? { page, pageCount: 1, total: 1, entries: [OCT] } : { page, pageCount: 1, total: 0, entries: [] }, detail: async () => null,
      legacyList: async (_, page) => { calls.push(`legacy:${page}`); throw new Error("legacy db down: secret"); } } });
  const bases: string[] = [];
  for (const native of [true, false]) {
    const server = createServer(async (req, res) => { await handlePayHistory(req, res, service(native)); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    t.after(() => new Promise<void>(r => server.close(() => r())));
    bases.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  const get = (base: string, path: string, accept: string) => fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${ME}`, accept } });
  const page = await get(bases[0]!, "/pay", "text/html");
  assert.equal(page.status, 200, "native pay still answers");
  const html = await page.text();
  assert.match(html, /KWD 120\.500/, "the native row");
  assert.ok(html.includes('<h2 id="legacy-pay">Earlier pay (from the previous system)</h2><p role="status">Earlier pay is temporarily unavailable. Please try again later.</p></section>'), "marked unavailable");
  assert.doesNotMatch(html, /secret/);
  // JSON keeps its shape without ?legacy and never reads the earlier pay; asked for, it says unavailable beside native pay.
  const plain = await (await get(bases[0]!, "/pay", "application/json")).json() as Record<string, unknown>;
  assert.equal("legacy" in plain, false, "no legacy key by default");
  const asked = await get(bases[0]!, "/pay?legacy=2", "application/json");
  assert.equal(asked.status, 200);
  const body = await asked.json() as { total: number; legacy: unknown };
  assert.deepEqual([body.total, body.legacy], [1, { error: "legacy_pay_history_unavailable" }], "native pay and the unavailable earlier pay");
  assert.deepEqual(calls, ["legacy:1", "legacy:2"], "read for the page, and for JSON only when asked");
  // With no native pay, the page does not claim there was never any.
  const empty = await (await get(bases[1]!, "/pay", "text/html")).text();
  assert.match(empty, /No pay has been received in this system yet\./); assert.doesNotMatch(empty, /No pay has been received yet/);
  assert.match(empty, /Earlier pay is temporarily unavailable/);
});

test("PAY_HISTORY_HTTP_LEGACY_SLOW a slow earlier-pay read doesn't hold up native pay: past the wait it shows as unavailable", async (t) => {
  let release: () => void = () => {};
  const hung = new Promise<void>(r => { release = r; });
  t.after(() => release());
  const service = createPayHistoryHttp({ sessions: { get: async () => ({ personId: "me" }) as never },
    reads: { list: async (_, page) => ({ page, pageCount: 1, total: 1, entries: [OCT] }), detail: async () => null,
      legacyList: async (_, page) => { await hung; return { page, pageCount: 1, total: 0, entries: [] }; } } });
  const server = createServer(async (req, res) => { await handlePayHistory(req, res, service, { legacyWaitMs: 50 }); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Each answer must come well inside the page's real 2-second wait; a request that waits for the hung read gets null.
  const timed = (path: string, accept: string) => fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${ME}`, accept }, signal: AbortSignal.timeout(1000) })
    .then(async r => ({ status: r.status, body: await r.text() }), () => null);
  const page = await timed("/pay", "text/html");
  assert.ok(page !== null, "native pay answered without waiting for the hung earlier-pay read");
  assert.equal(page.status, 200);
  assert.match(page.body, /KWD 120\.500/, "the native row");
  assert.ok(page.body.includes('<p role="status">Earlier pay is temporarily unavailable. Please try again later.</p>'), "a slow read is shown as unavailable");
  const asked = await timed("/pay?legacy=1", "application/json");
  assert.ok(asked !== null, "asked-for JSON answered without waiting for the hung read");
  const body = JSON.parse(asked.body) as { total: number; legacy: unknown };
  assert.deepEqual([asked.status, body.total, body.legacy], [200, 1, { error: "legacy_pay_history_unavailable" }], "asked-for JSON says unavailable beside native pay");
});
