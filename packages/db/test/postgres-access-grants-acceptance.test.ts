import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A1 (SHU-150): admins grant and revoke roles from the app. It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a migrated PostgreSQL fixture. An operator admin and a staff member open a person's Access
// page, review a change with a single-use token and confirm it with a reason. The person's very next request, on the
// same session, reflects it; each change writes exactly one audit row; refused and denied requests write nothing.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 11).toString("base64");
const TAG = `a1acc-${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["grants", "access_grant_events"] as const;

type Persona = "admin" | "staff" | "target" | "member" | "company" | "reader" | "nobody" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore, company: string, companyName: string;
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a grant change writes. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const events = async (target: string) => (await pool.query<{ org_id: string; role: string; scope: string; action: string; actor_principal_id: string; reason: string; token_id: string | null }>(
  "SELECT org_id, role, scope, action, actor_principal_id, reason, token_id FROM access_grant_events WHERE target_principal_id = $1 ORDER BY occurred_at, action", [target])).rows;
const held = async (target: string) => (await pool.query<{ org_id: string; role: string; scope: string }>(
  "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [target])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "target", "member", "company", "reader", "nobody"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is; otherwise grant one for this suite and take it back after.
  // The journey needs the root admin at "this organization and its sub-companies". A reused database whose root admin
  // holds another scope cannot run it: stop with that reason, and leave someone else's grant alone.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A1 acceptance suite on a database whose root admin is at subtree or has none`);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  companyName = `Company ${TAG}`;
  company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), who.reader, who.admin]);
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
  return (path: string, persona: Persona | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const person = (id: string) => `/admin/access/people/${encodeURIComponent(id)}`;
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The hidden fields of the review page's confirm form: the change and its single-use token. */
function confirmFields(html: string): Record<string, string> {
  const form = /<form method="post" action="\/admin\/access\/confirm">([\s\S]*?)<\/form>/.exec(html);
  assert.ok(form, "the review page has a confirm form");
  const fields = Object.fromEntries([...form[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [decode(m[1]!), decode(m[2]!)]));
  assert.ok(Object.keys(fields).some((key) => key.startsWith("token.")), "the confirm form carries the review token");
  return fields;
}
/** Review then confirm one change as `persona`; returns the confirm response and the fields it posted. */
async function change(call: Call, persona: Persona, request: Record<string, string>) {
  const review = await call("/admin/access/preview", persona, request);
  assert.equal(review.status, 200, `${persona} reviews ${JSON.stringify(request)}`);
  const html = await review.text();
  assert.match(html, /The change applies on .*next request/);
  const fields = confirmFields(html);
  for (const [key, value] of Object.entries(request)) assert.equal(fields[key], value, `the confirm form carries ${key}`);
  return { confirm: await call("/admin/access/confirm", persona, fields), fields };
}
/** What `persona` sees on their own "Your access" page, as organization/role/scope rows. */
async function own(call: Call, persona: Persona): Promise<string[]> {
  const res = await call("/profile/access", persona);
  assert.equal(res.status, 200, `${persona} reads their own access`);
  const html = await res.text();
  return [...html.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => `${decode(m[1]!)}/${m[2]}/${m[3]}`);
}

test("A1_ACCEPT_OPERATOR an operator admin gives a person Staff and takes it away; the next request on the same session reflects each, with one audit row each", async (t) => {
  const call = await gateway(t);
  const target = who.target;
  assert.deepEqual(await held(target), []);
  assert.equal((await call("/admin/access", "target")).status, 404, "before: the person cannot open Access");
  assert.deepEqual(await own(call, "target"), [], "before: no roles of their own");

  // The admin finds the person and sees the operator roles they may give; staff sees none on StudentHub itself.
  const page = await (await call(`${person(target)}?org=StudentHub`, "admin")).text();
  assert.match(page, /<legend>StudentHub<\/legend>/);
  assert.match(page, /<option value="staff">Staff<\/option>/);
  assert.doesNotMatch(await (await call(`${person(target)}?org=StudentHub`, "staff")).text(), /<legend>StudentHub<\/legend>/, "staff is offered no StudentHub role");

  const reason = `Joins operations ${TAG}`;
  const grant = { action: "grant", targetPrincipalId: target, orgId: ROOT, role: "staff", scope: "subtree", reason };
  const { confirm, fields } = await change(call, "admin", grant);
  assert.equal(confirm.status, 303);
  assert.equal(confirm.headers.get("location"), `${person(target)}?done=granted`);
  assert.deepEqual(await held(target), [{ org_id: ROOT, role: "staff", scope: "subtree" }]);
  const granted = await events(target);
  assert.equal(granted.length, 1, "one audit row for the grant");
  assert.deepEqual({ ...granted[0], token_id: undefined }, { org_id: ROOT, role: "staff", scope: "subtree", action: "grant", actor_principal_id: who.admin, reason, token_id: undefined });
  assert.equal(granted[0]!.token_id, fields["token.tokenId"], "the audit row names the review token that was confirmed");

  // The person's next request, on the session they already had.
  assert.equal((await call("/admin/access", "target")).status, 200, "after the grant: the person opens Access");
  assert.deepEqual(await own(call, "target"), ["StudentHub/Staff/This organization and its sub-companies"]);
  const after = await (await call(`${person(target)}?done=granted`, "admin")).text();
  assert.match(after, /role="status"/);
  assert.ok(after.includes(reason), "the person page's history shows the reason");

  // The token is single use: confirming it again changes nothing.
  const before = await snapshot();
  const replay = await call("/admin/access/confirm", "admin", fields);
  assert.equal(replay.status, 409, "a used token is refused");
  assert.match(await replay.text(), /This change was already confirmed\./, "refused as already used");
  assert.deepEqual(await snapshot(), before, "a replayed token writes nothing");

  // Take it away.
  const revokeReason = `Left operations ${TAG}`;
  const { confirm: revoked, fields: revokeFields } = await change(call, "admin", { action: "revoke", targetPrincipalId: target, orgId: ROOT, role: "staff", scope: "subtree", reason: revokeReason });
  assert.equal(revoked.status, 303);
  assert.equal(revoked.headers.get("location"), `${person(target)}?done=revoked`);
  assert.deepEqual(await held(target), []);
  const all = await events(target);
  assert.equal(all.length, 2, "one more audit row for the revoke");
  assert.deepEqual([all[1]!.action, all[1]!.actor_principal_id, all[1]!.reason, all[1]!.role], ["revoke", who.admin, revokeReason, "staff"]);
  assert.equal(all[1]!.token_id, revokeFields["token.tokenId"], "the revoke's audit row names its own review token");
  assert.notEqual(revokeFields["token.tokenId"], fields["token.tokenId"]);
  assert.equal((await call("/admin/access", "target")).status, 404, "after the revoke: the next request is refused, no cached grant");
  assert.deepEqual(await own(call, "target"), []);
});

test("A1_ACCEPT_COMPANY staff give a company role at the company only; holding a role never lets them give more, nor change themselves", async (t) => {
  const call = await gateway(t);
  const member = who.member;
  const page = await (await call(`${person(member)}?org=${encodeURIComponent(companyName)}`, "staff")).text();
  assert.match(page, new RegExp(`<legend>${companyName}</legend>`));
  const scopes = /<select id="grant-scope-0" name="scope">([\s\S]*?)<\/select>/.exec(page)?.[1] ?? "";
  assert.deepEqual([...scopes.matchAll(/value="([^"]+)"/g)].map((m) => m[1]), ["self"], "staff are offered this company only");

  const before = await snapshot();
  const refused: [string, Record<string, string>, number][] = [
    ["staff give a StudentHub role", { action: "grant", targetPrincipalId: member, orgId: ROOT, role: "staff", scope: "self", reason: "Not theirs" }, 403],
    ["staff give a company role over its whole tree", { action: "grant", targetPrincipalId: member, orgId: company, role: "recruiter", scope: "subtree", reason: "Too wide" }, 403],
    ["staff give a role outside the catalogue", { action: "grant", targetPrincipalId: member, orgId: company, role: "admin", scope: "self", reason: "Not grantable" }, 403],
    ["staff change their own access", { action: "grant", targetPrincipalId: who.staff, orgId: company, role: "recruiter", scope: "self", reason: "Self" }, 403],
    ["staff take away a role nobody holds", { action: "revoke", targetPrincipalId: member, orgId: company, role: "recruiter", scope: "self", reason: "Nothing" }, 409],
  ];
  for (const [name, request, status] of refused) {
    const res = await call("/admin/access/preview", "staff", request);
    assert.equal(res.status, status, name);
    assert.doesNotMatch(await res.text(), /action="\/admin\/access\/confirm"/, `${name}: no confirm form`);
  }
  assert.deepEqual(await snapshot(), before, "refused reviews write nothing");

  const reason = `Hiring help ${TAG}`;
  const { confirm, fields } = await change(call, "staff", { action: "grant", targetPrincipalId: member, orgId: company, role: "recruiter", scope: "self", reason });
  assert.equal(confirm.status, 303);
  assert.deepEqual(await held(member), [{ org_id: company, role: "recruiter", scope: "self" }]);
  assert.deepEqual((await events(member)).map((e) => [e.action, e.org_id, e.role, e.scope, e.actor_principal_id, e.reason, e.token_id]),
    [["grant", company, "recruiter", "self", who.staff, reason, fields["token.tokenId"]]]);
  assert.deepEqual(await own(call, "member"), [`${companyName}/Recruiter/This organization only`], "the person's next request lists the role");
  assert.equal((await call("/admin/access", "member")).status, 404, "a company role opens no operator page");

  const { confirm: revoked, fields: revokeFields } = await change(call, "staff", { action: "revoke", targetPrincipalId: member, orgId: company, role: "recruiter", scope: "self", reason: `Done ${TAG}` });
  assert.equal(revoked.status, 303);
  assert.deepEqual(await held(member), []);
  assert.deepEqual(await own(call, "member"), []);
  assert.deepEqual((await events(member)).map((e) => [e.action, e.token_id]), [["grant", fields["token.tokenId"]], ["revoke", revokeFields["token.tokenId"]]]);
});

test("A1_ACCEPT_DENIED people without an operator grant get the signed-out 404 on every Access path and write nothing; a cross-site post is refused", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const request = { action: "grant", targetPrincipalId: who.target, orgId: ROOT, role: "staff", scope: "subtree", reason: "Denied" };
  const paths: [string, Record<string, string> | undefined][] = [
    ["/admin/access", undefined], [`/admin/access?q=${encodeURIComponent(TAG)}`, undefined], [person(who.target), undefined],
    [`${person(who.target)}/audit`, undefined], ["/admin/access/catalogue", undefined],
    ["/admin/access/preview", request], ["/admin/access/confirm", request],
  ];
  for (const [path, body] of paths) {
    const signedOut = await call(path, null, body);
    assert.equal(signedOut.status, 404, `signed out ${path}`);
    const expected = await signedOut.text();
    for (const persona of ["unknown", "nobody", "company", "reader", "target"] as const) {
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `${persona} ${body ? "POST" : "GET"} ${path}`);
      assert.equal(res.headers.get("content-type"), signedOut.headers.get("content-type"), `${persona} ${path} content-type`);
      assert.equal(await res.text(), expected, `${persona} ${path}: the same bytes as signed out`);
    }
  }
  for (const path of ["/admin/access/preview", "/admin/access/confirm"]) {
    const res = await call(path, "admin", request, "https://elsewhere.test.invalid");
    assert.equal(res.status, 403, `cross-site ${path}`);
    assert.doesNotMatch(await res.text(), /action="\/admin\/access\/confirm"/);
  }
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.deepEqual(await held(who.target), []);
});
