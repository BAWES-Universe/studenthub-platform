import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { ORGANIZATION_COMMERCIAL_TERMS_OPERATION, ORGANIZATION_STATUS_OPERATION, organizationAuditRef, PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS, organizationStatusPrincipalRef } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-admin.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;
const createdOrganizationIds: string[] = [];

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const held = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (held && held.scope !== "subtree") throw new Error(`root admin grant has scope ${held.scope}; expected subtree`);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  rootAdmin = held?.principal_id ?? await principal("root-admin", "Root Admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => {
  if (!pool) return;
  if (createdOrganizationIds.length) {
    await pool.query("DELETE FROM grants WHERE org_id=ANY($1::text[])", [createdOrganizationIds]);
    await pool.query("DELETE FROM organizations WHERE id=ANY($1::text[])", [createdOrganizationIds]);
  }
  await pool.end();
});

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner"; scope?: "self" | "subtree" };
async function principal(prefix: string, name: string, grants: Grant[] = []) {
  const id = `coadmin-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: name, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string) {
  const id = `coadmin-${prefix}-${randomUUID()}`;
  const name = `Synthetic ${prefix} ${id.slice(-8)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR_ORG }));
  createdOrganizationIds.push(id);
  return { id, name };
}
async function state(orgId: string) {
  const [overrides, events, audit, notifications] = await Promise.all([
    pool.query("SELECT org_id,status FROM organization_status_overrides WHERE org_id=$1 ORDER BY org_id", [orgId]),
    pool.query("SELECT org_id,receipt_ref,from_status,to_status FROM organization_status_events WHERE org_id=$1 ORDER BY id", [orgId]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs FROM authorization_mutation_audit WHERE operation=$1 AND target_org_refs=$2::text[] ORDER BY id", [ORGANIZATION_STATUS_OPERATION, [organizationAuditRef(orgId)]]),
    pool.query("SELECT recipient_principal_id,kind,subject_reference,parameters,dedupe_key FROM notifications WHERE kind='organization.status_changed' AND subject_reference=$1 ORDER BY id", [`organization:${orgId}`]),
  ]);
  return { overrides: overrides.rows, events: events.rows, audit: audit.rows, notifications: notifications.rows };
}
async function commercialState(orgId: string) {
  const [terms, audit] = await Promise.all([
    pool.query("SELECT org_id,field,value FROM organization_commercial_terms WHERE org_id=$1 ORDER BY field", [orgId]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs FROM authorization_mutation_audit WHERE operation=$1 AND target_org_refs=$2::text[] ORDER BY id", [ORGANIZATION_COMMERCIAL_TERMS_OPERATION, [organizationAuditRef(orgId)]]),
  ]);
  return { terms: terms.rows, audit: audit.rows };
}
function hidden(page: string) {
  const out = new URLSearchParams();
  for (const match of page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) out.set(match[1]!, match[2]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  return out;
}
async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const cookies = new Map<string, string>();
  for (const id of people) { const sid = randomUUID().replaceAll("-", "").padEnd(43, "x"); await sessions.sessions.put({ id: sid, personId: id }); cookies.set(id, `__Host-studenthub_session=${sid}`); }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({ DATABASE_URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-admin", OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64") });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (id: string, path: string) => fetch(base + path, { headers: { ...HTML, cookie: cookies.get(id)! } });
  const post = (id: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", redirect: "manual", headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(id ? { cookie: cookies.get(id)! } : {}), ...headers }, body });
  return { get, post };
}
async function fixture(t: TestContext, prefix: string) {
  const organization = await company(prefix);
  const staff = await principal(`${prefix}-staff`, "Synthetic Staff", [{ orgId: organization.id, role: "staff", scope: "self" }]);
  const owner = await principal(`${prefix}-owner`, "Synthetic Owner", [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const http = await browser(t, [rootAdmin, staff, owner]);
  const path = `/workspace/companies/${organization.id}/admin`;
  return { organization, staff, owner, http, path };
}
async function preview(http: Awaited<ReturnType<typeof browser>>, id: string, path: string, field: string, value: string) {
  return http.post(id, `${path}/preview`, new URLSearchParams({ field, value }));
}
async function adminToken(f: Awaited<ReturnType<typeof fixture>>, field: string, value: string) {
  const response = await preview(f.http, rootAdmin, f.path, field, value);
  assert.equal(response.status, 200);
  return hidden(await response.text());
}
function assertUnknown(status: number, page: string) { assert.equal(status, 404); assert.match(page, /We can’t find that page\./); }
function assertConflict(status: number, page: string) { assert.equal(status, 409); assert.match(page, /The change wasn’t saved/); assert.match(page, /The company changed while you were reviewing\. Open it again and retry\./); }

test("COADMIN_ACCEPT_PREVIEW_STORES_NOTHING root admin page and derived preview leave PostgreSQL unchanged", async (t) => {
  const f = await fixture(t, "preview");
  const response = await f.http.get(rootAdmin, f.path); const page = await response.text();
  assert.equal(response.status, 200); assert.match(page, /Company admin/); assert.match(page, new RegExp(f.organization.name));
  assert.match(page, /<dt>Status<\/dt><dd class="read-only">Not set<\/dd>/); assert.doesNotMatch(page, /Some changes are unavailable right now/);
  for (const field of ["status", "hourly_rate", "bonus_commission", "currency_code", "deletion"]) assert.match(page, new RegExp(`data-field="${field}"`));
  assert.match(page, /Status set by staff/); assert.match(page, /Status history/); assert.match(page, /No status changes recorded\./);
  const before = await state(f.organization.id); const p = await preview(f.http, rootAdmin, f.path, "status", "active"); const review = await p.text();
  assert.equal(p.status, 200); assert.match(review, /Review company change/); assert.match(review, /<dt>Field<\/dt><dd class="field-label">Status set by staff<\/dd>/); assert.match(review, /<dt>Current value<\/dt><dd class="current-value">Not set<\/dd>/); assert.match(review, /<dt>New value<\/dt><dd class="new-value">Active<\/dd>/);
  assert.deepEqual(await state(f.organization.id), before);
});

test("COADMIN_ACCEPT_CONFIRM_ONCE rendered confirm commits one status journey and replay stores nothing", async (t) => {
  const f = await fixture(t, "confirm"); const untouched = await company("confirm-untouched"); const fields = await adminToken(f, "status", "active");
  assert.deepEqual([...fields.keys()].sort(), ["field", "orgId", "token.changeSetDigest", "token.expectedBeforeDigest", "token.expiresAt", "token.issuedAt", "token.mac", "token.principalRef", "token.tokenId", "value"]);
  const done = await f.http.post(rootAdmin, `${f.path}/confirm`, fields); assert.equal(done.status, 303); assert.equal(done.headers.get("location"), f.path);
  const stored = await state(f.organization.id); assert.deepEqual(stored.overrides, [{ org_id: f.organization.id, status: "active" }]); assert.equal(stored.events.length, 1); assert.deepEqual({ ...stored.events[0], receipt_ref: "receipt" }, { org_id: f.organization.id, receipt_ref: "receipt", from_status: null, to_status: "active" });
  assert.equal(stored.audit.length, 1); assert.equal(stored.audit[0].request_ref, stored.events[0].receipt_ref); assert.deepEqual(stored.notifications, [{ recipient_principal_id: f.owner, kind: "organization.status_changed", subject_reference: `organization:${f.organization.id}`, parameters: { status: "active" }, dedupe_key: stored.events[0].receipt_ref }]);
  assert.deepEqual(await state(untouched.id), { overrides: [], events: [], audit: [], notifications: [] });
  const shown = await f.http.get(rootAdmin, f.path); const page = await shown.text(); assert.match(page, /<dt>Status<\/dt><dd class="read-only">Active<\/dd>/); assert.equal((page.match(/Not set → Active/g) ?? []).length, 1);
  const beforeReplay = await state(f.organization.id); const replay = await f.http.post(rootAdmin, `${f.path}/confirm`, fields); assertConflict(replay.status, await replay.text()); assert.deepEqual(await state(f.organization.id), beforeReplay);
});

test("COADMIN_ACCEPT_STAFF_LIMIT staff changes status but cannot use admin-only fields", async (t) => {
  const f = await fixture(t, "staff"); const get = await f.http.get(f.staff, f.path); const page = await get.text(); assert.equal(get.status, 200);
  for (const field of ["status", "approved_to_hire"]) assert.match(page, new RegExp(`data-field="${field}"`));
  for (const field of ["hourly_rate", "bonus_commission", "currency_code", "deletion"]) assert.doesNotMatch(page, new RegExp(`data-field="${field}"`));
  const p = await preview(f.http, f.staff, f.path, "status", "under_review"); assert.equal(p.status, 200); const done = await f.http.post(f.staff, `${f.path}/confirm`, hidden(await p.text())); assert.equal(done.status, 303);
  const stored = await state(f.organization.id); assert.equal(stored.events.length, 1); assert.deepEqual({ from_status: stored.events[0].from_status, to_status: stored.events[0].to_status }, { from_status: null, to_status: "under_review" }); assert.equal(stored.audit[0].actor_principal_ref, organizationStatusPrincipalRef(f.staff));
  const after = await f.http.get(f.staff, f.path); assert.match(await after.text(), /Not set → Under review/);
  let statusBefore = await state(f.organization.id); let commercialBefore = await commercialState(f.organization.id); const refusedPreview = await preview(f.http, f.staff, f.path, "hourly_rate", "12"); assertUnknown(refusedPreview.status, await refusedPreview.text()); assert.deepEqual(await state(f.organization.id), statusBefore); assert.deepEqual(await commercialState(f.organization.id), commercialBefore);
  const adminFields = await adminToken(f, "hourly_rate", "12"); statusBefore = await state(f.organization.id); commercialBefore = await commercialState(f.organization.id); const refusedConfirm = await f.http.post(f.staff, `${f.path}/confirm`, adminFields); assertUnknown(refusedConfirm.status, await refusedConfirm.text()); assert.deepEqual(await state(f.organization.id), statusBefore); assert.deepEqual(await commercialState(f.organization.id), commercialBefore);
});

test("COADMIN_ACCEPT_DENIED_SCOPE out-of-scope signed-out and wrong-principal requests store nothing", async (t) => {
  const f = await fixture(t, "denied"); const other = await company("denied-other"); const outsider = await principal("denied-admin", "Synthetic Outsider", [{ orgId: other.id, role: "admin", scope: "subtree" }]); const deniedHttp = await browser(t, [outsider]); const token = await adminToken(f, "status", "active");
  for (const id of [outsider, f.owner]) {
    const http = id === outsider ? deniedHttp : f.http;
    for (const request of [() => http.get(id, f.path), () => preview(http, id, f.path, "status", "active"), () => http.post(id, `${f.path}/confirm`, token)]) { const beforeState = await state(f.organization.id); const response = await request(); assertUnknown(response.status, await response.text()); assert.deepEqual(await state(f.organization.id), beforeState); }
  }
  let beforeState = await state(f.organization.id); const wrong = await f.http.post(f.staff, `${f.path}/confirm`, token); assertConflict(wrong.status, await wrong.text()); assert.deepEqual(await state(f.organization.id), beforeState);
  for (const [path, body] of [[`${f.path}/preview`, new URLSearchParams({ field: "status", value: "active" })], [`${f.path}/confirm`, token]] as const) { beforeState = await state(f.organization.id); const response = await f.http.post(undefined, path, body); assert.equal(response.status, 401); assert.match(await response.text(), /Let’s get you signed in\./); assert.deepEqual(await state(f.organization.id), beforeState); }
  assert.equal((await preview(f.http, rootAdmin, f.path, "status", "active")).status, 200);
});

test("COADMIN_ACCEPT_STALE stale and concurrent confirms permit exactly one commit", async (t) => {
  const f = await fixture(t, "stale"); const active = await adminToken(f, "status", "active"); const inactive = await adminToken(f, "status", "inactive"); assert.equal((await f.http.post(rootAdmin, `${f.path}/confirm`, active)).status, 303);
  const beforeStale = await state(f.organization.id); const stale = await f.http.post(rootAdmin, `${f.path}/confirm`, inactive); assertConflict(stale.status, await stale.text()); assert.deepEqual(await state(f.organization.id), beforeStale);
  const second = await fixture(t, "concurrent"); const a = await adminToken(second, "status", "active"); const b = await adminToken(second, "status", "inactive"); const values = ["active", "inactive"];
  const responses = await Promise.all([a, b].map((body) => second.http.post(rootAdmin, `${second.path}/confirm`, body))); assert.deepEqual(responses.map((r) => r.status).sort(), [303, 409]); const losing = responses.find((r) => r.status === 409)!; assertConflict(losing.status, await losing.text());
  const winner = values[responses.findIndex((r) => r.status === 303)]!; const stored = await state(second.organization.id); assert.equal(stored.events.length, 1); assert.equal(stored.audit.length, 1); assert.deepEqual(stored.overrides, [{ org_id: second.organization.id, status: winner }]);
});

test("COADMIN_ACCEPT_ORIGIN cross-origin preview and confirm requests store nothing", async (t) => {
  const f = await fixture(t, "origin"); const fields = await adminToken(f, "status", "active");
  for (const [path, body, headers] of [[`${f.path}/preview`, new URLSearchParams({ field: "status", value: "active" }), { origin: "https://foreign.test.invalid" }], [`${f.path}/confirm`, fields, { origin: "https://foreign.test.invalid" }], [`${f.path}/preview`, new URLSearchParams({ field: "status", value: "active" }), { "sec-fetch-site": "cross-site" }], [`${f.path}/confirm`, fields, { "sec-fetch-site": "cross-site" }]] as const) { const beforeState = await state(f.organization.id); const response = await f.http.post(rootAdmin, path, body, headers); assert.equal(response.status, 403); const page = await response.text(); assert.match(page, /The change wasn’t saved/); assert.match(page, /This change must be made from StudentHub itself\./); assert.deepEqual(await state(f.organization.id), beforeState); }
});
