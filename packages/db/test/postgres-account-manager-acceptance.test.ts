import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { organizationAuditRef, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const COOKIE = "__Host-studenthub_session";
const key = Buffer.alloc(32, 87).toString("base64");
let pool: pg.Pool;
let operatorAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  const operator = DEFAULT_OPERATOR_ORG_IDS[0]!;
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub operator',NULL) ON CONFLICT (id) DO NOTHING", [operator]);
  const existing = await pool.query<{ principal_id: string }>("SELECT principal_id FROM grants WHERE org_id=$1 AND role='admin' ORDER BY principal_id LIMIT 1", [operator]);
  if (existing.rows[0]) {
    operatorAdmin = existing.rows[0].principal_id;
  } else {
    operatorAdmin = `amac-admin-${randomUUID()}`;
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [operatorAdmin, `Synthetic Operator ${operatorAdmin}`]);
    await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES($1,$2,'admin','subtree')", [operatorAdmin, operator]);
  }
  assert.deepEqual((await pool.query("SELECT org_id,role,scope FROM grants WHERE principal_id=$1 ORDER BY org_id,role,scope", [operatorAdmin])).rows,
    [{ org_id: operator, role: "admin", scope: "subtree" }], "the operator principal has only the production-shaped operator grant");
});
after(async () => pool?.end());

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Stored = { managers: unknown[]; events: unknown[]; audit: unknown[] };

async function fixture(t: TestContext) {
  const suffix = randomUUID();
  const operator = DEFAULT_OPERATOR_ORG_IDS[0]!;
  const company = `amac-company-${suffix}`;
  const otherCompany = `amac-other-${randomUUID()}`;
  const admin = operatorAdmin;
  const staff = `amac-staff-${randomUUID()}`;
  const secondStaff = `amac-staff-${randomUUID()}`;
  const outsider = `amac-outsider-${randomUUID()}`;
  const names = {
    company: `Synthetic Company ${suffix}`,
    staff: `! AMACCEPT Manager ${suffix}`,
    secondStaff: `! AMACCEPT Colleague ${suffix}`,
  };
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,$2,$3),($4,$5,NULL)", [company, names.company, operator, otherCompany, `Synthetic Other ${suffix}`]);
  await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2),($3,$4),($5,$6)", [
    staff, names.staff, secondStaff, names.secondStaff, outsider, `Synthetic Outsider ${suffix}`,
  ]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES($1,$3,'staff','subtree'),($2,$3,'staff','subtree'),($1,$4,'staff','self'),($2,$4,'staff','self')", [staff, secondStaff, company, operator]);

  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const session = async (principal: string) => {
    const id = randomUUID().replaceAll("-", "").padEnd(43, "x").slice(0, 43);
    await sessions.sessions.put({ id, personId: principal });
    return id;
  };
  const adminSession = await session(admin);
  const staffSession = await session(staff);
  const secondStaffSession = await session(secondStaff);
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL,
    OIDC_ISSUER: "https://identity.test.invalid/",
    OIDC_CLIENT_ID: "synthetic-account-manager",
    OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
    SAFE_WRITE_SIGNING_KEY: key,
  })!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.close();
    await sessions.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { operator, company, otherCompany, admin, staff, secondStaff, outsider, names, adminSession, staffSession, secondStaffSession, session, base };
}

const headers = (session?: string, extra: Record<string, string> = {}) => ({
  accept: "text/html",
  ...(session ? { cookie: `${COOKIE}=${session}` } : {}),
  ...extra,
});

async function get(f: Fixture, path: string, session: string) {
  return fetch(f.base + path, { headers: headers(session) });
}

async function post(f: Fixture, path: string, session: string | undefined, body: URLSearchParams, extra: Record<string, string> = {}) {
  return fetch(f.base + path, {
    method: "POST",
    headers: headers(session, { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, ...extra }),
    body,
    redirect: "manual",
  });
}

