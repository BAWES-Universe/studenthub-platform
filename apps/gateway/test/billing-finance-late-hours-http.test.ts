import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { LateHours } from "@studenthub/db/billing";
import { createFinanceLateHoursHttp, handleFinanceLateHours, type FinanceLateHoursPorts } from "../src/billing/finance-late-hours-http.js";

// A-18 late hours, the handler over fake ports. Synthetic people only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43), ORIGIN = "https://studenthub.test.invalid";
const ROOT = "11111111-1111-4111-8111-111111111111", CMD = "22222222-2222-4222-8222-222222222222";
const LATE: LateHours = { claimLineId: "L-1", personId: "amal<", contractId: "c-1", period: { start: "2026-11-01", end: "2026-11-30" }, rootId: ROOT, sessionId: ROOT, workDate: "2026-11-20", durationSeconds: 5400 };

async function rig(t: TestContext, ports: Partial<FinanceLateHoursPorts> = {}) {
  const calls: string[] = [];
  const base: FinanceLateHoursPorts = {
    async list(who, company) { calls.push(`list:${who}:${company}`); return who === "fin" && company === "P" ? [LATE] : null; },
    async decide(who, company, input) { calls.push(`decide:${who}:${company}:${JSON.stringify(input)}`); return who === "fin" ? { kind: "decided", rootId: input.rootId, disposition: input.kind } : { kind: "refused", code: "not_found" }; },
  };
  const service = createFinanceLateHoursHttp({ ...base, ...ports, origin: ORIGIN,
    sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "fco" } } as Record<string, { personId: string }>)[id] as never } });
  const server = createServer(async (req, res) => { if (!await handleFinanceLateHours(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base_ = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, form?: Record<string, string>, opts: { accept?: string; origin?: string } = {}) => fetch(base_ + path, { method: form ? "POST" : "GET",
    headers: { accept: opts.accept ?? "application/json", origin: opts.origin ?? ORIGIN, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}),
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
  return { call, calls };
}

test("FINANCE_LATE_HOURS_LIST Finance sees a company's late hours; anyone else gets not found", async (t) => {
  const x = await rig(t);
  const res = await x.call("/finance/generate/late?company=P", FIN);
  assert.deepEqual([res.status, res.headers.get("cache-control"), await res.json()], [200, "no-store", { companyId: "P", late: [LATE] }]);
  const html = await (await x.call("/finance/generate/late?company=P", FIN, undefined, { accept: "text/html" })).text();
  for (const text of ["<td>amal&lt;</td>", "<td>2026-11-01 to 2026-11-30</td>", "<td>2026-11-20</td>", "<td>1h 30m</td>", `<code>${ROOT}</code>`]) assert.ok(html.includes(text), text);
  assert.equal((await x.call("/finance/generate/late?company=P", OTHER)).status, 404);
  assert.equal((await x.call("/finance/generate/late?company=P", undefined)).status, 401);
  for (const query of ["", "?company=", "?company=P&x=1", "?company=P&company=C"]) assert.equal((await x.call(`/finance/generate/late${query}`, FIN)).status, 404, query);
  assert.equal((await x.call("/finance/generate/late/x", FIN)).status, 418, "only the exact path");
});

test("FINANCE_LATE_HOURS_DECIDE Finance records late hours as paid by a line or waived; bad forms and cross-site posts reach no store", async (t) => {
  const x = await rig(t);
  const paid = await x.call("/finance/generate/late", FIN, { company: "P", root: ROOT, command: CMD, line: "L-9" });
  assert.deepEqual([paid.status, await paid.json()], [201, { kind: "decided", rootId: ROOT, disposition: "paid" }]);
  const waived = await x.call("/finance/generate/late", FIN, { company: "P", root: ROOT, command: CMD, reason: "entered in error" });
  assert.deepEqual([waived.status, await waived.json()], [201, { kind: "decided", rootId: ROOT, disposition: "waived" }]);
  assert.deepEqual(x.calls, [`decide:fin:P:${JSON.stringify({ rootId: ROOT, command: CMD, kind: "paid", lineId: "L-9" })}`,
    `decide:fin:P:${JSON.stringify({ rootId: ROOT, command: CMD, kind: "waived", reason: "entered in error" })}`]);
  const y = await rig(t);
  for (const form of <Record<string, string>[]>[{ company: "P", root: ROOT, command: CMD }, { company: "P", root: ROOT, command: CMD, line: "L", reason: "both" }, { company: "P", root: ROOT, line: "L" },
    { company: "P", root: ROOT, command: CMD, line: "L", extra: "1" }]) assert.equal((await y.call("/finance/generate/late", FIN, form)).status, 400, JSON.stringify(form));
  assert.equal((await y.call("/finance/generate/late", FIN, { company: "P", root: ROOT, command: CMD, line: "L" }, { origin: "https://elsewhere.invalid" })).status, 403);
  assert.equal((await y.call("/finance/generate/late", undefined, { company: "P", root: ROOT, command: CMD, line: "L" })).status, 401);
  assert.deepEqual(y.calls, []);
  assert.equal((await y.call("/finance/generate/late", OTHER, { company: "P", root: ROOT, command: CMD, line: "L" })).status, 404);
  for (const [code, status] of [["not_late", 409], ["invalid_line", 409], ["command_conflict", 409], ["invalid_input", 400]] as const) {
    const z = await rig(t, { decide: async () => ({ kind: "refused", code }) });
    const r = await z.call("/finance/generate/late", FIN, { company: "P", root: ROOT, command: CMD, reason: "x" });
    assert.deepEqual([r.status, await r.json()], [status, { error: code }], code);
  }
});
