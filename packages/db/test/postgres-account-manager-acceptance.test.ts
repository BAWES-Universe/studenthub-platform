import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationAuditRef, PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-account-manager.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await pool.query(
    "INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING",
    [OPERATOR_ORG],
  );
  rootAdmin = (await pool.query<{ principal_id: string }>(
    "SELECT principal_id FROM grants WHERE org_id=$1 AND role='admin' AND scope='subtree' LIMIT 1",
    [OPERATOR_ORG],
  )).rows[0]?.principal_id ?? await principal("root-admin", "Root Admin", [
    { orgId: OPERATOR_ORG, role: "admin", scope: "subtree" },
  ]);
});

after(async () => {
  await pool.end();
});

type Grant = { orgId: string; role: "admin" | "staff"; scope: "self" | "subtree" };

async function principal(prefix: string, displayName: string, grants: Grant[] = []): Promise<string> {
  const id = `amac-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({
    id, displayName, email: `${id}@example.invalid`, pbuuids: [],
  }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string): Promise<{ id: string; name: string }> {
  const id = `amac-${prefix}-${randomUUID()}`;
  const name = `Synthetic ${prefix} ${id.slice(-8)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR_ORG }));
  return { id, name };
}

async function state(orgId: string) {
  const [managers, events, audit] = await Promise.all([
    pool.query("SELECT org_id,principal_id FROM organization_account_managers WHERE org_id=$1 ORDER BY org_id", [orgId]),
    pool.query("SELECT org_id,receipt_ref,from_principal_id,to_principal_id FROM organization_account_manager_events WHERE org_id=$1 ORDER BY id", [orgId]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs,before_summary,after_summary FROM authorization_mutation_audit WHERE $1=ANY(target_org_refs) ORDER BY id", [organizationAuditRef(orgId)]),
  ]);
  return { managers: managers.rows, events: events.rows, audit: audit.rows };
}

function hidden(page: string): URLSearchParams {
  const values = new URLSearchParams();
  for (const match of page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    values.set(match[1]!, match[2]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  }
  return values;
}

async function assignments(orgIds: string[]) {
  const [managers, events] = await Promise.all([
    pool.query("SELECT org_id,principal_id FROM organization_account_managers WHERE org_id=ANY($1) ORDER BY org_id", [orgIds]),
    pool.query("SELECT org_id,receipt_ref,from_principal_id,to_principal_id FROM organization_account_manager_events WHERE org_id=ANY($1) ORDER BY id", [orgIds]),
  ]);
  return { managers: managers.rows, events: events.rows };
}

async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const cookies = new Map<string, string>();
  for (const personId of people) {
    const sessionId = randomUUID().replaceAll("-", "").padEnd(43, "x");
    await sessions.sessions.put({ id: sessionId, personId });
    cookies.set(personId, `__Host-studenthub_session=${sessionId}`);
  }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL,
    OIDC_ISSUER: "https://identity.test.invalid/",
    OIDC_CLIENT_ID: "synthetic-account-manager",
    OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
    SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (personId: string, path: string) => fetch(base + path, {
    headers: { ...HTML, cookie: cookies.get(personId)! },
  });
  const post = (personId: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...HTML,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
      ...(personId ? { cookie: cookies.get(personId)! } : {}),
      ...headers,
    },
    body,
  });
  return { get, post };
}

async function journeyFixture(t: TestContext, prefix: string) {
  const organization = await company(prefix);
  const staff = await principal(`${prefix}-staff`, "Amina Synthetic", [
    { orgId: organization.id, role: "staff", scope: "self" },
  ]);
  const second = await principal(`${prefix}-second`, "Basma Synthetic", [
    { orgId: organization.id, role: "staff", scope: "self" },
  ]);
  const http = await browser(t, [rootAdmin, staff, second]);
  const previewFields = new URLSearchParams({ orgId: organization.id, value: staff });
  return { organization, staff, second, http, previewFields };
}

test("AMACCEPT_PREVIEW_STORES_NOTHING real card preview is derived and leaves PostgreSQL unchanged", async (t) => {
  const f = await journeyFixture(t, "preview");
  const card = await f.http.get(rootAdmin, `/workspace?org_id=${encodeURIComponent(f.organization.id)}&role=admin`);
  const cardPage = await card.text();
  assert.equal(card.status, 200);
  assert.match(cardPage, /action="\/workspace\/account-manager\/preview"/);
  assert.match(cardPage, new RegExp(`<option value="${f.staff}">Amina Synthetic</option>`));
  const before = await state(f.organization.id);
  const preview = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  const page = await preview.text();
  assert.equal(preview.status, 200);
  assert.match(page, /No account manager<\/strong> → <strong>Amina Synthetic/);
  assert.deepEqual(await state(f.organization.id), before);
});

