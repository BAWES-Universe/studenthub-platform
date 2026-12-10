import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationAuditRef, PostgresAuthzStore, PostgresLoginStore, principalAuditRef, runMigrations } from "@studenthub/db";
import { ORGANIZATION_STORE_CREATE_OPERATION, ORGANIZATION_STORE_REMOVE_OPERATION, ORGANIZATION_STORE_UPDATE_OPERATION } from "@studenthub/db/organizations";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-stores.test.invalid";
const HTML = { accept: "text/html" };
const OPERATIONS = [ORGANIZATION_STORE_CREATE_OPERATION, ORGANIZATION_STORE_UPDATE_OPERATION, ORGANIZATION_STORE_REMOVE_OPERATION];
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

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
  rootAdmin = held?.principal_id ?? await person("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => { if (pool) await pool.end(); });

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner" | "recruiter" | "finance"; scope: "self" | "subtree" };
async function person(prefix: string, grants: Grant[] = []) {
  const id = `stores-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string) {
  const id = `stores-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}
const owner = (prefix: string, orgId: string) => person(prefix, [{ orgId, role: "org-owner", scope: "self" }]);
async function catalogue(type: "brand" | "mall", prefix: string) {
  const id = randomUUID(), name = `Synthetic ${prefix} ${randomUUID()}`;
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,$2,$3,$3,'active',$4,$4,clock_timestamp(),clock_timestamp())", [id, type, name, "a".repeat(64)]);
  return { id, name };
}
async function state(orgId: string) {
  const [stores, audit] = await Promise.all([
    pool.query("SELECT id,org_id,name,location,brand_id,mall_id,status,created_by_ref,updated_by_ref,created_at,updated_at,deleted_at FROM organization_stores WHERE org_id=$1 ORDER BY id", [orgId]),
    pool.query("SELECT operation,target_org_refs,before_summary,after_summary,actor_principal_ref FROM authorization_mutation_audit WHERE operation=ANY($1) AND target_org_refs=$2::text[] ORDER BY occurred_at,id", [OPERATIONS, [organizationAuditRef(orgId)]]),
  ]);
  return { stores: stores.rows, audit: audit.rows };
}

