import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresLoginStore, PostgresOrganizationStoresStore, PostgresRecruitRequestsStore } from "@studenthub/db";
import { pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision, requestCreateDecision, requestReadDecision, requestTransitionAllowed, requestTransitionDecision } from "../../recruit/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-08 (a company's staff requests: /recruit/requests,
// /recruit/requests/new, /recruit/requests/create, /recruit/requests/:requestId and its transition form). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A company owner opens the new-request form, creates an open request and a draft, finds
// both in the company list and its status filters, and reads each request page. An invalid form is answered with the
// form again and writes nothing. The owner moves a draft to Open and closes it as cancelled; each change is recorded in
// the request's activity, and a change that is no longer allowed is refused and writes nothing. Another company's
// owner, a candidate and a signed-in caller with no role get 404 on every page and form of the company, an unknown
// session gets the signed-out answer, a store of another company is refused, and cross-site posts are refused.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `o08acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_requests", "recruit_request_events", "recruit_outbox"] as const;
const LIST = "/recruit/requests";

type Persona = "owner" | "rival" | "applicant" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined, requests: PostgresRecruitRequestsStore, stores: PostgresOrganizationStoresStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const name = (key: string) => `Person ${key} ${TAG}`;

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: name(prefix), email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a request form, page or status change could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const row = async (requestId: string) => (await pool.query<{ org_id: string; store_id: string; created_by_principal_id: string; status: string; close_reason: string | null }>(
  "SELECT org_id, store_id, created_by_principal_id, status, close_reason FROM recruit_requests WHERE id = $1", [requestId])).rows[0];
const events = async (requestId: string) => (await pool.query<{ from_status: string | null; to_status: string; close_reason: string | null; actor_principal_id: string }>(
  "SELECT from_status, to_status, close_reason, actor_principal_id FROM recruit_request_events WHERE request_id = $1 ORDER BY at, id", [requestId])).rows
  .map((e) => [e.from_status, e.to_status, e.close_reason, e.actor_principal_id]);
