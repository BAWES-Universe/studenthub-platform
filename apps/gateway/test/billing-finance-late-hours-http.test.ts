import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { LateHours, LateHoursPayingLine, LateHoursRecord } from "@studenthub/db/billing";
import { createFinanceLateHoursHttp, handleFinanceLateHours, type FinanceLateHoursPorts } from "../src/billing/finance-late-hours-http.js";

// A-18 late hours, the handler over fake ports. Synthetic people only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43), ORIGIN = "https://studenthub.test.invalid";
const ROOT = "11111111-1111-4111-8111-111111111111", CMD = "22222222-2222-4222-8222-222222222222", DRAFT = "33333333-3333-4333-8333-333333333333";
const VERSION = `lhv1:${"a".repeat(32)}`;
const RECORD: LateHoursRecord = { command: CMD, rootId: ROOT, version: VERSION, personId: "amal", personName: "Amal <Synthetic>", kind: "paid", lineId: "L-9", amount: "1.250", reason: null, currencyCode: "KWD", decidedBy: "fin", decidedAt: "2027-01-05T10:00:00Z" };
const LATE: LateHours = { claimLineId: "L-1", personId: "amal", personName: "Amal <Synthetic>", contractId: "c-1", period: { start: "2026-11-01", end: "2026-11-30" }, currencyCode: "KWD", rootId: ROOT, version: VERSION,
  session: { id: ROOT, workDate: "2026-11-20", durationSeconds: 5400, status: "approved" }, previous: null };
const LINE: LateHoursPayingLine = { lineId: "L-9", personId: "amal", transferId: "T-1", period: { start: "2027-01-01", end: "2027-01-31" }, currencyCode: "KWD", candidateTotal: "2.000", unallocated: "1.500" };

