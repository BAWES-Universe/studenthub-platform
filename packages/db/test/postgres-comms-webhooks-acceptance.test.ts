import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { WEBHOOK_MAX_ATTEMPTS, webhookKey } from "../../comms/src/webhook-delivery.js";
import { WEBHOOK_EVENTS } from "../../comms/src/webhooks.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-23 (webhooks: /communications/webhooks, legacy staff WebhookController
// "Manage Webhook as Admin"). It is not release verification: the row stays open until the separate release check signs
// it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. The operator admin creates, edits and removes webhooks through the page's own forms and
// queues test calls; the page and its JSON show each webhook, its latest calls and its signing key. Invalid, duplicate,
// stale and removed-webhook forms are refused with the page's message and write nothing; without a signing key no key is
// shown and a test call is refused. Everyone who is not the operator admin gets the same not found for every method, and
// cross-site writes are refused.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven
// new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards. Teardown
// drops only it, after closing every pool. Only one root admin can exist (one_root_admin_grant), so the admin is made
// once in before() and each journey works on webhooks of its own (endpoints carry the journey's tag).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const PATH = "/communications/webhooks";
const ORIGIN = "https://studenthub-webhooks.test.invalid";
const TAG = `a23acc${randomUUID().slice(0, 8)}`;
/** The tables a webhooks request could write; refusals compare exactly these, whole and unfiltered. */
const COMPARED = ["comms_webhooks", "comms_webhook_deliveries", "grants", "login_sessions"] as const;
const MESSAGE = {
  invalid_event: "Choose an event from the list.",
  invalid_endpoint: "The endpoint must be an https:// address of at most 2048 characters, with no user name, password or # part, on a public host (not localhost or a private address).",
  invalid_method: "The method must be POST or PUT.",
  duplicate: "A live webhook already sends that event to that endpoint.",
  unknown: "That webhook no longer exists.",
  removed: "That webhook has been removed and cannot change.",
  stale: "Another admin changed this webhook after you opened the form. Nothing was saved; review it and try again.",
  not_sending: "Calls are not sent from this environment (no signing key is set), so a test call would never go out.",
} as const;
const NOT_SENDING_STATUS = `<p role="status">Calls are not sent from this environment: no signing key is set. They stay queued.</p>`;
/** A canonical base64 signing key of 32 bytes, as WEBHOOK_SIGNING_KEY must be. */
const KEY = Buffer.alloc(32, 7).toString("base64");

