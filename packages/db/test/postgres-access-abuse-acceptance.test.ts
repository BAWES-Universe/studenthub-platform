import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A8 (SHU-155, I6): abuse limits and IP blocks. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture, behind a trusted proxy at 127.0.0.1 (GATEWAY_TRUSTED_PROXIES), so X-Forwarded-For names
// the client. An operator admin blocks a network with a reason: each sampled route refuses it (but /health), and unblocking
// lets it back. Forwarding headers count only from the configured proxy. A person past the write limit gets a 429 page
// with Retry-After on every session, may still read and sign out, and nobody else is limited. Refusals are pages, and
// refused requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Nothing outside that database is read or written, and teardown drops only it, after closing every pool.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a8acc-${randomUUID().slice(0, 8)}`;
const ADMIN_AT = "198.51.100.10";
const BLOCKED_NET = "203.0.113.0/24";
const BLOCKED_AT = "203.0.113.7";
const ELSEWHERE_AT = "192.0.2.44";
const WRITE = { max: 120, windowSeconds: 600 };

type Persona = "admin" | "staff" | "busy" | "calm" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
let busyElsewhere = "";
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}
/** Row count and an order-independent hash of the block list and the request counts. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of ["ip_blocks", "person_request_counts"]) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const blocks = async () => (await pool.query<{ cidr: string; reason: string; created_by: string; removed_by: string | null; remove_reason: string | null }>(
  "SELECT cidr::text AS cidr, reason, created_by, removed_by, remove_reason FROM ip_blocks ORDER BY created_at")).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a8", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["admin", "staff", "busy", "calm", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  busyElsewhere = token();
  await logins.sessions.put({ id: busyElsewhere, personId: who.busy });
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** The gateway behind a trusted proxy at 127.0.0.1 (or, with `trusted` false, with no proxy configured). */
async function gateway(t: TestContext, trusted = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(trusted ? { GATEWAY_TRUSTED_PROXIES: "127.0.0.1,::1" } : {}),
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (path: string, persona: Persona | string | null, from: string, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", "x-forwarded-for": from,
      ...(persona ? { cookie: `__Host-studenthub_session=${persona in sessions ? sessions[persona as Persona] : persona}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const BLOCKED_TEXT = "We can’t accept requests from your network.";
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<string> {
  const res = await call(path, null, ELSEWHERE_AT, body);
  assert.equal(res.status, 404);
  return res.text();
}

test("A8_ACCEPT_BLOCK an admin blocks a network with a reason; the sampled routes refuse it but /health; unblocking lets it back", async (t) => {
  const call = await gateway(t);
  const page = await call("/admin/ip-blocks", "admin", ADMIN_AT);
  assert.equal(page.status, 200, "the admin opens the block list");
  assert.ok((await page.text()).includes("No address is blocked."), "nothing is blocked at first");
  assert.equal((await call("/signed-out", null, BLOCKED_AT)).status, 200, "before: the address is served");

  const reason = "Repeated scripted sign-up attempts";
  const block = await call("/admin/ip-blocks", "admin", ADMIN_AT, { action: "block", cidr: BLOCKED_NET, reason });
  assert.equal(block.status, 303, "block: status");
  assert.equal(block.headers.get("location"), "/admin/ip-blocks?done=blocked");
  assert.deepEqual(await blocks(), [{ cidr: BLOCKED_NET, reason, created_by: who.admin, removed_by: null, remove_reason: null }], "block: one row, by the admin, with the reason");
  const listed = await (await call("/admin/ip-blocks?done=blocked", "admin", ADMIN_AT)).text();
  assert.ok(listed.includes(`<th scope="row">${BLOCKED_NET}</th>`) && listed.includes(reason), "block: the list shows it");

  for (const [path, persona] of [["/signed-out", null], ["/profile/access", "calm"], ["/admin/ip-blocks", "admin"]] as const) {
    const res = await call(path, persona, BLOCKED_AT);
    assert.equal(res.status, 403, `blocked: ${path} status`);
    assert.ok((await res.text()).includes(BLOCKED_TEXT), `blocked: ${path} is a refusal page`);
  }
  const posted = await call("/companies/register", "calm", BLOCKED_AT, { companyName: "Blocked Co" });
  assert.equal(posted.status, 403, "blocked: a post is refused");
  assert.equal((await call("/health", null, BLOCKED_AT)).status, 200, "blocked: /health still answers");
  assert.equal((await call("/signed-out", null, ELSEWHERE_AT)).status, 200, "another network is served");

  const own = await call("/admin/ip-blocks", "admin", ADMIN_AT, { action: "block", cidr: ADMIN_AT, reason });
  assert.equal(own.status, 409, "own address: status");
  assert.ok((await own.text()).includes("This would block your own address."), "own address: text");
  assert.equal((await blocks()).length, 1, "own address: nothing written");

  const unblock = await call("/admin/ip-blocks", "admin", ADMIN_AT, { action: "unblock", cidr: BLOCKED_NET, reason: "Traffic is legitimate again" });
  assert.equal(unblock.status, 303, "unblock: status");
  assert.deepEqual((await blocks()).map((row) => [row.removed_by, row.remove_reason]), [[who.admin, "Traffic is legitimate again"]], "unblock: the row is kept, with who and why");
  assert.equal((await call("/signed-out", null, BLOCKED_AT)).status, 200, "unblock: the address is served again");
});

test("A8_ACCEPT_PROXY forwarding headers count only from the configured proxy", async (t) => {
  const reason = "Proxy trust check for the suite";
  const trusted = await gateway(t);
  assert.equal((await trusted("/admin/ip-blocks", "admin", ADMIN_AT, { action: "block", cidr: BLOCKED_AT, reason })).status, 303, "the admin blocks one address");
  assert.equal((await trusted("/signed-out", null, BLOCKED_AT)).status, 403, "behind the proxy: the forwarded address is blocked");
  // The client's own forged hop before the proxy's is not trusted: the proxy appends the real client last.
  assert.equal((await trusted("/signed-out", null, `${ELSEWHERE_AT}, ${BLOCKED_AT}`)).status, 403, "behind the proxy: the hop the proxy saw decides");
  assert.equal((await trusted("/signed-out", null, `${BLOCKED_AT}, ${ELSEWHERE_AT}`)).status, 200, "behind the proxy: a forged earlier hop is ignored");
  // With no proxy configured, the header is ignored and the peer address decides.
  const direct = await gateway(t, false);
  assert.equal((await direct("/signed-out", null, BLOCKED_AT)).status, 200, "no proxy: a forwarded address is not trusted");
  assert.equal((await trusted("/admin/ip-blocks", "admin", ADMIN_AT, { action: "unblock", cidr: BLOCKED_AT, reason })).status, 303, "the admin unblocks it");
});

test("A8_ACCEPT_LIMIT a person past the write limit is refused on every session with Retry-After, may still read and sign out; others are not limited", async (t) => {
  const call = await gateway(t);
  // The person's write counter is pre-seeded at the allowance in this window and the next (no 120 writes are made; a window edge mid-test is covered).
  const now = Math.floor(Date.now() / 1000);
  const start = now - (now % WRITE.windowSeconds);
  for (const at of [start, start + WRITE.windowSeconds])
    await pool.query("INSERT INTO person_request_counts (principal_id, kind, window_start, count) VALUES ($1, 'write', to_timestamp($2), $3)", [who.busy, at, WRITE.max]);
  const write = { reason: "x" };
  for (const [session, which] of [[sessions.busy, "this browser"], [busyElsewhere, "another browser"]] as const) {
    const res = await call("/account/sign-out-everywhere", session, ELSEWHERE_AT, write);
    assert.equal(res.status, 429, `limited: ${which} status`);
    const retry = Number(res.headers.get("retry-after"));
    assert.ok(retry >= 1 && retry <= WRITE.windowSeconds, `limited: ${which} has Retry-After`);
    assert.ok((await res.text()).includes("Please slow down."), `limited: ${which} gets the refusal page`);
  }
  assert.equal((await call("/account", sessions.busy, ELSEWHERE_AT)).status, 200, "limited: reading still works");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [who.busy])).rowCount, 2, "limited: after the refused post both sessions remain");
  const calm = await call("/account/sign-out-everywhere", sessions.calm, ELSEWHERE_AT, write);
  assert.equal(calm.status, 400, "another person: not limited");
  const out = await call("/logout", sessions.busy, ELSEWHERE_AT, {});
  assert.equal(out.status, 303, "limited: signing out is never limited");
});

test("A8_ACCEPT_DENIED staff, a zero-grant caller and an unknown session get the signed-out 404 on the block list; a cross-site change leaves ip_blocks unchanged", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [who.caller])).rowCount, 0, "starting state: the caller holds no role");
  const before = await snapshot();
  const change = { action: "block", cidr: BLOCKED_NET, reason: "Not allowed to do this" };
  for (const persona of ["staff", "caller", "unknown"] as const) {
    for (const body of [undefined, change]) {
      const expected = await signedOut(call, "/admin/ip-blocks", body);
      const res = await call("/admin/ip-blocks", persona, ELSEWHERE_AT, body);
      assert.equal(res.status, 404, `denied: ${persona} ${body ? "POST" : "GET"} status`);
      assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
    }
  }
  const cross = await call("/admin/ip-blocks", "admin", ADMIN_AT, change, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 400, "cross-site block status");
  const after = await snapshot();
  assert.equal(after.ip_blocks, before.ip_blocks, "denied and cross-site requests block nothing");
  assert.equal((await call("/signed-out", null, BLOCKED_AT)).status, 200, "the network is still served");
});