async function rig(t: TestContext, ports: Partial<FinanceLateHoursPorts> = {}) {
  const calls: string[] = [];
  const base: FinanceLateHoursPorts = {
    async list(who, company) { calls.push(`list:${who}:${company}`); return who === "fin" && company === "P" ? { late: [LATE, { ...LATE, rootId: "r2", session: null, previous: { ...RECORD, kind: "waived", lineId: null, amount: null, reason: "x", currencyCode: null } }], lines: [LINE] } : null; },
    async decide(who, company, input) { calls.push(`decide:${who}:${company}:${JSON.stringify(input)}`); return who === "fin" ? { kind: "decided", rootId: input.rootId, disposition: input.kind } : { kind: "refused", code: "not_found" }; },
    async receipt(who, company, command) { calls.push(`receipt:${who}:${company}:${command}`); return who === "fin" && command === CMD ? RECORD : null; },
  };
  const service = createFinanceLateHoursHttp({ ...base, ...ports, origin: ORIGIN,
    sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "fco" } } as Record<string, { personId: string }>)[id] as never } });
  const server = createServer(async (req, res) => { if (!await handleFinanceLateHours(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session?: string, form?: Record<string, string>, opts: { accept?: string; origin?: string } = {}) => fetch(at + path, { method: form ? "POST" : "GET", redirect: "manual",
    headers: { accept: opts.accept ?? "application/json", origin: opts.origin ?? ORIGIN, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}),
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
  return { call, calls };
}
const paid: Record<string, string> = { company: "P", root: ROOT, version: VERSION, command: CMD, kind: "paid", line: "L-9", amount: "1.250", reason: "", confirm: "yes" };

test("FINANCE_LATE_HOURS_LIST Finance sees each late entry with a form to record it; anyone else gets not found", async (t) => {
  const x = await rig(t);
  const res = await x.call("/finance/generate/late?company=P", FIN);
  assert.equal(res.status, 200); assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(((await res.json()) as { late: unknown[]; lines: unknown[] }).lines, [LINE]);
  const html = await (await x.call(`/finance/generate/late?company=P&transfer=${DRAFT}`, FIN, undefined, { accept: "text/html" })).text();
  for (const text of ["Amal &lt;Synthetic&gt;: 2026-11-01 to 2026-11-30", "Session now: 2026-11-20, 1h 30m, approved.", `name="version" value="${VERSION}"`, `name="root" value="${ROOT}"`,
    `name="transfer" value="${DRAFT}"`, "line pays 2.000 KWD, 1.500 KWD not yet allocated", `<option value="L-9">`, 'name="confirm" value="yes" required', "Session now: removed from Work.",
    "Changed since it was recorded as waived: x (2027-01-05).", `href="/finance/generate/${DRAFT}"`]) assert.ok(html.includes(text), text);
  const commands = [...html.matchAll(/name="command" value="([0-9a-f-]{36})"/gu)].map((m) => m[1]);
  assert.equal(new Set(commands).size, 2, "each form carries its own command id");
  assert.equal((await x.call("/finance/generate/late?company=P", OTHER)).status, 404);
  assert.equal((await x.call("/finance/generate/late?company=P", undefined)).status, 401);
  for (const query of ["", "?company=", "?company=P&x=1", "?company=P&company=C", "?company=P&transfer=nope", "?company=P&recorded=nope"])
    assert.equal((await x.call(`/finance/generate/late${query}`, FIN)).status, 404, query);
  assert.equal((await x.call("/finance/generate/late/x", FIN)).status, 418, "only the exact path");
});

test("FINANCE_LATE_HOURS_KWD only KWD lines are offered, and hours claimed in another currency can only be waived", async (t) => {
  // A line in another currency should never reach the page (the reads keep it out); were one to, it is not offered.
  const usdLine = { ...LINE, lineId: "L-USD", currencyCode: "USD" } as unknown as LateHoursPayingLine;
  const x = await rig(t, { list: async () => ({ late: [LATE, { ...LATE, rootId: "r-usd", personId: "badr", personName: "Badr", currencyCode: "USD" }], lines: [LINE, usdLine, { ...LINE, personId: "badr", lineId: "L-B" }] }) });
  const html = await (await x.call("/finance/generate/late?company=P", FIN, undefined, { accept: "text/html" })).text();
  assert.ok(html.includes(`<option value="L-9">`) && html.includes("line pays 2.000 KWD, 1.500 KWD not yet allocated"));
  assert.ok(!html.includes("L-USD") && !html.includes(" USD,"), "the USD line is not offered");
  const badr = html.slice(html.indexOf("Badr:"));
  assert.ok(badr.includes("These hours were claimed on a USD transfer. Late hours are paid in KWD only, so they can only be waived here."));
  assert.ok(!badr.includes('value="paid"') && !badr.includes("L-B") && badr.includes('name="kind" value="waived" required'), "no paid option, not even from a KWD line");
});

test("FINANCE_LATE_HOURS_DECIDE a confirmed form records paid or waived and opens the receipt; bad forms and cross-site posts reach no store", async (t) => {
  const x = await rig(t);
  const done = await x.call("/finance/generate/late", FIN, { ...paid, transfer: DRAFT }, { accept: "text/html" });
  assert.deepEqual([done.status, done.headers.get("location")], [303, `/finance/generate/late?company=P&transfer=${DRAFT}&recorded=${CMD}`]);
  const receipt = await (await x.call(done.headers.get("location")!, FIN, undefined, { accept: "text/html" })).text();
  for (const text of ["Recorded", "Amal &lt;Synthetic&gt;'s hours", "paid 1.250 KWD from line L-9", `href="/finance/generate/${DRAFT}">Back to the Generate preview`]) assert.ok(receipt.includes(text), text);
  const waived = await x.call("/finance/generate/late", FIN, { ...paid, kind: "waived", line: "", amount: "", reason: "entered in error" });
  assert.deepEqual([waived.status, await waived.json()], [201, { kind: "decided", rootId: ROOT, disposition: "waived" }]);
  assert.deepEqual(x.calls.filter((c) => c.startsWith("decide")), [
    `decide:fin:P:${JSON.stringify({ rootId: ROOT, version: VERSION, command: CMD, kind: "paid", lineId: "L-9", amount: "1.250" })}`,
    `decide:fin:P:${JSON.stringify({ rootId: ROOT, version: VERSION, command: CMD, kind: "waived", reason: "entered in error" })}`]);
  const y = await rig(t);
  for (const form of [{ ...paid, confirm: "" }, { ...paid, version: "" }, { ...paid, kind: "" }, { ...paid, amount: "" }, { ...paid, reason: "both" },
    { ...paid, kind: "waived", reason: "" }, { ...paid, kind: "waived", reason: "x" }, { ...paid, extra: "1" }, { ...paid, transfer: "nope" }])
    assert.equal((await y.call("/finance/generate/late", FIN, form)).status, 400, JSON.stringify(form));
  assert.equal((await y.call("/finance/generate/late", FIN, paid, { origin: "https://elsewhere.invalid" })).status, 403);
  assert.equal((await y.call("/finance/generate/late", undefined, paid)).status, 401);
  assert.deepEqual(y.calls, []);
  assert.equal((await y.call("/finance/generate/late", OTHER, paid)).status, 404);
  for (const [code, status] of [["not_late", 409], ["stale", 409], ["invalid_line", 409], ["over_allocated", 409], ["command_conflict", 409], ["invalid_input", 400]] as const) {
    const z = await rig(t, { decide: async () => ({ kind: "refused", code }) });
    const r = await z.call("/finance/generate/late", FIN, paid);
    assert.deepEqual([r.status, await r.json()], [status, { error: code }], code);
  }
  const stale = await (await rig(t, { decide: async () => ({ kind: "refused", code: "stale" }) })).call("/finance/generate/late", FIN, { ...paid, transfer: DRAFT }, { accept: "text/html" });
  const page = await stale.text();
  assert.equal(stale.status, 409);
  assert.ok(page.includes("These hours changed since you looked at them. Nothing was recorded.") && page.includes(`href="/finance/generate/late?company=P&amp;transfer=${DRAFT}"`));
  assert.equal((await x.call(`/finance/generate/late?company=P&recorded=${"4".repeat(8)}-4444-4444-8444-${"4".repeat(12)}`, FIN)).status, 404, "a receipt for another command is not found");
});
