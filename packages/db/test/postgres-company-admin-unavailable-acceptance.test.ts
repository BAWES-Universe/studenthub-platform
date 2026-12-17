import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationAuditRef, PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-06 (company admin, /workspace/companies/:orgId/admin) when parts of it
// are unavailable, on the real gateway over PostgreSQL: a gateway started without the safe-write signing key (every
// change is off, the page says so, and a change answers the 503 page), and reads that fail in the suite's own database
// (the status history, then the operator check itself). It is not release verification: the row stays "built" until
// the separate release check signs it off.
//
// Database scope: the suite runs in a database of its own (helpers/isolated-import-database), created on the
// DATABASE_URL server, proven new, migrated, and dropped afterwards. Every write the suite causes lands in that database
// (the fixture people, companies, grants and currency catalogue rows, login_sessions, person_request_counts, the
// company admin tables, organization_status_events and authorization_mutation_audit), and so do the two table renames
// that make reads fail (each is put back before the journey ends); this is not a claim about anything else on the server.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-admin.test.invalid";
const OPERATIONS = ["organization.approved_to_hire.safe_write", "organization.commercial_terms.safe_write", "organization.deletion.safe_write"] as const;
const CONFLICT = "The company changed while you were reviewing. Open it again and retry.";

let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, loginStore: PostgresLoginStore | undefined;
let rootAdmin = "";

before(async () => {
  if (!URL) throw new Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "counavail", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  loginStore = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR_ORG, name: "StudentHub" }));
  rootAdmin = await principal("root-admin", "Root Admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
  // The currency catalogue: KWD and USD are active; EUR was deleted, so it is not a known currency.
  for (const [code, name, status] of [["KWD", "Kuwaiti dinar", "active"], ["USD", "US dollar", "active"], ["EUR", "Euro", "deleted"]] as const)
    await pool.query(`INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at, deleted_at)
      VALUES ($1, 'currency', $2, lower($2), $3, $4, $5, $5, now(), now(), CASE WHEN $4 = 'deleted' THEN now() END)`, [randomUUID(), name, code, status, "0".repeat(64)]);
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await loginStore?.close?.(); } finally { await dropDb?.(); }
});

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner"; scope?: "self" | "subtree" };
async function principal(prefix: string, name: string, grants: Grant[] = []): Promise<string> {
  const id = `counavail-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: name, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string): Promise<{ id: string; name: string }> {
  const id = `counavail-${prefix}-${randomUUID()}`;
  const name = `Synthetic ${prefix} ${id.slice(-8)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR_ORG }));
  return { id, name };
}
/** The company's rows in each company admin table this suite writes, and its audit rows for those operations. */
async function stored(orgId: string) {
  const [approved, terms, deletions, audit] = await Promise.all([
    pool.query("SELECT org_id, approved FROM organization_approved_to_hire WHERE org_id = $1", [orgId]),
    pool.query("SELECT org_id, field, value FROM organization_commercial_terms WHERE org_id = $1 ORDER BY field", [orgId]),
    pool.query("SELECT org_id, receipt_ref FROM organization_deletions WHERE org_id = $1", [orgId]),
    pool.query("SELECT request_ref, operation, after_summary->'fields' AS fields FROM authorization_mutation_audit WHERE operation = ANY($1::text[]) AND target_org_refs = $2::text[] ORDER BY id",
      [OPERATIONS, [organizationAuditRef(orgId)]]),
  ]);
  return { approved: approved.rows, terms: terms.rows, deletions: deletions.rows, audit: audit.rows };
}
function hidden(page: string): URLSearchParams {
  const out = new URLSearchParams();
  for (const match of page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    out.set(match[1]!, match[2]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  return out;
}

async function browser(t: TestContext, people: string[], keyed = true) {
  const cookies = new Map<string, string>();
  for (const id of people) {
    const sid = randomUUID().replaceAll("-", "").padEnd(43, "x");
    await loginStore!.sessions.put({ id: sid, personId: id });
    cookies.set(id, `__Host-studenthub_session=${sid}`);
  }
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-admin", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`, ...(keyed ? { SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64") } : {}),
  });
  assert.ok(runtime, "the login runtime starts");
  // The runtime's close is registered before the server is built, so it runs even if building or listening fails.
  t.after(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (id: string, path: string) => fetch(base + path, { redirect: "manual", headers: { accept: "text/html", cookie: cookies.get(id)! } });
  const post = (id: string, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual",
    headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", cookie: cookies.get(id)!, ...headers },
    body,
  });
  return { get, post };
}
type Http = Awaited<ReturnType<typeof browser>>;

