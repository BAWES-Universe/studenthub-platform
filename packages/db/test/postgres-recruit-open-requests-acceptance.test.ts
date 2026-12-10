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

// Synthetic acceptance evidence for release row C-07 (open positions and my applications: /recruit/open-requests and
// /recruit/open-requests/:id). It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A company's open requests are advertised to candidates; its draft is not. A candidate
// filters by type and searches, opens a request and applies. The request then leaves their board and shows under
// "My applications" with the application status; applying again adds nothing. Once the company closes the request
// through its own request page, the applicant still sees it and another candidate neither sees it nor applies. People
// without the candidate role and unknown sessions are refused, and refused requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c07acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_requests", "recruit_request_events", "recruit_request_applications", "recruit_outbox"] as const;
const BOARD = "/recruit/open-requests";
const COMPANY = `Sultan Co ${TAG}`;
const STORE = `Avenues ${TAG}`;

type Persona = "owner" | "applicant" | "other" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined, requests: PostgresRecruitRequestsStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
let orgId = "", storeId = "";
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table the board, a request page, an application or a close could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const applications = async (requestId: string) => (await pool.query<{ id: string; person_principal_id: string; status: string }>(
  "SELECT id, person_principal_id, status FROM recruit_request_applications WHERE request_id = $1 ORDER BY created_at, id", [requestId])).rows;
