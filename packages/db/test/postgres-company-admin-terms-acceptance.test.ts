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

// Synthetic acceptance evidence for release row A-06 (company admin, /workspace/companies/:orgId/admin): approved to
// hire, the commercial terms (hourly rate, bonus commission, currency) and deletion, each from the rendered preview to
// the confirm, on the real gateway over PostgreSQL. The status override is covered by the older status suite
// (postgres-company-admin-status-acceptance). It is not release verification: the row stays "built" until the separate
// release check signs it off.
//
// Database scope: the suite runs in a database of its own (helpers/isolated-import-database), created on the
// DATABASE_URL server, proven new, migrated, and dropped afterwards. Every write the suite causes lands in that database
// (the fixture people, companies, grants and currency catalogue rows, a sub-organization, a pay contract and a store,
// login_sessions, person_request_counts, the company admin tables and
// authorization_mutation_audit); this is not a claim about anything else on the server.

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
  db = await isolatedImportDatabase(URL, "coterms", (drop) => { dropDb = drop; }, "access_acceptance_");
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
  const id = `coterms-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: name, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string): Promise<{ id: string; name: string }> {
  const id = `coterms-${prefix}-${randomUUID()}`;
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

async function browser(t: TestContext, people: string[]) {
  const cookies = new Map<string, string>();
  for (const id of people) {
    const sid = randomUUID().replaceAll("-", "").padEnd(43, "x");
    await loginStore!.sessions.put({ id: sid, personId: id });
    cookies.set(id, `__Host-studenthub_session=${sid}`);
  }
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-admin", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64"),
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
async function fixture(t: TestContext, prefix: string, ownerless = false) {
  const organization = await company(prefix);
  const staff = await principal(`${prefix}-staff`, "Synthetic Staff", ownerless ? [] : [{ orgId: organization.id, role: "staff", scope: "self" }]);
  const owner = await principal(`${prefix}-owner`, "Synthetic Owner", ownerless ? [] : [{ orgId: organization.id, role: "org-owner", scope: "self" }]);
  const http = await browser(t, [rootAdmin, staff, owner]);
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

test("COTERMS_ACCEPT_APPROVED staff mark a company approved to hire from the rendered review; the page shows it; a replay stores nothing", async (t) => {
  const f = await fixture(t, "approved");
  const empty = await stored(f.organization.id);
  const first = await review(f.http, f.staff, f.path, "approved_to_hire", "true");
  assert.equal(first.status, 200, "yes: preview status");
  shows(first.page, "Approved to hire", "Not set", "Yes", "yes");
  assert.deepEqual(await stored(f.organization.id), empty, "yes: the preview stores nothing");
  const done = await f.http.post(f.staff, `${f.path}/confirm`, first.fields);
  assert.equal(done.status, 303, "yes: confirm status");
  assert.equal(done.headers.get("location"), f.path, "yes: back to the company admin page");
  const after = await stored(f.organization.id);
  assert.deepEqual(after.approved, [{ org_id: f.organization.id, approved: true }], "yes: one row, approved");
  assert.deepEqual(after.audit.map((row) => [row.operation, row.fields]), [["organization.approved_to_hire.safe_write", ["approved_to_hire"]]], "yes: one audit row for the field");
  const page = await (await f.http.get(f.staff, f.path)).text();
  assert.ok(page.includes('<option value="true" selected>Yes</option>'), "yes: the page shows Yes");

  const replay = await f.http.post(f.staff, `${f.path}/confirm`, first.fields);
  assert.equal(replay.status, 409, "replay: status");
  assert.ok((await replay.text()).includes(CONFLICT), "replay: the conflict page");
  assert.deepEqual(await stored(f.organization.id), after, "replay: nothing stored");

  const back = await review(f.http, rootAdmin, f.path, "approved_to_hire", "false");
  shows(back.page, "Approved to hire", "Yes", "No", "no");
  assert.equal((await f.http.post(rootAdmin, `${f.path}/confirm`, back.fields)).status, 303, "no: confirm status");
  assert.deepEqual((await stored(f.organization.id)).approved, [{ org_id: f.organization.id, approved: false }], "no: the row now says not approved");
});

test("COTERMS_ACCEPT_TERMS the root admin sets, shows and clears the hourly rate, bonus commission and currency; a bad value stores nothing", async (t) => {
  const f = await fixture(t, "terms");
  for (const [field, label, value, newShown] of [
    ["hourly_rate", "Hourly rate", "12.5", "12.5"], ["bonus_commission", "Bonus commission (%)", "7", "7%"], ["currency_code", "Currency", "KWD", "KWD"],
  ] as const) {
    const r = await review(f.http, rootAdmin, f.path, field, value);
    assert.equal(r.status, 200, `${field}: preview status`);
    shows(r.page, label, "Not set", newShown, field);
    const done = await f.http.post(rootAdmin, `${f.path}/confirm`, r.fields);
    assert.equal(done.status, 303, `${field}: confirm status`);
  }
  const set = await stored(f.organization.id);
  assert.deepEqual(set.terms, [
    { org_id: f.organization.id, field: "bonus_commission", value: "7" },
    { org_id: f.organization.id, field: "currency_code", value: "KWD" },
    { org_id: f.organization.id, field: "hourly_rate", value: "12.5" },
  ], "set: one row per term, with the value");
  assert.equal(set.audit.length, 3, "set: one audit row per term");
  const page = await (await f.http.get(rootAdmin, f.path)).text();
  for (const [field, value] of [["hourly_rate", "12.5"], ["bonus_commission", "7"], ["currency_code", "KWD"]])
    assert.deepEqual(inputValue(page, field), value, `set: the page shows ${field}`);

  const clear = await review(f.http, rootAdmin, f.path, "hourly_rate", "");
  shows(clear.page, "Hourly rate", "12.5", "Not set", "clear");
  assert.equal((await f.http.post(rootAdmin, `${f.path}/confirm`, clear.fields)).status, 303, "clear: confirm status");
  const cleared = await stored(f.organization.id);
  assert.deepEqual(cleared.terms.find((row) => row.field === "hourly_rate"), { org_id: f.organization.id, field: "hourly_rate", value: null }, "clear: the hourly rate is cleared");

  for (const [field, value] of [["hourly_rate", "twelve"], ["currency_code", "KW"], ["currency_code", "EUR"]] as const) {
    const bad = await review(f.http, rootAdmin, f.path, field, value);
    assert.equal(bad.status, 400, `bad ${field} ${value}: status`);
    assert.ok(bad.page.includes("That change can’t be saved. Check the value and try again."), `bad ${field} ${value}: the refusal page`);
    assert.deepEqual(await stored(f.organization.id), cleared, `bad ${field} ${value}: nothing stored`);
  }
});

test("COTERMS_ACCEPT_DELETE a company people use, or gain access to after the review, can't be deleted and says why; an unused one is deleted once and leaves the admin page", async (t) => {
  const used = await fixture(t, "delete-used");
  const before = await stored(used.organization.id);
  const refused = await review(used.http, rootAdmin, used.path, "deletion", "deleted");
  assert.equal(refused.status, 409, "used: status");
  assert.ok(refused.page.includes("This company can’t be deleted yet"), "used: the refusal page");
  assert.ok(refused.page.includes("<li>People still have access to it.</li>"), "used: says people still have access");
  assert.deepEqual(await stored(used.organization.id), before, "used: nothing stored");
  assert.deepEqual(before.deletions, [], "used: no deletion record");

  // A company reviewed while unused, that someone gains access to before the confirm, is not deleted either.
  const late = await fixture(t, "delete-late", true);
  const lateReview = await review(late.http, rootAdmin, late.path, "deletion", "deleted");
  assert.equal(lateReview.status, 200, "late: preview status");
  await authz.grantMany(late.staff, [{ orgId: late.organization.id, role: "staff", scope: "self" }]);
  const lateBefore = await stored(late.organization.id);
  const lateConfirm = await late.http.post(rootAdmin, `${late.path}/confirm`, lateReview.fields);
  assert.equal(lateConfirm.status, 409, "late: confirm status");
  assert.ok((await lateConfirm.text()).includes("<li>People still have access to it.</li>"), "late: says people now have access");
  assert.deepEqual(await stored(late.organization.id), lateBefore, "late: nothing stored");

  const unused = await fixture(t, "delete-unused", true);
  const r = await review(unused.http, rootAdmin, unused.path, "deletion", "deleted");
  assert.equal(r.status, 200, "unused: preview status");
  shows(r.page, "Delete company", "Not deleted", "Deleted", "unused");
  assert.ok(r.page.includes(`<p class="deletion-warning">This deletes ${unused.organization.name}. Nothing changes until you confirm.</p>`), "unused: the warning names the company");
  assert.deepEqual((await stored(unused.organization.id)).deletions, [], "unused: the preview deletes nothing");
  const done = await unused.http.post(rootAdmin, `${unused.path}/confirm`, r.fields);
  assert.equal(done.status, 303, "unused: confirm status");
  assert.equal(done.headers.get("location"), "/workspace", "unused: back to the workspace");
  const after = await stored(unused.organization.id);
  assert.equal(after.deletions.length, 1, "unused: one deletion record");
  assert.deepEqual(after.audit.map((row) => [row.operation, row.request_ref]), [["organization.deletion.safe_write", after.deletions[0]!.receipt_ref]], "unused: one audit row, with the deletion's receipt");
  const gone = await unused.http.get(rootAdmin, unused.path);
  assert.equal(gone.status, 404, "unused: the admin page is gone");
  await gone.arrayBuffer();
  const replay = await unused.http.post(rootAdmin, `${unused.path}/confirm`, r.fields);
  await replay.arrayBuffer();
  assert.notEqual(replay.status, 303, "replay: refused");
  assert.deepEqual(await stored(unused.organization.id), after, "replay: nothing stored");
});

test("COTERMS_ACCEPT_DENIED staff can't preview or confirm the terms or deletion, the owner can't open the page, and cross-site changes store nothing", async (t) => {
  // The admin reviews the changes while the company has no members (deletion is only offered then); then the staff
  // member and the owner are given their access, and try the admin's reviewed changes themselves.
  const f = await fixture(t, "denied", true);
  const token = (await review(f.http, rootAdmin, f.path, "currency_code", "USD")).fields;
  const deletion = (await review(f.http, rootAdmin, f.path, "deletion", "deleted")).fields;
  assert.equal(deletion.get("field"), "deletion", "the admin's deletion review renders its confirm form");
  await authz.grantMany(f.staff, [{ orgId: f.organization.id, role: "staff", scope: "self" }]);
  await authz.grantMany(f.owner, [{ orgId: f.organization.id, role: "org-owner", scope: "self" }]);
  const before = await stored(f.organization.id);
  const unknown = async (res: Response, which: string) => {
    assert.equal(res.status, 404, `${which}: status`);
    assert.ok((await res.text()).includes("We can’t find that page."), `${which}: the unknown-page answer`);
  };
  for (const [field, value] of [["hourly_rate", "9"], ["bonus_commission", "3"], ["currency_code", "USD"], ["deletion", "deleted"]] as const)
    await unknown(await f.http.post(f.staff, `${f.path}/preview`, new URLSearchParams({ field, value })), `staff preview ${field}`);
  await unknown(await f.http.post(f.staff, `${f.path}/confirm`, token), "staff confirm currency");
  await unknown(await f.http.post(f.staff, `${f.path}/confirm`, deletion), "staff confirm deletion");
  await unknown(await f.http.get(f.owner, f.path), "owner page");
  for (const [which, headers] of [["foreign origin", { origin: "https://foreign.test.invalid" }], ["cross-site", { "sec-fetch-site": "cross-site" }]] as const) {
    const res = await f.http.post(rootAdmin, `${f.path}/confirm`, token, headers);
    assert.equal(res.status, 403, `${which}: status`);
    assert.ok((await res.text()).includes("This change must be made from StudentHub itself."), `${which}: the refusal page`);
  }
  assert.deepEqual(await stored(f.organization.id), before, "denied: nothing stored");
  const own = await f.http.post(rootAdmin, `${f.path}/confirm`, token);
  assert.equal(own.status, 303, "the admin's own token still confirms");
});

test("COTERMS_ACCEPT_BLOCKERS sub-organizations, live pay contracts and active stores each block a deletion and are named; once each is gone the deletion is offered", async (t) => {
  const f = await fixture(t, "blockers", true);
  const blocked = async (expected: readonly string[], which: string) => {
    const before = await stored(f.organization.id);
    const r = await review(f.http, rootAdmin, f.path, "deletion", "deleted");
    assert.equal(r.status, 409, `${which}: status`);
    const reasons = [...r.page.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]);
    assert.deepEqual(reasons, expected, `${which}: the reasons shown`);
    assert.deepEqual(await stored(f.organization.id), before, `${which}: nothing stored`);
  };
  const SUB = "It still has sub-organizations.", PAY = "It still has live pay contracts.", STORES = "It still has stores.";
  // One of each, then each removed in turn. A deleted sub-organization, a deleted pay contract and a deleted store no
  // longer count; an inactive pay contract still does.
  const sub = `${f.organization.id}-branch`;
  await authz.upsertOrganization(createOrganization({ id: sub, name: "Synthetic branch", parentOrgId: f.organization.id }));
  const currency = (await pool.query<{ id: string }>("SELECT id FROM catalogue_items WHERE catalogue_type = 'currency' AND code = 'KWD'")).rows[0]!.id;
  const contract = randomUUID();
  await pool.query(`INSERT INTO pay_contracts (id, candidate_principal_id, company_org_id, store_id, pay_model, start_date, currency_id, transfer_cost, auto_generate, status,
      candidate_hourly_rate, company_hourly_rate, created_at, updated_at)
    VALUES ($1, $2, $3, 'synthetic-store', 'hourly', '2026-01-01', $4, 0, false, 'active', 1, 2, clock_timestamp(), clock_timestamp())`, [contract, f.staff, f.organization.id, currency]);
  const store = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [store, f.organization.id, "0".repeat(64)]);
  await blocked([SUB, PAY, STORES], "all three");

  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [sub, `synthetic-${randomUUID()}`]);
  await blocked([PAY, STORES], "sub-organization deleted");
  await pool.query("UPDATE pay_contracts SET status = 'inactive' WHERE id = $1", [contract]);
  await blocked([PAY, STORES], "pay contract inactive");
  await pool.query("UPDATE pay_contracts SET status = 'deleted', deleted_at = clock_timestamp() WHERE id = $1", [contract]);
  await blocked([STORES], "pay contract deleted");
  await pool.query("UPDATE organization_stores SET status = 'deleted', deleted_at = clock_timestamp() WHERE id = $1", [store]);

  const r = await review(f.http, rootAdmin, f.path, "deletion", "deleted");
  assert.equal(r.status, 200, "nothing left: the deletion is offered");
  shows(r.page, "Delete company", "Not deleted", "Deleted", "nothing left");
});
