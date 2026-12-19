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

// Synthetic acceptance evidence for release row A-08, the staff side of requests: the queue of every company's requests
// (/recruit/staff/requests, legacy /story/list), a request's story view with its recruiter assignment
// (/recruit/staff/requests/:id and its assign form, legacy /story/view and /story/assign) and a recruiter's own requests
// (/recruit/staff/my-requests, legacy /story/active-story and /story/all-old-stories). The legacy story status workflow
// is exclusion EX-08, whose decision is open, so A-08 stays open; this suite proves only what is served. It is not
// release verification.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database), dropped afterwards even if setup or a close fails. Companies
// create and move their requests through the recruit lane's own store as their owner; staff assign recruiters through
// the gateway's form, and a recruiter adds a person to the pipeline through the gateway. Who sees and changes what is
// decided only by the real wiring.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a08acc${randomUUID().slice(0, 8)}`;
const QUEUE = "/recruit/staff/requests", MINE = "/recruit/staff/my-requests";
const story = (id: string) => `${QUEUE}/${id}`;
// What the pages read and what an assignment or a card writes.
const WATCHED = ["recruit_requests", "recruit_request_events", "recruit_pipeline_cards", "recruit_pipeline_events", "recruit_invitations", "grants", "principals"] as const;
const SUMMARY_KEYS = ["closeReason", "headcount", "lastChange", "orgId", "organizationName", "positionTitle", "requestId", "status", "storeName"];
const ASSIGNED_KEYS = [...SUMMARY_KEYS, "assignedAt", "cards"].sort();