const notices = async (requestId: string) => (await pool.query("SELECT 1 FROM recruit_outbox WHERE request_id = $1", [requestId])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c07", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_requests")).rowCount, 0, "the suite's own database starts with no request");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["owner", "applicant", "other", "caller"] as const) who[key] = await principal(key);
  for (const key of ["applicant", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  // The company that asks for staff, with its owner and one store.
  orgId = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: COMPANY, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  storeId = ((await stores.create(who.owner, orgId, { name: STORE, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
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

/** The company asks for staff (open, or kept as a draft); returns the request's id. */
async function ask(positionTitle: string, positionType: "part_time" | "full_time", draft = false): Promise<string> {
  const created = await requests.create(who.owner, orgId, { storeId, positionTitle, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour", positionType,
    headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft });
  assert.equal(created.kind, "created", `fixture: the company asks for ${positionTitle}`);
  return (created as { requestId: string }).requestId;
}
const listed = (page: string, requestId: string) => page.includes(`href="/recruit/open-requests/${requestId}"`);
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("C07_ACCEPT_BOARD a company's open requests are advertised and its draft is not; a candidate filters, searches and opens one", async (t) => {
  const call = await gateway(t);
  const partTime = await ask(`Weekend cashier ${TAG}`, "part_time");
  const fullTime = await ask(`Store supervisor ${TAG}`, "full_time");
  const draft = await ask(`Draft stocker ${TAG}`, "part_time", true);

  const board = await call(BOARD, "applicant");
  assert.equal(board.status, 200, "board: status");
  const page = await board.text();
  assert.ok(listed(page, partTime) && listed(page, fullTime), "board: both open requests are listed");
  assert.ok(page.includes(`${COMPANY} · ${STORE}`), "board: with the company and store");
  assert.ok(!listed(page, draft), "board: the draft is not listed");

  const full = await (await call(`${BOARD}?type=full_time`, "applicant")).text();
  assert.ok(listed(full, fullTime) && !listed(full, partTime), "type filter: full time only");
  const byCompany = await (await call(`${BOARD}?q=${encodeURIComponent(COMPANY)}`, "applicant")).text();
  assert.ok(listed(byCompany, partTime) && listed(byCompany, fullTime), "search: the company's name finds its requests");
  const missed = await (await call(`${BOARD}?q=${encodeURIComponent(`nothing-${TAG}`)}`, "applicant")).text();
  assert.ok(!listed(missed, partTime) && missed.includes("No open positions match right now."), "search: other words find nothing");

  const opened = await call(`${BOARD}/${partTime}`, "applicant");
  assert.equal(opened.status, 200, "request page: status");
  const request = await opened.text();
  assert.ok(request.includes(`<h1>Weekend cashier ${TAG}<span class="accent">.</span></h1>`), "request page: the position");
  assert.ok(request.includes("Pay: 3 KWD an hour (Hourly)") && request.includes("Part time · 2026-12-01 to 2026-12-31"), "request page: pay, type and period");
  assert.ok(request.includes(`<form method="post" action="/recruit/open-requests/${partTime}/apply">`), "request page: the candidate may apply");
  assert.equal((await call(`${BOARD}/${draft}`, "applicant")).status, 404, "draft request page: status");
});

test("C07_ACCEPT_APPLY a candidate applies once; the request moves to My applications; a closed request stays with its applicant only", async (t) => {
  const call = await gateway(t);
  const requestId = await ask(`Morning barista ${TAG}`, "part_time");
  assert.deepEqual(await applications(requestId), [], "starting state: nobody has applied");

  const applied = await call(`${BOARD}/${requestId}/apply`, "applicant", {});
  assert.equal(applied.status, 303, "apply: status");
  assert.equal(applied.headers.get("location"), `${BOARD}/${requestId}`, "apply: back to the request");
  const rows = await applications(requestId);
  assert.deepEqual(rows.map((r) => [r.person_principal_id, r.status]), [[who.applicant, "applied"]], "apply: one application, applied");
  assert.equal(await notices(requestId), 0, "apply: no recruiter is assigned, so no notice is queued");

  const request = await (await call(`${BOARD}/${requestId}`, "applicant")).text();
  assert.ok(request.includes('<span class="badge">Applied</span>') && !request.includes(`action="/recruit/open-requests/${requestId}/apply"`), "after applying: Applied and no form");
  assert.ok(!listed(await (await call(BOARD, "applicant")).text(), requestId), "after applying: the request leaves the board");
  const mine = await (await call(`${BOARD}?applied=1`, "applicant")).text();
  assert.ok(listed(mine, requestId) && mine.includes("<h1>My applications"), "after applying: the request is under My applications");
  assert.ok(listed(await (await call(BOARD, "other")).text(), requestId), "another candidate still sees the request on the board");

  const again = await call(`${BOARD}/${requestId}/apply`, "applicant", {});
  assert.equal(again.status, 303, "apply again: status");
  assert.deepEqual(await applications(requestId), rows, "apply again: nothing is added or changed");

  const closed = await call(`/recruit/requests/${requestId}/transition`, "owner", { to: "closed", closeReason: "fulfilled" });
  assert.equal(closed.status, 303, "the company closes the request");
  const kept = await call(`${BOARD}/${requestId}`, "applicant");
  assert.equal(kept.status, 200, "closed: the applicant still opens the request");
  assert.ok((await kept.text()).includes('<span class="badge">Applied</span>'), "closed: with the application status");
  assert.ok(listed(await (await call(`${BOARD}?applied=1`, "applicant")).text(), requestId), "closed: still under My applications");
  assert.ok(!listed(await (await call(BOARD, "other")).text(), requestId), "closed: gone from another candidate's board");
  const before = await snapshot();
  assert.equal((await call(`${BOARD}/${requestId}`, "other")).status, 404, "closed: another candidate cannot open it");
  const late = await call(`${BOARD}/${requestId}/apply`, "other", {});
  assert.equal(late.status, 409, "closed: another candidate's application is refused");
  assert.deepEqual(await snapshot(), before, "closed: the refused application writes nothing");
});

test("C07_ACCEPT_DENIED people without the candidate role and unknown sessions get no board, no request and no application; cross-site applying writes nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const requestId = await ask(`Evening packer ${TAG}`, "part_time");
  const draft = await ask(`Draft cleaner ${TAG}`, "part_time", true);
  const before = await snapshot();

  for (const persona of ["caller", "owner"] as const) {
    assert.equal((await call(BOARD, persona)).status, 404, `denied: ${persona} board status`);
    assert.equal((await call(`${BOARD}/${requestId}`, persona)).status, 404, `denied: ${persona} request page status`);
    assert.equal((await call(`${BOARD}/${requestId}/apply`, persona, {})).status, 404, `denied: ${persona} apply status`);
  }
  for (const [path, body] of [[BOARD, undefined], [`${BOARD}/${requestId}`, undefined], [`${BOARD}/${requestId}/apply`, {}]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.equal((await call(`${BOARD}/${draft}/apply`, "applicant", {})).status, 404, "a draft request: the candidate's application is refused");
  assert.equal((await call(`${BOARD}/${requestId}/apply`, "applicant", { note: "extra" })).status, 400, "an application with a field: refused");
  const cross = await call(`${BOARD}/${requestId}/apply`, "applicant", {}, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site apply status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.deepEqual(await applications(requestId), [], "nobody applied to the request");
});
