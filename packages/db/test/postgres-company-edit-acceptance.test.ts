import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationAuditRef, PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { ORGANIZATION_PROFILE_OPERATION } from "@studenthub/db/organizations";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-edit.test.invalid";
const HTML = { accept: "text/html" };
const FIELDS = ["name_en", "name_ar", "description_en", "description_ar", "website"] as const;
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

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

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner"; scope: "self" | "subtree" };
async function principal(prefix: string, grants: Grant[] = []) {
  const id = `edit-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string) {
  const id = `edit-accept-${prefix}-${randomUUID()}`;
  const name = `Synthetic legal ${prefix} ${id.slice(-8)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR_ORG }));
  return { id, name };
}
async function owner(prefix: string, orgId: string) {
  return principal(prefix, [{ orgId, role: "org-owner", scope: "self" }]);
}
async function state(orgId: string) {
  const [profile, audit] = await Promise.all([
    pool.query("SELECT org_id,name_en,name_ar,description_en,description_ar,website FROM organization_profiles WHERE org_id=$1 ORDER BY org_id", [orgId]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs,before_summary,after_summary FROM authorization_mutation_audit WHERE operation=$1 AND target_org_refs=$2::text[] ORDER BY id", [ORGANIZATION_PROFILE_OPERATION, [organizationAuditRef(orgId)]]),
  ]);
  return { profile: profile.rows, audit: audit.rows };
}

function unescape(value: string) {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
function hidden(form: string) {
  const values = new URLSearchParams();
  for (const match of form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) values.set(match[1]!, unescape(match[2]!));
  return values;
}
function fieldForm(page: string, field: string) {
  const match = new RegExp(`<form[^>]*data-field="${field}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form for ${field}`);
  const values = hidden(match[1]!);
  assert.equal(values.get("field"), field);
  assert.match(match[1]!, /name="value"/);
  return values;
}
function confirmForm(page: string, action: string) {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  return hidden(match[1]!);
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
    DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-edit", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (personId: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(personId ? { cookie: cookies.get(personId)! } : {}) } });
  const post = (personId: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", body: new URLSearchParams(body),
    headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(personId ? { cookie: cookies.get(personId)! } : {}), ...headers },
  });
  return { get, post };
}
type Http = Awaited<ReturnType<typeof browser>>;
const editPath = (orgId: string) => `/organization/${orgId}/edit`;
async function editForm(http: Http, personId: string, orgId: string, field: string) {
  const response = await http.get(personId, editPath(orgId));
  assert.equal(response.status, 200);
  return fieldForm(await response.text(), field);
}
async function review(http: Http, personId: string, orgId: string, field: string, value: string) {
  const form = await editForm(http, personId, orgId, field);
  form.set("value", value);
  const response = await http.post(personId, `${editPath(orgId)}/preview`, form);
  assert.equal(response.status, 200);
  const page = await response.text();
  return { page, form: confirmForm(page, `${editPath(orgId)}/confirm`) };
}
async function assertConflict(response: Response) {
  assert.equal(response.status, 409);
  const page = await response.text();
  assert.match(page, /The change wasn’t saved/);
  assert.match(page, /The company changed while you were reviewing\. Open it again and retry\./);
}
async function assertUnknown(response: Response) {
  assert.equal(response.status, 404);
  assert.match(await response.text(), /This profile isn’t available\./);
}
async function assertInvalid(response: Response) {
  assert.equal(response.status, 400);
  const page = await response.text();
  assert.match(page, /The change wasn’t saved/);
  assert.match(page, /That change can’t be saved\. Check the value and try again\./);
}

