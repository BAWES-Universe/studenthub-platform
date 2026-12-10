import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A4 (SHU-153): a store manager sees only their store. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A company owner invites a person as the manager of one store from the company's Team page;
// the person accepts the link and sees that store, and never a sibling store, a sub-company's store, another company's
// store or the company itself. Removing the access, removing the store or deleting the company ends it on the next
// request without deleting the grant row. Refused and denied requests write nothing.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a4acc-${randomUUID().slice(0, 8)}`;
const REF = "a".repeat(64);
const WRITE_TABLES = ["store_manager_access", "company_invitations", "access_grant_events", "grants"] as const;
const NO_STORE = "You don’t manage a store. A company owner can invite you as a store manager.";

type Persona = "admin" | "staff" | "owner" | "recruiter" | "betaOwner" | "manager" | "manager2" | "manager3" | "manager4" | "caller" | "victim" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const org = {} as Record<"acme" | "kids" | "beta", string>;
const shop = {} as Record<"salmiya" | "avenues" | "marina" | "souq" | "kids" | "beta", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const emailOf = (id: string) => `${id}@example.invalid`;
const storeName = (key: keyof typeof shop) => `${key[0]!.toUpperCase()}${key.slice(1)} ${TAG}`;

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: emailOf(id) }));
  return id;
}
async function company(name: string, parentOrgId: string): Promise<string> {
  const id = `${TAG}-${name.toLowerCase()}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `${name} ${TAG}`, parentOrgId }));
  return id;
}
async function store(orgId: string, key: keyof typeof shop): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, 'Hall 2', $4, $4)", [id, orgId, storeName(key), REF]);
  return id;
}

/** Row count and an order-independent hash of every table a store invitation, acceptance or removal could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const accessRows = async (principalId: string) => (await pool.query<{ store_id: string; org_id: string; granted_by: string; revoked_by: string | null }>(
  "SELECT store_id, org_id, granted_by, revoked_by FROM store_manager_access WHERE principal_id = $1 ORDER BY created_at", [principalId])).rows;
const storeEvents = async (principalId: string) => (await pool.query<{ action: string; store_id: string; actor_principal_id: string }>(
  "SELECT action, store_id, actor_principal_id FROM access_grant_events WHERE target_principal_id = $1 ORDER BY occurred_at, action", [principalId])).rows;
const held = async (principalId: string) => (await pool.query<{ role: string }>("SELECT role FROM grants WHERE principal_id = $1", [principalId])).rows;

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
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A4 acceptance suite on a database whose root admin is at subtree or has none`);
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "owner", "recruiter", "betaOwner", "manager", "manager2", "manager3", "manager4", "caller", "victim"] as const) who[key] = await principal(key);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  org.acme = await company("Acme", ROOT);
  org.kids = await company("Kids", org.acme);
  org.beta = await company("Beta", ROOT);
  for (const key of ["salmiya", "avenues", "marina", "souq"] as const) shop[key] = await store(org.acme, key);
  shop.kids = await store(org.kids, "kids");
  shop.beta = await store(org.beta, "beta");
  await authz.grantMany(who.owner, [{ orgId: org.acme, role: "org-owner", scope: "subtree" }]);
  await authz.grantMany(who.recruiter, [{ orgId: org.acme, role: "recruiter", scope: "subtree" }]);
  await authz.grantMany(who.betaOwner, [{ orgId: org.beta, role: "org-owner", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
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
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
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
  return (path: string, persona: Persona | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const team = (orgId: string, rest = "") => `/workspace/companies/${encodeURIComponent(orgId)}/team${rest}`;
const storePage = (storeId: string) => `/workspace/stores/${storeId}`;
const removePath = (orgId: string, storeId: string, principalId: string) => team(orgId, `/stores/${storeId}/managers/${encodeURIComponent(principalId)}/remove`);
const inviteForm = (principalId: string, storeId: string) => ({ email: emailOf(principalId), role: "store-manager", scope: "self", storeId });
/** The store ids the person's My stores page links to. */
async function myStores(call: Call, persona: Persona): Promise<string[]> {
  const res = await call("/workspace/my-stores", persona);
  assert.equal(res.status, 200, `${persona} opens My stores`);
  const html = await res.text();
  const ids = [...html.matchAll(/<a class="context-option" href="\/workspace\/stores\/([0-9a-f-]{36})">/g)].map((m) => m[1]!);
  if (ids.length === 0) assert.ok(html.includes(NO_STORE), `${persona}: an empty My stores says so`);
  return ids;
}
/** The invitation path from the Team page's "Invitation created" answer. */
async function invite(call: Call, persona: Persona, orgId: string, form: Record<string, string>): Promise<string> {
  const res = await call(team(orgId, "/invite"), persona, form);
  assert.equal(res.status, 201, `${persona} invites a store manager`);
  const link = /Invitation link \(shown only now\)<input type="text" readonly value="([^"]+)">/.exec(await res.text());
  assert.ok(link, "the invitation link is shown once");
  assert.ok(link[1]!.startsWith(`${ORIGIN}/invitations/`), "the link is on the app's own origin");
  return new globalThis.URL(link[1]!).pathname;
}
/** Invite `persona` to manage one store and accept it as them; returns the accept response's location. */
async function inviteAndAccept(call: Call, inviter: Persona, orgId: string, storeId: string, persona: Exclude<Persona, "unknown">): Promise<void> {
  const path = await invite(call, inviter, orgId, inviteForm(who[persona], storeId));
  const accepted = await call(`${path}/accept`, persona, {});
  assert.equal(accepted.status, 303, `${persona} accepts`);
  assert.equal(accepted.headers.get("location"), "/workspace/my-stores", "a store invitation lands on My stores");
}
/** The signed-out answer for a path: the shared unknown-path 404. */
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<string> {
  const res = await call(path, null, body);
  assert.equal(res.status, 404);
  return res.text();
}

test("A4_ACCEPT_INVITE an owner invites a store manager from the Team page; the person accepts and sees that store, with a store grant row and no role", async (t) => {
  const call = await gateway(t);
  const manager = who.manager;
  assert.deepEqual(await myStores(call, "manager"), [], "before: no store");
  assert.deepEqual(await accessRows(manager), []);

  const page = await call(team(org.acme), "owner");
  assert.equal(page.status, 200, "the owner opens the Team page");
  const html = await page.text();
  assert.match(html, /<button class="sign-out" type="submit">Invite a store manager<\/button>/, "the owner is offered a store manager invitation");
  for (const key of ["salmiya", "avenues"] as const) assert.ok(html.includes(`<option value="${shop[key]}">${storeName(key)}</option>`), `the store list offers ${key}`);
  assert.ok(!html.includes(shop.kids) && !html.includes(shop.beta), "the store list offers only this company's own stores");

  const path = await invite(call, "owner", org.acme, inviteForm(manager, shop.salmiya));
  const shown = await call(path, "manager");
  assert.equal(shown.status, 200, "the person opens the invitation");
  assert.match(await shown.text(), new RegExp(`You were invited to Acme ${TAG} as the store manager of ${storeName("salmiya")}, a store of Acme ${TAG}\\.`));
  const accepted = await call(`${path}/accept`, "manager", {});
  assert.equal(accepted.status, 303, "accepting redirects");
  assert.equal(accepted.headers.get("location"), "/workspace/my-stores");

  assert.deepEqual(await myStores(call, "manager"), [shop.salmiya], "after: My stores lists that one store");
  const opened = await call(storePage(shop.salmiya), "manager");
  assert.equal(opened.status, 200, "the manager opens their store");
  assert.equal(opened.headers.get("cache-control"), "no-store");
  const storeHtml = await opened.text();
  assert.match(storeHtml, new RegExp(`<h1>${storeName("salmiya")}<span class="accent">\\.</span></h1>`));
  assert.match(storeHtml, new RegExp(`<dt>Company</dt><dd>Acme ${TAG}</dd>`));

  assert.deepEqual(await accessRows(manager), [{ store_id: shop.salmiya, org_id: org.acme, granted_by: who.owner, revoked_by: null }], "one store grant row, granted by the owner");
  assert.deepEqual(await storeEvents(manager), [{ action: "grant", store_id: shop.salmiya, actor_principal_id: who.owner }], "one store grant event");
  assert.deepEqual(await held(manager), [], "a store manager holds no role");
  const after = await call(team(org.acme), "owner");
  assert.match(await after.text(), new RegExp(`<tr><th scope="row">Person manager ${TAG}</th><td>${storeName("salmiya")}</td>`), "the Team page lists the store manager");
});

test("A4_ACCEPT_NO_LEAK the manager never sees a sibling store, a sub-company's store, another company's store or the company", async (t) => {
  const call = await gateway(t);
  assert.deepEqual(await myStores(call, "manager"), [shop.salmiya], "starting state: the manager manages Salmiya");
  for (const [label, key] of [["sibling store", "avenues"], ["sub-company store", "kids"], ["other company store", "beta"]] as const) {
    const expected = await signedOut(call, storePage(shop[key]));
    const res = await call(storePage(shop[key]), "manager");
    assert.equal(res.status, 404, `${label}: manager GET status`);
    assert.equal(await res.text(), expected, `${label}: the same bytes as signed out`);
  }
  for (const path of [team(org.acme), team(org.acme, "/invite"), "/admin/access"]) {
    const expected = await signedOut(call, path);
    const res = await call(path, "manager");
    assert.equal(res.status, 404, `company pages: manager GET ${path} status`);
    assert.equal(await res.text(), expected, `company pages: ${path} answers as signed out`);
  }
  const own = await call("/profile/access", "manager");
  assert.equal(own.status, 200);
  assert.doesNotMatch(await own.text(), /<tr><th scope="row">/, "the manager's own access lists no role");
  assert.deepEqual(await held(who.manager), [], "still no role");
});

test("A4_ACCEPT_ENDS removal, a removed store and a deleted company each end store access on the next request; the grant rows stay", async (t) => {
  const call = await gateway(t);
  // Removal by the owner, from the Team page's confirm step.
  await inviteAndAccept(call, "owner", org.acme, shop.marina, "manager2");
  assert.equal((await call(storePage(shop.marina), "manager2")).status, 200, "before removal: the store opens");
  const confirm = await call(removePath(org.acme, shop.marina, who.manager2), "owner");
  assert.equal(confirm.status, 200);
  assert.match(await confirm.text(), new RegExp(`Remove Person manager2 ${TAG}’s access to ${storeName("marina")}\\?`), "the confirm step names the person and the store");
  const removed = await call(removePath(org.acme, shop.marina, who.manager2), "owner", {});
  assert.equal(removed.status, 303);
  assert.equal(removed.headers.get("location"), team(org.acme));
  assert.equal((await call(storePage(shop.marina), "manager2")).status, 404, "after removal: store page status");
  assert.deepEqual(await myStores(call, "manager2"), [], "after removal: My stores is empty");
  assert.deepEqual(await accessRows(who.manager2), [{ store_id: shop.marina, org_id: org.acme, granted_by: who.owner, revoked_by: who.owner }], "the row is revoked, not deleted");
  assert.deepEqual((await storeEvents(who.manager2)).map((row) => row.action), ["grant", "revoke"], "one grant and one revoke event");

  // StudentHub staff may offer store access too; the store is then removed.
  await inviteAndAccept(call, "staff", org.acme, shop.souq, "manager3");
  assert.equal((await call(storePage(shop.souq), "manager3")).status, 200, "before the store is removed: the store opens");
  await pool.query("UPDATE organization_stores SET status = 'deleted', deleted_at = clock_timestamp() WHERE id = $1", [shop.souq]);
  assert.equal((await call(storePage(shop.souq), "manager3")).status, 404, "after the store is removed: store page status");
  assert.deepEqual(await myStores(call, "manager3"), [], "after the store is removed: My stores is empty");
  assert.equal((await accessRows(who.manager3)).length, 1, "the row stays");
  assert.equal((await accessRows(who.manager3))[0]!.revoked_by, null, "the row is not revoked: the store's state ends it");

  // Another company's owner; the company is then deleted.
  await inviteAndAccept(call, "betaOwner", org.beta, shop.beta, "manager4");
  assert.equal((await call(storePage(shop.beta), "manager4")).status, 200, "before the company is deleted: the store opens");
  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [org.beta, randomUUID().replaceAll("-", "").padEnd(64, "0")]);
  assert.equal((await call(storePage(shop.beta), "manager4")).status, 404, "after the company is deleted: store page status");
  assert.deepEqual(await myStores(call, "manager4"), [], "after the company is deleted: My stores is empty");
  assert.equal((await accessRows(who.manager4)).length, 1, "the row stays");
});

test("A4_ACCEPT_DENIED invitations and removals from a recruiter, the manager, a zero-grant caller or an unknown session, a wrong address and a cross-site post write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant and no store, separate from every target.
  assert.deepEqual(await held(who.caller), [], "starting state: the caller holds no role");
  assert.deepEqual(await accessRows(who.caller), [], "starting state: the caller manages no store");
  assert.deepEqual(await myStores(call, "caller"), [], "starting state: the caller's My stores is empty");
  // An invitation for the victim, made before the snapshot, that others then try to use.
  const victimInvite = await invite(call, "owner", org.acme, inviteForm(who.victim, shop.avenues));
  const before = await snapshot();

  const offer = inviteForm(who.victim, shop.avenues);
  const remove = removePath(org.acme, shop.salmiya, who.manager);
  for (const persona of ["recruiter", "manager", "caller", "unknown"] as const) {
    for (const [path, body] of [[team(org.acme), undefined], [team(org.acme, "/invite"), offer], [remove, undefined], [remove, {}]] as const) {
      const expected = await signedOut(call, path, body);
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `denied: ${persona} ${body ? "POST" : "GET"} ${path} status`);
      assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
    }
  }
  const wrong = await call(`${victimInvite}/accept`, "caller", {});
  assert.equal(wrong.status, 403, "wrong person accepting: status");
  assert.match(await wrong.text(), /This invitation is for a different address/);
  assert.deepEqual(await myStores(call, "caller"), [], "the wrong person gets no store");

  const cross = await call(team(org.acme, "/invite"), "owner", inviteForm(who.caller, shop.avenues), "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site invite status");
  assert.match(await cross.text(), /Something in the form was not right/);
  const crossRemove = await call(remove, "owner", {}, "https://elsewhere.test.invalid");
  assert.equal(crossRemove.status, 403, "cross-site removal status");
  assert.deepEqual(await snapshot(), before, "denied, wrong-address and cross-site requests write nothing");
  assert.deepEqual(await myStores(call, "manager"), [shop.salmiya], "the manager keeps their store");
});
