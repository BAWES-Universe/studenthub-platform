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
const ORIGIN = "https://studenthub-staff-expenses.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  const slot = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (slot && slot.scope !== "subtree") throw new Error(`root admin grant has scope ${slot.scope}; expected subtree`);
  rootAdmin = slot?.principal_id ?? await principal("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => pool.end());

type Grant = { orgId: string; role: "admin" | "staff" | "finance"; scope: "self" | "subtree" };
async function principal(prefix: string, grants: Grant[] = []): Promise<string> {
  const id = `expense-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string): Promise<string> {
  const id = `expense-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}
const operatorStaff = (prefix: string) => principal(prefix, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
const operatorFinance = (prefix: string) => principal(prefix, [{ orgId: OPERATOR_ORG, role: "finance", scope: "subtree" }]);

async function state(staffIds: string[]) {
  return (await pool.query(
    `SELECT id,staff_principal_id,supplier,category,purchase_date,amount,currency_code,vat,reimbursable,description,status,revision,filed_by,decided_by,decided_at,closed_by,closed_at,source
       FROM work_staff_expenses WHERE staff_principal_id=ANY($1::text[]) ORDER BY id`, [staffIds],
  )).rows;
}
const date = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const unescape = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
function renderedForm(page: string, action: string): URLSearchParams {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  const values = new URLSearchParams();
  for (const hidden of match[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) values.set(hidden[1]!, unescape(hidden[2]!));
  return values;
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
    DATABASE_URL, WORK_LANE_ENABLED: "true", SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 19).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-staff-expenses", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/me/work/expenses`,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (person: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(person ? { cookie: cookies.get(person)! } : {}) } });
  const post = (person: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", body: new URLSearchParams(body),
    headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(person ? { cookie: cookies.get(person)! } : {}), ...headers },
  });
  return { get, post };
}
type Http = Awaited<ReturnType<typeof browser>>;
const expenseValues = (suffix: string, extra: Record<string, string> = {}) => ({
  supplier: `Synthetic supplier ${suffix}-${randomUUID()}`, category: "travel", purchaseDate: "2026-11-02", amount: "12.5",
  currencyCode: "KWD", vat: "1.25", reimbursable: "yes", description: `Synthetic description ${suffix}-${randomUUID()}`, ...extra,
});
async function claimForm(http: Http, staff: string, values: Record<string, string>) {
  const response = await http.get(staff, "/me/work/expenses"); const page = await response.text(); assert.equal(response.status, 200);
  const form = renderedForm(page, "/me/work/expenses");
  for (const [name, value] of Object.entries(values)) { assert.match(page, new RegExp(`name="${name}"`)); form.set(name, value); }
  return { form, page };
}
async function fileExpense(http: Http, staff: string, suffix: string, extra: Record<string, string> = {}) {
  const before = new Set((await state([staff])).map((r) => r.id));
  const values = expenseValues(suffix, extra); const { form } = await claimForm(http, staff, values);
  const response = await http.post(staff, "/me/work/expenses", form); assert.equal(response.status, 303); assert.equal(response.headers.get("location"), "/me/work/expenses?done=expense");
  const made = (await state([staff])).filter((r) => !before.has(r.id)); assert.equal(made.length, 1);
  return { id: made[0]!.id as string, values, row: made[0]! };
}
async function page(http: Http, person: string, path: string) { const response = await http.get(person, path); const text = await response.text(); return { response, text }; }
async function expectRefused(request: () => Promise<Response>, status: number, text: RegExp, staffIds: string[]) {
  const before = await state(staffIds); const response = await request(); assert.equal(response.status, status); assert.match(await response.text(), text); assert.deepEqual(await state(staffIds), before);
}

