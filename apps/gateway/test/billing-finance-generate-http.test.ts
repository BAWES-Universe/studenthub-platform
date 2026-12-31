import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { FinanceGenerationPreview } from "@studenthub/db/billing";
import { createFinanceGenerateHttp, fieldsOf, handleFinanceGenerate, type FinanceGeneratePorts } from "../src/billing/finance-generate-http.js";

// A-18 Staff Generate: /finance/generate and /finance/generate/:id over fake ports. Synthetic companies, people and amounts only.
const CMD = "33333333-3333-4333-8333-333333333333", CMD2 = "44444444-4444-4444-8444-444444444444";
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const ID = "0b5c6d7e-1111-4222-8333-944455556666";
const KEY = "a".repeat(64), REV = "b".repeat(64);
const PREVIEW: FinanceGenerationPreview = { transferId: ID, orgId: "P", companyName: "Sultan <Co>", periodStart: "2026-11-01", periodEnd: "2026-11-30", currencyCode: "KWD", version: 0,
  batchKey: KEY, revision: REV, totals: { KWD: { candidateTotal: "10.875", companyTotal: "17.500" } }, blocked: [],
  lines: [
    { id: "l-1", personId: "w1", personName: "Amal <Synthetic>", storeId: "s1", storeName: "Avenues", currencyCode: "KWD", candidateTotal: "6.875", companyTotal: "11.500", note: "F2 generated preview",
      calculation: { input: { hours: "5", minutes: 30, seconds: 0 } } },
    { id: "l-2", personId: "w2", personName: "Badr", storeId: "s1", storeName: "Avenues", currencyCode: "KWD", candidateTotal: "4.000", companyTotal: "6.000", note: "F2 generated preview",
      calculation: { input: { hours: "4", minutes: 0, seconds: 0 } } }] };

