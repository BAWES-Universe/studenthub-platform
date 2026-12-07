import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { EventEmitter } from "node:events";
import { answered, attemptOutcome, deliverDueWebhooks, httpsWebhookTransport, webhookKey, webhookSignature, webhookSigningKey, withinWebhookLimit, WEBHOOK_MAX_ATTEMPTS,
  type DeliveryOutcome, type DueDelivery, type WebhookCall, type WebhookDeliveryStore, type WebhookResult } from "../src/webhook-delivery.js";

const MASTER = Buffer.alloc(32, 3), AT = new Date("2026-12-04T10:00:00Z");

test("WEBHOOK_SIGN each webhook has its own key, and the signature is HMAC-SHA256 of the timestamp, a dot and the body", () => {
  const key = webhookKey(MASTER, "w1");
  assert.deepEqual(key, createHmac("sha256", MASTER).update("studenthub.webhook.v1:w1").digest());
  assert.notDeepEqual(webhookKey(MASTER, "w2"), key, "another webhook, another key");
  assert.equal(webhookSignature(key, 1796378400, '{"a":1}'), `v1=${createHmac("sha256", key).update('1796378400.{"a":1}').digest("hex")}`);
  assert.notEqual(webhookSignature(key, 1764842401, '{"a":1}'), webhookSignature(key, 1796378400, '{"a":1}'), "the timestamp is signed");
  assert.equal(webhookSigningKey({}), undefined);
  assert.deepEqual(webhookSigningKey({ WEBHOOK_SIGNING_KEY: MASTER.toString("base64") }), MASTER);
  assert.throws(() => webhookSigningKey({ WEBHOOK_SIGNING_KEY: "short" }), /canonical base64 for 32 bytes/);
});

test("WEBHOOK_RETRY 2xx is delivered; anything else is retried after 1, 5, 30 and 120 minutes, then given up", () => {
  assert.deepEqual(attemptOutcome({ status: 204 }, 0, AT), { delivered: "http_204" });
  const waits = [0, 1, 2, 3].map(n => { const o = attemptOutcome({ status: 503 }, n, AT); return "at" in o ? o.at.getTime() - AT.getTime() : o; });
  assert.deepEqual(waits, [60_000, 300_000, 1_800_000, 7_200_000]);
  assert.deepEqual(attemptOutcome({ status: 503 }, 4, AT), { dead: "http_503" }, "the fifth failed attempt is the last");
  assert.equal(WEBHOOK_MAX_ATTEMPTS, 5);
  assert.deepEqual(attemptOutcome({ status: 301 }, 0, AT), { retry: "http_301", at: new Date(AT.getTime() + 60_000) }, "a redirect is not followed and not a success");
  assert.deepEqual(attemptOutcome({ failure: "timeout" }, 0, AT), { retry: "timeout", at: new Date(AT.getTime() + 60_000) });
});

function rig(due: DueDelivery[], answer: (call: WebhookCall) => Promise<WebhookResult>) {
  const finished: [string, DeliveryOutcome][] = [], sent: WebhookCall[] = [];
  let claims = 0;
  const store: WebhookDeliveryStore = { async claimDue() { claims++; return due; }, async finish(id, outcome) { finished.push([id, outcome]); } };
  return { store, finished, sent, claims: () => claims, transport: { send: async (call: WebhookCall) => { sent.push(call); return answer(call); } } };
}
const DUE: DueDelivery = { id: "d1", webhookId: "w1", event: "Ticket Added", body: '{"event":"Ticket Added"}', attempts: 0, endpoint: "https://hooks.example.com/x", method: "PUT", claim: "c1" };

test("WEBHOOK_DELIVER each due call goes out signed, with its event and id, and its outcome is recorded", async () => {
  const x = rig([DUE, { ...DUE, id: "d2", attempts: 4 }], async call => call.headers["x-studenthub-delivery"] === "d1" ? { status: 200 } : { status: 500 });
  assert.equal(await deliverDueWebhooks(x.store, x.transport, MASTER, () => AT), 2);
  const call = x.sent[0]!;
  assert.deepEqual([call.url, call.method, call.body], ["https://hooks.example.com/x", "PUT", '{"event":"Ticket Added"}']);
  assert.deepEqual({ ...call.headers, "x-studenthub-signature": "-" }, { "content-type": "application/json", "user-agent": "StudentHub-Webhooks/1", "x-studenthub-event": "Ticket Added",
    "x-studenthub-delivery": "d1", "x-studenthub-timestamp": "1796378400", "x-studenthub-signature": "-" });
  assert.equal(call.headers["x-studenthub-signature"], webhookSignature(webhookKey(MASTER, "w1"), 1796378400, call.body), "the receiver can check it with the webhook's key");
  assert.deepEqual(x.finished, [["d1", { delivered: "http_200" }], ["d2", { dead: "http_500" }]]);
});

test("WEBHOOK_DELIVER without a signing key nothing is claimed or sent; a removed webhook's call is given up unsent; a throwing transport is a network failure", async () => {
  const none = rig([DUE], async () => ({ status: 200 }));
  assert.equal(await deliverDueWebhooks(none.store, none.transport, undefined, () => AT), 0);
  assert.deepEqual([none.claims(), none.sent.length], [0, 0]);
  const removed = rig([{ ...DUE, endpoint: null, method: null }], async () => ({ status: 200 }));
  assert.equal(await deliverDueWebhooks(removed.store, removed.transport, MASTER, () => AT), 0);
  assert.deepEqual([removed.sent.length, removed.finished], [0, [["d1", { dead: "webhook_removed" }]]]);
  const broken = rig([DUE], async () => { throw new Error("boom"); });
  await deliverDueWebhooks(broken.store, broken.transport, MASTER, () => AT);
  assert.deepEqual(broken.finished, [["d1", { retry: "network", at: new Date(AT.getTime() + 60_000) }]]);
});