test("EXPENSE_ACCEPT_CLAIM operator staff claims through the gateway and PostgreSQL stores it", async (t) => {
  const staff = await operatorStaff("claim"); const http = await browser(t, [staff]);
  const first = await page(http, staff, "/me/work/expenses"); assert.equal(first.response.status, 200); assert.match(first.text, /My expenses/); assert.match(first.text, /Claim an expense/);
  const values = expenseValues("claim"); const form = renderedForm(first.text, "/me/work/expenses"); Object.entries(values).forEach(([k, v]) => form.set(k, v));
  const filed = await http.post(staff, "/me/work/expenses", form); assert.equal(filed.status, 303); assert.equal(filed.headers.get("location"), "/me/work/expenses?done=expense");
  const done = await page(http, staff, filed.headers.get("location")!); assert.match(done.text, /Your expense was sent/); assert.equal(done.text.split(values.supplier).length - 1, 1); assert.match(done.text, /KWD 12\.500/); assert.match(done.text, /Waiting for a decision/);
  const rows = await state([staff]); assert.equal(rows.length, 1); const row = rows[0]!;
  assert.deepEqual({ ...row, id: "id", purchase_date: date(row.purchase_date), decided_at: null, closed_at: null }, {
    id: "id", staff_principal_id: staff, supplier: values.supplier, category: "travel", purchase_date: "2026-11-02", amount: "12.500", currency_code: "KWD", vat: "1.250", reimbursable: true, description: values.description,
    status: "pending", revision: 1, filed_by: staff, decided_by: null, decided_at: null, closed_by: null, closed_at: null, source: "app",
  });
  assert.match(done.text, new RegExp(`href="/me/work/expenses/${row.id}"`));
  const one = await page(http, staff, `/me/work/expenses/${row.id}`); assert.equal(one.response.status, 200); assert.match(one.text, /Expense/); assert.equal(renderedForm(one.text, `/me/work/expenses/${row.id}`).get("revision"), "1"); renderedForm(one.text, `/me/work/expenses/${row.id}/withdraw`);
});

test("EXPENSE_ACCEPT_INVALID invalid amount and VAT refill the form and store no row", async (t) => {
  const staff = await operatorStaff("invalid"); const http = await browser(t, [staff]);
  for (const extra of [{ amount: "5", vat: "6" }, { amount: "0", vat: "" }]) {
    const values = expenseValues("invalid", extra); const { form } = await claimForm(http, staff, values); const response = await http.post(staff, "/me/work/expenses", form); const text = await response.text();
    assert.equal(response.status, 400); assert.match(text, /Check the form/); assert.match(text, new RegExp(values.supplier)); assert.deepEqual(await state([staff]), []);
  }
});

test("EXPENSE_ACCEPT_EDIT_AND_STALE pending edits and cancellation bind the rendered revision", async (t) => {
  const staff = await operatorStaff("edit"); const http = await browser(t, [staff]); const filed = await fileExpense(http, staff, "edit");
  const opened = await page(http, staff, `/me/work/expenses/${filed.id}`); const staleEdit = renderedForm(opened.text, `/me/work/expenses/${filed.id}`); const staleCancel = renderedForm(opened.text, `/me/work/expenses/${filed.id}/withdraw`);
  const changed = expenseValues("changed", { amount: "20" }); Object.entries(changed).forEach(([k, v]) => staleEdit.set(k, v));
  const saved = await http.post(staff, `/me/work/expenses/${filed.id}`, staleEdit); assert.equal(saved.status, 303); assert.equal(saved.headers.get("location"), `/me/work/expenses/${filed.id}?done=saved`);
  const savedPage = await page(http, staff, saved.headers.get("location")!); assert.match(savedPage.text, /Your changes were saved/); let rows = await state([staff]); assert.equal(rows[0]!.revision, 2); assert.equal(rows[0]!.supplier, changed.supplier); assert.equal(rows[0]!.amount, "20.000"); assert.equal(rows[0]!.status, "pending");
  const before = await state([staff]); staleEdit.set("supplier", `Synthetic stale ${randomUUID()}`); const stale = await http.post(staff, `/me/work/expenses/${filed.id}`, staleEdit); assert.equal(stale.status, 409); const staleText = await stale.text(); assert.match(staleText, /It changed since you opened it\. Here it is as it is now/); assert.match(staleText, /Your changes, not saved/); assert.deepEqual(await state([staff]), before);
  await expectRefused(() => http.post(staff, `/me/work/expenses/${filed.id}/withdraw`, staleCancel), 409, /It changed since you opened it\. Here it is as it is now/, [staff]);
  const current = await page(http, staff, `/me/work/expenses/${filed.id}`); const cancel = renderedForm(current.text, `/me/work/expenses/${filed.id}/withdraw`); assert.equal(cancel.get("revision"), "2");
  const cancelled = await http.post(staff, `/me/work/expenses/${filed.id}/withdraw`, cancel); assert.equal(cancelled.status, 303); assert.equal(cancelled.headers.get("location"), `/me/work/expenses/${filed.id}?done=cancelled`);
  const done = await page(http, staff, cancelled.headers.get("location")!); assert.match(done.text, /Your expense was cancelled/); assert.match(done.text, /Only an expense waiting for a decision can be changed or cancelled/); assert.doesNotMatch(done.text, /Change this expense/);
  rows = await state([staff]); assert.equal(rows[0]!.status, "cancelled"); assert.equal(rows[0]!.decided_by, staff); assert.ok(rows[0]!.decided_at);
});