/** A company with a staff member and (unless `ownerless`) an owner, and a browser signed in as each and as the root admin. */
async function fixture(t: TestContext, prefix: string, ownerless = false, keyed = true) {
  const organization = await company(prefix);
  const staff = await principal(`${prefix}-staff`, "Synthetic Staff", ownerless ? [] : [{ orgId: organization.id, role: "staff", scope: "self" }]);
  const owner = await principal(`${prefix}-owner`, "Synthetic Owner", ownerless ? [] : [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const http = await browser(t, [rootAdmin, staff, owner], keyed);
  return { organization, staff, owner, http, path: `/workspace/companies/${organization.id}/admin` };
}
/** Preview a change as `who`; answers the status, the review page and its hidden confirm fields. */
async function review(http: Http, who: string, path: string, field: string, value: string) {
  const res = await http.post(who, `${path}/preview`, new URLSearchParams({ field, value }));
  const page = await res.text();
  return { status: res.status, page, fields: hidden(page) };
}
/** The value of the one text box with this field's id, or undefined when the page has none or more than one. */
function inputValue(page: string, field: string): string | undefined {
  const boxes = [...page.matchAll(new RegExp(`<input id="admin-${field}" name="value" type="text" maxlength="[0-9]+" value="([^"]*)"`, "g"))];
  return boxes.length === 1 ? boxes[0]![1] : undefined;
}
function shows(page: string, label: string, from: string, to: string, which: string): void {
  assert.ok(page.includes(`<dt>Field</dt><dd class="field-label">${label}</dd>`), `${which}: the review names the field`);
  assert.ok(page.includes(`<dt>Current value</dt><dd class="current-value">${from}</dd>`), `${which}: the review shows the current value`);
  assert.ok(page.includes(`<dt>New value</dt><dd class="new-value">${to}</dd>`), `${which}: the review shows the new value`);
}

const NOTICE = '<section class="notice" role="status"><strong>Some changes are unavailable right now.</strong></section>';
const UNAVAILABLE = "Company admin is unavailable right now. Nothing was changed. Please try again later.";
const FIELDS = ["status", "approved_to_hire", "hourly_rate", "bonus_commission", "currency_code", "deletion"] as const;
/** Each data-field form on the page, with whether its submit button is disabled. */
function forms(page: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const match of page.matchAll(/<form method="post" action="[^"]*\/preview" data-field="([a-z_]+)">([\s\S]*?)<\/form>/g))
    out[match[1]!] = /<button class="button" type="submit" disabled>/.test(match[2]!);
  return out;
}
async function assertUnavailable(res: Response, which: string): Promise<void> {
  assert.equal(res.status, 503, `${which}: status`);
  assert.ok((await res.text()).includes(UNAVAILABLE), `${which}: the unavailable page`);
}
/** Run `work` with a table of the suite's own database renamed away, so reads of it fail; the name is put back after. */
async function without<T>(table: string, work: () => Promise<T>): Promise<T> {
  await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  try { return await work(); } finally { await pool.query(`ALTER TABLE ${table}_away RENAME TO ${table}`); }
}

test("COUNAVAIL_ACCEPT_NO_KEY without the signing key the page says some changes are unavailable, every change form is off, and a change answers 503 and stores nothing", async (t) => {
  const keyed = await fixture(t, "keyed");
  const normal = await (await keyed.http.get(rootAdmin, keyed.path)).text();
  assert.ok(!normal.includes(NOTICE), "with the key: no notice");
  assert.deepEqual(forms(normal), Object.fromEntries(FIELDS.map((field) => [field, false])), "with the key: every form is on");

  const f = await fixture(t, "no-key", false, false);
  const res = await f.http.get(rootAdmin, f.path);
  assert.equal(res.status, 200, "no key: the page still opens");
  const page = await res.text();
  assert.ok(page.includes(NOTICE), "no key: the notice");
  assert.deepEqual(forms(page), Object.fromEntries(FIELDS.map((field) => [field, true])), "no key: every form is off");
  assert.ok(page.includes('<dt>Status</dt><dd class="read-only">Not set</dd>'), "no key: the status is still shown");
  const staffPage = await (await f.http.get(f.staff, f.path)).text();
  assert.ok(staffPage.includes(NOTICE), "no key: staff see the notice too");
  assert.deepEqual(forms(staffPage), { status: true, approved_to_hire: true }, "no key: staff see their two forms, off");

  const before = await stored(f.organization.id);
  const status = await pool.query("SELECT count(*)::int AS n FROM organization_status_overrides WHERE org_id = $1", [f.organization.id]);
  for (const [field, value] of [["status", "active"], ["approved_to_hire", "true"], ["hourly_rate", "9"], ["deletion", "deleted"]] as const)
    await assertUnavailable(await f.http.post(rootAdmin, `${f.path}/preview`, new URLSearchParams({ field, value })), `no key: preview ${field}`);
  // A review rendered by a keyed gateway is refused too: this gateway can't check its token.
  const token = (await review(keyed.http, rootAdmin, keyed.path, "approved_to_hire", "true")).fields;
  token.set("orgId", f.organization.id);
  await assertUnavailable(await f.http.post(rootAdmin, `${f.path}/confirm`, token), "no key: confirm");
  assert.deepEqual(await stored(f.organization.id), before, "no key: nothing stored");
  assert.deepEqual((await pool.query("SELECT count(*)::int AS n FROM organization_status_overrides WHERE org_id = $1", [f.organization.id])).rows, status.rows, "no key: no status stored");
});

test("COUNAVAIL_ACCEPT_HISTORY when the status history can't be read the page still opens and says so; once readable it lists the change", async (t) => {
  const f = await fixture(t, "history");
  const r = await review(f.http, rootAdmin, f.path, "status", "active");
  assert.equal((await f.http.post(rootAdmin, `${f.path}/confirm`, r.fields)).status, 303, "the admin sets the status");
  const page = await without("organization_status_events", async () => {
    const res = await f.http.get(rootAdmin, f.path);
    assert.equal(res.status, 200, "history unreadable: the page still opens");
    return res.text();
  });
  assert.ok(page.includes("Status history couldn’t be loaded."), "history unreadable: the page says so");
  assert.ok(!page.includes("Not set → Active"), "history unreadable: no change is listed");
  assert.ok(page.includes('<dt>Status</dt><dd class="read-only">Active</dd>'), "history unreadable: the status is still shown");
  const again = await (await f.http.get(rootAdmin, f.path)).text();
  assert.ok(!again.includes("Status history couldn’t be loaded.") && again.includes("Not set → Active"), "history readable again: the change is listed");
});

test("COUNAVAIL_ACCEPT_READS_FAIL when the operator check can't read grants, the page, a preview and a confirm answer the 503 page and store nothing", async (t) => {
  const f = await fixture(t, "reads");
  const token = (await review(f.http, rootAdmin, f.path, "approved_to_hire", "true")).fields;
  const before = await stored(f.organization.id);
  await without("grants", async () => {
    await assertUnavailable(await f.http.get(rootAdmin, f.path), "reads fail: page");
    await assertUnavailable(await f.http.post(rootAdmin, `${f.path}/preview`, new URLSearchParams({ field: "hourly_rate", value: "9" })), "reads fail: preview");
    await assertUnavailable(await f.http.post(rootAdmin, `${f.path}/confirm`, token), "reads fail: confirm");
  });
  assert.deepEqual(await stored(f.organization.id), before, "reads fail: nothing stored");
  const done = await f.http.post(rootAdmin, `${f.path}/confirm`, token);
  assert.equal(done.status, 303, "reads work again: the same review confirms");
  assert.deepEqual((await stored(f.organization.id)).approved, [{ org_id: f.organization.id, approved: true }], "reads work again: stored once");
});
