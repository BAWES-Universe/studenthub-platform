import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { FinanceTransferActionResult, FinanceTransferDetail } from "@studenthub/db/billing";
import { createFinanceTransferActionsHttp, handleFinanceTransferActions } from "../src/billing/finance-transfer-actions-http.js";
import { createFinanceTransfersHttp, handleFinanceTransfers } from "../src/billing/finance-transfers-http.js";

// A-18 transfer actions over fake ports. Synthetic companies, people and amounts only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const ID = "t:nov.1";
const DETAIL: FinanceTransferDetail = { transferId: ID, orgId: "P", companyName: "Sultan <Co>", periodStart: "2026-11-01", periodEnd: "2026-11-30",
  currencyCode: "KWD", status: "draft", lineCount: 1, personCount: 1, companyTotal: "12.000", paymentReceivedOn: null,
  candidateTotal: "10.000", paidTotal: "0.000", paidCount: 0, version: 3, lines: [
    { lineId: "L-1", personId: "w1", personName: "Amal <Synthetic>", storeName: "Avenues", candidateTotal: "10.000", companyTotal: "12.000", paid: false }] };

async function rig(t: TestContext, outcome: FinanceTransferActionResult = { kind: "changed", from: "draft", to: "locked" }) {
  const calls: string[] = [];
  const sessions = { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never };
  let actions: ReturnType<typeof createFinanceTransferActionsHttp> | undefined;
  const pages = createFinanceTransfersHttp({ sessions,
    reads: { async list() { return null; }, async transfer(who, id) { return who === "fin" && id === ID ? DETAIL : null; } },
    actions: { async available(who, id) { calls.push(`available:${who}:${id}`); return who === "fin" ? { status: "draft", version: 3, actions: ["lock", "cancel"] } : null; } } });
  const server = createServer(async (req, res) => {
    if (!await handleFinanceTransferActions(req, res, actions) && !await handleFinanceTransfers(req, res, pages)) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  actions = createFinanceTransferActionsHttp({ sessions, origin,
    async run(who, id, action, version) { calls.push(`run:${who}:${id}:${action}:${version}`); return outcome; } });
  const post = (path: string, body: string, session: string | null = FIN, accept = "text/html", from = origin, type = "application/x-www-form-urlencoded") =>
    fetch(origin + path, { method: "POST", redirect: "manual", body, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept, origin: from,
      "sec-fetch-site": from === origin ? "same-origin" : "cross-site", "content-type": type } });
  const get = (path: string, session = FIN, accept = "text/html") => fetch(origin + path, { headers: { cookie: `__Host-studenthub_session=${session}`, accept } });
  return { post, get, calls, origin, setActions: (value: typeof actions) => { actions = value; } };
}
const PATH = `/finance/transfers/${encodeURIComponent(ID)}/actions`;

test("FINANCE_TRANSFER_ACTIONS_PAGE the transfer page offers the actions the viewer may take now, each a form carrying the status it showed", async (t) => {
  const x = await rig(t);
  const page = await x.get(`/finance/transfers/${encodeURIComponent(ID)}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const text of [`<form method="post" action="/finance/transfers/t%3Anov.1/actions"><input type="hidden" name="action" value="lock"><input type="hidden" name="version" value="3"><button>Lock the transfer and issue its invoices</button></form>`,
    `<input type="hidden" name="action" value="cancel"><input type="hidden" name="version" value="3"><button>Cancel the transfer</button>`]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /payment_sent|admin_unlock/);
  assert.deepEqual(x.calls, [`available:fin:${ID}`]);
  // JSON reads stay the transfer alone.
  assert.deepEqual(await (await x.get(`/finance/transfers/${encodeURIComponent(ID)}`, FIN, "application/json")).json(), DETAIL);
});

async function pageWith(t: TestContext, actions: { status: string; version: number; actions: ("lock" | "cancel")[] } | null) {
  const pages = createFinanceTransfersHttp({ sessions: { get: async () => ({ personId: "fin" }) as never },
    reads: { async list() { return null; }, async transfer() { return DETAIL; } },
    actions: { async available() { return actions; } } });
  const server = createServer(async (req, res) => { await handleFinanceTransfers(req, res, pages); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/finance/transfers/x`, { headers: { cookie: `__Host-studenthub_session=${FIN}`, accept: "text/html" } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("<h1>Transfer</h1>") && html.includes("Sultan &lt;Co&gt;"), "the transfer page itself");
  return html;
}

test("FINANCE_TRANSFER_ACTIONS_NONE a transfer with no action for the viewer shows no actions section", async (t) => {
  for (const actions of [{ status: "draft", version: 3, actions: [] }, null]) assert.doesNotMatch(await pageWith(t, actions), /<h2>Actions<\/h2>|<form/);
});

test("FINANCE_TRANSFER_ACTIONS_MOVED actions read at another status than the page shows offer no form, and say to reload", async (t) => {
  const html = await pageWith(t, { status: "locked", version: 4, actions: ["lock"] });
  assert.doesNotMatch(html, /<form/);
  assert.ok(html.includes('This transfer changed while the page was loading. <a href="/finance/transfers/t%3Anov.1">Reload it</a>'), html);
});

test("FINANCE_TRANSFER_ACTIONS_MOVED_VERSION actions read at the same status but another version (lines added to the draft) offer no form", async (t) => {
  const html = await pageWith(t, { status: "draft", version: 4, actions: ["lock", "cancel"] });
  assert.doesNotMatch(html, /<form/);
  assert.ok(html.includes('This transfer changed while the page was loading. <a href="/finance/transfers/t%3Anov.1">Reload it</a>'), html);
});

test("FINANCE_TRANSFER_ACTIONS_RUN a form runs the action with the status it showed and goes back to the transfer", async (t) => {
  const x = await rig(t);
  const res = await x.post(PATH, "action=lock&version=3");
  assert.equal(res.status, 303); assert.equal(res.headers.get("location"), "/finance/transfers/t%3Anov.1");
  assert.deepEqual(x.calls, [`run:fin:${ID}:lock:3`]);
  const api = await x.post(PATH, JSON.stringify({ action: "lock", version: 3 }), FIN, "application/json", x.origin, "application/json");
  assert.equal(api.status, 200); assert.deepEqual(await api.json(), { kind: "changed", from: "draft", to: "locked" });
});

test("FINANCE_TRANSFER_ACTIONS_GATE posts from elsewhere, without a session, with an unknown action or a malformed version, extra fields, or another method, run nothing", async (t) => {
  const x = await rig(t);
  assert.equal((await x.post(PATH, "action=lock&version=3", FIN, "application/json", "https://evil.example")).status, 403);
  assert.equal((await x.post(PATH, "action=lock&version=3", null, "application/json")).status, 401);
  for (const body of ["action=delete&version=3", "action=complete&version=3", "action=lock&version=draft", "action=lock&version=-1", "action=lock&version=03", "action=lock", "action=lock&version=3&extra=1", "action=lock&action=cancel&version=3"]) {
    const res = await x.post(PATH, body, FIN, "application/json");
    assert.equal(res.status, 400, body); assert.deepEqual(await res.json(), { error: "invalid_request" });
  }
  assert.equal((await x.post(`${PATH}?x=1`, "action=lock&version=3", FIN, "application/json")).status, 404);
  assert.equal((await x.post("/finance/transfers/%2F..%2Fx/actions", "action=lock&version=3", FIN, "application/json")).status, 404);
  assert.equal((await fetch(x.origin + PATH, { headers: { cookie: `__Host-studenthub_session=${FIN}` } })).status, 405);
  assert.deepEqual(x.calls, []);
});

test("FINANCE_TRANSFER_ACTIONS_REFUSED each refusal says what happened, writes nothing, and a stranger's transfer reads as missing", async (t) => {
  for (const [outcome, status, error, text] of [
    [{ kind: "refused", code: "not_found" }, 404, "not_found", "This page does not exist."],
    [{ kind: "refused", code: "stale" }, 409, "stale", "Someone changed this transfer since you opened it"],
    [{ kind: "refused", code: "invalid_transition" }, 409, "invalid_transition", "possible from the transfer"],
    [{ kind: "refused", code: "unassigned_people", personIds: ["w1", "w2"] }, 409, "unassigned_people", "2 people on this transfer no longer work for this company"],
    [{ kind: "refused", code: "unassigned_people", personIds: ["w1"] }, 409, "unassigned_people", "1 person on this transfer no longer works for this company or its sub-companies, so it wasn&#39;t locked. Keep this draft"],
  ] as const) {
    const x = await rig(t, outcome as FinanceTransferActionResult);
    const page = await x.post(PATH, "action=lock&version=3");
    assert.equal(page.status, status, error);
    const html = await page.text();
    assert.ok(html.includes(text), `${error}: ${html}`);
    if (status === 409) assert.ok(html.includes('<a href="/finance/transfers/t%3Anov.1">Back to the transfer</a>'), error);
    const api = await x.post(PATH, "action=lock&version=3", FIN, "application/json");
    assert.equal(api.status, status);
    assert.deepEqual(await api.json(), error === "unassigned_people" ? { error, personIds: (outcome as unknown as { personIds: string[] }).personIds } : { error });
  }
});

test("FINANCE_TRANSFER_ACTIONS_UNAVAILABLE no service, or a failing one, answers unavailable", async (t) => {
  const x = await rig(t);
  x.setActions(undefined);
  assert.equal((await x.post(PATH, "action=lock&version=3", FIN, "application/json")).status, 503);
  x.setActions(createFinanceTransferActionsHttp({ sessions: { get: async () => ({ personId: "fin" }) as never }, origin: x.origin, async run() { throw new Error("db down"); } }));
  const res = await x.post(PATH, "action=lock&version=3", FIN, "application/json");
  assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: "transfer_actions_unavailable" });
});
