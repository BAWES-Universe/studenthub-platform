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
const ORIGIN = "https://studenthub-staff-leave.test.invalid";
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

type Grant = { orgId: string; role: "admin" | "staff"; scope: "self" | "subtree" };

async function principal(prefix: string, grants: Grant[] = []): Promise<string> {
  const id = `leave-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string): Promise<string> {
  const id = `leave-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}

const operatorStaff = (prefix: string) => principal(prefix, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);

async function state(staffIds: string[]) {
  const result = await pool.query(
    `SELECT id,staff_principal_id,kind,from_date,to_date,note,status,filed_by,decided_by,decided_at,source
       FROM work_staff_leave WHERE staff_principal_id=ANY($1::text[]) ORDER BY id`, [staffIds],
  );
  return result.rows;
}

function isoDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function unescape(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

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
    DATABASE_URL, WORK_LANE_ENABLED: "true", SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 11).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-staff-leave", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/me/work/leave`,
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
  const get = (personId: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(personId ? { cookie: cookies.get(personId)! } : {}) } });
  const post = (personId: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", body: new URLSearchParams(body),
    headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(personId ? { cookie: cookies.get(personId)! } : {}), ...headers },
  });
  return { get, post };
}

async function leaveForm(http: Awaited<ReturnType<typeof browser>>, staff: string, values: Record<string, string>) {
  const response = await http.get(staff, "/me/work/leave");
  const page = await response.text();
  assert.equal(response.status, 200);
  const form = renderedForm(page, "/me/work/leave");
  for (const [name, value] of Object.entries(values)) { assert.match(page, new RegExp(`name="${name}"`)); form.set(name, value); }
  return form;
}

async function fileLeave(http: Awaited<ReturnType<typeof browser>>, staff: string, suffix: string) {
  const before = new Set((await state([staff])).map((row) => row.id));
  const form = await leaveForm(http, staff, { kind: "vacation", fromDate: `2034-0${suffix}-10`, toDate: `2034-0${suffix}-12`, note: `Synthetic note ${suffix}` });
  const response = await http.post(staff, "/me/work/leave", form);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/me/work/leave?done=leave");
  const rows = await state([staff]);
  const created = rows.filter((row) => !before.has(row.id));
  assert.equal(created.length, 1);
  return { id: created[0]!.id as string, form };
}

test("LEAVE_ACCEPT_FILE operator staff files leave through the gateway and PostgreSQL stores it", async (t) => {
  const staff = await operatorStaff("file");
  const http = await browser(t, [staff]);
  const first = await http.get(staff, "/me/work/leave");
  const firstPage = await first.text();
  assert.equal(first.status, 200); assert.match(firstPage, /My leave/); assert.match(firstPage, /Ask for leave/);
  const form = renderedForm(firstPage, "/me/work/leave");
  Object.entries({ kind: "vacation", fromDate: "2034-01-10", toDate: "2034-01-12", note: "Synthetic holiday" }).forEach(([k, v]) => form.set(k, v));
  const filed = await http.post(staff, "/me/work/leave", form);
  assert.equal(filed.status, 303); assert.equal(filed.headers.get("location"), "/me/work/leave?done=leave");
  const done = await http.get(staff, filed.headers.get("location")!); const page = await done.text();
  assert.equal(done.status, 200); assert.match(page, /Your leave request was sent/); assert.match(page, /Waiting for a decision/);
  const rows = await state([staff]); assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], id: "id", from_date: isoDate(rows[0].from_date), to_date: isoDate(rows[0].to_date) }, {
    id: "id", staff_principal_id: staff, kind: "vacation", from_date: "2034-01-10", to_date: "2034-01-12", note: "Synthetic holiday",
    status: "pending", filed_by: staff, decided_by: null, decided_at: null, source: "app",
  });
  renderedForm(page, `/me/work/leave/${rows[0].id}/withdraw`);
});

test("LEAVE_ACCEPT_APPROVE root admin approves once and the stored row cannot be decided again", async (t) => {
  const staff = await operatorStaff("approve"); const http = await browser(t, [staff, rootAdmin]);
  const { id } = await fileLeave(http, staff, "2");
  const review = await http.get(rootAdmin, `/work/staff-leave?staff=${encodeURIComponent(staff)}`); const reviewPage = await review.text();
  assert.equal(review.status, 200); assert.match(reviewPage, /Staff leave/);
  const approve = renderedForm(reviewPage, `/work/staff-leave/${id}/approve`);
  const decline = renderedForm(reviewPage, `/work/staff-leave/${id}/decline`);
  const decided = await http.post(rootAdmin, `/work/staff-leave/${id}/approve`, approve);
  assert.equal(decided.status, 303); assert.equal(decided.headers.get("location"), "/work/staff-leave?done=approved");
  const done = await http.get(rootAdmin, decided.headers.get("location")!); assert.match(await done.text(), /It was approved/);
  const rows = await state([staff]); assert.equal(rows[0].status, "approved"); assert.equal(rows[0].decided_by, rootAdmin); assert.ok(rows[0].decided_at);
  const mine = await http.get(staff, "/me/work/leave"); const minePage = await mine.text(); assert.match(minePage, /Approved/); assert.doesNotMatch(minePage, /Withdraw/);
  const before = await state([staff]); const stale = await http.post(rootAdmin, `/work/staff-leave/${id}/decline`, decline);
  assert.equal(stale.status, 409); assert.match(await stale.text(), /It has already been decided\. Here it is as it is now/); assert.deepEqual(await state([staff]), before);
});

