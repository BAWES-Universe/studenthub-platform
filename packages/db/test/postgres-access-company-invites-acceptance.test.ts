import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A2 (SHU-152): a company invites people to its team. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. An owner opens the company's Team page and invites an address with a role and scope; the
// invitee opens the link signed in and accepts. The grant is created on acceptance, never before, and the link works
// once. Revoked and expired links are dead, owners remove members, and the last owner cannot be removed. Refused and
// denied requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Nothing outside that database is read or written, and teardown drops only it, after closing every pool.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a2acc-${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["grants", "company_invitations", "access_grant_events"] as const;
const DEAD = "This invitation is no longer valid";
const SELF = "This organization only";
const SUBTREE = "This organization and its sub-companies";

type Persona = "admin" | "owner" | "holdingOwner" | "soloOwner" | "member" | "bystander" | "invitee" | "coOwner" | "groupOwner"
  | "revoked" | "late" | "caller" | "victim" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const org = {} as Record<"acme" | "acmeKid" | "holding" | "holdingKid" | "solo", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const emailOf = (id: string) => `${id}@example.invalid`;
const orgName = (key: keyof typeof org) => `${key[0]!.toUpperCase()}${key.slice(1)} ${TAG}`;
const nameOf = (persona: Exclude<Persona, "unknown" | "admin">) => `Person ${persona} ${TAG}`;

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: emailOf(id) }));
  return id;
}
async function company(key: keyof typeof org, parentOrgId: string): Promise<string> {
  const id = `${TAG}-${key.toLowerCase()}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: orgName(key), parentOrgId }));
  return id;
}

/** Row count and an order-independent hash of every table an invitation, acceptance, revocation or removal could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query<{ org_id: string; role: string; scope: string }>(
  "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [principalId])).rows;
const events = async (principalId: string) => (await pool.query<{ action: string; role: string; actor_principal_id: string; reason: string }>(
  "SELECT action, role, actor_principal_id, reason FROM access_grant_events WHERE target_principal_id = $1 ORDER BY occurred_at, action", [principalId])).rows;
const invitation = async (principalId: string) => (await pool.query<{ id: string; days: number; used_by: string | null; revoked_by: string | null }>(
  `SELECT id, extract(epoch FROM expires_at - created_at)::int / 86400 AS days, used_by, revoked_by
     FROM company_invitations WHERE invited_email_normalized = $1 ORDER BY created_at DESC LIMIT 1`, [emailOf(principalId)])).rows[0];

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a2", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  // A new database holds no root admin; the journey makes its own at "this organization and its sub-companies".
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["admin", "owner", "holdingOwner", "soloOwner", "member", "bystander", "invitee", "coOwner", "groupOwner", "revoked", "late", "caller", "victim"] as const) who[key] = await principal(key);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  org.acme = await company("acme", ROOT);
  org.acmeKid = await company("acmeKid", org.acme);
  org.holding = await company("holding", ROOT);
  org.holdingKid = await company("holdingKid", org.holding);
  org.solo = await company("solo", ROOT);
  await authz.grantMany(who.owner, [{ orgId: org.acme, role: "org-owner", scope: "self" }]);
  await authz.grantMany(who.holdingOwner, [{ orgId: org.holding, role: "org-owner", scope: "subtree" }]);
  await authz.grantMany(who.soloOwner, [{ orgId: org.solo, role: "org-owner", scope: "self" }]);
  await authz.grantMany(who.member, [{ orgId: org.acme, role: "recruiter", scope: "self" }]);
  await authz.grantMany(who.bystander, [{ orgId: org.acme, role: "recruiter", scope: "self" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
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
  return (path: string, persona: Persona | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const team = (orgId: string, rest = "") => `/workspace/companies/${encodeURIComponent(orgId)}/team${rest}`;
const removePath = (orgId: string, principalId: string) => team(orgId, `/members/${encodeURIComponent(principalId)}/remove`);
const inviteForm = (persona: Exclude<Persona, "unknown">, role: string, scope: "self" | "subtree") => ({ email: emailOf(who[persona]), role, scope });
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The invitation path from the Team page's "Invitation created" answer. */
async function invite(call: Call, persona: Persona, orgId: string, form: Record<string, string>): Promise<string> {
  const res = await call(team(orgId, "/invite"), persona, form);
  assert.equal(res.status, 201, `${persona} invites ${form.email}`);
  const link = /Invitation link \(shown only now\)<input type="text" readonly value="([^"]+)">/.exec(await res.text());
  assert.ok(link, "the invitation link is shown once");
  assert.ok(link[1]!.startsWith(`${ORIGIN}/invitations/`), "the link is on the app's own origin");
  return new globalThis.URL(link[1]!).pathname;
}
async function accept(call: Call, path: string, persona: Persona) {
  return call(`${path}/accept`, persona, {});
}
/** What `persona` sees on their own "Your access" page, as organization/role/scope rows. */
async function own(call: Call, persona: Persona): Promise<string[]> {
  const res = await call("/profile/access", persona);
  assert.equal(res.status, 200, `${persona} reads their own access`);
  const html = await res.text();
  return [...html.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => `${decode(m[1]!)}/${m[2]}/${m[3]}`);
}
/** The signed-out answer for a path: the shared unknown-path 404. */
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<string> {
  const res = await call(path, null, body);
  assert.equal(res.status, 404);
  return res.text();
}

test("A2_ACCEPT_INVITE an owner invites a recruiter; the grant exists only after the invitee accepts; the link works once", async (t) => {
  const call = await gateway(t);
  const page = await call(team(org.acme), "owner");
  assert.equal(page.status, 200, "the owner opens the Team page");
  const html = await page.text();
  for (const role of ["Organization owner", "Recruiter", "Finance"]) assert.ok(html.includes(`>${role}</option>`), `the owner is offered ${role}`);
  assert.ok(html.includes(`<option value="self">${SELF}</option>`), "the owner is offered this organization");
  assert.ok(!html.includes(`<option value="subtree">`), "an owner of this organization only is not offered its sub-companies");

  const path = await invite(call, "owner", org.acme, inviteForm("invitee", "recruiter", "self"));
  const pending = await invitation(who.invitee);
  assert.equal(pending?.days, 7, "the invitation expires in 7 days");
  assert.equal(pending?.used_by, null);
  assert.deepEqual(await held(who.invitee), [], "invited, not accepted: no grant");
  assert.deepEqual(await own(call, "invitee"), [], "invited, not accepted: nothing on their own access page");
  assert.ok((await (await call(team(org.acme), "owner")).text()).includes(`<tr><th scope="row">${emailOf(who.invitee)}</th><td>Recruiter</td>`), "the Team page lists the pending invitation");

  const shown = await call(path, "invitee");
  assert.equal(shown.status, 200, "the invitee opens the link");
  assert.ok((await shown.text()).includes(`You were invited to ${orgName("acme")} as Recruiter (${SELF}).`), "the link names the company, role and scope");
  const accepted = await accept(call, path, "invitee");
  assert.equal(accepted.status, 303, "accepting redirects");
  assert.equal(accepted.headers.get("location"), "/profile/access");
  assert.deepEqual(await held(who.invitee), [{ org_id: org.acme, role: "recruiter", scope: "self" }], "accepted: one grant");
  assert.deepEqual(await own(call, "invitee"), [`${orgName("acme")}/Recruiter/${SELF}`], "accepted: the invitee's own access page shows it");
  assert.deepEqual(await events(who.invitee), [{ action: "grant", role: "recruiter", actor_principal_id: who.owner, reason: "Invitation accepted" }], "one grant event, by the inviter");
  assert.equal((await invitation(who.invitee))?.used_by, who.invitee, "the invitation is used by the invitee");
  assert.ok((await (await call(team(org.acme), "owner")).text()).includes(`>${nameOf("invitee")}</a></th><td>Recruiter</td><td>${SELF}</td>`), "the Team page lists the new member");

  const before = await snapshot();
  const replay = await accept(call, path, "invitee");
  assert.equal(replay.status, 404, "replay: status");
  assert.ok((await replay.text()).includes(DEAD));
  assert.equal((await call(path, "invitee")).status, 404, "a used link is dead");
  assert.deepEqual(await snapshot(), before, "a replay writes nothing");
});

test("A2_ACCEPT_SCOPE sub-companies only through an explicit subtree grant", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const refused = await call(team(org.acme, "/invite"), "owner", inviteForm("coOwner", "org-owner", "subtree"));
  assert.equal(refused.status, 403, "an owner of this organization only cannot invite at its sub-companies");
  assert.ok((await refused.text()).includes("You can’t invite for this role or scope here."));
  assert.deepEqual(await snapshot(), before, "the refused invitation writes nothing");

  await (async () => {
    const path = await invite(call, "owner", org.acme, inviteForm("coOwner", "org-owner", "self"));
    assert.equal((await accept(call, path, "coOwner")).status, 303);
  })();
  assert.equal((await call(team(org.acme), "coOwner")).status, 200, "a self owner opens the company's Team page");
  const kid = team(org.acmeKid);
  const expected = await signedOut(call, kid);
  const blocked = await call(kid, "coOwner");
  assert.equal(blocked.status, 404, "self owner: sub-company Team page status");
  assert.equal(await blocked.text(), expected, "self owner: the sub-company answers as signed out");

  const offered = await (await call(team(org.holding), "holdingOwner")).text();
  assert.ok(offered.includes(`<option value="subtree">${SUBTREE}</option>`), "an owner at the sub-companies is offered them");
  const path = await invite(call, "holdingOwner", org.holding, inviteForm("groupOwner", "org-owner", "subtree"));
  assert.equal((await accept(call, path, "groupOwner")).status, 303);
  assert.deepEqual(await held(who.groupOwner), [{ org_id: org.holding, role: "org-owner", scope: "subtree" }]);
  assert.equal((await call(team(org.holdingKid), "groupOwner")).status, 200, "subtree owner: the sub-company's Team page opens");
});

test("A2_ACCEPT_ENDS a revoked or expired link is dead; an owner removes a member; the last owner cannot be removed", async (t) => {
  const call = await gateway(t);
  // Revoked by the owner from the Team page.
  const revokedPath = await invite(call, "owner", org.acme, inviteForm("revoked", "finance", "self"));
  const pending = await invitation(who.revoked);
  const revoke = await call(team(org.acme, `/invitations/${pending!.id}/revoke`), "owner", {});
  assert.equal(revoke.status, 303);
  assert.equal(revoke.headers.get("location"), team(org.acme));
  assert.equal((await invitation(who.revoked))?.revoked_by, who.owner, "the invitation is revoked by the owner");
  assert.equal((await call(revokedPath, "revoked")).status, 404, "revoked: link status");
  const revokedAccept = await accept(call, revokedPath, "revoked");
  assert.equal(revokedAccept.status, 404, "revoked: accept status");
  assert.ok((await revokedAccept.text()).includes(DEAD));
  assert.deepEqual(await held(who.revoked), [], "revoked: no grant");

  // Expired: the fixture moves a fresh invitation's window into the past.
  const latePath = await invite(call, "owner", org.acme, inviteForm("late", "finance", "self"));
  await pool.query("UPDATE company_invitations SET created_at = clock_timestamp() - interval '8 days', expires_at = clock_timestamp() - interval '1 day' WHERE id = $1",
    [(await invitation(who.late))!.id]);
  const lateAccept = await accept(call, latePath, "late");
  assert.equal(lateAccept.status, 404, "expired: accept status");
  assert.ok((await lateAccept.text()).includes(DEAD));
  assert.deepEqual(await held(who.late), [], "expired: no grant");

  // An owner removes a member, after a confirm step that names them.
  const confirm = await call(removePath(org.acme, who.member), "owner");
  assert.equal(confirm.status, 200);
  assert.ok((await confirm.text()).includes(nameOf("member")), "the confirm step names the member");
  const removed = await call(removePath(org.acme, who.member), "owner", {});
  assert.equal(removed.status, 303);
  assert.equal(removed.headers.get("location"), team(org.acme));
  assert.deepEqual(await held(who.member), [], "removed: no grant");
  assert.deepEqual(await own(call, "member"), [], "removed: nothing on their own access page");
  assert.deepEqual((await events(who.member)).map((row) => row.action), ["revoke"], "one revoke event");

  // The last owner.
  const before = await snapshot();
  const last = await call(removePath(org.solo, who.soloOwner), "soloOwner", {});
  assert.equal(last.status, 409, "last owner: status");
  assert.ok((await last.text()).includes("This is the company’s last owner."));
  assert.deepEqual(await held(who.soloOwner), [{ org_id: org.solo, role: "org-owner", scope: "self" }], "the last owner keeps the role");
  assert.deepEqual(await snapshot(), before, "the refused removal writes nothing");
});

test("A2_ACCEPT_DENIED a recruiter, a zero-grant caller and an unknown session get the signed-out 404; a wrong address and cross-site posts write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.deepEqual(await held(who.caller), [], "starting state: the caller holds no role");
  assert.deepEqual(await own(call, "caller"), [], "starting state: nothing on the caller's own access page");
  // An invitation for the victim, made before the snapshot, that others then try to use or revoke.
  const victimPath = await invite(call, "owner", org.acme, inviteForm("victim", "recruiter", "self"));
  const victimInvite = (await invitation(who.victim))!.id;
  const before = await snapshot();

  const paths: [string, Record<string, string> | undefined][] = [
    [team(org.acme), undefined],
    [team(org.acme, "/invite"), inviteForm("caller", "org-owner", "self")],
    [team(org.acme, `/invitations/${victimInvite}/revoke`), {}],
    [removePath(org.acme, who.owner), undefined],
    [removePath(org.acme, who.owner), {}],
  ];
  for (const persona of ["bystander", "caller", "unknown"] as const) {
    for (const [path, body] of paths) {
      const expected = await signedOut(call, path, body);
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `denied: ${persona} ${body ? "POST" : "GET"} ${path} status`);
      assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
    }
  }
  const wrong = await accept(call, victimPath, "caller");
  assert.equal(wrong.status, 403, "wrong person accepting: status");
  assert.ok((await wrong.text()).includes("This invitation is for a different address"));
  assert.deepEqual(await held(who.caller), [], "the wrong person gets no role");

  const cross = await call(team(org.acme, "/invite"), "owner", inviteForm("caller", "recruiter", "self"), "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site invite status");
  const crossAccept = await call(`${victimPath}/accept`, "victim", {}, "https://elsewhere.test.invalid");
  assert.equal(crossAccept.status, 403, "cross-site accept status");
  assert.deepEqual(await snapshot(), before, "denied, wrong-address and cross-site requests write nothing");
  assert.deepEqual(await held(who.victim), [], "the victim's invitation is still unaccepted");
});
