import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { WebhooksService, type WebhookDeliveryRecord, type WebhookRecord, type WebhooksStore } from "../../../packages/comms/src/webhooks.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";
import { webhookKey } from "../../../packages/comms/src/webhook-delivery.js";
import { wireStaffMessages } from "../src/comms/wiring.js";

// A tiny in-memory store with the db store's rules, so route, service and store line up as production wires them.
function memory() {
  const rows = new Map<string, WebhookRecord>(), tests: { id: string; eventKey: string; body: string; by: string }[] = [];
  const log: WebhookDeliveryRecord[] = [{ id: "d0", webhookId: "seed", event: "Candidate Transfer Paid", status: "pending", attempts: 2, lastResult: "http_503", test: false,
    queuedAt: "2026-12-04 11:00", lastAttemptAt: "2026-12-04 11:06", nextAttemptAt: "2026-12-04 11:36" }];
  let n = 0;
  const clash = (id: string, event: string, endpoint: string) => [...rows.values()].some(r => r.id !== id && !r.removed && r.event === event && r.endpoint === endpoint);
  const store: WebhooksStore = {
    async list() { return [...rows.values()].sort((a, b) => Number(a.removed) - Number(b.removed)); },
    async create(v, by) {
      if (clash("", v.event, v.endpoint)) return { refused: "duplicate" };
      const id = `w${++n}`; rows.set(id, { id, ...v, version: 1, removed: false, createdAt: "2026-12-04 12:00", updatedAt: "2026-12-04 12:00", createdBy: by, updatedBy: by, legacyId: null }); return { id };
    },
    async update(id, version, v, by) {
      const r = rows.get(id); if (!r) return { refused: "unknown" }; if (r.removed) return { refused: "removed" }; if (r.version !== version) return { refused: "stale" };
      if (clash(id, v.event, v.endpoint)) return { refused: "duplicate" };
      rows.set(id, { ...r, ...v, version: r.version + 1, updatedBy: by }); return true;
    },
    async remove(id, version, by) {
      const r = rows.get(id); if (!r) return { refused: "unknown" }; if (r.removed) return { refused: "removed" }; if (r.version !== version) return { refused: "stale" };
      rows.set(id, { ...r, removed: true, version: r.version + 1, updatedBy: by }); return true;
    },
    async queueTest(id, eventKey, body, by) {
      const r = rows.get(id); if (!r) return { refused: "unknown" }; if (r.removed) return { refused: "removed" };
      const delivery = `d${++n}`; tests.push({ id, eventKey, body, by }); log.unshift({ id: delivery, webhookId: id, event: "Test event", status: "pending", attempts: 0, lastResult: null, test: true, queuedAt: "2026-12-04 13:00", lastAttemptAt: null, nextAttemptAt: "2026-12-04 13:00" });
      return { delivery };
    },
    async deliveryLog() { return log; },
  };
  return { store, rows, tests };
}

