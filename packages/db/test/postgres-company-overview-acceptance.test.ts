import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal, type Role } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-overview.test.invalid";
const EMPLOYER_LABELS = ["Company name", "Common name", "Common name (Arabic)", "Description", "Description (Arabic)", "Website", "Currency", "Approved to hire", "Status", "Hourly rate"];
const STAFF_LABELS = [...EMPLOYER_LABELS, "Company email", "Status set by staff"];
const ACTIONS = ["Edit company details", "Stores", "Candidates", "Interviews"];
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

type Grant = { orgId: string; role: Role; scope: "self" | "subtree" };

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const slot = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (slot && slot.scope !== "subtree") throw new Error(`root admin grant has scope ${slot.scope}; expected subtree`);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  rootAdmin = slot?.principal_id ?? await principal("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => { if (pool) await pool.end(); });

async function principal(prefix: string, grants: Grant[] = []) {
  const id = `overview-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string) {
  const id = `overview-accept-${prefix}-${randomUUID()}`;
  const name = `Synthetic ${prefix} ${id.slice(-8)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR_ORG }));
  return { id, name };
}

async function state(orgIds: string[], principalIds: string[]) {
  const [organizations, grants] = await Promise.all([
    pool.query("SELECT id,name,parent_org_id FROM organizations WHERE id=ANY($1::text[]) ORDER BY id", [orgIds]),
    pool.query("SELECT principal_id,org_id,role,scope FROM grants WHERE principal_id=ANY($1::text[]) OR org_id=ANY($2::text[]) ORDER BY principal_id,org_id,role", [principalIds, orgIds]),
  ]);
  return { organizations: organizations.rows, grants: grants.rows };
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
  const runtime = createRuntimeLoginFromEnv({ DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 31).toString("base64"), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-overview", OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace` });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (id: string | undefined, path: string, method: "GET" | "HEAD" = "GET") => fetch(base + path, { method, headers: { accept: "text/html", ...(id ? { cookie: cookies.get(id)! } : {}) } });
  return { request };
}

function labels(page: string) { return [...page.matchAll(/<dt>([^<]+)<\/dt>/g)].map((match) => match[1]!); }
function actions(page: string) {
  const nav = /<nav aria-label="Company actions">([\s\S]*?)<\/nav>/.exec(page)?.[1];
  assert.ok(nav, "Company actions navigation");
  return [...nav.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((match) => ({ href: match[1]!, text: match[2]! }));
}
async function page(response: Response, status = 200) { assert.equal(response.status, status); return response.text(); }
async function unchanged(orgIds: string[], principalIds: string[], request: () => Promise<Response>, status: number, text?: RegExp) {
  const before = await state(orgIds, principalIds);
  const response = await request();
  assert.equal(response.status, status);
  if (text) assert.match(await response.clone().text(), text);
  assert.deepEqual(await state(orgIds, principalIds), before);
  return response;
}

test("OVERVIEW_ACCEPT_OWNER owner reads the employer projection and owner actions without writes", async (t) => {
  const organization = await company("owner-company");
  const owner = await principal("owner", [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const http = await browser(t, [owner]);
  const html = await page(await unchanged([organization.id], [owner], () => http.request(owner, `/organization/${organization.id}`), 200));
  assert.match(html, new RegExp(`<h1>${organization.name}</h1>`));
  assert.deepEqual(actions(html), ACTIONS.map((text, index) => ({ text, href: `/organization/${organization.id}/${["edit", "stores", "candidates", "interviews"][index]}` })));
  assert.deepEqual(labels(html), EMPLOYER_LABELS);
  for (const absent of ["Company email", "Status set by staff", "Bonus commission (%)"]) assert.doesNotMatch(html, new RegExp(`<dt>${absent.replace(/[()]/g, "\\$&")}</dt>`));
  await unchanged([organization.id], [owner], () => http.request(owner, `/organization/${organization.id}`, "HEAD"), 200);
});

test("OVERVIEW_ACCEPT_RECRUITER recruiter reads the employer projection without the edit action", async (t) => {
  const organization = await company("recruiter-company");
  const recruiter = await principal("recruiter", [{ orgId: organization.id, role: "recruiter", scope: "self" }]);
  const http = await browser(t, [recruiter]);
  const html = await page(await unchanged([organization.id], [recruiter], () => http.request(recruiter, `/organization/${organization.id}`), 200));
  assert.deepEqual(labels(html), EMPLOYER_LABELS);
  assert.deepEqual(actions(html), ["Stores", "Candidates", "Interviews"].map((text, index) => ({ text, href: `/organization/${organization.id}/${["stores", "candidates", "interviews"][index]}` })));
  assert.doesNotMatch(html, /Edit company details/);
});

test("OVERVIEW_ACCEPT_STAFF staff and root admin read their distinct projections without edit actions", async (t) => {
  const organization = await company("staff-company");
  const staff = await principal("staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
  const http = await browser(t, [staff, rootAdmin]);
  const staffHtml = await page(await unchanged([organization.id], [staff], () => http.request(staff, `/organization/${organization.id}`), 200));
  assert.deepEqual(labels(staffHtml), STAFF_LABELS);
  assert.doesNotMatch(staffHtml, /Bonus commission \(%\)|Edit company details/);
  const adminHtml = await page(await unchanged([organization.id], [staff], () => http.request(rootAdmin, `/organization/${organization.id}?role=admin`), 200));
  assert.deepEqual(labels(adminHtml), [...STAFF_LABELS, "Bonus commission (%)"]);
  assert.doesNotMatch(adminHtml, /Edit company details/);
});

test("OVERVIEW_ACCEPT_ROLE role selection defaults to owner and refuses a role not held there", async (t) => {
  const organization = await company("role-company");
  const actor = await principal("role-actor", [{ orgId: organization.id, role: "org-owner", scope: "self" }, { orgId: organization.id, role: "recruiter", scope: "self" }]);
  const http = await browser(t, [actor]);
  for (const [query, edit] of [["", true], ["?role=recruiter", false], ["?role=org-owner", true]] as const) {
    const html = await page(await unchanged([organization.id], [actor], () => http.request(actor, `/organization/${organization.id}${query}`), 200));
    assert.equal(html.includes("Edit company details"), edit);
  }
  await unchanged([organization.id], [actor], () => http.request(actor, `/organization/${organization.id}?role=staff`), 404, /This profile isn’t available\./);
});

test("OVERVIEW_ACCEPT_INVALID malformed queries, addresses, missing companies and the operator organization are refused", async (t) => {
  const organization = await company("invalid-company");
  const owner = await principal("invalid-owner", [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const http = await browser(t, [owner, rootAdmin]);
  for (const query of ["?role=", "?role=org-owner&role=recruiter", "?page=1", "?role=org-owner&x=1"]) await unchanged([organization.id], [owner], () => http.request(owner, `/organization/${organization.id}${query}`), 400, /We couldn’t complete that request\./);
  await unchanged([organization.id], [owner], () => http.request(owner, `/organization/${encodeURIComponent(`${organization.id} space`)}`), 404, /This profile isn’t available\./);
  await unchanged([organization.id], [owner], () => http.request(owner, `/organization/overview-accept-missing-${randomUUID()}`), 404, /This profile isn’t available\./);
  await unchanged([organization.id], [owner], () => http.request(rootAdmin, `/organization/${OPERATOR_ORG}?role=admin`), 404, /This profile isn’t available\./);
});

test("OVERVIEW_ACCEPT_DENIED signed-out and unrelated callers see no company profile and store nothing", async (t) => {
  const organization = await company("denied-company");
  const owner = await principal("denied-owner", [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const zero = await principal("denied-zero");
  const second = await company("denied-second-company");
  const secondOwner = await principal("denied-second-owner", [{ orgId: second.id, role: "org-owner", scope: "self" }]);
  const candidate = await principal("denied-candidate", [{ orgId: organization.id, role: "candidate", scope: "self" }]);
  const ids = [organization.id, second.id], people = [owner, zero, secondOwner, candidate];
  const http = await browser(t, people);
  const refused = async (caller: string | undefined, path: string, status: number, message: RegExp) => {
    const response = await unchanged(ids, people, () => http.request(caller, path), status, message);
    const html = await response.text();
    for (const hiddenName of [organization.name, second.name]) assert.doesNotMatch(html, new RegExp(hiddenName));
  };
  await refused(undefined, `/organization/${organization.id}`, 401, /Let’s get you signed in\./);
  for (const caller of [zero, secondOwner, candidate]) await refused(caller, `/organization/${organization.id}`, 404, /This profile isn’t available\./);
  await refused(owner, `/organization/${second.id}`, 404, /This profile isn’t available\./);
});
