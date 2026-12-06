import assert from "node:assert/strict";
import test from "node:test";
import { WEBHOOK_EVENTS, WebhooksService, webhookEndpoint, webhookValues, type WebhooksStore } from "../src/webhooks.js";
import { webhookKey } from "../src/webhook-delivery.js";

test("WEBHOOK_ENDPOINT an https address on a public host is kept, as the URL parser writes it", () => {
  assert.equal(webhookEndpoint("https://hooks.example.com/studenthub?token=abc"), "https://hooks.example.com/studenthub?token=abc");
  assert.equal(webhookEndpoint("  https://Hooks.Example.COM/a  "), "https://hooks.example.com/a", "trimmed, host in lower case");
  assert.equal(webhookEndpoint("https://hooks.example.com"), "https://hooks.example.com/", "a bare host gets its path");
  assert.equal(webhookEndpoint("https://hooks.example.com:8443/x"), "https://hooks.example.com:8443/x", "a port is allowed");
  assert.equal(webhookEndpoint("https://8.8.8.8/x"), "https://8.8.8.8/x", "a public address");
  assert.equal(webhookEndpoint("https://[2001:4860:4860::8888]/x"), "https://[2001:4860:4860::8888]/x", "a global IPv6 address");
  assert.equal(webhookEndpoint("https://مثال.example/x"), "https://xn--mgbh0fb.example/x", "an Arabic host in punycode");
});

test("WEBHOOK_ENDPOINT refuses plain http, credentials, fragments and anything that is not a single https address", () => {
  for (const bad of ["http://hooks.example.com/x", "ftp://hooks.example.com/x", "https://user:pw@hooks.example.com/x", "https://user@hooks.example.com/x",
    "https://hooks.example.com/x#frag", "https://hooks.example.com/a b", "https://hooks.example.com\\@evil.example/", "hooks.example.com/x", "", "   ",
    `https://hooks.example.com/${"a".repeat(2048)}`, "https://hooks.example.com/\u0000"])
    assert.equal(webhookEndpoint(bad), null, bad);
});

test("WEBHOOK_ENDPOINT refuses local and private hosts, however the address is written", () => {
  for (const bad of ["https://localhost/x", "https://api.localhost/x", "https://box.local/x", "https://db.internal/x", "https://router.home.arpa/x", "https://intranet/x",
    "https://127.0.0.1/x", "https://10.1.2.3/x", "https://172.16.0.1/x", "https://172.31.255.255/x", "https://192.168.1.1/x", "https://169.254.169.254/latest", "https://100.64.0.1/x",
    "https://0.0.0.0/x", "https://224.0.0.1/x", "https://198.51.100.1/x", "https://203.0.113.1/x", "https://[2::1]/x", "https://[20::1]/x", "https://[200::1]/x", "https://[4000::1]/x", "https://2130706433/x", "https://0x7f.1/x", "https://[::1]/x", "https://[fe80::1]/x", "https://[fd00::1]/x", "https://[::ffff:127.0.0.1]/x"])
    assert.equal(webhookEndpoint(bad), null, bad);
  assert.equal(webhookEndpoint("https://172.32.0.1/x"), "https://172.32.0.1/x", "just outside 172.16/12");
  assert.equal(webhookEndpoint("https://198.51.101.1/x"), "https://198.51.101.1/x", "just outside TEST-NET-2");
  assert.equal(webhookEndpoint("https://[3fff::1]/x"), "https://[3fff::1]/x", "the top of 2000::/3");
});

test("WEBHOOK_VALUES the event is one of legacy's names, the method POST or PUT", () => {
  assert.deepEqual(webhookValues({ event: "Candidate Transfer Paid", endpoint: "https://hooks.example.com/x", method: "post" }),
    { event: "Candidate Transfer Paid", endpoint: "https://hooks.example.com/x", method: "POST" });
  assert.deepEqual(webhookValues({ event: "Staff Created  v2", endpoint: "https://hooks.example.com/x", method: "PUT" }).valueOf(),
    { event: "Staff Created v2", endpoint: "https://hooks.example.com/x", method: "PUT" }, "legacy's two-space spelling is the same event");
  assert.deepEqual(webhookValues({ event: "Candidate Transfer Payd", endpoint: "https://hooks.example.com/x", method: "POST" }), { refused: "invalid_event" }, "a typo is refused");
  assert.deepEqual(webhookValues({ event: null, endpoint: "https://hooks.example.com/x", method: "POST" }), { refused: "invalid_event" });
  assert.deepEqual(webhookValues({ event: "Ticket Added", endpoint: "http://hooks.example.com/x", method: "POST" }), { refused: "invalid_endpoint" });
  assert.deepEqual(webhookValues({ event: "Ticket Added", endpoint: "https://hooks.example.com/x", method: "GET" }), { refused: "invalid_method" }, "GET carries no body");
  assert.deepEqual(webhookValues({ event: "Ticket Added", endpoint: "https://hooks.example.com/x" }), { refused: "invalid_method" });
  assert.equal(new Set(WEBHOOK_EVENTS).size, WEBHOOK_EVENTS.length, "no event listed twice");
  assert.ok(WEBHOOK_EVENTS.every(e => e.length <= 50 && e === e.trim()), "every event fits the column");
});