type Persona = "lead" | "staff" | "recruiter" | "second" | "owner" | "candidate" | "caller" | "unknown";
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
/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const assignment = async (requestId: string) => (await pool.query<{ recruiter: string | null; at: Date | null }>(
  "SELECT assigned_recruiter_principal_id AS recruiter, assigned_at AS at FROM recruit_requests WHERE id = $1", [requestId])).rows[0]!;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // A mutation harness names the database before it spawns this run (ACCEPTANCE_RUN_DATABASE), so it can drop it if this run never ends.
  db = await isolatedImportDatabase(URL, "a08", (drop) => { dropDb = drop; }, "recruit_acceptance_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM recruit_requests) AS r")).rows, [{ g: 0, r: 0 }],
    "the suite's own database starts with no grant and no request");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "staff", "recruiter", "second", "owner", "candidate", "caller"] as const) who[key] = await principal(key);
  // The recruitment lead is an operator admin; staff see every request and assign; recruiters work the ones assigned to them.
  await authz.grantMany(who.lead, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.recruiter, [{ orgId: ROOT, role: "recruiter", scope: "subtree" }]);
  await authz.grantMany(who.second, [{ orgId: ROOT, role: "recruiter", scope: "subtree" }]);
  await authz.grantMany(who.candidate, [{ orgId: ROOT, role: "candidate", scope: "self" }]);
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
  // Each resource's cleanup is registered as soon as it is acquired, and they close in reverse order. Every step runs;
  // the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** A request as `persona`; a POST sends `form` urlencoded, or `json` as JSON. Origin and Sec-Fetch-Site are set independently. */
  return (persona: Persona | null, path: string, options: { accept?: string; form?: Record<string, string>; json?: unknown; origin?: string; site?: string } = {}) => {
    const { accept = "application/json", form, json, origin = ORIGIN, site = "same-origin" } = options;
    const posting = form !== undefined || json !== undefined;
    return fetch(base + path, { method: posting ? "POST" : "GET", redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": site,
        ...(posting ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : json !== undefined ? { body: JSON.stringify(json) } : {}) });
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** A 200 answer read whole: never cached, and no person's email address anywhere in it. */
async function shown(call: Call, persona: Persona, path: string, accept = "text/html"): Promise<string> {
  const res = await call(persona, path, { accept });
  assert.equal(res.status, 200, `${persona} ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: never cached`);
  const body = await res.text();
  for (const id of Object.values(who)) assert.equal(body.includes(`${id}@example.invalid`), false, `${persona} ${path}: no email address appears`);
  return body;
}
const read = async <T>(call: Call, persona: Persona, path: string): Promise<T> => JSON.parse(await shown(call, persona, path, "application/json")) as T;

interface Summary { requestId: string; orgId: string; organizationName: string; storeName: string | null; positionTitle: string; headcount: number; status: string; closeReason: string | null; lastChange: string }
interface Queue { requests: Summary[]; nextCursor: string | null; status: string | null }
interface Assigned { recruiterId: string; recruiterName: string | null; mine: boolean; state: string; requests: (Summary & { assignedAt: string; cards: Record<string, number> })[]; nextCursor: string | null; seesAllRequests: boolean }
interface Pipeline { request: { requestId: string; positionTitle: string; status: string; recruiter: { personId: string; name: string | null } | null; assignedAt: string | null; headcount: number };
  stages: Record<string, { cardId: string; personName: string | null }[]>; canAssign: boolean; canMove: boolean; recruiters: { personId: string; name: string | null }[] }

/** A company of the test's own, owned by the owner, with one store and these requests (`draft` ones stay drafts). */
async function company(label: string, titles: readonly (readonly [title: string, draft: boolean])[]): Promise<{ orgId: string; name: string; store: string; ids: string[] }> {
  const orgId = `${TAG}-${label}-${randomUUID().slice(0, 8)}`, companyName = `${label} Co ${TAG}`, store = `${label} store ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(who.owner, orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const ids: string[] = [];
  for (const [title, draft] of titles) {
    const created = await requests.create(who.owner, orgId, { storeId, positionTitle: title, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour",
      positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft });
    assert.equal(created.kind, "created", `fixture: ${companyName} asks for ${title}`);
    ids.push((created as { requestId: string }).requestId);
  }
  return { orgId, name: companyName, store, ids };
}
async function move(requestId: string, to: "filling" | "filled" | "closed", closeReason: "fulfilled" | "cancelled" | null = null) {
  assert.equal((await requests.transition(who.owner, requestId, to, closeReason)).kind, "transitioned", `fixture: the owner moves the request to ${to}`);
}
/** The rows of these requests only (other tests' rows are left out), in page order. */
const only = <T extends { requestId: string }>(rows: readonly T[], ids: readonly string[]) => rows.filter((r) => ids.includes(r.requestId));

test("A08_ACCEPT_QUEUE staff and the lead read every company's requests newest first with drafts left out, filter them by status, and open each request's story", async (t) => {
  const call = await gateway(t);
  const c = await company("Queue", [["Draft role", true], ["Cashier <A&B>", false], ["Packer", false], ["Closer", false]]);
  const [draft, cashier, packer, closer] = c.ids as [string, string, string, string];
  await move(packer, "filling");
  await move(closer, "closed", "cancelled");
  const mine = [draft, cashier, packer, closer];
  const unchanged = await snapshot();
  for (const persona of ["staff", "lead"] as const) {
    const queue = await read<Queue>(call, persona, QUEUE);
    assert.deepEqual(Object.keys(queue).sort(), ["nextCursor", "requests", "status"], `${persona}: the queue's fields and no others`);
    for (const r of queue.requests) assert.deepEqual(Object.keys(r).sort(), SUMMARY_KEYS, `${persona}: a queued request's fields and no others`);
    assert.deepEqual(only(queue.requests, mine).map((r) => [r.positionTitle, r.status, r.closeReason, r.organizationName, r.storeName, r.headcount, r.orgId]), [
      ["Closer", "closed", "cancelled", c.name, c.store, 2, c.orgId], ["Packer", "filling", null, c.name, c.store, 2, c.orgId], ["Cashier <A&B>", "open", null, c.name, c.store, 2, c.orgId]],
    `${persona}: every company's requests, newest first, drafts left out`);
    assert.deepEqual([queue.status, queue.nextCursor], [null, null], `${persona}: no filter, one page`);
  }
  for (const [status, expected] of [["open", [cashier]], ["filling", [packer]], ["closed", [closer]], ["draft", []]] as const) {
    const queue = await read<Queue>(call, "staff", `${QUEUE}?status=${status}`);
    assert.deepEqual([queue.status, only(queue.requests, mine).map((r) => r.requestId)], [status, expected], `the queue filtered to ${status}`);
    for (const r of queue.requests) assert.equal(r.status, status, `the ${status} filter shows ${status} requests only`);
  }
  for (const query of ["status=lost", "status=open&status=closed", "page=2", "cursor=not-a-cursor"]) {
    const res = await call("staff", `${QUEUE}?${query}`);
    assert.deepEqual([res.status, await res.json()], [400, { error: "invalid_request" }], `the queue refuses ${query}`);
  }
  const page = await shown(call, "staff", QUEUE);
  assert.ok(page.includes(`<a class="text-link" href="${story(cashier)}">Cashier &lt;A&amp;B&gt;</a>`), "each row opens the request's story, its title escaped");
  assert.equal(page.includes("Cashier <A&B>"), false, "the title's markup never appears raw");
  assert.equal(page.includes(story(draft)), false, "a draft is not linked");
  assert.ok(page.includes(`href="${MINE}">My requests</a>`), "the queue links My requests");
  for (const [id, status, canAssign] of [[cashier, "open", true], [packer, "filling", true], [closer, "closed", false]] as const) {
    const view = await read<Pipeline>(call, "staff", story(id));
    assert.deepEqual([view.request.requestId, view.request.status, view.request.recruiter, view.canAssign], [id, status, null, canAssign],
      "staff open each request's story, not yet assigned; they may assign it unless it is closed");
  }
  assert.equal((await shown(call, "staff", story(closer))).includes(`action="${story(closer)}/assign"`), false, "a closed story has no assign form");
  assert.ok((await shown(call, "staff", story(cashier))).includes(`action="${story(cashier)}/assign"`), "an open story has the assign form");
  assert.deepEqual(await snapshot(), unchanged, "reading the queue and the stories writes nothing");
});