test("EXPENSE_ACCEPT_DECIDE admin decisions and finance repayment follow the production role model", async (t) => {
  const staff = await operatorStaff("decide"); const finance = await operatorFinance("decide-finance"); const http = await browser(t, [staff, rootAdmin, finance]);
  const claims: Awaited<ReturnType<typeof fileExpense>>[] = []; for (let i = 1; i <= 4; i++) claims.push(await fileExpense(http, staff, `decide-${i}`));
  const list = await page(http, rootAdmin, `/work/staff-expenses?staff=${encodeURIComponent(staff)}`); assert.equal(list.response.status, 200); assert.match(list.text, /Staff expenses/); for (const claim of claims) assert.match(list.text, new RegExp(claim.values.supplier));
  const first = await page(http, rootAdmin, `/work/staff-expenses/${claims[0]!.id}`); assert.equal(first.response.status, 200); assert.match(first.text, /Staff expense/); const approve1 = renderedForm(first.text, `/work/staff-expenses/${claims[0]!.id}/approve`); renderedForm(first.text, `/work/staff-expenses/${claims[0]!.id}/decline`); assert.equal(approve1.get("revision"), "1");
  const approved = await http.post(rootAdmin, `/work/staff-expenses/${claims[0]!.id}/approve`, approve1); assert.equal(approved.status, 303); assert.equal(approved.headers.get("location"), `/work/staff-expenses/${claims[0]!.id}?done=approved`); assert.match((await page(http, rootAdmin, approved.headers.get("location")!)).text, /It was approved/);
  let row = (await state([staff])).find((r) => r.id === claims[0]!.id)!; assert.equal(row.status, "approved"); assert.equal(row.decided_by, rootAdmin); assert.ok(row.decided_at); assert.equal(row.revision, 1); assert.equal(row.closed_by, null);
  const mine = await page(http, staff, `/me/work/expenses/${claims[0]!.id}`); assert.match(mine.text, /Approved/); assert.doesNotMatch(mine.text, /Change this expense/);
  const financePage = await page(http, finance, `/work/staff-expenses/${claims[0]!.id}`); assert.equal(financePage.response.status, 200); assert.match(financePage.text, /Mark as paid back/); assert.doesNotMatch(financePage.text, />Approve</); assert.doesNotMatch(financePage.text, />Decline</); assert.doesNotMatch(financePage.text, /Cancel this approved expense/);
  const reimburse = renderedForm(financePage.text, `/work/staff-expenses/${claims[0]!.id}/reimburse`); const paid = await http.post(finance, `/work/staff-expenses/${claims[0]!.id}/reimburse`, reimburse); assert.equal(paid.status, 303); assert.match((await page(http, finance, paid.headers.get("location")!)).text, /It was marked as paid back/);
  row = (await state([staff])).find((r) => r.id === claims[0]!.id)!; assert.equal(row.status, "reimbursed"); assert.equal(row.closed_by, finance); assert.ok(row.closed_at); assert.equal(row.decided_by, rootAdmin);
  await expectRefused(() => http.post(rootAdmin, `/work/staff-expenses/${claims[0]!.id}/approve`, approve1), 409, /It has already been decided\. Here it is as it is now/, [staff]);
  const second = await page(http, rootAdmin, `/work/staff-expenses/${claims[1]!.id}`); const decline = renderedForm(second.text, `/work/staff-expenses/${claims[1]!.id}/decline`); const declined = await http.post(rootAdmin, `/work/staff-expenses/${claims[1]!.id}/decline`, decline); assert.equal(declined.status, 303); assert.match((await page(http, rootAdmin, declined.headers.get("location")!)).text, /It was declined/);
  row = (await state([staff])).find((r) => r.id === claims[1]!.id)!; assert.equal(row.status, "cancelled"); assert.equal(row.decided_by, rootAdmin); assert.equal(row.closed_by, null);
  const third = await page(http, rootAdmin, `/work/staff-expenses/${claims[2]!.id}`); const thirdDecision = await http.post(rootAdmin, `/work/staff-expenses/${claims[2]!.id}/approve`, renderedForm(third.text, `/work/staff-expenses/${claims[2]!.id}/approve`)); assert.equal(thirdDecision.status, 303); const thirdApproved = await page(http, rootAdmin, `/work/staff-expenses/${claims[2]!.id}`); const cancel = await http.post(rootAdmin, `/work/staff-expenses/${claims[2]!.id}/cancel`, renderedForm(thirdApproved.text, `/work/staff-expenses/${claims[2]!.id}/cancel`)); assert.equal(cancel.status, 303); assert.equal(cancel.headers.get("location"), `/work/staff-expenses/${claims[2]!.id}?done=cancelled`); assert.match((await page(http, rootAdmin, cancel.headers.get("location")!)).text, /It was cancelled/);
  row = (await state([staff])).find((r) => r.id === claims[2]!.id)!; assert.equal(row.status, "cancelled"); assert.equal(row.decided_by, rootAdmin); assert.equal(row.closed_by, rootAdmin);
  const fourth = await page(http, rootAdmin, `/work/staff-expenses/${claims[3]!.id}`); const race = await Promise.all(["approve", "decline"].map((step) => http.post(rootAdmin, `/work/staff-expenses/${claims[3]!.id}/${step}`, renderedForm(fourth.text, `/work/staff-expenses/${claims[3]!.id}/${step}`)))); assert.deepEqual(race.map((r) => r.status).sort(), [303, 409]);
  row = (await state([staff])).find((r) => r.id === claims[3]!.id)!; assert.equal(row.status, race[0]!.status === 303 ? "approved" : "cancelled"); assert.equal(row.decided_by, rootAdmin);
});

