import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A6 (SHU-154): staff pause and resume a person's access. It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a migrated PostgreSQL fixture. Staff pause a person who holds a company role and manages a
// store, from the person's Access page with a reason: every role and the store are taken away, every session the person
// had ends on its next request, and a new session is refused while paused. Resume gives back what was taken. Refused and
// denied requests write nothing.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 13).toString("base64");
const TAG = `a6acc-${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["grants", "access_grant_events", "account_pauses", "store_manager_access", "login_sessions"] as const;

type Persona = "admin" | "staff" | "target" | "operator" | "company" | "reader" | "caller" | "victim" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore, company: string, companyName: string, store: string;
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}
async function session(personId: string): Promise<string> {
  const id = token();
  await logins.sessions.put({ id, personId });
  return id;
}

/** Row count and an order-independent hash of every table a pause or resume writes. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (target: string) => (await pool.query<{ org_id: string; role: string; scope: string }>(
  "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [target])).rows;
const storesHeld = async (target: string) => (await pool.query<{ store_id: string }>(
  "SELECT store_id::text FROM store_manager_access WHERE principal_id = $1 AND revoked_at IS NULL", [target])).rows.map((row) => row.store_id);
const liveSessions = async (target: string) => Number((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM login_sessions WHERE person_id = $1", [target])).rows[0]!.n);
const pauses = async (target: string) => (await pool.query<{ paused_by: string; reason: string; resumed_by: string | null; resume_reason: string | null; suspended_grants: unknown; suspended_stores: unknown }>(
  "SELECT paused_by, reason, resumed_by, resume_reason, suspended_grants, suspended_stores FROM account_pauses WHERE principal_id = $1 ORDER BY paused_at", [target])).rows;
const events = async (target: string) => (await pool.query<{ org_id: string; role: string; scope: string; action: string; actor_principal_id: string; reason: string; store_id: string | null }>(
  "SELECT org_id, role, scope, action, actor_principal_id, reason, store_id::text FROM access_grant_events WHERE target_principal_id = $1 ORDER BY occurred_at, role", [target])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  // The journey needs the root admin at "this organization and its sub-companies". A reused database whose root admin
  // holds another scope cannot run it: stop with that reason before the suite writes anything, and leave someone else's
  // grant alone.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A6 acceptance suite on a database whose root admin is at subtree or has none`);
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "target", "operator", "company", "reader", "caller", "victim"] as const) who[key] = await principal(key);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.operator, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  companyName = `Company ${TAG}`;
  company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: companyName, parentOrgId: ROOT }));
  store = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [store, company, "a".repeat(64)]);
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  // The person staff pause: a recruiter at the company who also manages one of its stores.
  await authz.grantMany(who.target, [{ orgId: company, role: "recruiter", scope: "self" }]);
  await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), company, store, who.target, who.admin]);
  await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), who.reader, who.admin]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) sessions[key] = await session(who[key]);
  sessions.unknown = token();
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: KEY,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** `as` is a persona or a raw session id; null is signed out. */
  return (path: string, as: Persona | { session: string } | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(as ? { cookie: `__Host-studenthub_session=${typeof as === "string" ? sessions[as] : as.session}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const person = (id: string) => `/admin/access/people/${encodeURIComponent(id)}`;
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The pause or resume form the person page offers `persona`, as the fields it would post; undefined when none is offered. */
async function offered(call: Call, persona: Persona, target: string): Promise<{ action: string; fields: Record<string, string> } | undefined> {
  const html = await (await call(person(target), persona)).text();
  const form = /<form method="post" action="\/admin\/access\/people\/[^"]+\/(pause|resume)">([\s\S]*?)<\/form>/.exec(html);
  if (!form) return undefined;
  return { action: form[1]!, fields: Object.fromEntries([...form[2]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, decode(m[2]!)])) };
}
/** What a session sees on "Your access": 404 when signed out, else the organization/role rows. */
async function own(call: Call, as: Persona | { session: string }): Promise<number | string[]> {
  const res = await call("/profile/access", as);
  if (res.status !== 200) return res.status;
  return [...(await res.text()).matchAll(/<tr><th scope="row">([^<]*)<\/th><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => `${decode(m[1]!)}/${m[2]}`);
}

test("A6_ACCEPT_PAUSE staff pause a person: every role and store goes, every session ends on its next request, a new session is refused; resume gives them back", async (t) => {
  const call = await gateway(t);
  const target = who.target;
  const second = await session(target);
  assert.deepEqual(await own(call, "target"), [`${companyName}/Recruiter`], "before: the person holds their role");
  assert.deepEqual(await own(call, { session: second }), [`${companyName}/Recruiter`], "before: on their second session too");

  const offer = await offered(call, "staff", target);
  assert.ok(offer, "staff are offered the pause form");
  assert.equal(offer.action, "pause");
  assert.deepEqual(offer.fields, { targetPrincipalId: target, action: "pause" });
  const reason = `Left the company ${TAG}`;
  const paused = await call(`${person(target)}/pause`, "staff", { ...offer.fields, reason });
  assert.equal(paused.status, 303);
  assert.equal(paused.headers.get("location"), `${person(target)}?done=paused`);

  assert.deepEqual(await held(target), [], "every role is taken away");
  assert.deepEqual(await storesHeld(target), [], "the store is taken away");
  assert.equal(await liveSessions(target), 0, "every session is ended");
  const [pause] = await pauses(target);
  assert.deepEqual({ ...pause, suspended_grants: undefined, suspended_stores: undefined }, { paused_by: who.staff, reason, resumed_by: null, resume_reason: null, suspended_grants: undefined, suspended_stores: undefined });
  assert.deepEqual(pause!.suspended_grants, [{ orgId: company, role: "recruiter", scope: "self" }]);
  assert.deepEqual(pause!.suspended_stores, [{ orgId: company, storeId: store }]);
  assert.deepEqual((await events(target)).map((e) => [e.action, e.role, e.scope, e.store_id, e.actor_principal_id, e.reason]), [
    ["revoke", "recruiter", "self", null, who.staff, `Access paused: ${reason}`],
    ["revoke", "store-manager", "store", store, who.staff, `Access paused: ${reason}`],
  ], "one audit row per role and store taken");

  // The person's next request, on each session they already had, and on a new one.
  assert.equal(await own(call, "target"), 404, "the first session is signed out");
  assert.equal(await own(call, { session: second }), 404, "the second session is signed out");
  // Sign-in cannot open a new session while paused: the session store the callback writes refuses it.
  await assert.rejects(session(target), (error: { code?: string; message?: string }) => error.code === "42501" && /paused/.test(error.message ?? ""),
    "a new session is refused while paused");
  assert.equal(await liveSessions(target), 0, "no session was written");

  const page = await (await call(`${person(target)}?done=paused`, "staff")).text();
  assert.match(page, /Access was paused\./);
  assert.ok(page.includes(`<strong>Access paused</strong>`) && page.includes(reason), "the person page shows the pause and its reason");
  assert.match(page, /2 roles will be given back on resume/);

  // Pausing again is refused and writes nothing.
  const before = await snapshot();
  const again = await call(`${person(target)}/pause`, "admin", { targetPrincipalId: target, action: "pause", reason: "Again" });
  assert.equal(again.status, 409, "a second pause is refused");
  assert.match(await again.text(), /already paused/);
  assert.deepEqual(await snapshot(), before, "a second pause writes nothing");

  // Resume.
  const resume = await offered(call, "staff", target);
  assert.ok(resume, "staff are offered the resume form");
  assert.equal(resume.action, "resume");
  const resumeReason = `Rejoined ${TAG}`;
  const resumed = await call(`${person(target)}/resume`, "staff", { ...resume.fields, reason: resumeReason });
  assert.equal(resumed.status, 303);
  assert.equal(resumed.headers.get("location"), `${person(target)}?done=resumed`);
  assert.deepEqual(await held(target), [{ org_id: company, role: "recruiter", scope: "self" }], "the role is given back");
  assert.deepEqual(await storesHeld(target), [store], "the store is given back");
  const [done] = await pauses(target);
  assert.deepEqual([done!.resumed_by, done!.resume_reason], [who.staff, resumeReason]);
  assert.deepEqual((await events(target)).slice(2).map((e) => [e.action, e.role, e.store_id, e.actor_principal_id, e.reason]), [
    ["grant", "recruiter", null, who.staff, `Access resumed: ${resumeReason}`],
    ["grant", "store-manager", store, who.staff, `Access resumed: ${resumeReason}`],
  ]);
  // Ended sessions stay ended; the person signs in again.
  assert.equal(await own(call, "target"), 404, "an ended session stays ended");
  assert.deepEqual(await own(call, { session: await session(target) }), [`${companyName}/Recruiter`], "after resume a new session opens and shows the role");
  const resumeAgain = await call(`${person(target)}/resume`, "staff", { targetPrincipalId: target, action: "resume", reason: "Again" });
  assert.equal(resumeAgain.status, 409, "resuming a person who is not paused is refused");
});

test("A6_ACCEPT_GUARDS staff cannot pause StudentHub staff or themselves; an admin can pause staff; refused pauses write nothing", async (t) => {
  const call = await gateway(t);
  assert.equal(await offered(call, "staff", who.operator), undefined, "staff are not offered a pause of other StudentHub staff");
  assert.equal(await offered(call, "staff", who.staff), undefined, "nobody is offered a pause of themselves");
  const before = await snapshot();
  const refusals: [Persona, string, number][] = [["staff", who.operator, 403], ["staff", who.staff, 403], ["admin", who.admin, 403]];
  for (const [persona, target, status] of refusals) {
    const res = await call(`${person(target)}/pause`, persona, { targetPrincipalId: target, action: "pause", reason: "Not allowed" });
    assert.equal(res.status, status, `${persona} pausing ${target === who.staff || target === who.admin ? "themselves" : "staff"}`);
  }
  assert.deepEqual(await snapshot(), before, "refused pauses write nothing");
  assert.deepEqual(await held(who.operator), [{ org_id: ROOT, role: "staff", scope: "subtree" }]);

  const offer = await offered(call, "admin", who.operator);
  assert.ok(offer, "an admin is offered the pause of StudentHub staff");
  const paused = await call(`${person(who.operator)}/pause`, "admin", { ...offer.fields, reason: `Leave ${TAG}` });
  assert.equal(paused.status, 303);
  assert.deepEqual(await held(who.operator), []);
  assert.equal((await call("/admin/access", "operator")).status, 404, "the paused staff member's session no longer opens Access");
  const resumed = await call(`${person(who.operator)}/resume`, "admin", { targetPrincipalId: who.operator, action: "resume", reason: `Back ${TAG}` });
  assert.equal(resumed.status, 303);
  assert.deepEqual(await held(who.operator), [{ org_id: ROOT, role: "staff", scope: "subtree" }]);
  sessions.operator = await session(who.operator);
  assert.equal((await call("/admin/access", "operator")).status, 200, "after resume a new session opens Access again");
});

test("A6_ACCEPT_DENIED people without an operator grant get the signed-out 404 on pause and resume and write nothing; a cross-site post is refused", async (t) => {
  const call = await gateway(t);
  // The person they try to pause, and a signed-in caller with no grant at all: separate people, neither touched by
  // the earlier cases.
  const victim = who.victim;
  assert.deepEqual(await held(who.caller), [], "the caller starts with no grant");
  assert.deepEqual(await held(victim), [], "the victim starts with no grant");
  assert.deepEqual(await pauses(victim), [], "the victim starts unpaused");
  assert.equal(await liveSessions(who.caller), 1, "the caller is signed in");
  assert.deepEqual(await own(call, "caller"), [], "the caller's session works and holds nothing");
  const before = await snapshot();
  for (const action of ["pause", "resume"] as const) {
    const path = `${person(victim)}/${action}`, body = { targetPrincipalId: victim, action, reason: "Denied" };
    const signedOut = await call(path, null, body);
    assert.equal(signedOut.status, 404, `signed out ${action}`);
    const expected = await signedOut.text();
    for (const persona of ["unknown", "caller", "company", "reader"] as const) {
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `denied: ${persona} ${action} status`);
      assert.equal(res.headers.get("content-type"), signedOut.headers.get("content-type"));
      assert.equal(await res.text(), expected, `${persona} ${action}: the same bytes as signed out`);
    }
    const cross = await call(path, "admin", body, "https://elsewhere.test.invalid");
    assert.equal(cross.status, 403, `cross-site ${action} status`);
  }
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.deepEqual(await pauses(victim), []);
});