test("A08_ACCEPT_STORY staff assign a recruiter, who works the request and sees it under My requests until it is closed, when it moves to their finished requests", async (t) => {
  const call = await gateway(t);
  const c = await company("Story", [["Story role", false], ["Other role", false]]);
  const [role, other] = c.ids as [string, string];
  const before = await read<Pipeline>(call, "staff", story(role));
  assert.deepEqual([before.canAssign, before.canMove, before.request.recruiter, before.request.assignedAt], [true, false, null, null], "staff may assign; nobody is assigned yet");
  const choices = before.recruiters.map((r) => r.personId);
  for (const key of ["recruiter", "second", "staff"] as const) assert.ok(choices.includes(who[key]), `${key} can be chosen as the recruiter`);
  for (const key of ["lead", "owner", "candidate", "caller"] as const) assert.equal(choices.includes(who[key]), false, `${key} is not offered as a recruiter`);
  // Staff assign the recruiter from the story's own form.
  const assigned = await call("staff", `${story(role)}/assign`, { accept: "text/html", form: { recruiterId: who.recruiter } });
  assert.deepEqual([assigned.status, assigned.headers.get("location")], [303, story(role)], "the assign form goes back to the story");
  const first = await assignment(role);
  assert.equal(first.recruiter, who.recruiter, "the recruiter is stored");
  assert.ok(first.at, "the first assignment time is stored");
  const view = await read<Pipeline>(call, "recruiter", story(role));
  assert.deepEqual([view.request.recruiter, view.request.assignedAt, view.canMove, view.canAssign], [{ personId: who.recruiter, name: name("recruiter") }, first.at!.toISOString(), true, false],
    "the recruiter sees themself assigned, and may work the request but not reassign it");
  const html = await shown(call, "recruiter", story(role));
  assert.ok(html.includes(`Recruiter: ${name("recruiter")}`), "the story names the recruiter");
  // The recruiter adds a person; My requests counts them.
  const card = await call("recruiter", `${story(role)}/cards`, { json: { personId: who.candidate } });
  assert.equal(card.status, 200, "the recruiter adds a person to the pipeline");
  const active = await read<Assigned>(call, "recruiter", MINE);
  assert.deepEqual(Object.keys(active).sort(), ["mine", "nextCursor", "recruiterId", "recruiterName", "requests", "seesAllRequests", "state"], "My requests' fields and no others");
  for (const r of active.requests) assert.deepEqual(Object.keys(r).sort(), ASSIGNED_KEYS, "an assigned request's fields and no others");
  assert.deepEqual([active.mine, active.state, active.recruiterId, active.seesAllRequests, active.requests.map((r) => [r.requestId, r.assignedAt, r.headcount, r.cards])],
    [true, "active", who.recruiter, false, [[role, first.at!.toISOString(), 2, { suggested: 1, contacted: 0, interviewing: 0, offered: 0, placed: 0 }]]],
    "the recruiter's own active request, with the person suggested of the two needed");
  assert.deepEqual((await read<Assigned>(call, "recruiter", `${MINE}?state=past`)).requests, [], "nothing finished yet");
  const mineHtml = await shown(call, "recruiter", MINE);
  assert.ok(mineHtml.includes(`<a class="text-link" href="${story(role)}">Story role</a>`), "My requests opens the story");
  assert.ok(mineHtml.includes("1 suggested of 2"), "My requests shows who is in the pipeline");
  // A recruiter sees only their own assignments; the lead may name any recruiter, other staff may not.
  assert.deepEqual((await read<Assigned>(call, "second", MINE)).requests, [], "another recruiter has nothing assigned");
  const lead = await read<Assigned>(call, "lead", `${MINE}?recruiter=${encodeURIComponent(who.recruiter)}`);
  assert.deepEqual([lead.mine, lead.recruiterName, lead.seesAllRequests, lead.requests.map((r) => r.requestId)], [false, name("recruiter"), true, [role]], "the lead reads the recruiter's requests");
  assert.ok((await shown(call, "lead", `${MINE}?recruiter=${encodeURIComponent(who.recruiter)}`)).includes(`Requests of ${name("recruiter")}`), "the lead's page names whose requests they are");
  // Reassigning keeps the first assignment time; the first recruiter loses the request.
  assert.equal((await call("staff", `${story(role)}/assign`, { json: { recruiterId: who.second } })).status, 200, "staff reassign the request");
  const second = await assignment(role);
  assert.deepEqual([second.recruiter, second.at?.toISOString()], [who.second, first.at!.toISOString()], "the new recruiter is stored, the first assignment time kept");
  assert.equal((await call("recruiter", story(role))).status, 404, "the first recruiter no longer opens the story");
  assert.deepEqual((await read<Assigned>(call, "recruiter", MINE)).requests, [], "nor sees it in My requests");
  assert.deepEqual((await read<Assigned>(call, "second", MINE)).requests.map((r) => r.requestId), [role], "the new recruiter sees it");
  // Closing the request moves it to the recruiter's finished requests; a closed request cannot be reassigned.
  await move(role, "closed", "fulfilled");
  assert.deepEqual((await read<Assigned>(call, "second", MINE)).requests, [], "a closed request leaves the active tab");
  const past = await read<Assigned>(call, "second", `${MINE}?state=past`);
  assert.deepEqual(past.requests.map((r) => [r.requestId, r.status, r.closeReason]), [[role, "closed", "fulfilled"]], "it is listed under finished");
  const unchanged = await snapshot();
  const closed = await call("staff", `${story(role)}/assign`, { json: { recruiterId: who.recruiter } });
  assert.deepEqual([closed.status, await closed.json()], [409, { error: "request_closed" }], "a closed request cannot be reassigned");
  const ineligible = await call("staff", `${story(other)}/assign`, { json: { recruiterId: who.candidate } });
  assert.deepEqual([ineligible.status, await ineligible.json()], [409, { error: "recruiter_ineligible" }], "only a recruiter or staff member can be assigned");
  assert.deepEqual(await snapshot(), unchanged, "a refused assignment writes nothing");
});