test("LEAVE_ACCEPT_WITHDRAW_AND_STALE withdrawal and concurrent decisions each preserve one final decision", async (t) => {
  const staff = await operatorStaff("withdraw"); const http = await browser(t, [staff, rootAdmin]);
  const first = await fileLeave(http, staff, "3");
  const review = await http.get(rootAdmin, `/work/staff-leave?staff=${encodeURIComponent(staff)}`); const approve = renderedForm(await review.text(), `/work/staff-leave/${first.id}/approve`);
  const mine = await http.get(staff, "/me/work/leave"); const withdraw = renderedForm(await mine.text(), `/me/work/leave/${first.id}/withdraw`);
  const withdrawn = await http.post(staff, `/me/work/leave/${first.id}/withdraw`, withdraw);
  assert.equal(withdrawn.status, 303); assert.equal(withdrawn.headers.get("location"), "/me/work/leave?done=withdrawn");
  const done = await http.get(staff, withdrawn.headers.get("location")!); assert.match(await done.text(), /Your leave request was withdrawn/);
  let rows = await state([staff]); assert.equal(rows[0].status, "withdrawn"); assert.equal(rows[0].decided_by, staff);
  let before = await state([staff]); const stale = await http.post(rootAdmin, `/work/staff-leave/${first.id}/approve`, approve);
  assert.equal(stale.status, 409); assert.match(await stale.text(), /It has already been decided/); assert.deepEqual(await state([staff]), before);
  const second = await fileLeave(http, staff, "4");
  const secondReview = await http.get(rootAdmin, `/work/staff-leave?staff=${encodeURIComponent(staff)}`); const page = await secondReview.text();
  const actions = ["approve", "decline"].map((step) => http.post(rootAdmin, `/work/staff-leave/${second.id}/${step}`, renderedForm(page, `/work/staff-leave/${second.id}/${step}`)));
  const results = await Promise.all(actions); assert.deepEqual(results.map((r) => r.status).sort(), [303, 409]);
  rows = await state([staff]); const row = rows.find((r) => r.id === second.id)!;
  const winner = results[0]!.status === 303 ? "approved" : "declined"; assert.equal(row.status, winner); assert.equal(row.decided_by, rootAdmin);
});

test("LEAVE_ACCEPT_INVALID invalid dates refill the rendered form and add no row", async (t) => {
  const staff = await operatorStaff("invalid"); const http = await browser(t, [staff]);
  const form = await leaveForm(http, staff, { kind: "sick", fromDate: "2034-05-12", toDate: "2034-05-10", note: "Synthetic invalid note" });
  const response = await http.post(staff, "/me/work/leave", form); const page = await response.text();
  assert.equal(response.status, 400); assert.match(page, /Check the form/); assert.match(page, /value="sick" selected/); assert.match(page, /value="2034-05-12"/); assert.match(page, /value="2034-05-10"/); assert.match(page, /Synthetic invalid note/);
  assert.deepEqual(await state([staff]), []);
});

