import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const PATH = "/communications/campaigns";
const ORIGIN = "https://studenthub-campaigns.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

type Grant = { orgId: string; role: "admin" | "staff"; scope: "self" | "subtree" };
type Values = { utmSource: string; utmMedium: string; utmCampaign: string; utmContent?: string; utmTerm?: string; investment: string };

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
  rootAdmin = held?.principal_id ?? await principal("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => { await pool.end(); });

async function principal(prefix: string, grants: Grant[] = []): Promise<string> {
  const id = `campaign-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string): Promise<string> {
  const id = `campaign-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}

async function staff(prefix: string, scope: "self" | "subtree" = "subtree") {
  return principal(prefix, [{ orgId: OPERATOR_ORG, role: "staff", scope }]);
}

async function state(ids: string[]) {
  if (!ids.length) return [];
  return (await pool.query(
    `SELECT id,utm_source,utm_medium,utm_campaign,utm_content,utm_term,investment::text,
            created_by_principal_id,created_at,updated_at,retired_at
       FROM marketing_campaigns WHERE id=ANY($1::uuid[]) ORDER BY id`, [ids],
  )).rows;
}

async function stateForCampaigns(campaigns: string[]) {
  return (await pool.query(
    `SELECT id,utm_source,utm_medium,utm_campaign,utm_content,utm_term,investment::text,
            created_by_principal_id,created_at,updated_at,retired_at
       FROM marketing_campaigns WHERE utm_campaign=ANY($1::text[]) ORDER BY id`, [campaigns],
  )).rows;
}

async function idFor(campaign: string): Promise<string> {
  const rows = (await pool.query<{ id: string }>("SELECT id FROM marketing_campaigns WHERE utm_campaign=$1 ORDER BY created_at DESC", [campaign])).rows;
  assert.equal(rows.length, 1);
  return rows[0]!.id;
}

function decode(value: string) {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function campaignRow(page: string, campaign: string): string {
  const rows = [...page.matchAll(/<tr[^>]*>[^]*?<\/tr>/g)].map(match => match[0]);
  const matches = rows.filter(row => row.includes(campaign));
  assert.equal(matches.length, 1, `one row for ${campaign} is rendered`);
  return matches[0]!;
}

function form(page: string, action: "create" | "update" | "retire", campaign?: string): URLSearchParams {
  const scope = campaign ? campaignRow(page, campaign) : page;
  const forms = [...scope.matchAll(/<form method="post" action="\/communications\/campaigns">([^]*?)<\/form>/g)];
  const markup = forms.map(m => m[1]!).find(m => new RegExp(`name="action" value="${action}"`).test(m));
  assert.ok(markup, `${action} form is rendered`);
  const values = new URLSearchParams();
  for (const input of markup.matchAll(/<input ([^>]+)>/g)) {
    const name = input[1]!.match(/name="([^"]+)"/)?.[1];
    if (name) values.set(name, decode(input[1]!.match(/value="([^"]*)"/)?.[1] ?? ""));
  }
  return values;
}

function fresh(prefix: string): Values {
  const suffix = randomUUID();
  return { utmSource: `${prefix}-source-${suffix}`, utmMedium: `${prefix}-medium-${suffix}`, utmCampaign: `${prefix}-campaign-${suffix}`, utmContent: "synthetic-content", utmTerm: "synthetic-term", investment: "12.5" };
}

function type(fields: URLSearchParams, values: Values) {
  for (const [key, value] of Object.entries(values)) fields.set(key, value);
  return fields;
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
    DATABASE_URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-campaigns",
    OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
    SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64"),
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (personId: string | undefined, accept = "text/html") => fetch(base + PATH, { headers: { accept, ...(personId ? { cookie: cookies.get(personId)! } : {}) } });
  const post = (personId: string | undefined, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + PATH, {
    method: "POST", redirect: "manual", headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded", ...(personId ? { cookie: cookies.get(personId)! } : {}), ...headers }, body,
  });
  return { get, post };
}

async function page(http: Awaited<ReturnType<typeof browser>>, personId: string) {
  const response = await http.get(personId); const text = await response.text(); assert.equal(response.status, 200); return text;
}

async function create(http: Awaited<ReturnType<typeof browser>>, personId: string, values: Values) {
  const fields = type(form(await page(http, personId), "create"), values);
  const response = await http.post(personId, fields);
  return { response, fields };
}

test("CAMPAIGN_ACCEPT_CREATE operator staff creates a campaign through the real gateway and PostgreSQL store", async t => {
  const operator = await staff("create"); const http = await browser(t, [operator]);
  const first = await http.get(operator); const firstPage = await first.text();
  assert.equal(first.status, 200); assert.match(firstPage, /Marketing campaigns/); assert.match(firstPage, /New campaign/);
  const values = fresh("create"); const made = await http.post(operator, type(form(firstPage, "create"), values));
  assert.equal(made.status, 303); assert.equal(made.headers.get("location"), PATH);
  const shown = await page(http, operator); const shownRow = campaignRow(shown, values.utmCampaign); form(shown, "update", values.utmCampaign); assert.match(shownRow, /12\.500/);
  const id = await idFor(values.utmCampaign); const rows = await state([id]);
  assert.deepEqual(rows.map(({ created_at: _c, updated_at: _u, ...row }) => row), [{ id, utm_source: values.utmSource, utm_medium: values.utmMedium,
    utm_campaign: values.utmCampaign, utm_content: values.utmContent, utm_term: values.utmTerm, investment: "12.500",
    created_by_principal_id: operator, retired_at: null }]);
  const json = await http.get(operator, "application/json"); assert.equal(json.status, 200);
  const record = (await json.json() as { campaigns: Array<Record<string, unknown>> }).campaigns.find(c => c.id === id);
  assert.deepEqual(record, { id, utmSource: values.utmSource, utmMedium: values.utmMedium, utmCampaign: values.utmCampaign,
    utmContent: values.utmContent, utmTerm: values.utmTerm, investment: "12.500", retired: false, clicks: { recent: 0, total: 0 } });
});

test("CAMPAIGN_ACCEPT_EDIT_RETIRE root admin edits and retires a staff-created campaign", async t => {
  const operator = await staff("edit"); const http = await browser(t, [operator, rootAdmin]); const values = fresh("edit");
  assert.equal((await create(http, operator, values)).response.status, 303); const id = await idFor(values.utmCampaign); const original = (await state([id]))[0]!;
  const adminPage = await page(http, rootAdmin); const oldEdit = form(adminPage, "update", values.utmCampaign); const changed = fresh("edited");
  await new Promise(resolve => setTimeout(resolve, 10));
  const edited = await http.post(rootAdmin, type(new URLSearchParams(oldEdit), changed)); assert.equal(edited.status, 303);
  const afterEdit = (await state([id]))[0]!; assert.equal(afterEdit.created_by_principal_id, original.created_by_principal_id); assert.deepEqual(afterEdit.created_at, original.created_at);
  assert.ok(afterEdit.updated_at > original.updated_at);
  assert.deepEqual({ ...afterEdit, created_at: original.created_at, updated_at: original.updated_at }, {
    ...original, utm_source: changed.utmSource, utm_medium: changed.utmMedium, utm_campaign: changed.utmCampaign,
    utm_content: changed.utmContent, utm_term: changed.utmTerm, investment: "12.500",
  });
  const editedPage = await page(http, rootAdmin); const retired = await http.post(rootAdmin, form(editedPage, "retire", changed.utmCampaign)); assert.equal(retired.status, 303);
  const afterRetire = (await state([id]))[0]!; assert.ok(afterRetire.retired_at); const finalPage = await page(http, rootAdmin);
  const row = campaignRow(finalPage, changed.utmCampaign); assert.match(row, /Retired/); assert.doesNotMatch(row, /<summary>Edit/);
  const beforeReplay = await state([id]); const replay = await http.post(rootAdmin, type(oldEdit, changed)); const replayPage = await replay.text();
  assert.equal(replay.status, 400); assert.match(replayPage, /That campaign has been retired and cannot change\./); assert.deepEqual(await state([id]), beforeReplay);
});

test("CAMPAIGN_ACCEPT_DUPLICATE duplicate live UTM values are refused atomically and reusable after retirement", async t => {
  const operator = await staff("duplicate"); const http = await browser(t, [operator]); const values = fresh("duplicate");
  assert.equal((await create(http, operator, values)).response.status, 303); const firstId = await idFor(values.utmCampaign);
  const before = await state([firstId]); const duplicate = (await create(http, operator, values)).response; assert.equal(duplicate.status, 400); assert.match(await duplicate.text(), /A live campaign already has those UTM values\./); assert.deepEqual(await state([firstId]), before);
  const concurrent = fresh("concurrent"); const rendered = await page(http, operator); const bodies = [0, 1].map(() => type(form(rendered, "create"), concurrent));
  const responses = await Promise.all(bodies.map(body => http.post(operator, body))); assert.deepEqual(responses.map(r => r.status).sort(), [303, 400]);
  assert.match(await responses.find(r => r.status === 400)!.text(), /A live campaign already has those UTM values\./);
  const concurrentId = await idFor(concurrent.utmCampaign); assert.equal((await state([concurrentId])).length, 1);
  const retire = await http.post(operator, form(await page(http, operator), "retire", values.utmCampaign)); assert.equal(retire.status, 303);
  assert.equal((await create(http, operator, values)).response.status, 303);
  assert.equal((await pool.query("SELECT 1 FROM marketing_campaigns WHERE utm_campaign=$1", [values.utmCampaign])).rowCount, 2);
});

test("CAMPAIGN_ACCEPT_INVALID invalid campaign forms are refused without stored changes", async t => {
  const operator = await staff("invalid"); const http = await browser(t, [operator]); const base = fresh("invalid"); const rendered = await page(http, operator);
  const cases: Array<[URLSearchParams, RegExp]> = [
    [type(form(rendered, "create"), { ...base, utmCampaign: "" }), /The campaign is required and must be at most 100 characters\./],
    [type(form(rendered, "create"), { ...base, utmCampaign: `${base.utmCampaign}-negative`, investment: "-1" }), /The investment must be a number with at most 9 digits and 3 decimal places, and cannot be negative\./],
  ];
  const ownCampaigns = [base.utmCampaign, `${base.utmCampaign}-negative`];
  for (const [body, message] of cases) { const before = await stateForCampaigns(ownCampaigns); const response = await http.post(operator, body); assert.equal(response.status, 400); assert.match(await response.text(), message); assert.deepEqual(await stateForCampaigns(ownCampaigns), before); }
  const unknown = type(form(rendered, "create"), base); unknown.set("action", "update"); unknown.set("id", randomUUID());
  let before = await stateForCampaigns(ownCampaigns); let response = await http.post(operator, unknown); assert.equal(response.status, 400); assert.match(await response.text(), /That campaign no longer exists\./); assert.deepEqual(await stateForCampaigns(ownCampaigns), before);
  const extra = type(form(rendered, "create"), base); extra.set("extra", "synthetic"); before = await stateForCampaigns(ownCampaigns); response = await http.post(operator, extra);
  assert.equal(response.status, 400); assert.deepEqual(await response.json(), { status: "invalid", field: "form" }); assert.deepEqual(await stateForCampaigns(ownCampaigns), before);
});

test("CAMPAIGN_ACCEPT_DENIED non-operator callers get not found before every campaign operation", async t => {
  const operator = await staff("denied-owner"); const zero = await principal("denied-zero"); const child = await company("denied-company");
  const childAdmin = await principal("denied-admin", [{ orgId: child, role: "admin", scope: "subtree" }]); const selfStaff = await staff("denied-self", "self");
  const http = await browser(t, [operator, zero, childAdmin, selfStaff]); const values = fresh("denied"); assert.equal((await create(http, operator, values)).response.status, 303);
  await idFor(values.utmCampaign); const ownerPage = await page(http, operator); const attempted = fresh("denied-attempt"); const createBody = type(form(ownerPage, "create"), attempted); const retireBody = form(ownerPage, "retire", values.utmCampaign);
  for (const caller of [undefined, zero, childAdmin, selfStaff]) {
    for (const request of [() => http.get(caller), () => http.post(caller, new URLSearchParams(createBody)), () => http.post(caller, new URLSearchParams(retireBody))]) {
      const before = await stateForCampaigns([values.utmCampaign, attempted.utmCampaign]); const response = await request(); const answer = await response.text(); assert.equal(response.status, 404); assert.match(answer, /Not found/); assert.notEqual(response.status, 401); assert.notEqual(response.status, 403); assert.deepEqual(await stateForCampaigns([values.utmCampaign, attempted.utmCampaign]), before);
    }
  }
});

test("CAMPAIGN_ACCEPT_ORIGIN operator requests from foreign origins are refused after the staff check", async t => {
  const operator = await staff("origin"); const http = await browser(t, [operator]); const values = fresh("origin"); const createBody = type(form(await page(http, operator), "create"), values);
  const hostileHeaders: Record<string, string>[] = [{ origin: "https://foreign.test.invalid" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of hostileHeaders) {
    const response = await http.post(operator, new URLSearchParams(createBody), headers); assert.equal(response.status, 403); assert.deepEqual(await response.json(), { status: "forbidden" }); assert.deepEqual(await stateForCampaigns([values.utmCampaign]), []);
  }
  assert.equal((await http.post(operator, createBody)).status, 303); const id = await idFor(values.utmCampaign); const retireBody = form(await page(http, operator), "retire", values.utmCampaign);
  for (const headers of hostileHeaders) {
    const before = await state([id]); const response = await http.post(operator, new URLSearchParams(retireBody), headers); assert.equal(response.status, 403); assert.deepEqual(await response.json(), { status: "forbidden" }); assert.deepEqual(await state([id]), before);
  }
});