test("A08_ACCEPT_DENIED companies, candidates and people with no role see no request queue, story or recruiter list, recruiters see no queue and no one else's list, and an assignment from another site is refused", async (t) => {
  const call = await gateway(t);
  const c = await company("Denied", [["Denied role", false]]);
  const [role] = c.ids as [string];
  assert.equal((await call("staff", `${story(role)}/assign`, { json: { recruiterId: who.recruiter } })).status, 200, "fixture: the recruiter is assigned");
  const unchanged = await snapshot();
  const notFound = { json: JSON.stringify({ error: "not_found" }) };
  for (const persona of ["owner", "candidate", "caller"] as const) {
    for (const path of [QUEUE, story(role), MINE, `${MINE}?recruiter=${encodeURIComponent(who.recruiter)}`]) {
      const res = await call(persona, path);
      assert.equal(`${res.status} ${await res.text()}`, `404 ${notFound.json}`, `${persona} GET ${path}: not found`);
      const page = await call(persona, path, { accept: "text/html" });
      assert.equal(page.status, 404, `${persona} GET ${path} as a page: not found`);
      assert.equal((await page.text()).includes("Denied role"), false, `${persona} GET ${path}: the request is not shown`);
    }
    const assign = await call(persona, `${story(role)}/assign`, { json: { recruiterId: who[persona] } });
    assert.equal(`${assign.status} ${await assign.text()}`, `404 ${notFound.json}`, `${persona} assigns: not found`);
  }
  // Recruiters do not read the queue, and only the lead names another recruiter.
  const queue = await call("recruiter", QUEUE);
  assert.equal(`${queue.status} ${await queue.text()}`, `404 ${notFound.json}`, "a recruiter GET the queue: not found");
  for (const persona of ["second", "staff"] as const) {
    const other = await call(persona, `${MINE}?recruiter=${encodeURIComponent(who.recruiter)}`);
    assert.equal(`${other.status} ${await other.text()}`, `404 ${notFound.json}`, `${persona} GET another recruiter's requests: not found`);
  }
  assert.equal((await call("second", story(role))).status, 404, "a recruiter does not open a request assigned to someone else");
  const recruiterAssign = await call("recruiter", `${story(role)}/assign`, { json: { recruiterId: who.recruiter } });
  assert.equal(`${recruiterAssign.status} ${await recruiterAssign.text()}`, `404 ${notFound.json}`, "a recruiter cannot assign, not even their own request");
  // Signed out and unknown sessions get the signed-out answer.
  for (const persona of [null, "unknown"] as const)
    for (const path of [QUEUE, story(role), MINE]) {
      const res = await call(persona, path);
      assert.equal(`${res.status} ${await res.text()}`, `401 ${JSON.stringify({ error: "unauthorized" })}`, `${persona ?? "signed out"} GET ${path}: sign in`);
    }
  // An assignment must come from this gateway's own pages.
  for (const [label, options] of [["another origin", { origin: "https://elsewhere.test.invalid" }], ["a cross-site fetch with this origin", { site: "cross-site" }]] as const) {
    const res = await call("staff", `${story(role)}/assign`, { json: { recruiterId: who.second }, ...options });
    assert.equal(`${res.status} ${await res.text()}`, `403 ${JSON.stringify({ error: "origin_rejected" })}`, `an assignment from ${label}: refused`);
  }
  assert.deepEqual(await snapshot(), unchanged, "no refused request writes anything");
  assert.equal((await assignment(role)).recruiter, who.recruiter, "the request keeps its recruiter");
});