function formFrom(html: string, action: string): URLSearchParams {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]+action="${escaped}"[^>]*>([\\s\\S]*?)</form>`).exec(html);
  assert.ok(match, `form ${action} is rendered`);
  const values = new URLSearchParams();
  for (const input of match[1]!.matchAll(/<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"[^>]*>/g)) {
    values.append(input[1]!, input[2]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&"));
  }
  return values;
}

async function card(f: Fixture, session = f.adminSession) {
  const response = await get(f, `/workspace?${new URLSearchParams({ org_id: f.company, role: "admin" })}`, session);
  assert.equal(response.status, 200);
  return response.text();
}

async function preview(f: Fixture, session = f.adminSession, value = f.staff) {
  return post(f, "/workspace/account-manager/preview", session, new URLSearchParams({ orgId: f.company, value }));
}

async function previewForm(f: Fixture, session = f.adminSession, value = f.staff) {
  const response = await preview(f, session, value);
  assert.equal(response.status, 200);
  const html = await response.text();
  return { html, form: formFrom(html, "/workspace/account-manager/confirm") };
}

async function stored(orgId: string): Promise<Stored> {
  const managers = (await pool.query("SELECT org_id,principal_id FROM organization_account_managers WHERE org_id=$1 ORDER BY org_id", [orgId])).rows;
  const events = (await pool.query("SELECT org_id,receipt_ref,from_principal_id,to_principal_id FROM organization_account_manager_events WHERE org_id=$1 ORDER BY id", [orgId])).rows;
  const audit = (await pool.query("SELECT request_ref,operation,target_org_refs,before_summary,after_summary FROM authorization_mutation_audit WHERE $1=ANY(target_org_refs) ORDER BY id", [organizationAuditRef(orgId)])).rows;
  return { managers, events, audit };
}

test("AMACCEPT_PREVIEW_STORES_NOTHING operator card offers eligible staff and browser preview stores nothing", async (t) => {
  const f = await fixture(t);
  const html = await card(f);
  const form = formFrom(html, "/workspace/account-manager/preview");
  assert.equal(form.get("orgId"), f.company);
  assert.match(html, new RegExp(`<option value="${f.staff}"[^>]*>${f.names.staff}</option>`));
  const before = await stored(f.company);
  form.set("value", f.staff);
  const response = await post(f, "/workspace/account-manager/preview", f.adminSession, form);
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /No account manager/);
  assert.match(page, new RegExp(f.names.staff));
  assert.deepEqual(await stored(f.company), before);
});

test("AMACCEPT_CONFIRM_ONCE rendered confirm commits one manager and event and the card reads both", async (t) => {
  const f = await fixture(t);
  const rendered = await previewForm(f);
  assert.deepEqual([...rendered.form.keys()].sort(), ["orgId", "token.changeSetDigest", "token.expectedBeforeDigest", "token.expiresAt", "token.issuedAt", "token.mac", "token.principalRef", "token.tokenId", "value"].sort());
  const response = await post(f, "/workspace/account-manager/confirm", f.adminSession, rendered.form);
  assert.equal(response.status, 303);
  const state = await stored(f.company);
  assert.deepEqual(state.managers, [{ org_id: f.company, principal_id: f.staff }]);
  assert.equal(state.events.length, 1);
  assert.equal((state.events[0] as { from_principal_id: string | null }).from_principal_id, null);
  assert.equal((state.events[0] as { to_principal_id: string }).to_principal_id, f.staff);
  assert.deepEqual((await pool.query("SELECT org_id FROM organization_account_manager_events WHERE org_id=ANY($1::text[]) ORDER BY org_id", [[f.company, f.otherCompany]])).rows, [{ org_id: f.company }]);
  const page = await card(f);
  assert.match(page, new RegExp(f.names.staff));
  assert.match(page, new RegExp(`None → ${f.names.staff}`));
  assert.equal((page.match(new RegExp(`None → ${f.names.staff}`, "g")) ?? []).length, 1);
});

test("AMACCEPT_DIRECTORY_ME assigned manager sees the company and eligible unassigned colleague does not", async (t) => {
  const f = await fixture(t);
  const rendered = await previewForm(f);
  assert.equal((await post(f, "/workspace/account-manager/confirm", f.adminSession, rendered.form)).status, 303);
  const path = `/workspace/companies?${new URLSearchParams({ org_id: f.operator, role: "staff", manager: "me" })}`;
  const mine = await get(f, path, f.staffSession);
  assert.equal(mine.status, 200);
  assert.match(await mine.text(), new RegExp(`<tbody>[\\s\\S]*>${f.names.company}</a>`));
  const theirs = await get(f, path, f.secondStaffSession);
  assert.equal(theirs.status, 200);
  assert.match(await theirs.text(), /No companies match these filters/);
  assert.deepEqual((await pool.query("SELECT org_id,principal_id FROM organization_account_managers WHERE org_id=$1", [f.company])).rows, [{ org_id: f.company, principal_id: f.staff }]);
});

test("AMACCEPT_DENIED_SCOPE out-of-scope admin and signed-out writes are refused without state changes", async (t) => {
  const f = await fixture(t);
  const denied = `amac-denied-${randomUUID()}`;
  await pool.query("INSERT INTO principals(id,display_name) VALUES($1,'Synthetic denied admin')", [denied]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES($1,$2,'admin','subtree')", [denied, f.otherCompany]);
  const deniedSession = await f.session(denied);
  const validConfirm = (await previewForm(f)).form;
  for (const session of [deniedSession, undefined]) {
    const beforePreview = await stored(f.company);
    const refusedPreview = await post(f, "/workspace/account-manager/preview", session, new URLSearchParams({ orgId: f.company, value: f.staff }));
    assert.equal(refusedPreview.status, session ? 404 : 401);
    assert.match(refusedPreview.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await refusedPreview.text(), session ? /no longer available/ : /get you signed in/);
    assert.deepEqual(await stored(f.company), beforePreview);
    const beforeConfirm = await stored(f.company);
    const refusedConfirm = await post(f, "/workspace/account-manager/confirm", session, validConfirm);
    assert.equal(refusedConfirm.status, session ? 409 : 401);
    assert.match(refusedConfirm.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await refusedConfirm.text(), session ? /The company changed while you were reviewing/ : /get you signed in/,
      session ? "a confirm token issued to the operator is refused for the out-of-scope principal as a principal mismatch" : "a signed-out confirm is refused");
    assert.deepEqual(await stored(f.company), beforeConfirm);
  }
  assert.equal((await preview(f)).status, 200, "the unchanged operator administrator remains allowed");
});

test("AMACCEPT_STALE second preview is stale after the first confirm and stores nothing further", async (t) => {
  const f = await fixture(t);
  const first = await previewForm(f);
  const stale = await previewForm(f);
  assert.equal((await post(f, "/workspace/account-manager/confirm", f.adminSession, first.form)).status, 303);
  const before = await stored(f.company);
  const response = await post(f, "/workspace/account-manager/confirm", f.adminSession, stale.form);
  assert.equal(response.status, 409);
  assert.match(await response.text(), /The company changed while you were reviewing/);
  assert.deepEqual(await stored(f.company), before);
});

test("AMACCEPT_ORIGIN foreign Origin and cross-site preview and confirm are refused without writes", async (t) => {
  const f = await fixture(t);
  const confirm = await previewForm(f);
  const cases: Array<[string, URLSearchParams, Record<string, string>]> = [
    ["/workspace/account-manager/preview", new URLSearchParams({ orgId: f.company, value: f.staff }), { origin: "https://foreign.test.invalid" }],
    ["/workspace/account-manager/preview", new URLSearchParams({ orgId: f.company, value: f.staff }), { "sec-fetch-site": "cross-site" }],
    ["/workspace/account-manager/confirm", confirm.form, { origin: "https://foreign.test.invalid" }],
    ["/workspace/account-manager/confirm", confirm.form, { "sec-fetch-site": "cross-site" }],
  ];
  for (const [path, body, extra] of cases) {
    const before = await stored(f.company);
    const response = await post(f, path, f.adminSession, body, extra);
    assert.equal(response.status, 403);
    assert.match(await response.text(), /wasn’t changed/);
    assert.deepEqual(await stored(f.company), before);
  }
});

test("AMACCEPT_INELIGIBLE person without a covering staff or admin grant is refused at preview without writes", async (t) => {
  const f = await fixture(t);
  const before = await stored(f.company);
  const response = await preview(f, f.adminSession, f.outsider);
  assert.notEqual(response.status, 200);
  assert.match(await response.text(), /wasn’t changed/);
  assert.deepEqual(await stored(f.company), before);
});