async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const cookies = new Map<string, string>();
  for (const id of people) {
    const sid = randomUUID().replaceAll("-", "").padEnd(43, "x");
    await sessions.sessions.put({ id: sid, personId: id });
    cookies.set(id, `__Host-studenthub_session=${sid}`);
  }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-stores", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (id: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(id ? { cookie: cookies.get(id)! } : {}) } });
  const post = (id: string | undefined, path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", body: JSON.stringify(body),
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json", ...(id ? { cookie: cookies.get(id)! } : {}), ...headers },
  });
  return { get, post };
}
type Http = Awaited<ReturnType<typeof browser>>;
const listPath = (orgId: string) => `/organization/${orgId}/stores`;
const detailPath = (orgId: string, storeId: string) => `${listPath(orgId)}/${storeId}`;
const fields = (name: string, location: string | null = null, extra: Record<string, unknown> = {}) => ({ name, location, ...extra });
async function json(response: Response, status: number, expected: unknown) { assert.equal(response.status, status); assert.deepEqual(await response.json(), expected); }
async function created(http: Http, id: string, orgId: string, store: Record<string, unknown>) {
  const response = await http.post(id, "/organization/stores/create", { orgId, store });
  assert.equal(response.status, 200);
  const body = await response.json() as { storeId: string; changed: boolean };
  assert.deepEqual(body, { storeId: body.storeId, changed: true });
  assert.match(body.storeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return body.storeId;
}
async function unknownPage(response: Response, status = 404) { assert.equal(response.status, status); assert.match(await response.text(), /This profile isn’t available\./); }
async function unchanged(orgId: string, request: () => Promise<Response>, status: number, body: unknown) {
  const beforeState = await state(orgId); const response = await request(); await json(response, status, body); assert.deepEqual(await state(orgId), beforeState);
}

test("STORES_ACCEPT_CREATE owner, admin and operator staff create stores shown by the list and detail pages", async (t) => {
  const orgId = await company("create"), own = await owner("create-owner", orgId);
  const admin = await person("create-admin", [{ orgId, role: "admin", scope: "subtree" }]);
  const staff = await person("create-operator-staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
  const mall = await catalogue("mall", "create-mall"); const http = await browser(t, [own, admin, staff]);
  let response = await http.get(own, listPath(orgId)), page = await response.text();
  assert.equal(response.status, 200); assert.match(page, /<h1>Stores<\/h1>/); assert.match(page, /No stores yet\./);
  const ownerName = `Beta owner ${randomUUID()}`, ownerLocation = `Synthetic owner location ${randomUUID()}`;
  const ownerId = await created(http, own, orgId, fields(ownerName, ownerLocation));
  let stored = await state(orgId); assert.equal(stored.stores.length, 1); assert.equal(stored.audit.length, 1);
  assert.deepEqual({ ...stored.stores[0], created_at: "time", updated_at: "time" }, {
    id: ownerId, org_id: orgId, name: ownerName, location: ownerLocation, brand_id: null, mall_id: null, status: "active",
    created_by_ref: principalAuditRef(own), updated_by_ref: principalAuditRef(own), created_at: "time", updated_at: "time", deleted_at: null,
  });
  assert.deepEqual(stored.audit[0], { operation: ORGANIZATION_STORE_CREATE_OPERATION, target_org_refs: [organizationAuditRef(orgId)], before_summary: { storeCount: 0 }, after_summary: { storeCount: 1 }, actor_principal_ref: principalAuditRef(own) });
  response = await http.get(own, listPath(orgId)); page = await response.text(); assert.equal(response.status, 200);
  assert.equal((page.match(new RegExp(ownerName, "g")) ?? []).length, 1); assert.match(page, new RegExp(ownerLocation)); assert.match(page, /<td>None<\/td><td>None<\/td>/);
  response = await http.get(own, detailPath(orgId, ownerId)); page = await response.text(); assert.equal(response.status, 200); assert.match(page, new RegExp(`<h1>${ownerName}</h1>`)); assert.match(page, new RegExp(ownerLocation));
  const adminName = `Alpha admin ${randomUUID()}`, staffName = `Gamma staff ${randomUUID()}`;
  let prior = await state(orgId); await created(http, admin, orgId, fields(adminName, null, { mallId: mall.id }));
  stored = await state(orgId); assert.equal(stored.stores.length, prior.stores.length + 1); assert.equal(stored.audit.length, prior.audit.length + 1);
  prior = stored; await created(http, staff, orgId, fields(staffName, `Synthetic staff location ${randomUUID()}`));
  stored = await state(orgId); assert.equal(stored.stores.length, 3); assert.equal(stored.audit.length, 3);
  assert.equal(stored.stores.length, prior.stores.length + 1); assert.equal(stored.audit.length, prior.audit.length + 1);
  response = await http.get(own, listPath(orgId)); page = await response.text(); assert.equal(response.status, 200);
  assert.ok(page.indexOf(adminName) < page.indexOf(ownerName) && page.indexOf(ownerName) < page.indexOf(staffName)); assert.match(page, new RegExp(mall.name));
});

test("STORES_ACCEPT_UPDATE changed, unchanged and cleared-location updates have the exact persistence effects", async (t) => {
  const orgId = await company("update"), own = await owner("update-owner", orgId), http = await browser(t, [own]);
  const storeId = await created(http, own, orgId, fields(`Original ${randomUUID()}`, `Original location ${randomUUID()}`));
  const before = await state(orgId), name = `Changed ${randomUUID()}`, location = `Changed location ${randomUUID()}`;
  await new Promise((resolve) => setTimeout(resolve, 2));
  await json(await http.post(own, "/organization/stores/update", { orgId, storeId, store: fields(name, location) }), 200, { storeId, changed: true });
  let afterState = await state(orgId); assert.equal(afterState.stores.length, 1); assert.equal(afterState.audit.length, before.audit.length + 1);
  assert.equal(afterState.stores[0].id, before.stores[0].id); assert.equal(afterState.stores[0].org_id, before.stores[0].org_id); assert.equal(afterState.stores[0].created_by_ref, before.stores[0].created_by_ref);
  assert.equal(afterState.stores[0].name, name); assert.equal(afterState.stores[0].location, location); assert.ok(afterState.stores[0].updated_at > before.stores[0].updated_at);
  assert.deepEqual(afterState.audit.at(-1), { operation: ORGANIZATION_STORE_UPDATE_OPERATION, target_org_refs: [organizationAuditRef(orgId)], before_summary: { storeCount: 1 }, after_summary: { storeCount: 1 }, actor_principal_ref: principalAuditRef(own) });
  let response = await http.get(own, detailPath(orgId, storeId)), page = await response.text(); assert.equal(response.status, 200); assert.match(page, new RegExp(name)); assert.match(page, new RegExp(location));
  const unchangedBefore = await state(orgId); await json(await http.post(own, "/organization/stores/update", { orgId, storeId, store: fields(name, location) }), 200, { storeId, changed: false }); assert.deepEqual(await state(orgId), unchangedBefore);
  await json(await http.post(own, "/organization/stores/update", { orgId, storeId, store: fields(name, null) }), 200, { storeId, changed: true });
  afterState = await state(orgId); assert.equal(afterState.stores[0].location, null); response = await http.get(own, detailPath(orgId, storeId)); page = await response.text(); assert.match(page, /<dt>Location<\/dt><dd>None<\/dd>/);
});

test("STORES_ACCEPT_REMOVE removal is soft, hidden from pages and cannot be repeated or updated", async (t) => {
  const orgId = await company("remove"), own = await owner("remove-owner", orgId), http = await browser(t, [own]);
  const firstName = `First removed ${randomUUID()}`, secondName = `Second kept ${randomUUID()}`;
  const first = await created(http, own, orgId, fields(firstName)), second = await created(http, own, orgId, fields(secondName));
  await json(await http.post(own, "/organization/stores/remove", { orgId, storeId: first }), 200, { storeId: first, changed: true });
  let stored = await state(orgId); const removed = stored.stores.find((row) => row.id === first)!;
  assert.equal(removed.status, "deleted"); assert.ok(removed.deleted_at); assert.deepEqual(stored.audit.at(-1), { operation: ORGANIZATION_STORE_REMOVE_OPERATION, target_org_refs: [organizationAuditRef(orgId)], before_summary: { storeCount: 2 }, after_summary: { storeCount: 1 }, actor_principal_ref: principalAuditRef(own) });
  let response = await http.get(own, listPath(orgId)), page = await response.text(); assert.equal(response.status, 200); assert.doesNotMatch(page, new RegExp(firstName)); assert.match(page, new RegExp(secondName));
  await unknownPage(await http.get(own, detailPath(orgId, first)));
  await unchanged(orgId, () => http.post(own, "/organization/stores/remove", { orgId, storeId: first }), 404, { error: "store_not_found" });
  await unchanged(orgId, () => http.post(own, "/organization/stores/update", { orgId, storeId: first, store: fields("Again") }), 404, { error: "store_not_found" });
  stored = await state(orgId); assert.ok(stored.stores.some((row) => row.id === second && row.status === "active"));
});

test("STORES_ACCEPT_INVALID malformed fields, unknown keys and unavailable references write nothing", async (t) => {
  const orgId = await company("invalid"), own = await owner("invalid-owner", orgId), http = await browser(t, [own]);
  await created(http, own, orgId, fields(`Baseline ${randomUUID()}`)); const brand = await catalogue("brand", "unlinked-brand");
  const badBodies: unknown[] = [
    { orgId, store: fields("   ") }, { orgId, store: fields("x".repeat(121)) }, { orgId, store: fields("Control", "bad\u0007location") },
    { orgId, store: { ...fields("Unknown"), unknown: true } }, { orgId, store: fields("Extra"), extra: true },
  ];
  for (const body of badBodies) await unchanged(orgId, () => http.post(own, "/organization/stores/create", body), 400, { error: "invalid_request" });
  await unchanged(orgId, () => http.post(own, "/organization/stores/update", { orgId, storeId: "not-a-uuid", store: fields("Bad") }), 400, { error: "invalid_request" });
  await unchanged(orgId, () => http.post(own, "/organization/stores/create", { orgId, store: fields("Text") }, { "content-type": "text/plain" }), 400, { error: "invalid_request" });
  await unchanged(orgId, () => http.post(own, "/organization/stores/create", { orgId, store: fields("Brand", null, { brandId: brand.id }) }), 404, { error: "brand_not_found" });
  await unchanged(orgId, () => http.post(own, "/organization/stores/create", { orgId, store: fields("Mall", null, { mallId: randomUUID() }) }), 404, { error: "mall_not_found" });
});

test("STORES_ACCEPT_DENIED recruiters only read while signed-out and out-of-scope callers are refused", async (t) => {
  const orgId = await company("denied"), own = await owner("denied-owner", orgId);
  const recruiter = await person("denied-recruiter", [{ orgId, role: "recruiter", scope: "self" }]);
  const zero = await person("denied-zero"), finance = await person("denied-finance", [{ orgId, role: "finance", scope: "self" }]);
  const otherOrg = await company("denied-other"), otherOwner = await owner("denied-other-owner", otherOrg);
  const selfStaff = await person("denied-self-staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const http = await browser(t, [own, recruiter, zero, finance, otherOwner, selfStaff, rootAdmin]);
  const name = `Readable ${randomUUID()}`, storeId = await created(http, own, orgId, fields(name));
  let beforeState = await state(orgId), response = await http.get(undefined, listPath(orgId)); assert.equal(response.status, 401); assert.match(await response.text(), /Let’s get you signed in\./); assert.deepEqual(await state(orgId), beforeState);
  await unchanged(orgId, () => http.post(undefined, "/organization/stores/create", { orgId, store: fields("Signed out") }), 401, { error: "unauthorized" });
  for (const path of [listPath(orgId), detailPath(orgId, storeId)]) { response = await http.get(recruiter, path); assert.equal(response.status, 200); assert.match(await response.text(), new RegExp(name)); }
  const writes = (caller: string) => [
    () => http.post(caller, "/organization/stores/create", { orgId, store: fields("Denied") }),
    () => http.post(caller, "/organization/stores/update", { orgId, storeId, store: fields("Denied") }),
    () => http.post(caller, "/organization/stores/remove", { orgId, storeId }),
  ];
  for (const request of writes(recruiter)) await unchanged(orgId, request, 404, { error: "not_found" });
  for (const caller of [zero, finance, otherOwner, selfStaff]) {
    for (const path of [listPath(orgId), detailPath(orgId, storeId)]) { beforeState = await state(orgId); await unknownPage(await http.get(caller, path)); assert.deepEqual(await state(orgId), beforeState); }
    for (const request of writes(caller)) await unchanged(orgId, request, 404, { error: "not_found" });
  }
  beforeState = await state(orgId); await unknownPage(await http.get(rootAdmin, listPath(OPERATOR_ORG))); assert.deepEqual(await state(orgId), beforeState);
  await unchanged(orgId, () => http.post(rootAdmin, "/organization/stores/create", { orgId: OPERATOR_ORG, store: fields("No operator store") }), 404, { error: "not_found" });
});

test("STORES_ACCEPT_ORIGIN foreign-origin and cross-site create, update and remove requests write nothing", async (t) => {
  const orgId = await company("origin"), own = await owner("origin-owner", orgId), http = await browser(t, [own]);
  const storeId = await created(http, own, orgId, fields(`Origin baseline ${randomUUID()}`));
  const requests = [
    ["/organization/stores/create", { orgId, store: fields("Origin create") }],
    ["/organization/stores/update", { orgId, storeId, store: fields("Origin update") }],
    ["/organization/stores/remove", { orgId, storeId }],
  ] as const;
  for (const [path, body] of requests) {
    await unchanged(orgId, () => http.post(own, path, body, { origin: "https://foreign.test.invalid" }), 403, { error: "origin_rejected" });
    await unchanged(orgId, () => http.post(own, path, body, { "sec-fetch-site": "cross-site" }), 403, { error: "origin_rejected" });
  }
});
