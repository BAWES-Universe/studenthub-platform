import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A5 (SHU-151, I2): signing out ends the session everywhere. It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with LOGIN_UPSTREAM_SESSIONS=on, cookie sessions
// in login_sessions) runs over a migrated PostgreSQL fixture. Signing out ends this browser's session, clears the
// cookie, shows "Signed out" and asks the issuer to end its own session; "Sign out everywhere" ends every session of the
// person; a session the issuer can no longer confirm stops working within the fixed bound (2*T). The issuer here is a
// synthetic stand-in: the test answers its discovery document and records each end-session request, and nothing
// leaves the process. Refused requests end nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Nothing outside that database is read or written, and teardown drops only it, after closing every pool.

const URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const ISSUER = "https://identity.test.invalid/";
const END_SESSION = "https://identity.test.invalid/end-session";
const TAG = `a5acc-${randomUUID().slice(0, 8)}`;
const T = 60;

type Persona = "leaver" | "everywhere" | "bystander" | "stale" | "plain" | "keeper";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const now = () => Math.floor(Date.now() / 1000);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}
/** A signed-in browser for `persona`: a session row with the issuer's session reference, just confirmed. */
async function signIn(persona: Persona, reference: string | null = `sid-${randomUUID()}`): Promise<string> {
  const id = token();
  const at = now();
  await logins!.sessions.put({ id, personId: who[persona], ...(reference ? { upstreamReference: reference, lastCheckedAt: at, lastConfirmedAt: at } : {}) });
  return id;
}
const live = async (persona: Persona) => (await pool.query<{ n: number }>(
  "SELECT count(*)::int AS n FROM login_sessions WHERE person_id = $1", [who[persona]])).rows[0]!.n;
/** Row count and an order-independent hash of every session row. */
async function snapshot(): Promise<string> {
  const { rows: [row] } = await pool.query<{ n: number; h: string | null }>("SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM login_sessions t");
  return `${row!.n}:${row!.h ?? "-"}`;
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a5", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM login_sessions")).rowCount, 0, "the suite's own database starts with no session");
  for (const key of ["leaver", "everywhere", "bystander", "stale", "plain", "keeper"] as const) who[key] = await principal(key);
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * The gateway with upstream sessions on (T = 60 seconds). The issuer is answered in-process: its discovery document
 * names an end-session endpoint, and every request to that endpoint is recorded. Any other request to the issuer fails.
 */