test("WEBHOOK_DELIVER a call whose webhook changed since it was queued is given up unsent; no call starts after the run's budget", async () => {
  const changed = rig([{ ...DUE, endpoint: null, method: null, gone: "webhook_changed" }], async () => ({ status: 200 }));
  assert.equal(await deliverDueWebhooks(changed.store, changed.transport, MASTER, () => AT), 0);
  assert.deepEqual([changed.sent.length, changed.finished], [0, [["d1", { dead: "webhook_changed" }]]]);
  let clock = AT.getTime();
  const slow = rig([DUE, { ...DUE, id: "d2" }, { ...DUE, id: "d3" }], async () => { clock += 20_000; return { status: 200 }; });
  assert.equal(await deliverDueWebhooks(slow.store, slow.transport, MASTER, () => new Date(clock), 20, 30_000), 2, "the third call waits for a later run");
  assert.deepEqual(slow.sent.map(c => c.headers["x-studenthub-delivery"]), ["d1", "d2"]);
});

test("WEBHOOK_STEP_LIMIT a webhook step that does not settle in time is cancelled and rejected; no call starts once it is cancelled", async () => {
  let seen: AbortSignal | undefined;
  const stuck = withinWebhookLimit(signal => { seen = signal; return new Promise<number>(() => undefined); }, 20).then(() => "settled", (error: unknown) => String(error));
  let guard: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([stuck, new Promise<string>(resolve => { guard = setTimeout(() => resolve("still waiting"), 500); })]);
  clearTimeout(guard);
  assert.match(outcome, /limit/, "the stuck step is rejected at its limit");
  assert.equal(seen?.aborted, true, "the stuck step was told to stop");
  assert.equal(await withinWebhookLimit(async () => 3, 1_000), 3, "a step on time keeps its result");
  await assert.rejects(withinWebhookLimit(() => { throw new Error("bad key"); }, 1_000), /bad key/, "a step that throws at once is its own failure");
  const outer = new AbortController();
  let told: AbortSignal | undefined;
  const stopped = withinWebhookLimit(signal => { told = signal; return new Promise<number>(() => undefined); }, 2_000, outer.signal).then(() => "settled", (error: unknown) => String(error));
  outer.abort();
  let wait: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([stopped, new Promise<string>(resolve => { wait = setTimeout(() => resolve("still waiting"), 300); })]);
  clearTimeout(wait);
  assert.match(early, /cancelled with its job/, "the job's own cancel settles the wait at once, not at the limit");
  await stopped;
  assert.equal(told?.aborted, true, "and reaches the step");
  const cancel = new AbortController();
  const later = rig([DUE, { ...DUE, id: "d2" }], async () => { cancel.abort(); return { status: 200 }; });
  assert.equal(await deliverDueWebhooks(later.store, later.transport, MASTER, () => AT, 20, 30_000, cancel.signal), 1, "the second call is not started");
  assert.deepEqual(later.sent.map(c => c.headers["x-studenthub-delivery"]), ["d1"]);
  assert.deepEqual(later.finished.map(f => f[0]), ["d1"], "the call in flight when the step was cancelled still has its outcome recorded");
});

test("WEBHOOK_TRANSPORT a host whose DNS answers include a private address is refused before any connection; a DNS failure is a network failure", async () => {
  const call = { url: "https://hooks.example.com/x", method: "POST", headers: {}, body: "{}" };
  const answering = (addresses: { address: string; family: number }[]) => httpsWebhookTransport({ lookup: (_h, _o, cb) => cb(null, addresses) });
  assert.deepEqual(await answering([{ address: "10.0.0.5", family: 4 }]).send(call), { failure: "refused_address" });
  assert.deepEqual(await answering([{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }]).send(call), { failure: "refused_address" }, "one private answer is enough to refuse");
  assert.deepEqual(await answering([{ address: "::ffff:127.0.0.1", family: 6 }]).send(call), { failure: "refused_address" });
  assert.deepEqual(await answering([]).send(call), { failure: "network" });
  const failing = httpsWebhookTransport({ lookup: (_h, _o, cb) => cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []) });
  assert.deepEqual(await failing.send(call), { failure: "network" });
  assert.deepEqual(await answering([{ address: "93.184.216.34", family: 4 }]).send({ ...call, url: "http://hooks.example.com/x" }), { failure: "refused_address" }, "plain http is never sent");
});

test("WEBHOOK_ANSWERED the status counts once the headers are in; a body that then fails or stalls does not change it", async () => {
  const response = (statusCode: number | undefined) => {
    const res = Object.assign(new EventEmitter(), { statusCode, destroyed: false, resume() { return res; }, destroy() { res.destroyed = true; res.emit("close"); return res; } });
    return res;
  };
  const outcomes: unknown[] = [], ok = response(200);
  answered(ok as never, r => outcomes.push(r), 50);
  assert.deepEqual(outcomes, [{ status: 200 }], "a 2xx is recorded when the headers arrive");
  ok.emit("error", new Error("socket hang up"));
  assert.deepEqual(outcomes, [{ status: 200 }], "a body error after a 2xx is not a network failure, so the call is not sent again");
  const stalled = response(200);
  answered(stalled as never, () => undefined, 20);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(stalled.destroyed, true, "a stalled body is dropped after the drain limit");
  const busy: unknown[] = [];
  answered(response(503) as never, r => busy.push(r), 10);
  assert.deepEqual(busy, [{ status: 503 }], "a 503 is still a status, so it is retried");
  const none: unknown[] = [];
  answered(response(undefined) as never, r => none.push(r), 10);
  assert.deepEqual(none, [{ failure: "network" }]);
});
