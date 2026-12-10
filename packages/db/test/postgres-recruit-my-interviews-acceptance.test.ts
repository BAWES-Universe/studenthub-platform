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

// Synthetic acceptance evidence for release row C-09 (a person's interviews: /recruit/my-interviews and
// /recruit/interviews/:id). It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A candidate joins a company's request pipeline by accepting a lead's invitation; the
// lead schedules an interview through the request's interviews form. The person sees it on their interviews list and
// page with the Kuwait time, length, mode and place. Once the lead records an evaluation, the person sees the outcome
// only, never the rating or the notes; a cancelled interview shows as cancelled. Scheduling and cancelling queue a
// notice for the person; an evaluation queues none. Nobody else sees the person's interviews, the person cannot change
// them, unknown sessions are refused, and refused requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c09acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_interviews", "recruit_interview_evaluations", "recruit_pipeline_cards", "recruit_outbox"] as const;
const MINE = "/recruit/my-interviews";
const COMPANY = `Sultan Co ${TAG}`;
const STORE = `Avenues ${TAG}`;
const PLACE = "Avenues, gate 3";

type Persona = "lead" | "owner" | "person" | "other" | "caller" | "unknown";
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

/** Row count and an order-independent hash of every table scheduling, evaluating or cancelling an interview could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const interviewStatus = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM recruit_interviews WHERE id = $1", [id])).rows[0]!.status;
const notices = async (subjectId: string) => (await pool.query<{ kind: string; recipient_principal_id: string }>(
  "SELECT kind, recipient_principal_id FROM recruit_outbox WHERE subject_id = $1 ORDER BY id", [subjectId])).rows.map((r) => [r.kind, r.recipient_principal_id]);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c09", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_interviews")).rowCount, 0, "the suite's own database starts with no interview");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "owner", "person", "other", "caller"] as const) who[key] = await principal(key);
  // The recruitment lead: an operator admin (pipelineLeadDecision), who invites to and schedules on any request.
  await authz.grantMany(who.lead, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  for (const key of ["person", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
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

/** The company asks for staff; returns the open request's id. */
async function ask(positionTitle: string): Promise<string> {
  const created = await requests.create(who.owner, orgId, { storeId, positionTitle, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour", positionType: "part_time",
    headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", `fixture: the company asks for ${positionTitle}`);
  return (created as { requestId: string }).requestId;
}
/** The lead invites the person and they accept, through the real forms: returns their pipeline card's id. */
async function onPipeline(call: Call, requestId: string): Promise<string> {
  assert.equal((await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who.person })).status, 303, "the lead invites the person");
  const invitation = (await pool.query<{ id: string }>("SELECT id FROM recruit_invitations WHERE request_id = $1 AND person_principal_id = $2", [requestId, who.person])).rows[0]!.id;
  assert.equal((await call(`/recruit/invitations/${invitation}/accept`, "person", {})).status, 303, "the person accepts");
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_pipeline_cards WHERE request_id = $1 AND person_principal_id = $2", [requestId, who.person])).rows[0]!.id;
}
/** A week from now at 10:30 in Kuwait, as the schedule form sends it ("YYYY-MM-DDTHH:MM", Kuwait wall clock); fixed once per run. */
const WHEN = (() => {
  const kuwait = new Date(Date.now() + 7 * 86_400_000 + 3 * 3_600_000).toISOString().slice(0, 10);
  return { form: `${kuwait}T10:30`, shown: `${kuwait} 10:30 (Kuwait)` };
})();
/** The lead schedules an interview through the request's interviews form; returns its id. */
async function schedule(call: Call, requestId: string, cardId: string, mode = "in_person"): Promise<string> {
  const res = await call(`/recruit/requests/${requestId}/interviews`, "lead", { requestId, cardId, scheduledAt: WHEN.form, durationMinutes: "45", mode, location: PLACE });
  assert.equal(res.status, 303, "the lead schedules an interview");
  assert.equal(res.headers.get("location"), `/recruit/requests/${requestId}/interviews`, "the lead schedules: back to the request's interviews");
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_interviews WHERE card_id = $1 ORDER BY created_at DESC, id LIMIT 1", [cardId])).rows[0]!.id;
}
const linked = (page: string, id: string) => page.includes(`href="/recruit/interviews/${id}"`);
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("C09_ACCEPT_SCHEDULE a lead schedules an interview; the person sees its time, length, mode and place on their list and its page", async (t) => {
  const call = await gateway(t);
  const position = `Weekend cashier ${TAG}`;
  const requestId = await ask(position);
  const cardId = await onPipeline(call, requestId);
  const id = await schedule(call, requestId, cardId);
  assert.equal(await interviewStatus(id), "scheduled", "schedule: the interview is scheduled");
  assert.deepEqual(await notices(id), [["interview.scheduled", who.person]], "schedule: the person's notice is queued");

  const list = await call(MINE, "person");
  assert.equal(list.status, 200, "list: status");
  const page = await list.text();
  const facts = `${WHEN.shown} · 45 min · In person · ${PLACE}`;
  assert.ok(linked(page, id) && page.includes(`${position}</a></h2>`), "list: the position links to the interview");
  assert.ok(page.includes(`${COMPANY} · ${STORE} · <span class="badge">Scheduled</span>`), "list: the company, store and Scheduled");
  assert.ok(page.includes(facts), "list: the Kuwait time, length, mode and place");
  const detail = await call(`/recruit/interviews/${id}`, "person");
  assert.equal(detail.status, 200, "page: status");
  const shown = await detail.text();
  assert.ok(shown.includes(`<h1>${position}</h1>`) && shown.includes(facts) && shown.includes('<span class="badge">Scheduled</span>'), "page: the same interview");
});