async function gateway(t: TestContext) {
  const ends: URLSearchParams[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | globalThis.URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof globalThis.URL ? input.href : input.url;
    if (url === `${ISSUER}.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, end_session_endpoint: END_SESSION });
    if (url === END_SESSION) { ends.push(new URLSearchParams(String(init?.body ?? ""))); return new Response(null, { status: 200 }); }
    if (url.startsWith(ISSUER)) return new Response(null, { status: 500 });
    return real(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, LOGIN_UPSTREAM_SESSIONS: "on", LOGIN_UPSTREAM_CHECK_SECONDS: String(T),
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
  const call = (path: string, session: string | null, body?: Record<string, string>, origin = ORIGIN) => real(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
  return { call, ends };
}
type Call = Awaited<ReturnType<typeof gateway>>["call"];

/** What a request with no session gets on the account page: the unknown-path 404. */
async function signedOut(call: Call): Promise<string> {
  const res = await call("/account", null);
  assert.equal(res.status, 404);
  return res.text();
}
/** The account page as `session` sees it, or the signed-out bytes when the session no longer works. */
async function account(call: Call, session: string): Promise<{ status: number; html: string }> {
  const res = await call("/account", session);
  return { status: res.status, html: await res.text() };
}
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), what);
}

test("A5_ACCEPT_SIGN_OUT signing out ends this browser's session, clears the cookie, shows Signed out and asks the issuer to end its session", async (t) => {
  const { call, ends } = await gateway(t);
  const loggedOut = await signedOut(call);
  const here = await signIn("leaver", "sid-leaver-here");
  const there = await signIn("leaver", "sid-leaver-there");
  const before = await account(call, here);
  assert.equal(before.status, 200, "signed in: the account page opens");
  assert.ok(before.html.includes("You are signed in to StudentHub in this browser and 1 other."), "signed in: two browsers");

  const out = await call("/logout", here, {});
  assert.equal(out.status, 303, "sign-out: status");
  assert.equal(out.headers.get("location"), "/signed-out", "sign-out: to the Signed out page");
  assert.match(out.headers.get("set-cookie") ?? "", /^__Host-studenthub_session=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0/, "sign-out: the cookie is cleared");
  const page = await call("/signed-out", null);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes("You’re signed out."), "the Signed out page");
  assert.equal(await live("leaver"), 1, "sign-out: this browser's session row is gone");
  const after = await account(call, here);
  assert.equal(after.status, 404, "sign-out: the old session no longer works");
  assert.equal(after.html, loggedOut, "sign-out: the same bytes as signed out");
  await until(() => ends.length > 0, "sign-out: the issuer is asked to end its session");
  assert.deepEqual(ends.map((form) => Object.fromEntries(form)), [{ client_id: "synthetic", sid: "sid-leaver-here" }], "sign-out: the issuer ends this browser's session only");
  const other = await account(call, there);
  assert.equal(other.status, 200, "the other browser still works");
  assert.ok(other.html.includes("You are signed in to StudentHub only in this browser."), "the other browser is now the only one");
});

test("A5_ACCEPT_EVERYWHERE sign out everywhere ends every session of the person and nobody else's", async (t) => {
  const { call } = await gateway(t);
  const loggedOut = await signedOut(call);
  const sessions = [await signIn("everywhere"), await signIn("everywhere"), await signIn("everywhere")];
  const bystander = await signIn("bystander");
  const page = await account(call, sessions[0]!);
  assert.ok(page.html.includes("You are signed in to StudentHub in this browser and 2 others."), "three browsers before");
  assert.ok(page.html.includes('<form action="/account/sign-out-everywhere" method="post">'), "the sign-out-everywhere form is offered");
  const out = await call("/account/sign-out-everywhere", sessions[0]!, {});
  assert.equal(out.status, 303, "everywhere: status");
  assert.equal(out.headers.get("location"), "/signed-out", "everywhere: to the Signed out page");
  assert.match(out.headers.get("set-cookie") ?? "", /^__Host-studenthub_session=;.*Max-Age=0/, "everywhere: the cookie is cleared");
  assert.equal(await live("everywhere"), 0, "everywhere: every session row is gone");
  for (const [index, session] of sessions.entries()) {
    const res = await account(call, session);
    assert.equal(res.status, 404, `everywhere: browser ${index + 1} no longer works`);
    assert.equal(res.html, loggedOut, `everywhere: browser ${index + 1} gets the signed-out bytes`);
  }
  assert.equal((await account(call, bystander)).status, 200, "everywhere: another person's session still works");
  assert.equal(await live("bystander"), 1, "everywhere: another person's session row is kept");
});

test("A5_ACCEPT_BOUND a session the issuer can no longer confirm stops working by 2*T; a session without a reference is not affected", async (t) => {
  const { call } = await gateway(t);
  const loggedOut = await signedOut(call);
  const stale = await signIn("stale");
  const plain = await signIn("plain", null);
  // Last confirmed and checked 1.5*T ago: the check runs, the issuer's answer is unknown, the session holds until 2*T.
  await pool.query(`UPDATE login_sessions SET last_confirmed_at = now() - interval '${1.5 * T} seconds', last_checked_at = now() - interval '${1.5 * T} seconds' WHERE person_id = $1`, [who.stale]);
  const { rows: [held] } = await pool.query<{ confirmed: string }>("SELECT last_confirmed_at::text AS confirmed FROM login_sessions WHERE person_id = $1", [who.stale]);
  assert.equal((await account(call, stale)).status, 200, "bound: before 2*T the session still works");
  const { rows: [checked] } = await pool.query<{ confirmed: string; recent: boolean }>(
    "SELECT last_confirmed_at::text AS confirmed, last_checked_at > now() - interval '10 seconds' AS recent FROM login_sessions WHERE person_id = $1", [who.stale]);
  assert.equal(checked?.recent, true, "bound: the issuer was checked on that request");
  assert.equal(checked?.confirmed, held!.confirmed, "bound: an unknown answer does not move the confirmation");
  // Last confirmed just past 2*T ago: the next request is refused and the session ends.
  await pool.query(`UPDATE login_sessions SET last_confirmed_at = now() - interval '${2 * T + 1} seconds', last_checked_at = now() - interval '${T + 1} seconds', last_settled_at = NULL WHERE person_id = $1`, [who.stale]);
  const ended = await account(call, stale);
  assert.equal(ended.status, 404, "bound: past 2*T the session no longer works");
  assert.equal(ended.html, loggedOut, "bound: the same bytes as signed out");
  assert.equal(await live("stale"), 0, "bound: the session row is gone");
  // A session with no issuer reference is checked only by its own expiry.
  assert.equal((await account(call, plain)).status, 200, "bound: a session without a reference still works");
});

test("A5_ACCEPT_DENIED a cross-site sign-out, a cross-site or malformed sign-out-everywhere and an unknown session end nothing", async (t) => {
  const { call, ends } = await gateway(t);
  const loggedOut = await signedOut(call);
  const keep = [await signIn("keeper"), await signIn("keeper")];
  const before = await snapshot();
  const crossOut = await call("/logout", keep[0]!, {}, "https://elsewhere.test.invalid");
  assert.equal(crossOut.status, 403, "cross-site sign-out status");
  assert.equal(crossOut.headers.get("set-cookie"), null, "cross-site sign-out: the cookie is kept");
  const crossAll = await call("/account/sign-out-everywhere", keep[0]!, {}, "https://elsewhere.test.invalid");
  assert.equal(crossAll.status, 403, "cross-site sign-out-everywhere status");
  assert.ok((await crossAll.text()).includes("That request did not come from this page. Nothing changed."));
  const extra = await call("/account/sign-out-everywhere", keep[0]!, { personId: who.bystander });
  assert.equal(extra.status, 400, "sign-out-everywhere with a field status");
  const unknown = await call("/account/sign-out-everywhere", token(), {});
  assert.equal(unknown.status, 404, "unknown session: status");
  assert.equal(await unknown.text(), loggedOut, "unknown session: the same bytes as signed out");
  assert.equal(await snapshot(), before, "refused requests end no session");
  for (const session of keep) assert.equal((await account(call, session)).status, 200, "the person's sessions still work");
  assert.deepEqual(ends, [], "the issuer was not asked to end anything");
});