async function rig(t: TestContext, ports: Partial<FinanceGeneratePorts> = {}) {
  const calls: string[] = [];
  const sessionReads = { count: 0 };
  const base: FinanceGeneratePorts = {
    async companies(who) { calls.push(`companies:${who}`); return who === "fin" ? [{ orgId: "P", name: "Sultan <Co>" }, { orgId: "C", name: "Sultan Kids" }] : null; },
    async create(who, input) { calls.push(`create:${who}:${input.companyId}:${input.periodStart}:${input.periodEnd}:${input.command}`); return who === "fin" && input.companyId === "P" ? { kind: "created", transferId: ID, replayed: input.command === CMD2 } : { kind: "refused", code: "not_found" }; },
    async preview(who, id) { calls.push(`preview:${who}:${id}`); return who === "fin" && id === ID ? PREVIEW : null; },
    async commit(who, id, c) { calls.push(`commit:${who}:${id}:${c.expectedVersion}:${c.batchKey === KEY}:${c.expectedRevision === REV}`); return { kind: "committed", receipt: { resultingVersion: 1, lineIds: ["l-1", "l-2"] } }; },
  };
  let service: ReturnType<typeof createFinanceGenerateHttp> | undefined;
  const server = createServer(async (req, res) => { if (!await handleFinanceGenerate(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  service = createFinanceGenerateHttp({ ...base, ...ports, origin,
    sessions: { get: async (id: string) => (sessionReads.count++, { [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never } });
  const call = (path: string, session?: string, accept = "application/json", method = "GET", body?: string, from = origin, type = "application/x-www-form-urlencoded") =>
    fetch(origin + path, { method, redirect: "manual", headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept, origin: from,
      "sec-fetch-site": from === origin ? "same-origin" : "cross-site", ...(body === undefined ? {} : { "content-type": type }) }, ...(body === undefined ? {} : { body }) });
  return { call, calls, sessionReads };
}

test("FINANCE_GENERATE_FORM Finance sees the companies it settles, and creating a draft opens its preview", async (t) => {
  const x = await rig(t);
  assert.deepEqual(await (await x.call("/finance/generate", FIN)).json(), { companies: [{ orgId: "P", name: "Sultan <Co>" }, { orgId: "C", name: "Sultan Kids" }] });
  const page = await x.call("/finance/generate", FIN, "text/html");
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  for (const text of ['<form method="post" action="/finance/generate">', '<option value="P">Sultan &lt;Co&gt;</option>', '<input type="date" name="start" required>', '<input type="date" name="end" required>'])
    assert.ok(html.includes(text), text);
  const created = await x.call("/finance/generate", FIN, "text/html", "POST", `company=P&start=2026-11-01&end=2026-11-30&command=${CMD}`);
  assert.equal(created.status, 303); assert.equal(created.headers.get("location"), `/finance/generate/${ID}`);
  const api = await x.call("/finance/generate", FIN, "application/json", "POST", JSON.stringify({ company: "P", start: "2026-11-01", end: "2026-11-30", command: CMD }), undefined, "application/json");
  assert.equal(api.status, 201); assert.deepEqual(await api.json(), { kind: "created", transferId: ID, replayed: false });
  // The same form again: the store found the draft it already made, so this is 200, not a second create.
  const replay = await x.call("/finance/generate", FIN, "application/json", "POST", JSON.stringify({ company: "P", start: "2026-11-01", end: "2026-11-30", command: CMD2 }), undefined, "application/json");
  assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), { kind: "created", transferId: ID, replayed: true });
  const create = `create:fin:P:2026-11-01:2026-11-30:${CMD}`;
  assert.deepEqual(x.calls, ["companies:fin", "companies:fin", "companies:fin", create, "companies:fin", create, "companies:fin", `create:fin:P:2026-11-01:2026-11-30:${CMD2}`]);
  // Each showing of the form carries a new command id.
  const ids = [html, await (await x.call("/finance/generate", FIN, "text/html")).text()].map((h) => /<input type="hidden" name="command" value="([0-9a-f-]{36})">/.exec(h)?.[1]);
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1], "a fresh command id each time the form is shown");
});

test("FINANCE_GENERATE_PREVIEW the preview lists each line, the totals and the add button with the preview's identity, and only when nothing blocks it", async (t) => {
  const x = await rig(t);
  const json = await (await x.call(`/finance/generate/${ID}`, FIN)).json();
  assert.deepEqual(json, { ...PREVIEW, ready: true });
  const html = await (await x.call(`/finance/generate/${ID}`, FIN, "text/html")).text();
  for (const text of ["<h1>Generate: Sultan &lt;Co&gt;</h1>", "<td>Amal &lt;Synthetic&gt;</td><td>Avenues</td><td>5h 30m 0s</td><td>6.875</td><td>11.500</td>",
    "the people are paid 10.875 KWD; the company is billed 17.500 KWD", `<form method="post" action="/finance/generate/${ID}">`,
    `<input type="hidden" name="key" value="${KEY}">`, `<input type="hidden" name="revision" value="${REV}">`, '<input type="hidden" name="version" value="0">', "<button>Add these 2 lines</button>",
    `<a href="/finance/transfers/${ID}">The draft transfer</a>`]) assert.ok(html.includes(text), text);
  const blocked = await rig(t, { preview: async () => ({ ...PREVIEW, blocked: [{ key: "w3", reason: "legacy_pay_overlaps_period", personName: "Dana <Synthetic>", detail: null }, { key: "x", reason: "something_new", personName: null, detail: null },
    { key: "y", reason: "contract_currency_mismatch", personName: "Sam", detail: "contract from 2026-10-01 at Avenues" },
    { key: "z", reason: "contract_currency_mismatch", personName: "Sam", detail: "contract from 2026-12-01 at <Marina>" }] }) });
  const shown = await (await blocked.call(`/finance/generate/${ID}`, FIN, "text/html")).text();
  // Each hold names its person and, when it is about one of them, the contract or session (escaped), so two read apart.
  assert.ok(shown.includes("<li>Dana &lt;Synthetic&gt;: The old system already paid this person for part of this period.</li><li>something_new</li><li>Sam (contract from 2026-10-01 at Avenues): This person&#39;s contract is in another currency than the transfer.</li>"
    + "<li>Sam (contract from 2026-12-01 at &lt;Marina&gt;): This person&#39;s contract is in another currency than the transfer.</li>"), shown);
  assert.ok(!shown.includes("<form"), "no add button while anything blocks");
  // The two holds that need a step outside Generate say what it is.
  const steps = await rig(t, { preview: async () => ({ ...PREVIEW, blocked: [{ key: "a", reason: "existing_line_overlaps_period", personName: "Sam", detail: null },
    { key: "b", reason: "contract_not_hourly", personName: "Noor", detail: null }] }) });
  const told = await (await steps.call(`/finance/generate/${ID}`, FIN, "text/html")).text();
  for (const text of ["Sam: This person already has a line, for this contract or with no contract, on a transfer that overlaps this period. Correct or remove that line, or add this person&#39;s lines by hand.",
    "Noor: This person&#39;s contract is a salary or fixed-price contract, which Generate doesn&#39;t value. This period can&#39;t be generated: add every line of this transfer by hand."])
    assert.ok(told.includes(text), text);
  assert.equal((await (await blocked.call(`/finance/generate/${ID}`, FIN)).json()).ready, false);
  const single = await rig(t, { preview: async () => ({ ...PREVIEW, lines: PREVIEW.lines.slice(0, 1) }) });
  const one = await (await single.call(`/finance/generate/${ID}`, FIN, "text/html")).text();
  assert.ok(one.includes("<button>Add this line</button>") && !one.includes("Add these"), "one line reads as one");
  const empty = await rig(t, { preview: async () => ({ ...PREVIEW, lines: [], totals: {} }) });
  const none = await (await empty.call(`/finance/generate/${ID}`, FIN, "text/html")).text();
  assert.ok(none.includes("No approved hours with a pay contract are waiting in this period.") && !none.includes("<form"));
});

test("FINANCE_GENERATE_NOT_DRAFT a preview of a transfer locked or cancelled since is a 409 not_draft with a link to it; any other failure stays a 503", async (t) => {
  const locked = await rig(t, { preview: async () => { throw new Error("generation_transfer_not_draft"); } });
  assert.deepEqual([(await locked.call(`/finance/generate/${ID}`, FIN)).status], [409]);
  assert.deepEqual(await (await locked.call(`/finance/generate/${ID}`, FIN)).json(), { error: "not_draft" });
  const page = await locked.call(`/finance/generate/${ID}`, FIN, "text/html");
  assert.equal(page.status, 409);
  assert.ok((await page.text()).includes(`<a href="/finance/transfers/${ID}">The transfer</a>`));
  const broken = await rig(t, { preview: async () => { throw new Error("generation_contract_unavailable"); } });
  assert.equal((await broken.call(`/finance/generate/${ID}`, FIN)).status, 503);
  // A commit refused because the work changed, then the transfer locked before the fresh preview: the same 409.
  const raced = await rig(t, { commit: async () => { throw new Error("generation_snapshot_changed"); }, preview: async () => { throw new Error("generation_transfer_not_draft"); } });
  const posted = await raced.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`);
  assert.deepEqual([posted.status, await posted.json()], [409, { error: "not_draft" }]);
  const postedPage = await raced.call(`/finance/generate/${ID}`, FIN, "text/html", "POST", `key=${KEY}&revision=${REV}&version=0`);
  assert.equal(postedPage.status, 409);
  assert.ok((await postedPage.text()).includes(`<a href="/finance/transfers/${ID}">The transfer</a>`));
  const failing = await rig(t, { commit: async () => { throw new Error("generation_snapshot_changed"); }, preview: async () => { throw new Error("generation_contract_unavailable"); } });
  assert.equal((await failing.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`)).status, 503);
});

