import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import pg from "pg";
import { OperationsService } from "../../../packages/reports/src/index.js";
import { operatorReaderAuthority, parseOperatorReaderPages } from "../../../packages/access/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";
import { wireStaffMessages } from "../src/comms/wiring.js";

// Access lane A-20, first read-page opt-in: the operations page (A-24) for a read-only admin, switched on by
// OPERATOR_READER_PAGES=operations and off by default.

const SESSIONS: Record<string, string> = { "s-staff": "staff-1", "s-reader": "reader-1", "s-paused": "paused-reader", "s-alia": "alia" };
const totals = { placements: 1, requests: 2, suggestions: 3, notes: 4, invitations: 5, invitationsAccepted: 1, invitationsDeclined: 0 };

async function rig(t: TestContext, pages: string | undefined) {
  const staff = { async isStaff(id: string) { return id === "staff-1"; } };
  const readers = { async operatorReadAccess(id: string) { return id === "reader-1"; } };
  const authority = operatorReaderAuthority(staff, readers, parseOperatorReaderPages(pages), "operations");
  const on = parseOperatorReaderPages(pages).size > 0;
  // The page's two reads ask the same authority, as the comms wiring builds them.
  const reads: string[] = [];
  const operations = new OperationsService({
    async summary(viewer) { if (!(await authority.isStaff(viewer))) return undefined; reads.push(`summary:${viewer}`); return { day: "2026-12-06", rows: [{ key: "activeRequests", label: "Active requests", value: 4, waitsOn: null }] }; },
    async team(viewer) { if (!(await authority.isStaff(viewer))) return undefined; reads.push(`team:${viewer}`); return { totals, staff: ["staff-1"] }; },
    async isOperatorAdmin() { return false; },
  }, authority);
  const service = {
    isStaff: staff.isStaff,
    statistics: {
      page: async () => undefined, firingHitMap: async () => undefined, firingSpikeEmail: async () => true, recruiters: async () => undefined,
      operations: (v: string) => operations.page(v),
      ...(on ? { operationsReaderOnly: (v: string) => authority.isReaderOnly(v) } : {}),
    },
  } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async (s) => SESSIONS[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, accept = "text/html", method = "GET") =>
    fetch(base + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept, origin: "https://studenthub.example", "content-type": "application/x-www-form-urlencoded" }, ...(method === "POST" ? { body: "email=on" } : {}) });
  return { call, reads };
}

async function sameAsUnknown(actual: Response, unknown: Response, message: string) {
  assert.equal(actual.status, unknown.status, `${message} status`);
  assert.equal(await actual.text(), await unknown.text(), `${message} body`);
}

test("A20_OPTIN_OPERATIONS switched on, a read-only admin reads the operations page, without the staff links", async (t) => {
  const x = await rig(t, "operations");
  const page = await x.call("/reports/operations", "s-reader");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>Operations<\/h1><p>Today, 2026-12-06 \(Kuwait time\)\.<\/p>/);
  assert.match(html, /<td>Active requests<\/td><td>4<\/td>/);
  assert.match(html, /<p>Read-only view\. The other reports are not open to read-only admin\.<\/p>/);
  assert.doesNotMatch(html, /<h2>Reports<\/h2>/);
  assert.doesNotMatch(html, /href="\/workspace/, "no link to a staff page");
  const json = await (await x.call("/reports/operations", "s-reader", "application/json")).json() as { day: string; operatorAdmin: boolean };
  assert.deepEqual([json.day, json.operatorAdmin], ["2026-12-06", false]);
  assert.deepEqual(x.reads, ["summary:reader-1", "team:reader-1", "summary:reader-1", "team:reader-1"]);
  // Staff keep the full page with its links.
  const staff = await (await x.call("/reports/operations", "s-staff")).text();
  assert.match(staff, /<h2>Reports<\/h2>/);
  assert.doesNotMatch(staff, /Read-only view/);
});

test("A20_OPTIN_OPERATIONS a read-only admin opens nothing else: every other report path and every other method is the same not found", async (t) => {
  const x = await rig(t, "operations");
  for (const path of ["/workspace/statistics", "/workspace/statistics/firings", "/workspace/statistics/recruiters", "/workspace/statistics/recruiters/staff-1", "/workspace/statistics/firings/acme", "/workspace/id-cards"]) {
    await sameAsUnknown(await x.call(path, "s-reader"), await x.call(path, "s-alia"), `GET ${path}`);
  }
  for (const path of ["/reports/operations", "/workspace/statistics/firings"]) {
    for (const method of ["POST", "PUT", "DELETE"]) {
      await sameAsUnknown(await x.call(path, "s-reader", "text/html", method), await x.call(path, "s-alia", "text/html", method), `${method} ${path}`);
    }
  }
  // A paused reader, or someone without the row, gets the same not found.
  for (const session of ["s-paused", "s-alia", undefined]) {
    assert.equal((await x.call("/reports/operations", session)).status, 404, session ?? "signed out");
  }
});

test("A20_OPTIN_OPERATIONS off by default: a read-only admin gets the same not found as anyone who is not staff", async (t) => {
  for (const pages of [undefined, ""]) {
    const x = await rig(t, pages);
    await sameAsUnknown(await x.call("/reports/operations", "s-reader"), await x.call("/reports/operations", "s-alia"), `pages ${JSON.stringify(pages)}`);
    assert.equal((await x.call("/reports/operations", "s-staff")).status, 200);
    assert.deepEqual(x.reads, ["summary:staff-1", "team:staff-1"]);
  }
});

test("A20_OPTIN_WIRING the comms wiring offers the reader check only when the operations page is switched on; an unknown page stops startup", async (t) => {
  t.mock.method(pg.Pool.prototype, "end", async () => {});
  const base = { connectionString: "postgres://synthetic:synthetic@127.0.0.1:1/synthetic", authzStore: { async listGrantsForPrincipal() { return []; } } };
  const statistics = (env: NodeJS.ProcessEnv) => {
    const wired = wireStaffMessages({ ...base, env });
    return { statistics: (wired.http.idCards as unknown as { statistics: Record<string, unknown> }).statistics, close: () => wired.close() };
  };
  for (const env of [{}, { OPERATOR_READER_PAGES: "" }, { OPERATOR_READER_PAGES: "people" }]) {
    const off = statistics(env);
    assert.equal("operationsReaderOnly" in off.statistics, false, JSON.stringify(env));
    assert.equal(typeof off.statistics.operations, "function");
    await off.close();
  }
  const on = statistics({ OPERATOR_READER_PAGES: "operations" });
  assert.equal(typeof on.statistics.operationsReaderOnly, "function");
  await on.close();
  try {
    statistics({ OPERATOR_READER_PAGES: "organizations" });
  } catch (error) {
    assert.match((error as Error).message, /OPERATOR_READER_PAGES names an unknown page: "organizations"/);
    return;
  }
  assert.fail("an unknown page was accepted");
});