test("EDIT_ACCEPT_PREVIEW_STORES_NOTHING owner preview renders the complete journey and stores nothing", async (t) => {
  const org = await company("preview"); const person = await owner("preview-owner", org.id); const http = await browser(t, [person]);
  const response = await http.get(person, editPath(org.id)); const page = await response.text();
  assert.equal(response.status, 200); assert.match(page, /Edit company details/); assert.match(page, new RegExp(org.name));
  assert.equal((page.match(/>Preview change<\/button>/g) ?? []).length, 5);
  for (const field of FIELDS) {
    assert.match(page, new RegExp(`action="${editPath(org.id)}/preview"[^>]*data-field="${field}"`));
    const form = fieldForm(page, field); assert.equal(form.get("field"), field);
  }
  const before = await state(org.id); const value = `Synthetic common ${randomUUID()}`;
  const form = fieldForm(page, "name_en"); form.set("value", value);
  const preview = await http.post(person, `${editPath(org.id)}/preview`, form); const reviewPage = await preview.text();
  assert.equal(preview.status, 200); assert.match(reviewPage, /Review company change/); assert.match(reviewPage, /<dt>Field<\/dt><dd class="field-label">Common name<\/dd>/); assert.match(reviewPage, new RegExp(value)); assert.match(reviewPage, />Save change<\/button>/);
  const confirm = confirmForm(reviewPage, `${editPath(org.id)}/confirm`);
  assert.deepEqual([...confirm.keys()].sort(), ["field", "orgId", "token.changeSetDigest", "token.expectedBeforeDigest", "token.expiresAt", "token.issuedAt", "token.mac", "token.principalRef", "token.tokenId", "value"]);
  assert.equal(confirm.get("orgId"), org.id); assert.equal(confirm.get("field"), "name_en"); assert.equal(confirm.get("value"), value);
  assert.deepEqual(await state(org.id), before);
});