test("C09_ACCEPT_OUTCOME after an evaluation the person sees the outcome only; a cancelled interview shows as cancelled", async (t) => {
  const call = await gateway(t);
  const requestId = await ask(`Morning barista ${TAG}`);
  const cardId = await onPipeline(call, requestId);
  const evaluated = await schedule(call, requestId, cardId);
  const cancelled = await schedule(call, requestId, cardId, "video");

  const shared = `Friendly with customers ${TAG}`, internal = `Ask about Fridays ${TAG}`;
  const evaluate = await call(`/recruit/interviews/${evaluated}/evaluate`, "lead", { requestId, outcome: "passed", rating: "4", sharedNote: shared, internalNote: internal });
  assert.equal(evaluate.status, 303, "evaluate: status");
  assert.equal(await interviewStatus(evaluated), "completed", "evaluate: the interview is completed");
  const page = await (await call(`/recruit/interviews/${evaluated}`, "person")).text();
  assert.ok(page.includes('<span class="badge">Completed</span>') && page.includes("<p>Passed</p>"), "evaluate: the person sees Completed and Passed");
  assert.ok(!page.includes(shared) && !page.includes(internal) && !page.includes("4/5"), "evaluate: the person never sees the notes or the rating");
  assert.ok(!(await (await call(MINE, "person")).text()).includes(internal), "evaluate: nor on their list");
  assert.deepEqual(await notices(evaluated), [["interview.scheduled", who.person]], "evaluate: no notice is queued");

  const cancel = await call(`/recruit/interviews/${cancelled}/cancel`, "lead", { requestId });
  assert.equal(cancel.status, 303, "cancel: status");
  assert.equal(await interviewStatus(cancelled), "cancelled", "cancel: the interview is cancelled");
  assert.ok((await (await call(`/recruit/interviews/${cancelled}`, "person")).text()).includes('<span class="badge">Cancelled</span>'), "cancel: the person sees Cancelled");
  assert.deepEqual(await notices(cancelled), [["interview.scheduled", who.person], ["interview.cancelled", who.person]], "cancel: the person's notice is queued");
  const before = await snapshot();
  assert.equal((await call(`/recruit/interviews/${cancelled}/cancel`, "lead", { requestId })).status, 409, "cancel again: refused");
  assert.deepEqual(await snapshot(), before, "cancel again: nothing is written");
});

test("C09_ACCEPT_DENIED nobody else sees a person's interview, the person cannot change it, unknown sessions are refused, and cross-site changes write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const requestId = await ask(`Evening packer ${TAG}`);
  const cardId = await onPipeline(call, requestId);
  const id = await schedule(call, requestId, cardId);
  const before = await snapshot();

  for (const persona of ["other", "caller", "owner", "lead"] as const) {
    assert.equal((await call(`/recruit/interviews/${id}`, persona)).status, 404, `denied: ${persona} interview page status`);
    assert.ok(!linked(await (await call(MINE, persona)).text(), id), `denied: ${persona}'s own list does not show it`);
  }
  assert.ok((await (await call(MINE, "caller")).text()).includes("You have no interviews yet."), "caller: their list is empty");
  assert.equal((await call(`/recruit/interviews/${id}/cancel`, "person", { requestId })).status, 404, "the person cannot cancel it");
  assert.equal((await call(`/recruit/interviews/${id}/evaluate`, "person", { requestId, outcome: "passed", rating: "", sharedNote: "", internalNote: "" })).status, 404, "the person cannot evaluate it");
  assert.equal((await call(`/recruit/interviews/${id}/cancel`, "other", { requestId })).status, 404, "another candidate cannot cancel it");
  for (const [path, body] of [[MINE, undefined], [`/recruit/interviews/${id}`, undefined], [`/recruit/interviews/${id}/cancel`, { requestId }]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  const cross = await call(`/recruit/interviews/${id}/cancel`, "lead", { requestId }, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site cancel status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.equal(await interviewStatus(id), "scheduled", "the interview is still scheduled");
});