const ORIGIN = "https://studenthub.example";
async function rig(t: TestContext, master?: Buffer) {
  const { store, rows, tests } = memory();
  rows.set("seed", { id: "seed", event: "Candidate Transfer Paid", endpoint: "https://hooks.example.com/paid?token=s3cret", method: "POST", version: 3, removed: false,
    createdAt: "2026-03-01 09:15", updatedAt: "2026-06-02 10:00", createdBy: "Huda Admin", updatedBy: null, legacyId: 7 });
  const isStaff = async (id: string) => id === "staff" || id === "admin";
  const webhooks = new WebhooksService(store, { isAdmin: async id => id === "admin" }, undefined, master);
  const service = { isStaff, webhooks: { mayManage: (v: string) => webhooks.mayManage(v), page: (v: string) => webhooks.page(v), create: (v: string, i: never) => webhooks.create(v, i),
    update: (v: string, id: string, version: number, i: never) => webhooks.update(v, id, version, i), remove: (v: string, id: string, version: number) => webhooks.remove(v, id, version),
    test: (v: string, id: string) => webhooks.test(v, id) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, ORIGIN, async s => ({ "s-alia": "alia", "s-staff": "staff", "s-admin": "admin" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/communications/webhooks`;
  const cookie = (session?: string): Record<string, string> => session ? { cookie: `__Host-studenthub_session=${session}` } : {};
  const get = (session?: string, accept = "application/json") => fetch(base, { headers: { ...cookie(session), accept } });
  const post = (session: string | undefined, body: string, headers: Record<string, string> = {}) => fetch(base, { method: "POST", redirect: "manual", body,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, accept: "application/json", ...cookie(session), ...headers } });
  const call = (session: string | undefined, method: string) => fetch(base, { method, headers: { ...cookie(session), accept: "application/json", "content-type": "application/x-www-form-urlencoded", origin: ORIGIN } });
  return { get, post, call, rows, tests };
}
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const NEW = { action: "create", event: "Ticket Added", endpoint: "https://hooks.example.com/tickets", method: "POST" };

test("WEBHOOKS_HTTP operator admins see every webhook with its event, endpoint, method and who set it up, and the new-webhook form", async (t) => {
  const x = await rig(t);
  const body = await (await x.get("s-admin")).json() as { status: string; webhooks: WebhookRecord[]; events: string[]; methods: string[] };
  assert.equal(body.status, "ok");
  assert.deepEqual(body.webhooks.map(w => [w.event, w.endpoint, w.method, w.version]), [["Candidate Transfer Paid", "https://hooks.example.com/paid?token=s3cret", "POST", 3]]);
  assert.ok(body.events.includes("Candidate Transfer Paid") && body.events.includes("Ticket Added"));
  assert.deepEqual(body.methods, ["POST", "PUT"]);
  const html = await (await x.get("s-admin", "text/html")).text();
  assert.match(html, /<h1>Webhooks<\/h1>/);
  assert.match(html, /<td>Candidate Transfer Paid<\/td><td><code>https:\/\/hooks\.example\.com\/paid\?token=s3cret<\/code><\/td><td>POST<\/td><td>2026-03-01 09:15 by Huda Admin <small>\(from legacy\)<\/small><\/td>/);
  assert.match(html, /<input type="hidden" name="id" value="seed"><input type="hidden" name="version" value="3">/, "the edit form carries the version");
  assert.match(html, /<input type="hidden" name="action" value="create">/);
  assert.match(html, /role="status">Calls are not sent from this environment: no signing key is set/, "without a key the page says calls stay queued");
  assert.match(html, /<td>2026-12-04 11:00<\/td><td>Candidate Transfer Paid<\/td><td>Queued<\/td><td>2 of 5<\/td><td>HTTP 503 <small>at 2026-12-04 11:06<\/small><\/td><td>2026-12-04 11:36<\/td>/, "the latest calls: outcome, attempts, next try");
  assert.doesNotMatch(html, /Signing key|Send a test call/, "no key and no test call without a signing key");
});

test("WEBHOOKS_HTTP everyone but operator admins gets the same not found for every method, staff included", async (t) => {
  const x = await rig(t);
  for (const session of [undefined, "s-alia", "s-staff"]) for (const method of ["GET", "POST", "DELETE"]) {
    const r = await x.call(session, method);
    assert.equal(r.status, 404, `${method} ${session}`);
  }
  assert.equal((await x.post("s-staff", form(NEW))).status, 404, "staff cannot create");
  assert.equal(x.rows.size, 1, "nothing written");
});

test("WEBHOOKS_HTTP an admin creates a webhook, same origin only; a duplicate, a bad endpoint and a bad form are refused", async (t) => {
  const x = await rig(t);
  const created = await x.post("s-admin", form(NEW));
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  assert.deepEqual([x.rows.get(id)!.event, x.rows.get(id)!.endpoint, x.rows.get(id)!.createdBy], ["Ticket Added", "https://hooks.example.com/tickets", "admin"]);
  assert.deepEqual(await (await x.post("s-admin", form(NEW))).json(), { status: "invalid", field: "duplicate" });
  assert.deepEqual(await (await x.post("s-admin", form({ ...NEW, endpoint: "http://hooks.example.com/t" }))).json(), { status: "invalid", field: "invalid_endpoint" });
  assert.deepEqual(await (await x.post("s-admin", form({ ...NEW, endpoint: "https://169.254.169.254/latest" }))).json(), { status: "invalid", field: "invalid_endpoint" });
  assert.deepEqual(await (await x.post("s-admin", form({ ...NEW, event: "Anything" }))).json(), { status: "invalid", field: "invalid_event" });
  assert.equal((await x.post("s-admin", form(NEW), { origin: "https://evil.example" })).status, 403);
  assert.equal((await x.post("s-admin", form({ ...NEW, bogus: "1" }))).status, 400, "an unknown field");
  assert.equal((await x.post("s-admin", `${form(NEW)}&event=Ticket+Added`)).status, 400, "a repeated field");
  assert.equal((await x.post("s-admin", form({ ...NEW, action: "delete" }))).status, 400, "an unknown action");
  assert.equal(x.rows.size, 2, "only the first create was written");
  const html = await x.post("s-admin", form({ ...NEW, endpoint: "https://hooks.example.com/other" }), { accept: "text/html" });
  assert.deepEqual([html.status, html.headers.get("location")], [303, "/communications/webhooks"]);
  const refused = await x.post("s-admin", form({ ...NEW, endpoint: "https://localhost/x" }), { accept: "text/html" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /role="alert">The endpoint must be an https:\/\/ address/);
});

test("WEBHOOKS_HTTP an edit or removal carries its version: a stale form is a 409 that shows the webhook as it is now and writes nothing", async (t) => {
  const x = await rig(t);
  const edit = (version: string, endpoint: string, accept = "application/json") =>
    x.post("s-admin", form({ action: "update", id: "seed", version, event: "Candidate Transfer Paid", endpoint, method: "PUT" }), { accept });
  assert.equal((await edit("3", "https://hooks.example.com/paid-v2")).status, 200);
  assert.deepEqual([x.rows.get("seed")!.endpoint, x.rows.get("seed")!.method, x.rows.get("seed")!.version], ["https://hooks.example.com/paid-v2", "PUT", 4]);
  const stale = await edit("3", "https://hooks.example.com/paid-v3");
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { status: "conflict", field: "stale" });
  const staleHtml = await edit("3", "https://hooks.example.com/paid-v3", "text/html");
  assert.equal(staleHtml.status, 409);
  const page = await staleHtml.text();
  assert.match(page, /role="alert">Another admin changed this webhook/);
  assert.match(page, /paid-v2/, "shown as it is now");
  assert.equal(x.rows.get("seed")!.endpoint, "https://hooks.example.com/paid-v2", "nothing written");
  assert.equal((await x.post("s-admin", form({ action: "update", id: "seed", event: "Candidate Transfer Paid", endpoint: "https://hooks.example.com/x", method: "POST" }))).status, 400, "an edit without a version is a bad form");
  assert.equal((await x.post("s-admin", form({ action: "remove", id: "seed", version: "0" }))).status, 400, "version 0 is a bad form");
  assert.equal((await x.post("s-admin", form({ action: "remove", id: "seed", version: "4" }))).status, 200);
  assert.equal(x.rows.get("seed")!.removed, true);
  assert.deepEqual(await (await x.post("s-admin", form({ action: "remove", id: "seed", version: "5" }))).json(), { status: "invalid", field: "removed" });
  assert.deepEqual(await (await x.post("s-admin", form({ action: "remove", id: "ghost", version: "1" }))).json(), { status: "invalid", field: "unknown" });
  const html = await (await x.get("s-admin", "text/html")).text();
  assert.match(html, /<h2>Removed<\/h2><div class="directory-table"><table>.*paid-v2.*<small>Removed<\/small>/s, "a removed webhook is listed apart, without edit");
});

test("WEBHOOKS_HTTP with a signing key: each live webhook shows its key, and a test call is queued for an admin only", async (t) => {
  const master = Buffer.alloc(32, 9), x = await rig(t, master);
  const html = await (await x.get("s-admin", "text/html")).text();
  assert.doesNotMatch(html, /Calls are not sent from this environment/);
  assert.match(html, new RegExp(`under this key \\(base64url\\): <code>${webhookKey(master, "seed").toString("base64url")}</code>`));
  assert.match(html, /<input type="hidden" name="action" value="test"><input type="hidden" name="id" value="seed"><button type="submit">Send a test call<\/button>/);
  assert.equal((await x.post("s-staff", form({ action: "test", id: "seed" }))).status, 404, "staff cannot send one");
  const queued = await x.post("s-admin", form({ action: "test", id: "seed" }));
  assert.equal(queued.status, 201);
  assert.equal((await queued.json() as { status: string; delivery: string }).status, "ok");
  assert.deepEqual(x.tests.map(c => [c.id, c.by]), [["seed", "admin"]]);
  assert.equal(JSON.parse(x.tests[0]!.body).event, "Test event");
  assert.deepEqual(await (await x.post("s-admin", form({ action: "test", id: "ghost" }))).json(), { status: "invalid", field: "unknown" });
  const redirected = await x.post("s-admin", form({ action: "test", id: "seed" }), { accept: "text/html" });
  assert.deepEqual([redirected.status, redirected.headers.get("location")], [303, "/communications/webhooks"]);
  assert.match(await (await x.get("s-admin", "text/html")).text(), /<td>Test event <small>\(test\)<\/small><\/td><td>Queued<\/td><td>0 of 5<\/td><td>Not tried yet<\/td>/);
});

test("WEBHOOKS_HTTP without a signing key a test call is refused, so it never sits queued unseen", async (t) => {
  const x = await rig(t);
  const refused = await x.post("s-admin", form({ action: "test", id: "seed" }), { accept: "text/html" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /role="alert">Calls are not sent from this environment/);
  assert.deepEqual(x.tests, []);
});

test("WEBHOOKS_HTTP a malformed WEBHOOK_SIGNING_KEY leaves the gateway up with no key, and is reported without its value", async (t) => {
  const warnings: string[] = [];
  const wired = wireStaffMessages({ connectionString: "postgres://nobody@127.0.0.1:9/none", authzStore: { async listGrantsForPrincipal() { return []; } },
    env: { WEBHOOK_SIGNING_KEY: "not-a-key-ZZZ" }, warn: line => warnings.push(line) });
  t.after(() => wired.close());
  assert.equal(warnings.length, 1, "the gateway still wires up");
  assert.equal(JSON.parse(warnings[0]!).event, "webhook_signing_key_invalid");
  assert.ok(!warnings[0]!.includes("not-a-key-ZZZ"), "the value is never logged");
});