interface Persona { readonly id: string; readonly session: string; readonly name: string }
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
let admin: Persona;
const UNKNOWN: Persona = { id: "", session: "", name: "" };
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** A signed-in person with these grants (none by default). */
async function persona(prefix: string, grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = []): Promise<Persona> {
  const id = `${TAG}-${prefix}-${randomUUID()}`, name = `Person ${prefix} ${TAG}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: name, email: `${id}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants as never);
  const session = token();
  await logins!.sessions.put({ id: session, personId: id });
  return { id, session, name };
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  // WEBHOOKS_ACCEPT_RUN names this run's database (the mutation harness gives each child its own), so a harness can find
  // and drop what a killed child left behind.
  db = await isolatedImportDatabase(URL, process.env.WEBHOOKS_ACCEPT_RUN ?? "a23", (drop) => { dropDb = drop; }, "webhooks_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM comms_webhooks")).rowCount, 0, "the suite's own database starts with no webhook");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  admin = await persona("admin", [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** Row count and an order-independent hash of each compared table, whole. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** The stored webhooks sending to this endpoint, as literal rows (timestamps as facts about them). */
async function stored(endpoint: string) {
  return (await pool.query(
    `SELECT id::text, event, endpoint, method, version, legacy_webhook_id, created_by_principal_id, updated_by_principal_id, removed_by_principal_id,
            created_at::text, (updated_at = created_at) AS untouched, (removed_at IS NOT NULL) AS removed, (removed_at = updated_at OR removed_at IS NULL) AS removed_last
       FROM comms_webhooks WHERE endpoint = $1 ORDER BY created_at, id`, [endpoint])).rows;
}
/** The calls queued for this webhook, as literal rows. */
async function calls(webhookId: string) {
  return (await pool.query(
    `SELECT webhook_id::text, webhook_version, event, event_key LIKE 'test:%' AS test_key, body::jsonb - 'occurredAt' AS body, (body::jsonb ->> 'occurredAt') IS NOT NULL AS has_time,
            status, attempts, (next_attempt_at = created_at) AS due_now, claim, last_attempt_at, last_result, queued_by_principal_id, finished_at
       FROM comms_webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at, id`, [webhookId])).rows;
}

async function gateway(t: TestContext, signingKey?: string) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`, ...(signingKey === undefined ? {} : { WEBHOOK_SIGNING_KEY: signingKey }),
  };
  // Each resource's cleanup is registered as soon as it is acquired, so a later setup failure cannot leak it. The steps
  // run in reverse order of acquisition; every step runs, and the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  // A malformed key is reported once as a warning (never the value) and leaves the gateway up without a key.
  const warn = console.warn; const warnings: string[] = [];
  console.warn = (...line: unknown[]) => { warnings.push(line.map(String).join(" ")); };
  let runtime: ReturnType<typeof createRuntimeLoginFromEnv>;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { console.warn = warn; }
  cleanups.push(() => runtime!.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime!.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (who: Persona | null, { method, accept = "text/html", body, headers = {} }: { method?: string; accept?: string; body?: URLSearchParams | string; headers?: Record<string, string> } = {}) => {
    const cookie = who === UNKNOWN ? token() : who?.session;
    const res = await fetch(base + PATH, {
      method: method ?? (body === undefined ? "GET" : "POST"), redirect: "manual",
      headers: { accept, ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}),
        ...(body === undefined ? {} : { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }), ...headers },
      ...(body === undefined ? {} : { body: body.toString() }),
    });
    return { status: res.status, location: res.headers.get("location"), type: res.headers.get("content-type"), text: await res.text() };
  };
  return Object.assign(call, { warnings });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const decode = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** The one outer table row whose endpoint cell is this endpoint (rows nest the call log's table, so rows are matched by depth). */
function rowOf(page: string, endpoint: string): string {
  const found: string[] = [];
  for (const start of [...page.matchAll(/<tr(?: class="removed")?><td>[^<]*<\/td><td><code>/g)].map((m) => m.index!)) {
    let depth = 0, i = start;
    for (const tag of page.slice(start).matchAll(/<tr[ >]|<\/tr>/g)) { depth += tag[0] === "</tr>" ? -1 : 1; if (depth === 0) { i = start + tag.index! + 5; break; } }
    const row = page.slice(start, i);
    if (row.includes(`<td><code>${esc(endpoint)}</code></td>`)) found.push(row);
  }
  assert.equal(found.length, 1, `exactly one row for ${endpoint}`);
  return found[0]!;
}
/** The fields of a form as the page renders them (create: the new-webhook form; update/remove/test: that webhook's row). */
function form(page: string, action: "create" | "update" | "remove" | "test", endpoint?: string): URLSearchParams {
  const scope = endpoint ? rowOf(page, endpoint) : page.slice(page.indexOf("<h2>New webhook</h2>"));
  const markup = [...scope.matchAll(/<form method="post" action="\/communications\/webhooks">([^]*?)<\/form>/g)].map((m) => m[1]!).find((m) => m.includes(`name="action" value="${action}"`));
  assert.ok(markup, `the ${action} form is rendered`);
  const values = new URLSearchParams();
  for (const input of markup.matchAll(/<input ([^>]+)>/g)) {
    const name = /name="([^"]+)"/.exec(input[1]!)?.[1];
    if (name) values.set(name, decode(/value="([^"]*)"/.exec(input[1]!)?.[1] ?? ""));
  }
  for (const select of markup.matchAll(/<select name="([^"]+)"[^>]*>([^]*?)<\/select>/g)) {
    const chosen = /<option( value="([^"]*)")? selected[^>]*>([^<]*)<\/option>/.exec(select[2]!);
    assert.ok(chosen, `the ${action} form's ${select[1]} has a selected option`);
    values.set(select[1]!, decode(chosen[1] ? chosen[2]! : chosen[3]!));
  }
  return values;
}
const fill = (fields: URLSearchParams, values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) fields.set(k, v); return fields; };
async function pageFor(call: Call, who: Persona = admin): Promise<string> {
  const res = await call(who);
  assert.equal(res.status, 200, "fixture: the webhooks page loads");
  return res.text;
}
type Json = { status: string; webhooks: Record<string, unknown>[]; events: string[]; methods: string[]; sending: boolean; maxAttempts: number;
  deliveries: Record<string, Record<string, unknown>[]>; signingKeys: Record<string, string> };
