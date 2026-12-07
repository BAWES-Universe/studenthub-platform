import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresPersonRemindersStore, PostgresRecruitDispatchStore, PostgresWebhooksStore } from "@studenthub/db/comms";
import { PostgresEmailOutboxStore } from "@studenthub/db/notifications";
import { PostgresFiringSpikeStore, PostgresMorningSummaryStore } from "@studenthub/db/reports";
import { EmailOutboxService, FakeEmailPort } from "../../notifications/src/index.js";
import { webhookKey, webhookSignature, type WebhookCall } from "../../comms/src/webhook-delivery.js";
import { emailDeliveryWork } from "../../../apps/worker/src/email-delivery.js";
import { MemoryJobRunsStore, runJob } from "../../observability/src/jobs.js";

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresWebhooksStore, admin: string, other: string;
const AT = new Date("2026-12-04T09:00:00Z"), LATER = new Date("2026-12-04T10:30:00Z");

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  store = new PostgresWebhooksStore({ pool });
  admin = `hook-${randomUUID()}`; other = `hook-${randomUUID()}`;
  for (const id of [admin, other]) await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await pool.query("UPDATE principals SET display_name = CASE id WHEN $1 THEN 'Huda Admin' ELSE 'Omar Admin' END WHERE id IN ($1, $2)", [admin, other]);
});
after(async () => { await store.close(); await pool.end(); });

const endpoint = () => `https://hooks.example.com/${randomUUID()}`;
const row = async (id: string) => (await store.list()).find(r => r.id === id)!;

