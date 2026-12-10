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

// Synthetic acceptance evidence for release row A-11 (every company's interviews for StudentHub staff:
// /recruit/staff/interviews). It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. The recruitment lead invites people to a company's request, they accept, and the lead
// schedules, evaluates and cancels their interviews through the real forms. Staff and admins see every interview, latest
// first, with the person, company, position, store, Kuwait time, length, mode, status, and the outcome with its rating,
// but no evaluation note; a paused person's interviews stay on the staff list. The second page and malformed page
// parameters are answered. Recruiters, a self-scoped staff grant, the company's owner, the interviewed person and a
// signed-in caller with no role get 404 and see no interview, an unknown session gets the signed-out answer, and
// reading the page writes nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a11acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_interviews", "recruit_interview_evaluations", "recruit_pipeline_cards", "recruit_outbox", "account_pauses"] as const;
const PEOPLE = ["first", "second"] as const;
const STAFF_LIST = "/recruit/staff/interviews";
const PLACE = `Avenues, gate 3 ${TAG}`;

type Person = typeof PEOPLE[number];
type Persona = "lead" | "staff" | "recruiter" | "staffSelf" | "owner" | "caller" | Person | "unknown";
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

/** Row count and an order-independent hash of every table the staff interviews page, or a request against it, could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a11", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_interviews")).rowCount, 0, "the suite's own database starts with no interview");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "staff", "recruiter", "staffSelf", "owner", "caller", ...PEOPLE] as const) who[key] = await principal(key);
  // The recruitment lead: an operator admin (pipelineLeadDecision), who invites people and schedules their interviews.
  await authz.grantMany(who.lead, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.recruiter, [{ orgId: ROOT, role: "recruiter", scope: "subtree" }]);
  await authz.grantMany(who.staffSelf, [{ orgId: ROOT, role: "staff", scope: "self" }]);
  for (const key of PEOPLE) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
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

/** A company of its own for each test, owned by the owner, with one store and one open request. */
async function company(label: string): Promise<{ orgId: string; name: string; store: string; requestId: string; title: string }> {
  const orgId = `${TAG}-${label}-${randomUUID().slice(0, 8)}`, companyName = `${label} Co ${TAG}`, store = `${label} store ${TAG}`, title = `${label} cashier ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(who.owner, orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const created = await requests.create(who.owner, orgId, { storeId, positionTitle: title, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour",
    positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", `fixture: ${companyName} asks for staff`);
  return { orgId, name: companyName, store, requestId: (created as { requestId: string }).requestId, title };
}
/** The lead invites the person and they accept, through the real forms: returns their pipeline card's id. */
async function onPipeline(call: Call, requestId: string, person: Person): Promise<string> {
  assert.equal((await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who[person] })).status, 303, `the lead invites ${person}`);
  const invitation = (await pool.query<{ id: string }>("SELECT id FROM recruit_invitations WHERE request_id = $1 AND person_principal_id = $2", [requestId, who[person]])).rows[0]!.id;
  assert.equal((await call(`/recruit/invitations/${invitation}/accept`, person, {})).status, 303, `${person} accepts`);
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_pipeline_cards WHERE request_id = $1 AND person_principal_id = $2", [requestId, who[person]])).rows[0]!.id;
}
/** A day `days` ahead at `clock` in Kuwait, as the schedule form sends it and as the page shows it; fixed once per run. */
const at = (days: number, clock: string) => {
  const kuwait = new Date(Date.now() + days * 86_400_000 + 3 * 3_600_000).toISOString().slice(0, 10);
  return { form: `${kuwait}T${clock}`, shown: `${kuwait} ${clock} (Kuwait)` };
};
const SOONER = at(6, "14:00"), LATER = at(7, "10:30"), LATEST = at(8, "09:00");
/** The lead schedules an interview through the request's interviews form; returns its id. */
async function schedule(call: Call, requestId: string, cardId: string, when: { form: string }, mode: string): Promise<string> {
  const res = await call(`/recruit/requests/${requestId}/interviews`, "lead", { requestId, cardId, scheduledAt: when.form, durationMinutes: "45", mode, location: PLACE });
  assert.equal(res.status, 303, "the lead schedules an interview");
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_interviews WHERE card_id = $1 ORDER BY created_at DESC, id LIMIT 1", [cardId])).rows[0]!.id;
}
/** The staff list's rows for these requests only (other tests' rows are left out), in page order. */
function staffRows(page: string, requestIds: readonly string[]): string[][] {
  const out: string[][] = [];
  const re = /<tr><th scope="row">([^<]*)<\/th><td><a class="text-link" href="\/organization\/([^"]+)">([^<]*)<\/a><\/td><td><a class="text-link" href="\/recruit\/requests\/([^"/]+)\/interviews">([^<]*)<\/a><\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g;
  for (let m = re.exec(page); m; m = re.exec(page)) if (requestIds.includes(m[4]!)) out.push([m[1]!, m[2]!, m[3]!, m[5]!, m[6]!, m[7]!, m[8]!, m[9]!]);
  return out;
}
async function signedOut(call: Call, path: string): Promise<{ status: number; text: string }> {
  const res = await call(path, null);
  return { status: res.status, text: await res.text() };
}

test("A11_ACCEPT_LIST staff and admins see every interview latest first, with time, mode, status, outcome and rating but no note; a paused person stays listed", async (t) => {
  const call = await gateway(t);
  const c = await company("List");
  const first = await onPipeline(call, c.requestId, "first"), second = await onPipeline(call, c.requestId, "second");
  const evaluated = await schedule(call, c.requestId, first, LATER, "in_person");
  const cancelled = await schedule(call, c.requestId, first, SOONER, "phone");
  await schedule(call, c.requestId, second, LATEST, "video");
  const note = `Friendly with customers ${TAG}`, internal = `Ask about Fridays ${TAG}`;
  assert.equal((await call(`/recruit/interviews/${evaluated}/evaluate`, "lead", { requestId: c.requestId, outcome: "passed", rating: "4", sharedNote: note, internalNote: internal })).status, 303, "the lead evaluates an interview");
  assert.equal((await call(`/recruit/interviews/${cancelled}/cancel`, "lead", { requestId: c.requestId })).status, 303, "the lead cancels an interview");

  const before = await snapshot();
  const res = await call(STAFF_LIST, "staff");
  assert.equal(res.status, 200, "staff list: status");
  const page = await res.text();
  assert.ok(page.includes("<h1>Interviews<span class=\"accent\">.</span></h1>"), "staff list: the page");
  const expected = [
    [name("second"), c.orgId, c.name, c.title, c.store, `${LATEST.shown} · 45 min · Video`, "Scheduled", ""],
    [name("first"), c.orgId, c.name, c.title, c.store, `${LATER.shown} · 45 min · In person`, "Completed", "Passed · 4/5"],
    [name("first"), c.orgId, c.name, c.title, c.store, `${SOONER.shown} · 45 min · Phone`, "Cancelled", ""],
  ];
  assert.deepEqual(staffRows(page, [c.requestId]), expected, "staff list: latest first, with person, company, position, store, time, status and evaluation");
  assert.ok(!page.includes(note) && !page.includes(internal), "staff list: no evaluation note");
  assert.deepEqual(staffRows(await (await call(STAFF_LIST, "lead")).text(), [c.requestId]), expected, "an admin sees the same interviews");
  assert.deepEqual(await snapshot(), before, "reading the staff list writes nothing");

  const pause = await new PostgresAccessPausesStore({ pool }).apply({ callerId: who.lead, request: { targetPrincipalId: who.second, action: "pause", reason: `Synthetic pause ${TAG}` }, decide: () => ({ kind: "apply" as const }) });
  assert.equal(pause.kind, "paused", "fixture: the second person is paused");
  assert.deepEqual(staffRows(await (await call(STAFF_LIST, "staff")).text(), [c.requestId]), expected, "a paused person's interviews stay on the staff list");
});

test("A11_ACCEPT_PAGES the second page says there are no more and links back; malformed page parameters are refused", async (t) => {
  const call = await gateway(t);
  const c = await company("Pages");
  await schedule(call, c.requestId, await onPipeline(call, c.requestId, "first"), LATER, "in_person");
  const one = await (await call(STAFF_LIST, "staff")).text();
  assert.equal(staffRows(one, [c.requestId]).length, 1, "page 1: the interview");
  assert.ok(!one.includes('<nav aria-label="Pages">'), "page 1: fewer than a page, so no pager");
  const two = await call(`${STAFF_LIST}?page=2`, "staff");
  assert.equal(two.status, 200, "page 2: status");
  const second = await two.text();
  assert.ok(second.includes("<p>No more interviews.</p>") && second.includes(`<nav aria-label="Pages"><a href="${STAFF_LIST}">Later interviews</a></nav>`), "page 2: no more, and a link back");
  for (const query of ["page=0", "page=abc", "page=1&page=2", "org=x"]) {
    assert.equal((await call(`${STAFF_LIST}?${query}`, "staff")).status, 400, `?${query}: refused`);
  }
});

test("A11_ACCEPT_DENIED recruiters, self-scoped staff, the company, the interviewed person and people with no role get 404; unknown sessions are signed out; nothing is written", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const c = await company("Denied");
  await schedule(call, c.requestId, await onPipeline(call, c.requestId, "first"), LATER, "in_person");
  const before = await snapshot();

  for (const persona of ["recruiter", "staffSelf", "owner", "first", "caller"] as const) {
    const res = await call(STAFF_LIST, persona);
    assert.equal(res.status, 404, `denied: ${persona} status`);
    const text = await res.text();
    assert.ok(text.includes("This isn’t available to you.") && !text.includes(c.title) && !text.includes(name("first")), `denied: ${persona} sees no interview`);
  }
  const expected = await signedOut(call, STAFF_LIST);
  assert.equal(expected.status, 401, "signed out: asks to sign in");
  const res = await call(STAFF_LIST, "unknown");
  assert.equal(res.status, expected.status, "unknown session: status as signed out");
  assert.equal(await res.text(), expected.text, "unknown session: the same bytes as signed out");
  assert.equal((await call(STAFF_LIST, "staff", {})).status, 404, "a post to the staff list: 404");
  assert.deepEqual(await snapshot(), before, "denied requests write nothing");
});