test("AMACCEPT_CONFIRM_ONCE rendered confirm commits one manager and one history row", async (t) => {
  const f = await journeyFixture(t, "confirm");
  const untouchedCompany = await company("confirm-untouched");
  const fixtureOrgIds = [f.organization.id, untouchedCompany.id];
  const preview = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  assert.equal(preview.status, 200);
  const confirmFields = hidden(await preview.text());
  assert.deepEqual([...confirmFields.keys()].sort(), [
    "orgId", "token.changeSetDigest", "token.expectedBeforeDigest", "token.expiresAt", "token.issuedAt",
    "token.mac", "token.principalRef", "token.tokenId", "value",
  ]);
  const beforeAll = await assignments(fixtureOrgIds);
  const beforeOrg = await state(f.organization.id);
  const confirm = await f.http.post(rootAdmin, "/workspace/account-manager/confirm", confirmFields);
  assert.equal(confirm.status, 303);
  assert.equal(confirm.headers.get("location"), `/workspace?org_id=${f.organization.id}&role=admin`);
  const stored = await state(f.organization.id);
  assert.deepEqual(stored.managers, [{ org_id: f.organization.id, principal_id: f.staff }]);
  assert.equal(stored.events.length, 1);
  assert.deepEqual({ ...stored.events[0], receipt_ref: "receipt" }, {
    org_id: f.organization.id, receipt_ref: "receipt", from_principal_id: null, to_principal_id: f.staff,
  });
  // The fixture's own staff grants already audit this organization; the confirm adds exactly one row after them.
  assert.deepEqual(stored.audit.slice(0, -1), beforeOrg.audit, "the confirm leaves earlier audit rows untouched");
  assert.equal(stored.audit.length, beforeOrg.audit.length + 1, "the confirm writes one audit row");
  assert.deepEqual(
    { operation: stored.audit.at(-1)!.operation, request_ref: stored.audit.at(-1)!.request_ref },
    { operation: "organization.account_manager.safe_write", request_ref: stored.events[0]!.receipt_ref },
    "the new audit row is the account-manager write that carries the history row's receipt",
  );
  const afterAll = await assignments(fixtureOrgIds);
  assert.deepEqual(
    afterAll.managers.filter((row) => row.org_id !== f.organization.id),
    beforeAll.managers,
    "no account-manager row is added for any other organization",
  );
  assert.deepEqual(
    afterAll.managers.filter((row) => row.org_id === f.organization.id),
    [{ org_id: f.organization.id, principal_id: f.staff }],
  );
  assert.deepEqual(afterAll.events.slice(0, -1), beforeAll.events, "no history row is added for any other organization");
  assert.deepEqual(afterAll.events.at(-1), stored.events[0]);
  const card = await f.http.get(rootAdmin, confirm.headers.get("location")!);
  const page = await card.text();
  assert.equal(card.status, 200);
  assert.match(page, /<dt>Account manager<\/dt><dd>Amina Synthetic<\/dd>/);
  assert.match(page, /<h3 id="manager-history-title">Account manager history<\/h3>[\s\S]*<li>None → Amina Synthetic/);
  assert.equal((page.match(/<li>None → Amina Synthetic/g) ?? []).length, 1);
});