const ofCompany = async (orgId: string) => (await pool.query("SELECT 1 FROM recruit_requests WHERE org_id = $1", [orgId])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "o08", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_requests")).rowCount, 0, "the suite's own database starts with no request");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["owner", "rival", "applicant", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.applicant, [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  });
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (path: string, persona: Persona | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** A company of its own for each test, owned by `owner`, with one active store. */
async function company(owner: "owner" | "rival", label: string): Promise<{ orgId: string; storeId: string; name: string; store: string }> {
  const orgId = `${TAG}-${label}-${randomUUID().slice(0, 8)}`, companyName = `${label} Co ${TAG}`, store = `${label} store ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who[owner], [{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(who[owner], orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  return { orgId, storeId, name: companyName, store };
}
/** The fields of the new-request form, as a browser posts them. */
const form = (orgId: string, storeId: string, positionTitle: string, extra: Record<string, string> = {}): Record<string, string> => ({
  orgId, storeId, positionTitle, headcount: "2", positionType: "part_time", periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly",
  compensationText: "3 KWD an hour", gender: "any", location: "", priority: "0", description: `Help at the store ${TAG}`, ...extra,
});
/** A request made through the store directly (fixture), open or kept as a draft. */
async function ask(c: { orgId: string; storeId: string }, positionTitle: string, draft = false): Promise<string> {
  const created = await requests.create(who.owner, c.orgId, { storeId: c.storeId, positionTitle, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour",
    positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft });
  assert.equal(created.kind, "created", `fixture: the company asks for ${positionTitle}`);
  return (created as { requestId: string }).requestId;
}
const listed = (page: string, requestId: string) => page.includes(`href="/recruit/requests/${requestId}"`);
const fact = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
const created = (res: Response) => /^\/recruit\/requests\/([0-9a-f-]{36})$/.exec(res.headers.get("location") ?? "")?.[1];
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("O08_ACCEPT_CREATE an owner creates an open request and a draft through the form, finds them in the list and its filters, and an invalid form writes nothing", async (t) => {
  const call = await gateway(t);
  const c = await company("owner", "Create");
  assert.equal(await ofCompany(c.orgId), 0, "starting state: the company has no request");

  const empty = await call(`${LIST}?org=${c.orgId}`, "owner");
  assert.equal(empty.status, 200, "list: status");
  const emptyPage = await empty.text();
  assert.ok(emptyPage.includes("<p>No requests yet.</p>"), "list: the company has no request yet");
  assert.ok(emptyPage.includes(`<a class="button primary" href="/recruit/requests/new?org=${c.orgId}">New request</a>`), "list: the owner may start a request");
  const opened = await call(`/recruit/requests/new?org=${c.orgId}`, "owner");
  assert.equal(opened.status, 200, "new form: status");
  const formPage = await opened.text();
  assert.ok(formPage.includes(`<input type="hidden" name="orgId" value="${c.orgId}">`) && formPage.includes(`<option value="${c.storeId}">${c.store}</option>`), "new form: the company and its store");

  const open = await call("/recruit/requests/create", "owner", form(c.orgId, c.storeId, `Weekend cashier ${TAG}`));
  assert.equal(open.status, 303, "create open: status");
  const openId = created(open);
  assert.ok(openId, "create open: to the new request's page");
  assert.deepEqual(await row(openId), { org_id: c.orgId, store_id: c.storeId, created_by_principal_id: who.owner, status: "open", close_reason: null }, "create open: the row");
  assert.deepEqual(await events(openId), [[null, "open", null, who.owner]], "create open: the created event");
  const draft = await call("/recruit/requests/create", "owner", form(c.orgId, c.storeId, `Draft stocker ${TAG}`, { draft: "on" }));
  assert.equal(draft.status, 303, "create draft: status");
  const draftId = created(draft);
  assert.ok(draftId, "create draft: to the new request's page");
  assert.equal((await row(draftId))?.status, "draft", "create draft: kept as a draft");

  const all = await (await call(`${LIST}?org=${c.orgId}`, "owner")).text();
  assert.ok(listed(all, openId) && listed(all, draftId), "list: both requests");
  const onlyDrafts = await (await call(`${LIST}?org=${c.orgId}&status=draft`, "owner")).text();
  assert.ok(listed(onlyDrafts, draftId) && !listed(onlyDrafts, openId), "status filter: drafts only");
  const onlyOpen = await (await call(`${LIST}?org=${c.orgId}&status=open`, "owner")).text();
  assert.ok(listed(onlyOpen, openId) && !listed(onlyOpen, draftId), "status filter: open only");

  const page = await call(`${LIST}/${openId}`, "owner");
  assert.equal(page.status, 200, "request page: status");
  const request = await page.text();
  assert.ok(request.includes(`<h1>Weekend cashier ${TAG}<span class="accent">.</span></h1>`), "request page: the role");
  assert.ok(request.includes(fact("Company", c.name)) && request.includes(fact("Store", c.store)) && request.includes(fact("Status", "Open")), "request page: company, store and status");
  assert.ok(request.includes(fact("People needed", "2")) && request.includes(fact("Period", "2026-12-01 to 2026-12-31")) && request.includes(fact("Compensation", "3 KWD an hour")), "request page: headcount, period and pay");
  assert.ok(request.includes(`: Created as Open by ${name("owner")}</li>`), "request page: the created event with its actor");

  const before = await snapshot();
  const invalid = await call("/recruit/requests/create", "owner", form(c.orgId, c.storeId, `Backwards dates ${TAG}`, { periodStart: "2026-12-31", periodEnd: "2026-12-01" }));
  assert.equal(invalid.status, 400, "invalid form: status");
  assert.ok((await invalid.text()).includes('<p role="alert">Some details were missing or not valid. Check each field and try again.</p>'), "invalid form: the form again with the message");
  const untitled = await call("/recruit/requests/create", "owner", form(c.orgId, c.storeId, ""));
  assert.equal(untitled.status, 400, "a form without a role title: status");
  assert.deepEqual(await snapshot(), before, "invalid forms write nothing");
});

test("O08_ACCEPT_STATUS an owner opens a draft and closes it as cancelled; each change is in the activity and a change no longer allowed writes nothing", async (t) => {
  const call = await gateway(t);
  const c = await company("owner", "Status");
  const requestId = await ask(c, `Evening barista ${TAG}`, true);
  assert.deepEqual(await events(requestId), [[null, "draft", null, who.owner]], "starting state: a draft");

  const draftPage = await (await call(`${LIST}/${requestId}`, "owner")).text();
  assert.ok(draftPage.includes(fact("Status", "Draft")), "draft page: status");
  const action = `<form method="post" action="/recruit/requests/${requestId}/transition">`;
  assert.ok(draftPage.includes(`${action}<input type="hidden" name="to" value="open"><button class="button" type="submit">Move to Open</button></form>`), "draft page: Move to Open");
  assert.ok(draftPage.includes('<input type="hidden" name="closeReason" value="cancelled"><button class="button" type="submit">Close as cancelled</button>'), "draft page: Close as cancelled");

  const moved = await call(`${LIST}/${requestId}/transition`, "owner", { to: "open" });
  assert.equal(moved.status, 303, "move to open: status");
  assert.equal(moved.headers.get("location"), `${LIST}/${requestId}`, "move to open: back to the request");
  assert.equal((await row(requestId))?.status, "open", "move to open: the row");
  const skipped = await snapshot();
  const jump = await call(`${LIST}/${requestId}/transition`, "owner", { to: "filled" });
  assert.equal(jump.status, 409, "open to filled: refused");
  assert.deepEqual(await snapshot(), skipped, "open to filled: nothing written");

  const closed = await call(`${LIST}/${requestId}/transition`, "owner", { to: "closed", closeReason: "cancelled" });
  assert.equal(closed.status, 303, "close as cancelled: status");
  assert.deepEqual(await row(requestId), { org_id: c.orgId, store_id: c.storeId, created_by_principal_id: who.owner, status: "closed", close_reason: "cancelled" }, "close as cancelled: the row");
  assert.deepEqual(await events(requestId), [[null, "draft", null, who.owner], ["draft", "open", null, who.owner], ["open", "closed", "cancelled", who.owner]], "close as cancelled: every change is an event");

  const closedPage = await (await call(`${LIST}/${requestId}`, "owner")).text();
  assert.ok(closedPage.includes(fact("Status", "Closed (cancelled)")), "closed page: status with the reason");
  assert.ok(closedPage.includes(`: Draft → Open by ${name("owner")}</li>`) && closedPage.includes(`: Open → Closed (cancelled) by ${name("owner")}</li>`), "closed page: the activity");
  assert.ok(!closedPage.includes(action), "closed page: no status change is offered");
  const listing = await (await call(`${LIST}?org=${c.orgId}&status=closed`, "owner")).text();
  assert.ok(listed(listing, requestId) && listing.includes("<td>Closed (cancelled)</td>"), "list: under Closed, with the reason");

  const before = await snapshot();
  const again = await call(`${LIST}/${requestId}/transition`, "owner", { to: "closed", closeReason: "fulfilled" });
  assert.equal(again.status, 409, "close again: refused");
  assert.ok((await again.text()).includes("That status change isn’t allowed any more."), "close again: the message");
  const reopen = await call(`${LIST}/${requestId}/transition`, "owner", { to: "open" });
  assert.equal(reopen.status, 409, "reopen a closed request: refused");
  assert.deepEqual(await snapshot(), before, "refused changes write nothing");
});

test("O08_ACCEPT_DENIED other companies' owners, candidates, people with no role and unknown sessions see and change nothing; foreign stores and cross-site posts write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const c = await company("owner", "Denied");
  const other = await company("rival", "Rival");
  const requestId = await ask(c, `Store supervisor ${TAG}`);
  const draftId = await ask(c, `Draft cleaner ${TAG}`, true);
  const before = await snapshot();

  const pages = [`${LIST}?org=${c.orgId}`, `/recruit/requests/new?org=${c.orgId}`, `${LIST}/${requestId}`, `${LIST}/${draftId}`];
  const posts: [string, Record<string, string>][] = [
    ["/recruit/requests/create", form(c.orgId, c.storeId, `Taken over ${TAG}`)],
    [`${LIST}/${requestId}/transition`, { to: "closed", closeReason: "cancelled" }],
    [`${LIST}/${draftId}/transition`, { to: "open" }],
  ];
  for (const persona of ["rival", "applicant", "caller"] as const) {
    for (const path of pages) assert.equal((await call(path, persona)).status, 404, `denied: ${persona} ${path} status`);
    for (const [path, body] of posts) assert.equal((await call(path, persona, body)).status, 404, `denied: ${persona} posts ${path} status`);
  }
  for (const [path, body] of [...pages.map((path) => [path, undefined] as const), ...posts]) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.equal((await call("/recruit/requests/create", "rival", form(c.orgId, other.storeId, `Own store ${TAG}`))).status, 404, "the rival's store in the owner's company: refused");
  assert.equal((await call("/recruit/requests/create", "owner", form(c.orgId, other.storeId, `Foreign store ${TAG}`))).status, 404, "a store of another company: refused");
  assert.equal((await call("/recruit/requests/create", "owner", form(c.orgId, c.storeId, `Cross site ${TAG}`), "https://elsewhere.test.invalid")).status, 403, "cross-site create status");
  assert.equal((await call(`${LIST}/${requestId}/transition`, "owner", { to: "closed", closeReason: "cancelled" }, "https://elsewhere.test.invalid")).status, 403, "cross-site close status");
  assert.deepEqual(await snapshot(), before, "denied, foreign-store and cross-site requests write nothing");
  assert.deepEqual([(await row(requestId))?.status, (await row(draftId))?.status, await ofCompany(other.orgId)], ["open", "draft", 0], "the requests keep their status and the rival company has none");
});