test("FINANCE_GENERATE_COMMIT adding sends the preview's version, key and revision, then opens the transfer; a refusal writes nothing and shows the fresh preview", async (t) => {
  const x = await rig(t);
  const done = await x.call(`/finance/generate/${ID}`, FIN, "text/html", "POST", `key=${KEY}&revision=${REV}&version=0`);
  assert.equal(done.status, 303); assert.equal(done.headers.get("location"), `/finance/transfers/${ID}`);
  assert.deepEqual(x.calls, [`commit:fin:${ID}:0:true:true`]);
  const api = await x.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", JSON.stringify({ key: KEY, revision: REV, version: 0 }), undefined, "application/json");
  assert.equal(api.status, 201); assert.deepEqual(await api.json(), { kind: "committed", resultingVersion: 1, lineIds: ["l-1", "l-2"] });
  for (const [thrown, code] of [["generation_snapshot_changed", "snapshot_changed"], ["generation_work_changed", "snapshot_changed"], ["generation_not_ready", "not_ready"],
    ["generation_claim_conflict", "claim_conflict"], ["generation_retry_conflict", "retry_conflict"], ["version_conflict", "version_conflict"]] as const) {
    const r = await rig(t, { commit: async () => { throw new Error(thrown); } });
    const res = await r.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`);
    assert.equal(res.status, 409, thrown); assert.deepEqual(await res.json(), { error: code, preview: { ...PREVIEW, ready: true } });
    const page = await r.call(`/finance/generate/${ID}`, FIN, "text/html", "POST", `key=${KEY}&revision=${REV}&version=0`);
    assert.equal(page.status, 409); assert.ok((await page.text()).includes("Nothing was added"));
  }
  const draft = await rig(t, { commit: async () => { throw new Error("generation_transfer_not_draft"); } });
  assert.equal((await draft.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`)).status, 409);
  const gone = await rig(t, { commit: async () => { throw new Error("not_found"); } });
  assert.equal((await gone.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`)).status, 404);
  const broken = await rig(t, { commit: async () => { throw new Error("generation_receipt_mismatch"); } });
  assert.equal((await broken.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`)).status, 503, "an unexpected error is not shown as a refusal");
});