test("LEAVE_ACCEPT_DENIED signed-out and non-operator callers are refused without changing leave", async (t) => {
  const zero = await principal("denied-zero"); const org = await company("denied-company");
  const companyAdmin = await principal("denied-company-admin", [{ orgId: org, role: "admin", scope: "subtree" }]);
  const selfStaff = await principal("denied-self-staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const reviewerStaff = await operatorStaff("denied-reviewer-staff"); const owner = await operatorStaff("denied-owner"); const otherOwner = await operatorStaff("denied-other-owner");
  const http = await browser(t, [zero, companyAdmin, selfStaff, reviewerStaff, owner, otherOwner, rootAdmin]);
  const filed = await fileLeave(http, owner, "6"); const other = await fileLeave(http, otherOwner, "7");
  const ownerPage = await http.get(owner, "/me/work/leave"); const ask = renderedForm(await ownerPage.text(), "/me/work/leave");
  Object.entries({ kind: "vacation", fromDate: "2034-08-01", toDate: "2034-08-02", note: "denied" }).forEach(([name, value]) => ask.set(name, value));
  const review = await http.get(rootAdmin, `/work/staff-leave?staff=${encodeURIComponent(owner)}`); const approve = renderedForm(await review.text(), `/work/staff-leave/${filed.id}/approve`);
  const otherPage = await http.get(otherOwner, "/me/work/leave"); const otherWithdraw = renderedForm(await otherPage.text(), `/me/work/leave/${other.id}/withdraw`);
  for (const method of ["get", "post"] as const) {
    let before = await state([owner, otherOwner]);
    const own = method === "get" ? await http.get(undefined, "/me/work/leave") : await http.post(undefined, "/me/work/leave", ask);
    assert.equal(own.status, 401); assert.match(await own.text(), /Sign in to see your leave and expenses/); assert.deepEqual(await state([owner, otherOwner]), before);
    before = await state([owner, otherOwner]);
    const admin = method === "get" ? await http.get(undefined, "/work/staff-leave") : await http.post(undefined, `/work/staff-leave/${filed.id}/approve`, approve);
    assert.equal(admin.status, 401); assert.match(await admin.text(), /Sign in to review leave and expenses/); assert.deepEqual(await state([owner, otherOwner]), before);
  }
  for (const caller of [zero, companyAdmin, selfStaff]) {
    for (const method of ["get", "post"] as const) {
      let before = await state([owner, otherOwner]);
      const own = method === "get" ? await http.get(caller, "/me/work/leave") : await http.post(caller, "/me/work/leave", ask);
      assert.equal(own.status, 403); assert.match(await own.text(), /Only StudentHub staff ask for leave and claim expenses here/); assert.deepEqual(await state([owner, otherOwner]), before);
    }
    let before = await state([owner, otherOwner]); const list = await http.get(caller, "/work/staff-leave"); assert.equal(list.status, 403); assert.match(await list.text(), /Only StudentHub operator admins review leave requests/); assert.deepEqual(await state([owner, otherOwner]), before);
    before = await state([owner, otherOwner]); const decide = await http.post(caller, `/work/staff-leave/${filed.id}/approve`, approve); assert.equal(decide.status, 403); assert.match(await decide.text(), /Only StudentHub operator admins review leave requests/); assert.deepEqual(await state([owner, otherOwner]), before);
  }
  for (const request of [() => http.get(reviewerStaff, "/work/staff-leave"), () => http.post(reviewerStaff, `/work/staff-leave/${filed.id}/approve`, approve)]) {
    const before = await state([owner, otherOwner]); const response = await request(); assert.equal(response.status, 403); assert.match(await response.text(), /Only StudentHub operator admins review leave requests/); assert.deepEqual(await state([owner, otherOwner]), before);
  }
  const before = await state([owner, otherOwner]); const otherPerson = await http.post(reviewerStaff, `/me/work/leave/${other.id}/withdraw`, otherWithdraw);
  assert.equal(otherPerson.status, 404); assert.match(await otherPerson.text(), /There is no such request of yours/); assert.deepEqual(await state([owner, otherOwner]), before);
});

test("LEAVE_ACCEPT_ORIGIN foreign and cross-site form posts are refused without changing leave", async (t) => {
  const staff = await operatorStaff("origin"); const http = await browser(t, [staff, rootAdmin]);
  const ask = await leaveForm(http, staff, { kind: "casual", fromDate: "2034-08-10", toDate: "2034-08-10", note: "Synthetic origin" });
  const hostileHeaders: Record<string, string>[] = [{ origin: "https://foreign.test.invalid" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of hostileHeaders) {
    const before = await state([staff]); const denied = await http.post(staff, "/me/work/leave", ask, headers); assert.equal(denied.status, 403); assert.match(await denied.text(), /Only StudentHub staff ask for leave and claim expenses here/); assert.deepEqual(await state([staff]), before);
  }
  const { id } = await fileLeave(http, staff, "9"); const mine = await http.get(staff, "/me/work/leave"); const withdraw = renderedForm(await mine.text(), `/me/work/leave/${id}/withdraw`);
  const review = await http.get(rootAdmin, `/work/staff-leave?staff=${encodeURIComponent(staff)}`); const approve = renderedForm(await review.text(), `/work/staff-leave/${id}/approve`);
  for (const headers of hostileHeaders) {
    let before = await state([staff]); const deniedWithdraw = await http.post(staff, `/me/work/leave/${id}/withdraw`, withdraw, headers); assert.equal(deniedWithdraw.status, 403); assert.match(await deniedWithdraw.text(), /Only StudentHub staff ask for leave and claim expenses here/); assert.deepEqual(await state([staff]), before);
    before = await state([staff]); const deniedApprove = await http.post(rootAdmin, `/work/staff-leave/${id}/approve`, approve, headers); assert.equal(deniedApprove.status, 403); assert.match(await deniedApprove.text(), /Couldn&#39;t read the form/); assert.deepEqual(await state([staff]), before);
  }
});