test("EXPENSE_ACCEPT_DENIED signed-out and unauthorized callers are refused without changing rows", async (t) => {
  const zero = await principal("denied-zero"); const org = await company("denied-company"); const companyAdmin = await principal("denied-company-admin", [{ orgId: org, role: "admin", scope: "subtree" }]); const selfStaff = await principal("denied-self", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const owner = await operatorStaff("denied-owner"); const other = await operatorStaff("denied-other"); const finance = await operatorFinance("denied-finance");
  const http = await browser(t, [zero, companyAdmin, selfStaff, owner, other, finance, rootAdmin]); const filed = await fileExpense(http, owner, "denied");
  const ownerPage = await page(http, owner, `/me/work/expenses/${filed.id}`); const edit = renderedForm(ownerPage.text, `/me/work/expenses/${filed.id}`); const withdraw = renderedForm(ownerPage.text, `/me/work/expenses/${filed.id}/withdraw`); const review = await page(http, rootAdmin, `/work/staff-expenses/${filed.id}`); const approve = renderedForm(review.text, `/work/staff-expenses/${filed.id}/approve`); const ask = (await claimForm(http, owner, expenseValues("denied-ask"))).form;
  await expectRefused(() => http.get(undefined, "/me/work/expenses"), 401, /Sign in to see your leave and expenses/, [owner]); await expectRefused(() => http.post(undefined, "/me/work/expenses", ask), 401, /Sign in to see your leave and expenses/, [owner]); await expectRefused(() => http.get(undefined, "/work/staff-expenses"), 401, /Sign in to review leave and expenses/, [owner]);
  for (const caller of [zero, companyAdmin, selfStaff]) { await expectRefused(() => http.get(caller, "/me/work/expenses"), 403, /Only StudentHub staff ask for leave and claim expenses here/, [owner]); await expectRefused(() => http.post(caller, "/me/work/expenses", ask), 403, /Only StudentHub staff ask for leave and claim expenses here/, [owner]); await expectRefused(() => http.get(caller, "/work/staff-expenses"), 403, /Only StudentHub operator admins and finance review expense claims/, [owner]); await expectRefused(() => http.post(caller, `/work/staff-expenses/${filed.id}/approve`, approve), 403, /Only StudentHub operator admins and finance review expense claims/, [owner]); }
  await expectRefused(() => http.get(other, "/work/staff-expenses"), 403, /Only StudentHub operator admins and finance review expense claims/, [owner]); await expectRefused(() => http.post(other, `/work/staff-expenses/${filed.id}/approve`, approve), 403, /Only StudentHub operator admins and finance review expense claims/, [owner]);
  await expectRefused(() => http.get(other, `/me/work/expenses/${filed.id}`), 404, /There is no such request of yours/, [owner]); await expectRefused(() => http.post(other, `/me/work/expenses/${filed.id}`, edit), 404, /There is no such request of yours/, [owner]); await expectRefused(() => http.post(other, `/me/work/expenses/${filed.id}/withdraw`, withdraw), 404, /There is no such request of yours/, [owner]);
  await expectRefused(() => http.post(finance, `/work/staff-expenses/${filed.id}/approve`, approve), 403, /You can&#39;t take that step/, [owner]);
});

test("EXPENSE_ACCEPT_ORIGIN foreign and cross-site posts are refused without changing rows", async (t) => {
  const staff = await operatorStaff("origin"); const http = await browser(t, [staff, rootAdmin]); const ask = (await claimForm(http, staff, expenseValues("origin-claim"))).form; const hostile: Record<string, string>[] = [{ origin: "https://foreign.test.invalid" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of hostile) await expectRefused(() => http.post(staff, "/me/work/expenses", ask, headers), 403, /Only StudentHub staff ask for leave and claim expenses here/, [staff]);
  const filed = await fileExpense(http, staff, "origin"); const own = await page(http, staff, `/me/work/expenses/${filed.id}`); const edit = renderedForm(own.text, `/me/work/expenses/${filed.id}`); const cancel = renderedForm(own.text, `/me/work/expenses/${filed.id}/withdraw`); const review = await page(http, rootAdmin, `/work/staff-expenses/${filed.id}`); const approve = renderedForm(review.text, `/work/staff-expenses/${filed.id}/approve`);
  for (const headers of hostile) { await expectRefused(() => http.post(staff, `/me/work/expenses/${filed.id}`, edit, headers), 403, /Only StudentHub staff ask for leave and claim expenses here/, [staff]); await expectRefused(() => http.post(staff, `/me/work/expenses/${filed.id}/withdraw`, cancel, headers), 403, /Only StudentHub staff ask for leave and claim expenses here/, [staff]); await expectRefused(() => http.post(rootAdmin, `/work/staff-expenses/${filed.id}/approve`, approve, headers), 403, /Couldn&#39;t read the form/, [staff]); }
});