test("WEBHOOKS_SERVICE only operator admins read or change webhooks; nothing is read or written for anyone else", async () => {
  const calls: string[] = [];
  const store: WebhooksStore = {
    async list() { calls.push("list"); return []; },
    async create() { calls.push("create"); return { id: "w1" }; },
    async update() { calls.push("update"); return true; },
    async remove() { calls.push("remove"); return true; },
    async queueTest() { calls.push("queueTest"); return { delivery: "d1" }; },
    async deliveryLog() { calls.push("log"); return []; },
  };
  const service = new WebhooksService(store, { isAdmin: async id => id === "admin" }, () => new Date("2026-12-04T10:00:00Z"));
  const input = { event: "Ticket Added", endpoint: "https://hooks.example.com/x", method: "POST" };
  assert.equal(await service.page("staff"), undefined);
  assert.equal(await service.create("staff", input), undefined);
  assert.equal(await service.update("staff", "w1", 1, input), undefined);
  assert.equal(await service.remove("staff", "w1", 1), undefined);
  assert.equal(await service.test("staff", "w1"), undefined);
  assert.deepEqual(calls, [], "nothing reached the store");
  assert.deepEqual((await service.page("admin"))!.methods, ["POST", "PUT"]);
  assert.deepEqual(await service.create("admin", input), { id: "w1" });
  assert.deepEqual(await service.create("admin", { ...input, endpoint: "https://localhost/x" }), { refused: "invalid_endpoint" });
  assert.equal(await service.update("admin", "w1", 1, input), true);
  assert.equal(await service.remove("admin", "w1", 1), true);
  assert.deepEqual(await service.test("admin", "w1"), { refused: "not_sending" }, "no signing key here: a test call would never go out");
  assert.deepEqual(calls, ["list", "log", "create", "update", "remove"], "a refused create or test never reached the store");
});

test("WEBHOOKS_SERVICE with a signing key the page shows each live webhook's key and a test call is queued", async () => {
  const queued: unknown[][] = [];
  const live = { id: "w1", event: "Ticket Added", endpoint: "https://hooks.example.com/x", method: "POST", version: 1, removed: false, createdAt: "", updatedAt: "", createdBy: null, updatedBy: null, legacyId: null };
  const store: WebhooksStore = {
    async list() { return [live, { ...live, id: "w2", removed: true }]; },
    async create() { return { id: "x" }; }, async update() { return true; }, async remove() { return true; },
    async queueTest(...args) { queued.push(args); return { delivery: "d1" }; },
    async deliveryLog() { return [{ id: "d0", webhookId: "w1", event: "Ticket Added", status: "delivered", attempts: 1, lastResult: "http_204", test: false, queuedAt: "", lastAttemptAt: "", nextAttemptAt: null }]; },
  };
  const master = Buffer.alloc(32, 7), at = new Date("2026-12-04T10:00:00Z");
  const service = new WebhooksService(store, { isAdmin: async id => id === "admin" }, () => at, master);
  const page = (await service.page("admin"))!;
  assert.equal(page.sending, true);
  assert.deepEqual(Object.keys(page.signingKeys), ["w1"], "no key for a removed webhook");
  assert.equal(page.signingKeys.w1, webhookKey(master, "w1").toString("base64url"));
  assert.deepEqual(page.deliveries.w1!.map(d => d.lastResult), ["http_204"]);
  assert.deepEqual(await service.test("admin", "w1"), { delivery: "d1" });
  const [id, key, body, by, when] = queued[0]!;
  assert.deepEqual([id, by, when], ["w1", "admin", at]);
  assert.match(String(key), /^test:[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(String(body)), { event: "Test event", occurredAt: "2026-12-04T10:00:00.000Z", data: { test: true } });
});