test("COMMS_WEBHOOKS create then list: version 1, who and when in Kuwait time, live before removed", async () => {
  const url = endpoint();
  const made = await store.create({ event: "Ticket Added", endpoint: url, method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const r = await row(made.id);
  assert.deepEqual(r, { id: made.id, event: "Ticket Added", endpoint: url, method: "POST", version: 1, removed: false,
    createdAt: "2026-12-04 12:00", updatedAt: "2026-12-04 12:00", createdBy: "Huda Admin", updatedBy: "Huda Admin", legacyId: null });
  const gone = await store.create({ event: "Ticket Added", endpoint: endpoint(), method: "PUT" }, admin, AT);
  assert.ok("id" in gone);
  assert.equal(await store.remove(gone.id, 1, admin, AT), true);
  const list = await store.list(), firstRemoved = list.findIndex(w => w.removed);
  assert.ok(list.slice(firstRemoved).every(w => w.removed), "removed ones after every live one");
});

test("COMMS_WEBHOOKS one live webhook per event and endpoint; a removed one frees the pair", async () => {
  const url = endpoint();
  const first = await store.create({ event: "Request Created", endpoint: url, method: "POST" }, admin, AT);
  assert.ok("id" in first);
  assert.deepEqual(await store.create({ event: "Request Created", endpoint: url, method: "PUT" }, admin, AT), { refused: "duplicate" }, "the method does not make it another webhook");
  assert.ok("id" in await store.create({ event: "Request Updated", endpoint: url, method: "POST" }, admin, AT), "another event to the same endpoint is fine");
  // Editing another webhook onto the same pair is refused the same way.
  const second = await store.create({ event: "Request Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in second);
  assert.deepEqual(await store.update(second.id, 1, { event: "Request Created", endpoint: url, method: "POST" }, admin, LATER), { refused: "duplicate" });
  assert.equal((await row(second.id)).version, 1, "nothing written");
  assert.equal(await store.remove(first.id, 1, admin, LATER), true);
  assert.ok("id" in await store.create({ event: "Request Created", endpoint: url, method: "POST" }, admin, LATER), "free again once removed");
});

test("COMMS_WEBHOOKS an edit or removal names its version: a stale one is refused and writes nothing", async () => {
  const made = await store.create({ event: "Transfer Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const url = endpoint();
  assert.equal(await store.update(made.id, 1, { event: "Transfer Updated", endpoint: url, method: "PUT" }, other, LATER), true);
  const r = await row(made.id);
  assert.deepEqual([r.event, r.endpoint, r.method, r.version, r.updatedAt], ["Transfer Updated", url, "PUT", 2, "2026-12-04 13:30"]);
  assert.deepEqual([r.createdBy, r.updatedBy], ["Huda Admin", "Omar Admin"], "the editor is recorded");
  // A second admin's form still says version 1.
  assert.deepEqual(await store.update(made.id, 1, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "stale" });
  assert.deepEqual(await store.remove(made.id, 1, admin, LATER), { refused: "stale" });
  assert.equal((await row(made.id)).event, "Transfer Updated", "the newer change stands");
  assert.equal(await store.remove(made.id, 2, admin, LATER), true);
  assert.deepEqual(await store.update(made.id, 3, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "removed" });
  assert.deepEqual(await store.remove(made.id, 3, admin, LATER), { refused: "removed" });
  const ghost = randomUUID();
  assert.deepEqual(await store.update(ghost, 1, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "unknown" });
  assert.deepEqual(await store.remove("not-a-uuid", 1, admin, LATER), { refused: "unknown" });
  assert.deepEqual(await store.update(made.id, 0, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "removed" }, "a bad version is never written");
});

test("COMMS_WEBHOOKS the table keeps its rules whoever writes: no delete, removed rows frozen, one version step, https only", async () => {
  const made = await store.create({ event: "Story Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const refused = async (sql: string, params: unknown[]) => assert.rejects(pool.query(sql, params), (e: { code?: string }) => e.code === "23514", sql);
  await refused("DELETE FROM comms_webhooks WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET event = 'Story Updated' WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET event = 'Story Updated', version = version + 2 WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET created_at = now(), version = version + 1 WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET created_by_principal_id = $2, version = version + 1 WHERE id = $1", [made.id, other]);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'http://hooks.example.com/x', 'POST')", []);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'https://u:p@hooks.example.com/x', 'POST')", []);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'https://hooks.example.com/x', 'GET')", []);
  assert.equal(await store.remove(made.id, 1, admin, LATER), true);
  await refused("UPDATE comms_webhooks SET endpoint = 'https://hooks.example.com/y', version = version + 1 WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET removed_by_principal_id = $2 WHERE id = $1", [made.id, other]);
  await refused("UPDATE comms_webhooks SET updated_by_principal_id = $2 WHERE id = $1", [made.id, other]);
  // Removing the principal who set it up clears the name and changes nothing else.
  const gone = `hook-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: gone, pbuuids: [], email: `${gone}@example.invalid` }));
  await pool.query("UPDATE principals SET display_name = 'Left Admin' WHERE id = $1", [gone]);
  const theirs = await store.create({ event: "Story Updated", endpoint: endpoint(), method: "POST" }, gone, AT);
  assert.ok("id" in theirs);
  assert.equal(await store.remove(theirs.id, 1, gone, LATER), true);
  await pool.query("DELETE FROM principals WHERE id = $1", [gone]);
  const r = await row(theirs.id);
  assert.deepEqual([r.createdBy, r.updatedBy, r.version, r.removed], [null, null, 2, true]);
  assert.equal((await pool.query("SELECT removed_by_principal_id FROM comms_webhooks WHERE id = $1", [theirs.id])).rows[0].removed_by_principal_id, null);
});

test("COMMS_WEBHOOK_DELIVERY a test call is queued for a live webhook only, claimed once under a lease, and finished with its outcome and no body", async () => {
  const made = await store.create({ event: "Ticket Started", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const queued = await store.queueTest(made.id, `test:${randomUUID()}`, '{"event":"Test event"}', admin, AT);
  assert.ok("delivery" in queued);
  assert.deepEqual(await store.queueTest(randomUUID(), `test:${randomUUID()}`, "{}", admin, AT), { refused: "unknown" });
  // Two workers at once: only one gets the call.
  const [a, b] = await Promise.all([store.claimDue(500, AT), store.claimDue(500, AT)]);
  const mine = [...a, ...b].filter(d => d.id === queued.delivery);
  assert.equal(mine.length, 1, "claimed once");
  assert.deepEqual({ ...mine[0], id: "-" }, { id: "-", webhookId: made.id, event: "Test event", body: '{"event":"Test event"}', attempts: 0, endpoint: (await row(made.id)).endpoint, method: "POST", gone: null, claim: mine[0]!.claim });
  assert.equal((await store.claimDue(500, AT)).some(d => d.id === queued.delivery), false, "leased: not due again in this run");
  const again = (await store.claimDue(500, new Date(AT.getTime() + 601_000))).find(d => d.id === queued.delivery);
  assert.ok(again && again.claim !== mine[0]!.claim, "a lapsed lease makes it due again, under a new claim");
  // The first worker, back after its lease lapsed, can no longer record anything.
  await store.finish(queued.delivery, { retry: "http_500", at: AT }, AT, mine[0]!.claim);
  assert.equal((await store.deliveryLog(10)).find(d => d.id === queued.delivery)!.attempts, 0, "a stale claim changes nothing");
  // A failed attempt is retried at the time given; the body stays until it finishes.
  await store.finish(queued.delivery, { retry: "http_503", at: LATER }, AT, again.claim);
  let log = (await store.deliveryLog(10)).filter(d => d.id === queued.delivery);
  assert.deepEqual(log.map(d => [d.status, d.attempts, d.lastResult, d.test, d.lastAttemptAt, d.nextAttemptAt]), [["pending", 1, "http_503", true, "2026-12-04 12:00", "2026-12-04 13:30"]]);
  assert.equal((await store.claimDue(500, AT)).some(d => d.id === queued.delivery), false, "not due before its retry time");
  const last = (await store.claimDue(500, LATER)).find(d => d.id === queued.delivery)!;
  await store.finish(queued.delivery, { delivered: "http_204" }, LATER, last.claim);
  await store.finish(queued.delivery, { dead: "timeout" }, LATER, last.claim); // already finished: ignored
  log = (await store.deliveryLog(10)).filter(d => d.id === queued.delivery);
  assert.deepEqual(log.map(d => [d.status, d.attempts, d.lastResult, d.nextAttemptAt]), [["delivered", 2, "http_204", null]]);
  const raw = (await pool.query("SELECT body, finished_at FROM comms_webhook_deliveries WHERE id = $1", [queued.delivery])).rows[0];
  assert.deepEqual([raw.body, raw.finished_at?.toISOString()], [null, LATER.toISOString()], "the body is gone once it finished");
});

test("COMMS_WEBHOOK_DELIVERY a call to a removed webhook is handed back without an endpoint and given up without an attempt; a removed webhook takes no test call", async () => {
  const made = await store.create({ event: "Ticket Resolved", endpoint: endpoint(), method: "PUT" }, admin, AT);
  assert.ok("id" in made);
  const queued = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, AT);
  assert.ok("delivery" in queued);
  assert.equal(await store.remove(made.id, 1, admin, AT), true);
  assert.deepEqual(await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, AT), { refused: "removed" });
  const due = (await store.claimDue(500, AT)).find(d => d.id === queued.delivery)!;
  assert.deepEqual([due.endpoint, due.method], [null, null]);
  await store.finish(queued.delivery, { dead: "webhook_removed" }, AT, due.claim);
  const log = (await store.deliveryLog(10)).find(d => d.id === queued.delivery)!;
  assert.deepEqual([log.status, log.attempts, log.lastResult, log.lastAttemptAt], ["dead", 0, "webhook_removed", null]);
});

test("COMMS_WEBHOOK_DELIVERY a call queued before its webhook was edited is never sent to the new destination: it is handed back as changed and given up unsent", async () => {
  const made = await store.create({ event: "Ticket Updated", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const queued = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, AT);
  assert.ok("delivery" in queued);
  assert.equal(await store.update(made.id, 1, { event: "Ticket Updated", endpoint: endpoint(), method: "PUT" }, admin, AT), true);
  const due = (await store.claimDue(500, AT)).find(d => d.id === queued.delivery)!;
  assert.deepEqual([due.endpoint, due.method, due.gone], [null, null, "webhook_changed"], "bound to the version it was queued for");
  await store.finish(queued.delivery, { dead: "webhook_changed" }, AT, due.claim);
  const log = (await store.deliveryLog(10)).find(d => d.id === queued.delivery)!;
  assert.deepEqual([log.status, log.attempts, log.lastResult], ["dead", 0, "webhook_changed"]);
  const fresh = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, AT);
  assert.ok("delivery" in fresh);
  const now = (await store.claimDue(500, AT)).find(d => d.id === fresh.delivery)!;
  assert.deepEqual([now.method, now.gone], ["PUT", null], "a call queued after the edit goes to the webhook as it is now");
  await assert.rejects(pool.query("UPDATE comms_webhook_deliveries SET webhook_version = 2 WHERE id = $1", [queued.delivery]), (e: { code?: string }) => e.code === "23514");
});

test("COMMS_WEBHOOK_DELIVERY the table keeps its rules whoever writes: one call per webhook and event key, no delete, a finished call frozen, attempts one at a time", async () => {
  const made = await store.create({ event: "Request added", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const key = `test:${randomUUID()}`;
  const queued = await store.queueTest(made.id, key, "{}", admin, AT);
  assert.ok("delivery" in queued);
  await assert.rejects(store.queueTest(made.id, key, "{}", admin, AT), (e: { code?: string }) => e.code === "23505", "the same event key twice");
  const refused = async (sql: string) => assert.rejects(pool.query(sql, [queued.delivery]), (e: { code?: string }) => e.code === "23514", sql);
  await refused("DELETE FROM comms_webhook_deliveries WHERE id = $1");
  await refused("UPDATE comms_webhook_deliveries SET attempts = attempts + 2 WHERE id = $1");
  await refused("UPDATE comms_webhook_deliveries SET event = 'Request updated' WHERE id = $1");
  await refused("UPDATE comms_webhook_deliveries SET status = 'delivered', body = NULL, next_attempt_at = NULL, finished_at = now(), last_result = 'http_500' WHERE id = $1");
  const claimed = (await store.claimDue(500, AT)).find(d => d.id === queued.delivery)!;
  await store.finish(queued.delivery, { dead: "http_500" }, AT, claimed.claim);
  await refused("UPDATE comms_webhook_deliveries SET last_result = 'http_200' WHERE id = $1");
  // The log shows the latest calls of each webhook, newest first, capped.
  for (let i = 0; i < 3; i++) await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, new Date(AT.getTime() + (i + 1) * 60_000));
  const mine = (await store.deliveryLog(2)).filter(d => d.webhookId === made.id);
  assert.deepEqual(mine.map(d => d.queuedAt), ["2026-12-04 12:03", "2026-12-04 12:02"]);
});

test("COMMS_WEBHOOK_DELIVERY_JOB the worker's email delivery job sends due webhook calls after the email, signed, and only with a signing key", async () => {
  const made = await store.create({ event: "Ticket Added", endpoint: endpoint(), method: "PUT" }, admin, AT);
  assert.ok("id" in made);
  const queued = await store.queueTest(made.id, `test:${randomUUID()}`, '{"event":"Test event"}', admin, AT);
  assert.ok("delivery" in queued);
  const sent: WebhookCall[] = [], master = Buffer.alloc(32, 5), emailStore = new PostgresEmailOutboxStore({ pool });
  const failures: unknown[] = [];
  const run = (key: () => Buffer | undefined, webhookStore: Pick<PostgresWebhooksStore, "claimDue" | "finish"> = store, placementFeed = { dispatch: async () => 0 }) => emailDeliveryWork({ recruitDispatch: new PostgresRecruitDispatchStore({ pool }), placementFeed,
    transferPaidFeed: { dispatch: async () => 0 }, transferInitiatedFeed: { dispatch: async () => 0 }, service: new EmailOutboxService(emailStore, new FakeEmailPort(), false, false),
    summaryStore: new PostgresMorningSummaryStore({ pool }), spikeStore: new PostgresFiringSpikeStore({ pool }), reminders: new PostgresPersonRemindersStore({ pool }), volumeStore: emailStore,
    alert: () => undefined, now: () => LATER, webhooks: { store: webhookStore, transport: { send: async call => { sent.push(call); return { status: 200 }; } }, master: key, failed: error => { failures.push(error); } } });
  await run(() => undefined)();
  assert.equal(sent.some(c => c.headers["x-studenthub-delivery"] === queued.delivery), false, "no signing key: nothing sent");
  assert.equal(typeof await run(() => { throw new Error("WEBHOOK_SIGNING_KEY must be canonical base64 for 32 bytes"); })(), "number", "a malformed key never fails the email job");
  assert.match(String(failures[0]), /canonical base64/, "it is reported as a webhook failure");
  assert.equal(typeof await run(() => master, { claimDue: async () => { throw new Error("store down"); }, finish: async () => undefined })(), "number", "nor does a failing webhook store");
  assert.match(String(failures[1]), /store down/);
  assert.equal(sent.some(c => c.headers["x-studenthub-delivery"] === queued.delivery), false, "and nothing was sent");
  await assert.rejects(run(() => master, store, { dispatch: async () => { throw new Error("feed down"); } })(), /feed down/, "an email-stage failure still fails the job");
  const call = sent.find(c => c.headers["x-studenthub-delivery"] === queued.delivery)!;
  assert.deepEqual([call.method, call.body, call.headers["x-studenthub-event"]], ["PUT", '{"event":"Test event"}', "Test event"]);
  assert.ok(call, "but the due webhook call was still sent in that run");
  assert.equal(call.headers["x-studenthub-signature"], webhookSignature(webhookKey(master, made.id), Number(call.headers["x-studenthub-timestamp"]), call.body));
  assert.equal((await store.deliveryLog(10)).find(d => d.id === queued.delivery)!.status, "delivered");
});

test("COMMS_WEBHOOK_STEP_LIMIT a stuck webhook claim or finish never holds the email job open, and the next tick runs", async () => {
  const made = await store.create({ event: "Ticket Added", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const queued = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, AT);
  assert.ok("delivery" in queued);
  const master = Buffer.alloc(32, 6), emailStore = new PostgresEmailOutboxStore({ pool }), failures: unknown[] = [], sent: WebhookCall[] = [];
  const work = (webhookStore: Pick<PostgresWebhooksStore, "claimDue" | "finish">, limitMs: number) => emailDeliveryWork({ recruitDispatch: new PostgresRecruitDispatchStore({ pool }),
    placementFeed: { dispatch: async () => 0 }, transferPaidFeed: { dispatch: async () => 0 }, transferInitiatedFeed: { dispatch: async () => 0 },
    service: new EmailOutboxService(emailStore, new FakeEmailPort(), false, false), summaryStore: new PostgresMorningSummaryStore({ pool }), spikeStore: new PostgresFiringSpikeStore({ pool }),
    reminders: new PostgresPersonRemindersStore({ pool }), volumeStore: emailStore, alert: () => undefined, now: () => LATER,
    webhooks: { store: webhookStore, transport: { send: async call => { sent.push(call); return { status: 200 }; } }, master: () => master, failed: error => { failures.push(error); }, limitMs } });
  const jobs = new MemoryJobRunsStore();
  const tick = (w: (signal: AbortSignal) => Promise<number>) => runJob({ name: "email_delivery", intervalMs: 60_000, work: w }, jobs, { leaseMs: 5_000 });

  // A claim that never answers: the job stops waiting at its limit, reports it, and returns its email count.
  const started = Date.now();
  assert.equal(typeof await tick(work({ claimDue: () => new Promise(() => undefined), finish: async () => undefined }, 300)), "number");
  assert.ok(Date.now() - started < 3_000, "the email tick closed at the webhook limit");
  assert.match(String(failures.at(-1)), /limit/, "and the stuck step is reported as a webhook failure");
  const stuck = emailDeliveryWork({ recruitDispatch: new PostgresRecruitDispatchStore({ pool }), placementFeed: { dispatch: async () => 0 }, transferPaidFeed: { dispatch: async () => 0 },
    transferInitiatedFeed: { dispatch: async () => 0 }, service: new EmailOutboxService(emailStore, new FakeEmailPort(), false, false), summaryStore: new PostgresMorningSummaryStore({ pool }),
    spikeStore: new PostgresFiringSpikeStore({ pool }), reminders: new PostgresPersonRemindersStore({ pool }), volumeStore: emailStore, alert: () => undefined, now: () => LATER,
    webhooks: { store: { claimDue: () => new Promise(() => undefined), finish: async () => undefined }, transport: { send: async () => ({ status: 200 }) }, master: () => master, failed: () => new Promise<void>(() => undefined), limitMs: 100, settleMs: 200 } });
  const reporting = Date.now();
  await stuck();
  assert.ok(Date.now() - reporting < 2_000, "a failure reporter that never settles does not hold the email tick");
  const waited = Date.now();
  await stuck.settled();
  assert.ok(Date.now() - waited < 2_000, "settling a step that never ends is bounded, so the worker still exits");

  // A finish blocked by a row lock in Postgres: the store's statement timeout cancels it on the server.
  const timed = new PostgresWebhooksStore({ connectionString: URL, statementTimeoutMs: 300 }), locker = await pool.connect();
  try {
    const blocked = { claimDue: async (limit: number, at: Date) => {
      const due = await timed.claimDue(limit, at);
      await locker.query("BEGIN"); await locker.query("SELECT 1 FROM comms_webhook_deliveries WHERE id = $1 FOR UPDATE", [queued.delivery]);
      return due;
    }, finish: timed.finish.bind(timed) };
    assert.equal(typeof await tick(work(blocked, 10_000)), "number", "the job returns with the finish write cancelled");
    assert.match(String(failures.at(-1)), /statement timeout|canceling statement/, "the cancelled write is reported, not waited on");
    assert.ok(sent.some(c => c.headers["x-studenthub-delivery"] === queued.delivery), "the call itself went out");
  } finally { await locker.query("ROLLBACK"); locker.release(); await timed.close(); }

  // Each tick released its lease and recorded success, so the next tick runs.
  assert.deepEqual(jobs.runs.map(r => r.outcome), ["succeeded", "succeeded"]);
  assert.equal(typeof await tick(work(store, 10_000)), "number", "the next email tick runs");
  assert.deepEqual(jobs.runs.map(r => r.outcome), ["succeeded", "succeeded", "succeeded"]);
});

test("COMMS_WEBHOOK_STEP_LIMIT a send still in flight at the limit: the job returns, no new call starts, the sent attempt is recorded, and the next tick runs", async () => {
  const made = await store.create({ event: "Request Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const first = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, new Date(AT.getTime() - 120_000));
  const second = await store.queueTest(made.id, `test:${randomUUID()}`, "{}", admin, new Date(AT.getTime() - 60_000));
  assert.ok("delivery" in first && "delivery" in second);
  const master = Buffer.alloc(32, 7), emailStore = new PostgresEmailOutboxStore({ pool }), failures: unknown[] = [], sent: string[] = [];
  let answer: (() => void) | undefined;
  const inFlight = new Promise<void>(resolve => { answer = resolve; });
  // Only this test's calls go through: anything else due is left alone by a store that claims these two.
  const mine = { claimDue: async (limit: number, at: Date) => (await store.claimDue(limit, at)).filter(d => d.id === first.delivery || d.id === second.delivery),
    finish: store.finish.bind(store) };
  const work = (limitMs: number, send: (id: string) => Promise<void>) => emailDeliveryWork({ recruitDispatch: new PostgresRecruitDispatchStore({ pool }),
    placementFeed: { dispatch: async () => 0 }, transferPaidFeed: { dispatch: async () => 0 }, transferInitiatedFeed: { dispatch: async () => 0 },
    service: new EmailOutboxService(emailStore, new FakeEmailPort(), false, false), summaryStore: new PostgresMorningSummaryStore({ pool }), spikeStore: new PostgresFiringSpikeStore({ pool }),
    reminders: new PostgresPersonRemindersStore({ pool }), volumeStore: emailStore, alert: () => undefined, now: () => LATER,
    webhooks: { store: mine, transport: { send: async call => { const id = call.headers["x-studenthub-delivery"]; sent.push(id); await send(id); return { status: 200 }; } }, master: () => master, failed: error => { failures.push(error); }, limitMs } });
  const jobs = new MemoryJobRunsStore();
  const tick = (w: (signal: AbortSignal) => Promise<number>) => runJob({ name: "email_delivery", intervalMs: 60_000, work: w }, jobs, { leaseMs: 5_000 });

  // The limit covers the claim query too, so it is long enough that the first send is in flight well before it.
  const held = work(1_000, () => inFlight);
  assert.equal(typeof await tick(held), "number", "the email tick returns at the limit while the first call is still being sent");
  assert.match(String(failures.at(-1)), /limit/);
  assert.deepEqual(sent, [first.delivery], "the first call was in flight");
  answer!();
  await held.settled();
  const log = await store.deliveryLog(50);
  assert.equal(log.find(d => d.id === first.delivery)!.status, "delivered", "settled waits for the sent attempt to be recorded, so the store is not closed under it");
  assert.deepEqual(sent, [first.delivery], "no new call started after the cancel");
  assert.equal(log.find(d => d.id === second.delivery)!.status, "pending", "the next call stays queued (leased) for a later run");
  assert.equal(typeof await tick(work(10_000, async () => undefined)), "number", "the next email tick runs");
  assert.deepEqual(jobs.runs.map(r => r.outcome), ["succeeded", "succeeded"]);
});