test("FINANCE_GENERATE_DENIED cross-site posts, other readers, bad forms and other paths never reach a write", async (t) => {
  const x = await rig(t);
  const cross = await x.call("/finance/generate", FIN, "application/json", "POST", `company=P&start=2026-11-01&end=2026-11-30&command=${CMD}`, "https://elsewhere.invalid");
  assert.equal(cross.status, 403);
  assert.equal((await x.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", `key=${KEY}&revision=${REV}&version=0`, "https://elsewhere.invalid")).status, 403);
  assert.equal(x.calls.length, 0, "refused before the session or any port is read");
  assert.equal(x.sessionReads.count, 0, "the session store is never read for a cross-site post");
  assert.equal((await x.call("/finance/generate")).status, 401);
  assert.equal((await x.call("/finance/generate", OTHER)).status, 404, "a company's own finance user gets not found");
  assert.equal((await x.call("/finance/generate", OTHER, "application/json", "POST", `company=P&start=2026-11-01&end=2026-11-30&command=${CMD}`)).status, 404);
  assert.equal((await x.call(`/finance/generate/${ID}`, OTHER)).status, 404);
  for (const form of ["company=P&start=2026-11-01", `company=P&start=2026-11-01&end=2026-11-30&command=${CMD}&extra=1`, `company=P&company=C&start=2026-11-01&end=2026-11-30&command=${CMD}`, "company=P&start=2026-11-01&end=2026-11-30", "company=P&start=2026-11-01&end=2026-11-30&command=not-a-uuid"])
    assert.equal((await x.call("/finance/generate", FIN, "application/json", "POST", form)).status, 400, form);
  const invalid = await rig(t, { create: async () => ({ kind: "refused", code: "invalid_period" }) });
  assert.equal((await invalid.call("/finance/generate", FIN, "application/json", "POST", `company=P&start=2026-11-30&end=2026-11-01&command=${CMD}`)).status, 400);
  const before = x.calls.length;
  for (const form of [`key=${KEY}&revision=${REV}`, `key=nothex&revision=${REV}&version=0`, `key=${KEY}&revision=${REV}&version=-1`, `key=${KEY}&revision=${REV}&version=01`])
    assert.equal((await x.call(`/finance/generate/${ID}`, FIN, "application/json", "POST", form)).status, 400, form);
  assert.ok(!x.calls.slice(before).some((c) => c.startsWith("commit")), "a bad form never commits");
  assert.equal((await x.call("/finance/generate/not-a-uuid", FIN)).status, 404);
  assert.equal((await x.call(`/finance/generate/${ID}/x`, FIN)).status, 404);
  assert.equal((await x.call("/finance/generate?x=1", FIN)).status, 404);
  assert.equal((await x.call("/finance/generate", FIN, "application/json", "DELETE")).status, 405);
  assert.equal((await x.call("/finance/generator", FIN)).status, 418, "another path is not this handler's");
  assert.equal((await handleFinanceGenerate({ url: "/finance/generate", method: "GET", headers: {}, resume() {} } as never, { writeHead() { return this; }, end() {}, headersSent: false } as never, undefined)), true);
});

test("FINANCE_GENERATE_FIELDS form and JSON bodies carry exactly the named fields", () => {
  assert.deepEqual(fieldsOf("a=1&b=2", "application/x-www-form-urlencoded", ["a", "b"]), { a: "1", b: "2" });
  assert.deepEqual(fieldsOf('{"key":"k","revision":"r","version":3}', "application/json", ["key", "revision", "version"]), { key: "k", revision: "r", version: "3" });
  assert.equal(fieldsOf('{"key":1,"revision":"r","version":3}', "application/json", ["key", "revision", "version"]), undefined);
  assert.equal(fieldsOf("[1]", "application/json", ["a"]), undefined);
  assert.equal(fieldsOf("a=1", "text/plain", ["a"]), undefined);
  assert.equal(fieldsOf(undefined, "application/x-www-form-urlencoded", ["a"]), undefined);
});