test("EDIT_ACCEPT_CONFIRM_ONCE one save, replay and racing saves produce exactly the allowed writes", async (t) => {
  const org = await company("confirm"); const person = await owner("confirm-owner", org.id); const http = await browser(t, [person]);
  const value = `Synthetic saved ${randomUUID()}`; const first = await review(http, person, org.id, "name_en", value);
  const saved = await http.post(person, `${editPath(org.id)}/confirm`, first.form);
  assert.equal(saved.status, 303); assert.equal(saved.headers.get("location"), `${editPath(org.id)}?saved=name_en`);
  const shown = await http.get(person, saved.headers.get("location")!); const page = await shown.text(); assert.equal(shown.status, 200);
  assert.match(page, /Saved\./); assert.match(page, new RegExp(`Common name[\\s\\S]*${value}`)); assert.match(page, new RegExp(`name="value"[^>]*value="${value}"`));
  let stored = await state(org.id);
  assert.deepEqual(stored.profile, [{ org_id: org.id, name_en: value, name_ar: null, description_en: null, description_ar: null, website: null }]);
  assert.equal(stored.audit.length, 1); assert.deepEqual(stored.audit[0].before_summary, { valuePresent: false }); assert.deepEqual(stored.audit[0].after_summary.fields, ["name_en"]);
  const beforeReplay = await state(org.id); await assertConflict(await http.post(person, `${editPath(org.id)}/confirm`, first.form)); assert.deepEqual(await state(org.id), beforeReplay);
  const description = `Synthetic concurrent ${randomUUID()}`; const raced = await review(http, person, org.id, "description_en", description);
  const results = await Promise.all([http.post(person, `${editPath(org.id)}/confirm`, raced.form), http.post(person, `${editPath(org.id)}/confirm`, raced.form)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [303, 409]); await assertConflict(results.find((result) => result.status === 409)!);
  stored = await state(org.id); assert.equal(stored.audit.length, 2); assert.equal(stored.profile[0].description_en, description); assert.equal(stored.audit.filter((row) => row.after_summary.fields[0] === "description_en").length, 1);
});

test("EDIT_ACCEPT_STALE stale and changed confirm forms cannot overwrite a committed value", async (t) => {
  const org = await company("stale"); const person = await owner("stale-owner", org.id); const http = await browser(t, [person]);
  const a = `https://${randomUUID()}.a.test.invalid`; const b = `https://${randomUUID()}.b.test.invalid`;
  const reviewA = await review(http, person, org.id, "website", a); const reviewB = await review(http, person, org.id, "website", b);
  assert.equal((await http.post(person, `${editPath(org.id)}/confirm`, reviewB.form)).status, 303);
  await assertConflict(await http.post(person, `${editPath(org.id)}/confirm`, reviewA.form));
  let stored = await state(org.id); assert.equal(stored.profile[0].website, b); assert.equal(stored.audit.length, 1);
  const arabic = await review(http, person, org.id, "name_ar", `Synthetic Arabic ${randomUUID()}`);
  arabic.form.set("value", `Synthetic changed ${randomUUID()}`); const beforeChanged = await state(org.id);
  await assertConflict(await http.post(person, `${editPath(org.id)}/confirm`, arabic.form)); assert.deepEqual(await state(org.id), beforeChanged);
});

test("EDIT_ACCEPT_INVALID invalid profile values and unoffered fields store nothing", async (t) => {
  const org = await company("invalid"); const person = await owner("invalid-owner", org.id); const http = await browser(t, [person]);
  const pageResponse = await http.get(person, editPath(org.id)); const page = await pageResponse.text(); assert.equal(pageResponse.status, 200);
  const cases = [["name_en", ` leading-${randomUUID()}`], ["name_en", ""], ["name_en", "x".repeat(256)], ["description_en", "x".repeat(2001)]] as const;
  for (const [field, value] of cases) {
    const form = fieldForm(page, field); form.set("value", value); const beforeState = await state(org.id);
    await assertInvalid(await http.post(person, `${editPath(org.id)}/preview`, form)); assert.deepEqual(await state(org.id), beforeState);
  }
  const illegal = fieldForm(page, "name_en"); illegal.set("field", "legalName"); illegal.set("value", `Synthetic illegal ${randomUUID()}`); const beforeIllegal = await state(org.id);
  await assertInvalid(await http.post(person, `${editPath(org.id)}/preview`, illegal)); assert.deepEqual(await state(org.id), beforeIllegal);
});

test("EDIT_ACCEPT_DENIED signed-out and every non-owner role receive only the shared refusal", async (t) => {
  const org = await company("denied"); const own = await owner("denied-owner", org.id); const zero = await principal("denied-zero");
  const admin = await principal("denied-admin", [{ orgId: org.id, role: "admin", scope: "subtree" }]);
  const staff = await principal("denied-staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
  const otherOrg = await company("denied-other"); const otherOwner = await owner("denied-other-owner", otherOrg.id);
  const http = await browser(t, [own, zero, admin, staff, rootAdmin, otherOwner]); const path = editPath(org.id);
  const pageResponse = await http.get(own, path); const page = await pageResponse.text(); assert.equal(pageResponse.status, 200);
  const preview = fieldForm(page, "name_en"); preview.set("value", `Synthetic denied ${randomUUID()}`);
  const pending = await review(http, own, org.id, "name_en", `Synthetic pending ${randomUUID()}`);
  for (const request of [() => http.get(undefined, path), () => http.post(undefined, `${path}/preview`, preview)]) {
    const beforeState = await state(org.id); const response = await request(); assert.equal(response.status, 401); assert.match(await response.text(), /Let’s get you signed in\./); assert.deepEqual(await state(org.id), beforeState);
  }
  for (const caller of [zero, admin, staff, rootAdmin, otherOwner]) {
    for (const request of [() => http.get(caller, path), () => http.post(caller, `${path}/preview`, preview), () => http.post(caller, `${path}/confirm`, pending.form)]) {
      const beforeState = await state(org.id); await assertUnknown(await request()); assert.deepEqual(await state(org.id), beforeState);
    }
  }
});

test("EDIT_ACCEPT_ORIGIN foreign-origin and cross-site preview and confirm requests store nothing", async (t) => {
  const org = await company("origin"); const person = await owner("origin-owner", org.id); const http = await browser(t, [person]); const path = editPath(org.id);
  const value = `Synthetic origin ${randomUUID()}`; const preview = await editForm(http, person, org.id, "name_en"); preview.set("value", value);
  const pending = await review(http, person, org.id, "name_en", value);
  for (const [requestPath, body, headers] of [[`${path}/preview`, preview, { origin: "https://foreign.test.invalid" }], [`${path}/confirm`, pending.form, { origin: "https://foreign.test.invalid" }], [`${path}/preview`, preview, { "sec-fetch-site": "cross-site" }], [`${path}/confirm`, pending.form, { "sec-fetch-site": "cross-site" }]] as const) {
    const beforeState = await state(org.id); const response = await http.post(person, requestPath, body, headers); const page = await response.text();
    assert.equal(response.status, 403); assert.match(page, /The change wasn’t saved/); assert.match(page, /This change must be made from StudentHub itself\./); assert.deepEqual(await state(org.id), beforeState);
  }
});