test("AMACCEPT_DIRECTORY_ME manager Me filter agrees with the stored assignment", async (t) => {
  const f = await journeyFixture(t, "directory");
  // The directory is rooted at the operator organization, as the production staff list is.
  await authz.grantMany(f.staff, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
  await authz.grantMany(f.second, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
  const preview = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  const confirm = await f.http.post(rootAdmin, "/workspace/account-manager/confirm", hidden(await preview.text()));
  assert.equal(confirm.status, 303);
  const path = `/workspace/companies?org_id=${OPERATOR_ORG}&role=staff&manager=me`;
  const mine = await f.http.get(f.staff, path);
  const minePage = await mine.text();
  assert.equal(mine.status, 200);
  assert.match(minePage, new RegExp(`>${f.organization.name}<`));
  const other = await f.http.get(f.second, path);
  const otherPage = await other.text();
  assert.equal(other.status, 200);
  assert.doesNotMatch(otherPage, new RegExp(`>${f.organization.name}<`));
  assert.deepEqual((await state(f.organization.id)).managers, [{ org_id: f.organization.id, principal_id: f.staff }]);
});

test("AMACCEPT_DENIED_SCOPE out-of-scope and signed-out writes are refused without storage", async (t) => {
  const f = await journeyFixture(t, "denied");
  const otherCompany = await company("denied-other");
  const denied = await principal("denied-admin", "Out Of Scope Admin", [
    { orgId: otherCompany.id, role: "admin", scope: "subtree" },
  ]);
  const deniedHttp = await browser(t, [denied]);
  let before = await state(f.organization.id);
  const deniedPreview = await deniedHttp.post(denied, "/workspace/account-manager/preview", f.previewFields);
  const deniedPreviewPage = await deniedPreview.text();
  assert.equal(deniedPreview.status, 404);
  assert.match(deniedPreviewPage, /This company is no longer available to you/);
  assert.deepEqual(await state(f.organization.id), before);

  const allowedPreview = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  const operatorToken = hidden(await allowedPreview.text());
  before = await state(f.organization.id);
  // The confirm half proves that the rendered safe-write token is bound to its principal.
  const deniedConfirm = await deniedHttp.post(denied, "/workspace/account-manager/confirm", operatorToken);
  const deniedConfirmPage = await deniedConfirm.text();
  assert.equal(deniedConfirm.status, 409);
  assert.match(deniedConfirmPage, /The company changed while you were reviewing/);
  assert.deepEqual(await state(f.organization.id), before);

  before = await state(f.organization.id);
  const signedOut = await f.http.post(undefined, "/workspace/account-manager/preview", f.previewFields);
  const signedOutPage = await signedOut.text();
  assert.equal(signedOut.status, 401);
  assert.match(signedOutPage, /Sign in/);
  assert.deepEqual(await state(f.organization.id), before);

  const stillAllowed = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  assert.equal(stillAllowed.status, 200);
});

test("AMACCEPT_STALE second preview is stale after the first confirm and changes nothing", async (t) => {
  const f = await journeyFixture(t, "stale");
  const first = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  const second = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await f.http.post(rootAdmin, "/workspace/account-manager/confirm", hidden(await first.text()))).status, 303);
  const before = await state(f.organization.id);
  const stale = await f.http.post(rootAdmin, "/workspace/account-manager/confirm", hidden(await second.text()));
  const page = await stale.text();
  assert.equal(stale.status, 409);
  assert.match(page, /The company changed while you were reviewing/);
  assert.deepEqual(await state(f.organization.id), before);
});

test("AMACCEPT_ORIGIN foreign origin and cross-site preview and confirm are refused without storage", async (t) => {
  const f = await journeyFixture(t, "origin");
  const valid = await f.http.post(rootAdmin, "/workspace/account-manager/preview", f.previewFields);
  const confirmFields = hidden(await valid.text());
  const cases: [string, URLSearchParams, Record<string, string>][] = [
    ["preview foreign", f.previewFields, { origin: "https://foreign.test.invalid" }],
    ["preview cross-site", f.previewFields, { "sec-fetch-site": "cross-site" }],
    ["confirm foreign", confirmFields, { origin: "https://foreign.test.invalid" }],
    ["confirm cross-site", confirmFields, { "sec-fetch-site": "cross-site" }],
  ];
  for (const [name, fields, headers] of cases) {
    const before = await state(f.organization.id);
    const path = name.startsWith("preview") ? "/workspace/account-manager/preview" : "/workspace/account-manager/confirm";
    const response = await f.http.post(rootAdmin, path, fields, headers);
    const page = await response.text();
    assert.equal(response.status, 403, name);
    assert.match(page, /You no longer have permission to make this change/, name);
    assert.deepEqual(await state(f.organization.id), before, name);
  }
});

test("AMACCEPT_INELIGIBLE uncovered person is refused at preview and stores nothing", async (t) => {
  const f = await journeyFixture(t, "ineligible");
  const outsider = await principal("ineligible-outsider", "Synthetic Outsider");
  const before = await state(f.organization.id);
  const response = await f.http.post(rootAdmin, "/workspace/account-manager/preview", new URLSearchParams({
    orgId: f.organization.id, value: outsider,
  }));
  const page = await response.text();
  assert.equal(response.status, 400);
  assert.match(page, /choice is no longer eligible/);
  assert.deepEqual(await state(f.organization.id), before);
});