async function jsonFor(call: Call): Promise<Json> {
  const res = await call(admin, { accept: "application/json" });
  assert.equal(res.status, 200, "fixture: the webhooks JSON loads");
  return JSON.parse(res.text) as Json;
}
/** A JSON answer, or its raw text when it is not JSON (a redirect's empty body), so a wrong answer fails as an assertion. */
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
const alert = (page: string) => /<p role="alert">(.*?)<\/p>/.exec(page)?.[1] ?? null;
const endpointFor = (journey: string, rest = "") => `https://hooks.example.com/${TAG}/${journey}-${randomUUID().slice(0, 8)}${rest}`;
async function create(call: Call, values: { event: string; endpoint: string; method: string }) {
  return call(admin, { body: fill(form(await pageFor(call), "create"), values) });
}

test("WEBHOOKS_ACCEPT_CREATE the operator admin creates webhooks through the page's form; the page and its JSON show them; invalid and duplicate forms are refused and write nothing", async (t) => {
  const call = await gateway(t);
  const first = await pageFor(call);
  assert.ok(first.includes("<h1>Webhooks</h1>") && first.includes("<h2>New webhook</h2>"), "page: the title and the new-webhook form");
  assert.ok(first.includes(NOT_SENDING_STATUS), "page: without a signing key it says calls are not sent");
  assert.deepEqual(Object.fromEntries(form(first, "create")), { action: "create", endpoint: "", event: "", method: "POST" }, "page: the empty create form, POST by default");
  // The host is typed in capitals and the path carries a query: the endpoint is stored as the URL parser writes it.
  const path = `${TAG}/create-${randomUUID().slice(0, 8)}?team=a&b=<c>`;
  const typed = `https://HOOKS.Example.COM/${path}`, endpoint = `https://hooks.example.com/${path.replace("<c>", "%3Cc%3E")}`;
  const made = await call(admin, { body: fill(form(first, "create"), { event: "Candidate Invited", endpoint: `  ${typed} `, method: "put" }) });
  assert.deepEqual([made.status, made.location], [303, PATH], "create: back to the page");
  const [row] = await stored(endpoint);
  assert.deepEqual({ ...row, id: "-", created_at: "-" }, { id: "-", event: "Candidate Invited", endpoint, method: "PUT", version: 1, legacy_webhook_id: null,
    created_by_principal_id: admin.id, updated_by_principal_id: admin.id, removed_by_principal_id: null, created_at: "-", untouched: true, removed: false, removed_last: true }, "create: the stored webhook");
  const id = row!.id as string;

  const body = await jsonFor(call);
  const listed = body.webhooks.find((w) => w.id === id);
  assert.ok(listed && typeof listed.createdAt === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(listed.createdAt), "json: the webhook, created at a Kuwait minute");
  assert.deepEqual(listed, { id, event: "Candidate Invited", endpoint, method: "PUT", version: 1, removed: false, createdAt: listed.createdAt, updatedAt: listed.createdAt,
    createdBy: admin.name, updatedBy: admin.name, legacyId: null }, "json: the stored values, who set it up and when");
  assert.deepEqual([body.status, body.sending, body.maxAttempts, body.methods, body.deliveries[id], body.signingKeys], ["ok", false, WEBHOOK_MAX_ATTEMPTS, ["POST", "PUT"], undefined, {}],
    "json: not sending, no calls and no signing key");
  assert.deepEqual(body.events, [...WEBHOOK_EVENTS], "json: legacy's event names");
  assert.equal([.../<select name="event"[^>]*>([^]*?)<\/select>/.exec(first.slice(first.indexOf("<h2>New webhook</h2>")))![1]!.matchAll(/<option>([^<]*)<\/option>/g)].map((m) => decode(m[1]!)).join("|"), WEBHOOK_EVENTS.join("|"), "page: the create form offers each event once");
  const page = await pageFor(call);
  const who = `${listed.createdAt} by ${esc(admin.name)}`;
  assert.ok(rowOf(page, endpoint).startsWith(`<tr><td>Candidate Invited</td><td><code>${esc(endpoint)}</code></td><td>PUT</td><td>${who}</td><td>${who}</td><td><small>No calls yet</small><details><summary>Edit</summary>`),
    "page: the row's event, endpoint (escaped), method, who set it up and changed it, no calls, and an edit form");
  assert.ok(!rowOf(page, endpoint).includes("Signing key") && !rowOf(page, endpoint).includes("Send a test call"), "page: no signing key and no test button without a key");
  assert.deepEqual(Object.fromEntries(form(page, "update", endpoint)), { action: "update", id, version: "1", endpoint, event: "Candidate Invited", method: "PUT" }, "page: the edit form carries the stored values and version");

  // The same endpoint for another event is another webhook.
  const other = await create(call, { event: "Company Profile Created", endpoint, method: "POST" });
  assert.deepEqual([other.status, (await stored(endpoint)).map((r) => [r.event, r.method, r.version])], [303, [["Candidate Invited", "PUT", 1], ["Company Profile Created", "POST", 1]]],
    "create: the same endpoint for another event is a second webhook");

  const before = await snapshot();
  const fresh = endpointFor("refused");
  const cases: [string, Record<string, string>, string][] = [
    ["an event not on the list", { event: "Candidate Deleted", endpoint: fresh, method: "POST" }, MESSAGE.invalid_event],
    ["no event", { event: "", endpoint: fresh, method: "POST" }, MESSAGE.invalid_event],
    ["an http endpoint", { event: "Candidate Invited", endpoint: fresh.replace("https:", "http:"), method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint on localhost", { event: "Candidate Invited", endpoint: "https://localhost/hook", method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint on a private address", { event: "Candidate Invited", endpoint: "https://10.1.2.3/hook", method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint on an internal name", { event: "Candidate Invited", endpoint: "https://hooks.internal/hook", method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint with a user name", { event: "Candidate Invited", endpoint: fresh.replace("https://", "https://user:pw@"), method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint with a # part", { event: "Candidate Invited", endpoint: `${fresh}#frag`, method: "POST" }, MESSAGE.invalid_endpoint],
    ["an endpoint over 2048 characters", { event: "Candidate Invited", endpoint: `${fresh}/${"p".repeat(2048)}`, method: "POST" }, MESSAGE.invalid_endpoint],
    ["the GET method", { event: "Candidate Invited", endpoint: fresh, method: "GET" }, MESSAGE.invalid_method],
    ["a duplicate, typed differently", { event: "Candidate Invited", endpoint: typed, method: "POST" }, MESSAGE.duplicate],
  ];
  for (const [label, values, message] of cases) {
    const res = await call(admin, { body: fill(form(page, "create"), values) });
    assert.deepEqual([res.status, alert(res.text)], [400, esc(message)], `create with ${label}: refused with its message`);
  }
  const asJson = await call(admin, { accept: "application/json", body: fill(form(page, "create"), { event: "Candidate Invited", endpoint, method: "POST" }) });
  assert.deepEqual([asJson.status, parsed(asJson.text)], [400, { status: "invalid", field: "duplicate" }], "a JSON caller gets the refusal's code");
  const malformed: [string, URLSearchParams | string, Record<string, string>?][] = [
    ["an extra field", `${fill(form(page, "create"), { event: "Candidate Invited", endpoint: fresh })}&extra=1`],
    ["a repeated field", `${fill(form(page, "create"), { event: "Candidate Invited", endpoint: fresh })}&endpoint=again`],
    ["an unknown action", fill(form(page, "create"), { event: "Candidate Invited", endpoint: fresh, action: "delete" })],
    ["an edit with no version", new URLSearchParams({ action: "update", id, event: "Candidate Invited", endpoint: fresh, method: "POST" })],
    ["a body over 20 KB", fill(form(page, "create"), { event: "Candidate Invited", endpoint: `${fresh}/${"x".repeat(21000)}` })],
    ["a non-form content type", fill(form(page, "create"), { event: "Candidate Invited", endpoint: fresh }), { "content-type": "text/plain" }],
  ];
  for (const [label, sent, headers] of malformed) {
    const res = await call(admin, { body: sent, headers });
    assert.deepEqual([res.status, parsed(res.text)], [400, { status: "invalid", field: "form" }], `${label}: refused as a bad form`);
  }
  assert.deepEqual(await snapshot(), before, "invalid forms: the compared tables are unchanged");
});

test("WEBHOOKS_ACCEPT_EDIT_REMOVE an edit saves the next version; an old form is a conflict that writes nothing; a removed webhook is listed under Removed and cannot change", async (t) => {
  const call = await gateway(t);
  const endpoint = endpointFor("edit"), moved = endpointFor("moved");
  assert.equal((await create(call, { event: "Fulltimer Created", endpoint, method: "POST" })).status, 303, "fixture: the webhook to edit");
  const [original] = await stored(endpoint);
  const oldEdit = form(await pageFor(call), "update", endpoint), oldRemove = form(await pageFor(call), "remove", endpoint);
  assert.deepEqual(Object.fromEntries(oldRemove), { action: "remove", id: original!.id, version: "1" }, "page: the remove form carries the id and version");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const edited = await call(admin, { body: fill(new URLSearchParams(oldEdit), { event: "Fulltimer Updated", endpoint: moved, method: "PUT" }) });
  assert.deepEqual([edited.status, edited.location], [303, PATH], "edit: back to the page");
  assert.deepEqual(await stored(endpoint), [], "edit: nothing sends to the old endpoint");
  const editedRow = { ...original, event: "Fulltimer Updated", endpoint: moved, method: "PUT", version: 2, untouched: false };
  assert.deepEqual(await stored(moved), [editedRow], "edit: the same webhook (id, creator, creation time) at version 2 with the new values and a later update time");
  assert.equal(Object.fromEntries(form(await pageFor(call), "update", moved)).version, "2", "page: the edit form now carries version 2");

  let before = await snapshot();
  const stale = await call(admin, { body: fill(new URLSearchParams(oldEdit), { event: "Fulltimer Created", endpoint, method: "POST" }) });
  assert.deepEqual([stale.status, alert(stale.text)], [409, esc(MESSAGE.stale)], "old edit form: a conflict with the stale message");
  assert.ok(rowOf(stale.text, moved).startsWith("<tr><td>Fulltimer Updated</td>"), "old edit form: the page shows the webhook as it is now");
  const staleJson = await call(admin, { accept: "application/json", body: new URLSearchParams(oldRemove) });
  assert.deepEqual([staleJson.status, parsed(staleJson.text)], [409, { status: "conflict", field: "stale" }], "old remove form, JSON: a conflict");
  const staleRemove = await call(admin, { body: new URLSearchParams(oldRemove) });
  assert.deepEqual([staleRemove.status, alert(staleRemove.text)], [409, esc(MESSAGE.stale)], "old remove form: a conflict");
  assert.deepEqual(await snapshot(), before, "stale forms: the compared tables are unchanged");

  // A duplicate edit: another live webhook already sends this event to the endpoint.
  const neighbour = endpointFor("neighbour");
  assert.equal((await create(call, { event: "Fulltimer Updated", endpoint: neighbour, method: "POST" })).status, 303, "fixture: a neighbouring webhook");
  before = await snapshot();
  const clash = await call(admin, { body: fill(form(await pageFor(call), "update", moved), { endpoint: neighbour }) });
  assert.deepEqual([clash.status, alert(clash.text)], [400, esc(MESSAGE.duplicate)], "edit onto a live webhook's event and endpoint: refused as a duplicate");
  assert.deepEqual(await snapshot(), before, "duplicate edit: the compared tables are unchanged");

  const currentRemove = form(await pageFor(call), "remove", moved), currentEdit = form(await pageFor(call), "update", moved);
  const removed = await call(admin, { body: currentRemove });
  assert.deepEqual([removed.status, removed.location], [303, PATH], "remove: back to the page");
  assert.deepEqual(await stored(moved), [{ ...editedRow, version: 3, removed_by_principal_id: admin.id, removed: true, removed_last: true }],
    "remove: kept, never deleted, at version 3, removed by the admin at its last update");
  const page = await pageFor(call);
  const json = (await jsonFor(call)).webhooks.find((w) => w.id === original!.id)!;
  assert.deepEqual([json.removed, json.version], [true, 3], "json: removed, version 3");
  const removedRow = rowOf(page, moved);
  assert.equal(removedRow, `<tr class="removed"><td>Fulltimer Updated</td><td><code>${esc(moved)}</code></td><td>PUT</td><td>${json.createdAt} by ${esc(admin.name)}</td>`
    + `<td>${json.updatedAt} by ${esc(admin.name)}</td><td><small>Removed</small> <small>No calls yet</small></td></tr>`, "page: the removed row, with no edit, remove or test form");
  assert.ok(page.indexOf("<h2>Removed</h2>") < page.indexOf(removedRow) && page.indexOf(rowOf(page, neighbour)) < page.indexOf("<h2>Removed</h2>"), "page: removed webhooks are listed under Removed, after the live ones");

  before = await snapshot();
  const refusals: [string, URLSearchParams, number, string][] = [
    ["edit of a removed webhook", fill(new URLSearchParams(currentEdit), { version: "3" }), 400, MESSAGE.removed],
    ["remove again", fill(new URLSearchParams(currentRemove), { version: "3" }), 400, MESSAGE.removed],
    ["edit of an unknown webhook", fill(new URLSearchParams(currentEdit), { id: randomUUID() }), 400, MESSAGE.unknown],
    ["edit of a malformed id", fill(new URLSearchParams(currentEdit), { id: "not-a-uuid" }), 400, MESSAGE.unknown],
    ["remove of an unknown webhook", fill(new URLSearchParams(currentRemove), { id: randomUUID() }), 400, MESSAGE.unknown],
  ];
  for (const [label, sent, status, message] of refusals) {
    const res = await call(admin, { body: sent });
    assert.deepEqual([res.status, alert(res.text)], [status, esc(message)], `${label}: refused with its message`);
  }
  assert.deepEqual(await snapshot(), before, "changes to removed or unknown webhooks: the compared tables are unchanged");
  // Removal frees the event and endpoint for a new webhook; the removed one stays on record.
  assert.equal((await create(call, { event: "Fulltimer Updated", endpoint: moved, method: "POST" })).status, 303, "create: a removed webhook's event and endpoint can be used again");
  assert.deepEqual((await stored(moved)).map((r) => [r.id === original!.id, r.removed, r.version]), [[true, true, 3], [false, false, 1]], "the removed webhook stays, a new one is live");
});

test("WEBHOOKS_ACCEPT_TEST_CALL with a signing key the page shows each webhook's key and queues a test call; without one (or with a malformed one) no key is shown and a test is refused", async (t) => {
  const call = await gateway(t, KEY);
  assert.deepEqual(call.warnings, [], "a valid key: no warning");
  const endpoint = endpointFor("test");
  assert.equal((await create(call, { event: "Expense Added", endpoint, method: "POST" })).status, 303, "fixture: the webhook to test");
  const [hook] = await stored(endpoint);
  const id = hook!.id as string, key = webhookKey(Buffer.from(KEY, "base64"), id).toString("base64url");
  const page = await pageFor(call);
  assert.ok(!page.includes(NOT_SENDING_STATUS), "page: no not-sending notice with a key");
  assert.ok(rowOf(page, endpoint).includes(`<details><summary>Signing key</summary>`) && rowOf(page, endpoint).includes(`under this key (base64url): <code>${key}</code></p></details>`), "page: the webhook's derived signing key");
  const body = await jsonFor(call);
  assert.deepEqual([body.sending, body.signingKeys[id]], [true, key], "json: sending, and the same key");

  const queued = await call(admin, { body: form(page, "test", endpoint) });
  assert.deepEqual([queued.status, queued.location], [303, PATH], "test from the page: back to the page");
  const viaJson = await call(admin, { accept: "application/json", body: new URLSearchParams({ action: "test", id }) });
  const answer = parsed(viaJson.text) as { status: string; delivery: string };
  assert.deepEqual([viaJson.status, answer.status, /^[0-9a-f-]{36}$/.test(answer.delivery)], [201, "ok", true], "test as JSON: created, with the call's id");
  const pending = { webhook_id: id, webhook_version: 1, event: "Test event", test_key: true, body: { event: "Test event", data: { test: true } }, has_time: true, status: "pending", attempts: 0,
    due_now: true, claim: null, last_attempt_at: null, last_result: null, queued_by_principal_id: admin.id, finished_at: null };
  assert.deepEqual(await calls(id), [pending, pending], "two test calls are queued, due at once, bound to version 1");
  const log = (await jsonFor(call)).deliveries[id]!;
  assert.deepEqual(log.map((d) => [d.event, d.status, d.attempts, d.lastResult, d.test, d.webhookId]), [["Test event", "pending", 0, null, true, id], ["Test event", "pending", 0, null, true, id]], "json: both calls in the log");
  assert.equal(log[0]!.id, answer.delivery, "json: the newest call first");
  const shown = rowOf(await pageFor(call), endpoint);
  assert.ok(shown.includes("<summary>Latest calls (2)</summary>"), "page: the latest calls");
  assert.equal([...shown.matchAll(new RegExp(`<td>Test event <small>\\(test\\)</small></td><td>Queued</td><td>0 of ${WEBHOOK_MAX_ATTEMPTS}</td><td>Not tried yet</td>`, "g"))].length, 2, "page: each call as a queued test, not tried yet");

  // A removed webhook and an unknown id cannot be tested; nothing is queued.
  assert.equal((await call(admin, { body: form(await pageFor(call), "remove", endpoint) })).status, 303, "fixture: the webhook is removed");
  let before = await snapshot();
  for (const [label, target, message] of [["a removed webhook", id, MESSAGE.removed], ["an unknown webhook", randomUUID(), MESSAGE.unknown], ["a malformed id", "nope", MESSAGE.unknown]] as const) {
    const res = await call(admin, { body: new URLSearchParams({ action: "test", id: target }) });
    assert.deepEqual([res.status, alert(res.text)], [400, esc(message)], `test of ${label}: refused with its message`);
  }
  assert.deepEqual(await snapshot(), before, "refused tests: the compared tables are unchanged");
  assert.ok(!rowOf(await pageFor(call), endpoint).includes("Signing key"), "page: a removed webhook shows no signing key");
  assert.equal((await jsonFor(call)).signingKeys[id], undefined, "json: a removed webhook has no signing key");

  // The same database through gateways with no key and with a malformed key.
  const live = endpointFor("unsent");
  assert.equal((await create(call, { event: "Expense Added", endpoint: live, method: "POST" })).status, 303, "fixture: a live webhook");
  const liveId = (await stored(live))[0]!.id as string;
  for (const [label, signingKey] of [["no key", undefined], ["a malformed key", "not-a-key"], ["a 16-byte key", Buffer.alloc(16, 1).toString("base64")]] as const) {
    const unsent = await gateway(t, signingKey);
    assert.deepEqual(unsent.warnings.map((w) => JSON.parse(w).event), signingKey === undefined ? [] : ["webhook_signing_key_invalid"], `${label}: warned only for a malformed key`);
    assert.ok(unsent.warnings.every((w) => !w.includes(signingKey ?? "-")), `${label}: the key is never logged`);
    const unsentPage = await pageFor(unsent);
    assert.ok(unsentPage.includes(NOT_SENDING_STATUS), `${label}: the page says calls are not sent`);
    assert.ok(!rowOf(unsentPage, live).includes("Signing key") && !rowOf(unsentPage, live).includes("Send a test call"), `${label}: no signing key and no test button`);
    const unsentJson = await jsonFor(unsent);
    assert.deepEqual([unsentJson.sending, unsentJson.signingKeys], [false, {}], `${label}: json not sending, no keys`);
    before = await snapshot();
    const refused = await unsent(admin, { body: new URLSearchParams({ action: "test", id: liveId }) });
    assert.deepEqual([refused.status, alert(refused.text)], [400, esc(MESSAGE.not_sending)], `${label}: a test call is refused`);
    const refusedJson = await unsent(admin, { accept: "application/json", body: new URLSearchParams({ action: "test", id: liveId }) });
    assert.deepEqual([refusedJson.status, parsed(refusedJson.text)], [400, { status: "invalid", field: "not_sending" }], `${label}: JSON gets the refusal's code`);
    assert.deepEqual(await snapshot(), before, `${label}: nothing is queued`);
  }
  assert.deepEqual(await calls(liveId), [], "no call was ever queued for the untested webhook");
});

test("WEBHOOKS_ACCEPT_DENIED everyone but the operator admin gets the same not found for every method; the admin's cross-site writes are refused; nothing changes", async (t) => {
  const call = await gateway(t, KEY);
  const endpoint = endpointFor("denied");
  assert.equal((await create(call, { event: "Payable Candidates", endpoint, method: "POST" })).status, 303, "fixture: a webhook to target");
  const page = await pageFor(call);
  const createBody = fill(form(page, "create"), { event: "Payable Candidates", endpoint: endpointFor("attempt") });
  const editBody = fill(form(page, "update", endpoint), { method: "PUT" }), removeBody = form(page, "remove", endpoint), testBody = form(page, "test", endpoint);
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentOrgId: ROOT }));
  const callers: [string, Persona | null][] = [
    ["signed out", null], ["an unknown session", UNKNOWN], ["a person with no grant", await persona("zero")],
    ["a candidate", await persona("candidate", [{ orgId: ROOT, role: "candidate", scope: "self" }])],
    ["operator staff", await persona("staff", [{ orgId: ROOT, role: "staff", scope: "subtree" }])],
    ["a recruiter over the operator's subtree", await persona("recruiter", [{ orgId: ROOT, role: "recruiter", scope: "subtree" }])],
    ["a company's admin", await persona("company-admin", [{ orgId: company, role: "admin", scope: "subtree" }])],
    ["an admin without the subtree", await persona("self-admin", [{ orgId: company, role: "admin", scope: "self" }, { orgId: ROOT, role: "staff", scope: "self" }])],
  ];
  const before = await snapshot();
  const expected = await call(null);
  assert.equal(expected.status, 404, "signed out: not found");
  assert.ok(expected.text.includes("<h1>Not found</h1>") && !expected.text.includes(TAG), "signed out: the not-found page, no webhook");
  for (const [label, who] of callers) {
    for (const [what, request] of [["read", {}], ["create", { body: new URLSearchParams(createBody) }], ["edit", { body: new URLSearchParams(editBody) }],
      ["remove", { body: new URLSearchParams(removeBody) }], ["test", { body: new URLSearchParams(testBody) }],
      ["create from another site", { body: new URLSearchParams(createBody), headers: { origin: "https://elsewhere.test.invalid" } }], ["delete", { method: "DELETE" }]] as const) {
      const res = await call(who, request);
      assert.deepEqual([res.status, res.text], [404, expected.text], `${label} ${what}: the same not found`);
    }
    const json = await call(who, { accept: "application/json" });
    assert.deepEqual([json.status, parsed(json.text)], [404, { status: "not_found" }], `${label} JSON: not found`);
  }
  for (const [label, headers] of [["another origin", { origin: "https://elsewhere.test.invalid" }], ["a cross-site fetch", { "sec-fetch-site": "cross-site" }], ["no origin", { origin: "" }]] as const) {
    for (const [what, sent] of [["create", createBody], ["edit", editBody], ["remove", removeBody], ["test", testBody]] as const) {
      const res = await call(admin, { body: new URLSearchParams(sent), headers: { ...headers } });
      assert.deepEqual([res.status, parsed(res.text)], [403, { status: "forbidden" }], `admin, ${label}, ${what}: forbidden`);
    }
  }
  assert.deepEqual(await snapshot(), before, "denied and cross-site: the compared tables are unchanged");
  assert.equal((await call(admin, { method: "DELETE" })).status, 405, "admin: another method is not allowed");
  assert.equal((await call(admin, { body: new URLSearchParams(removeBody) })).status, 303, "the same remove from the page's own origin is taken");
  assert.deepEqual((await stored(endpoint)).map((r) => r.removed), [true], "and the webhook is removed");
});
