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

// Synthetic acceptance evidence for release row C-08 (a person's invitations: /recruit/invitations and
// /recruit/invitations/:id). It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A recruitment lead invites a candidate to a company's open request through the staff
// invitations form. The candidate sees the invitation as new, marks it seen and accepts it: accepting puts them on the
// request's pipeline at "contacted" and the request moves to filling, in the same step. A declined invitation adds no
// card, and a withdrawn one can no longer be accepted. Each change queues its notice. Nobody else sees or answers the
// invitation, unknown sessions are refused, and refused requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c08acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_invitations", "recruit_pipeline_cards", "recruit_pipeline_events", "recruit_requests", "recruit_request_events", "recruit_outbox"] as const;
const MINE = "/recruit/invitations";
const COMPANY = `Sultan Co ${TAG}`;
const STORE = `Avenues ${TAG}`;

type Persona = "lead" | "owner" | "invited" | "other" | "caller" | "unknown";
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

/** Row count and an order-independent hash of every table an invitation, its answer or its withdrawal could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const invitations = async (requestId: string) => (await pool.query<{ id: string; person_principal_id: string; status: string }>(
  "SELECT id, person_principal_id, status FROM recruit_invitations WHERE request_id = $1 ORDER BY person_principal_id", [requestId])).rows;
const invitationOf = async (requestId: string, personId: string) => (await invitations(requestId)).find((r) => r.person_principal_id === personId)!;
const cards = async (requestId: string) => (await pool.query<{ person_principal_id: string; stage: string }>(
  "SELECT person_principal_id, stage FROM recruit_pipeline_cards WHERE request_id = $1 ORDER BY person_principal_id", [requestId])).rows.map((r) => [r.person_principal_id, r.stage]);
const notices = async (requestId: string) => (await pool.query<{ kind: string; recipient_principal_id: string }>(
  "SELECT kind, recipient_principal_id FROM recruit_outbox WHERE request_id = $1 ORDER BY id", [requestId])).rows.map((r) => [r.kind, r.recipient_principal_id]);
const requestStatus = async (requestId: string) => (await pool.query<{ status: string }>("SELECT status FROM recruit_requests WHERE id = $1", [requestId])).rows[0]!.status;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c08", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_invitations")).rowCount, 0, "the suite's own database starts with no invitation");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "owner", "invited", "other", "caller"] as const) who[key] = await principal(key);
  // The recruitment lead: an operator admin (pipelineLeadDecision), who invites to any request.
  await authz.grantMany(who.lead, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  for (const key of ["invited", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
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
/** The lead invites `persona` through the staff invitations form; returns the invitation's id. */
async function invite(call: Call, requestId: string, persona: "invited" | "other"): Promise<string> {
  const res = await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who[persona] });
  assert.equal(res.status, 303, `the lead invites ${persona}`);
  assert.equal(res.headers.get("location"), `/recruit/staff/requests/${requestId}/invitations`, `the lead invites ${persona}: back to the request's invitations`);
  return (await invitationOf(requestId, who[persona])).id;
}
const answerForm = (id: string, to: "seen" | "accept" | "decline") => `<form method="post" action="/recruit/invitations/${id}/${to}">`;
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("C08_ACCEPT_ACCEPT a lead invites a candidate; they see it as new, mark it seen and accept it onto the request's pipeline", async (t) => {
  const call = await gateway(t);
  const position = `Weekend cashier ${TAG}`;
  const requestId = await ask(position);
  assert.deepEqual([await invitations(requestId), await cards(requestId), await notices(requestId)], [[], [], []], "starting state: no invitation, card or notice");
  const id = await invite(call, requestId, "invited");
  assert.equal((await invitationOf(requestId, who.invited)).status, "sent", "invite: one invitation, sent");
  assert.deepEqual(await notices(requestId), [["invitation.sent", who.invited]], "invite: the person's notice is queued");

  const list = await call(MINE, "invited");
  assert.equal(list.status, 200, "list: status");
  const page = await list.text();
  assert.ok(page.includes(`<h2>${position}</h2>`) && page.includes(`${COMPANY} · ${STORE} · <span class="badge">New</span>`), "list: the position, company, store and New");
  assert.ok(page.includes("Pay: 3 KWD an hour (Hourly)"), "list: the pay");
  assert.ok(page.includes(answerForm(id, "accept")) && page.includes(answerForm(id, "decline")) && page.includes(answerForm(id, "seen")), "list: accept, decline and mark seen");
  const detail = await call(`${MINE}/${id}`, "invited");
  assert.equal(detail.status, 200, "detail: status");
  assert.ok((await detail.text()).includes(answerForm(id, "accept")), "detail: the same invitation with its answers");

  assert.equal((await call(`${MINE}/${id}/seen`, "invited", {})).status, 303, "seen: status");
  const seen = await (await call(`${MINE}/${id}`, "invited")).text();
  assert.ok(seen.includes('<span class="badge">Seen</span>') && !seen.includes(answerForm(id, "seen")), "seen: shown as Seen");

  const accepted = await call(`${MINE}/${id}/accept`, "invited", {});
  assert.equal(accepted.status, 303, "accept: status");
  assert.equal(accepted.headers.get("location"), MINE, "accept: back to the invitations");
  assert.equal((await invitationOf(requestId, who.invited)).status, "accepted", "accept: the invitation is accepted");
  assert.deepEqual(await cards(requestId), [[who.invited, "contacted"]], "accept: the person is on the pipeline at contacted");
  assert.equal(await requestStatus(requestId), "filling", "accept: the request is filling");
  assert.deepEqual(await notices(requestId), [["invitation.sent", who.invited], ["invitation.accepted", who.lead]], "accept: the inviter's notice is queued");
  const after = await (await call(`${MINE}/${id}`, "invited")).text();
  assert.ok(after.includes('<span class="badge">Accepted</span>') && !after.includes(answerForm(id, "accept")), "accept: shown as Accepted, no answers left");

  const before = await snapshot();
  assert.equal((await call(`${MINE}/${id}/decline`, "invited", {})).status, 409, "after accepting: declining is refused");
  assert.equal((await call(`${MINE}/${id}/accept`, "invited", {})).status, 409, "after accepting: accepting again is refused");
  assert.deepEqual(await snapshot(), before, "after accepting: the refused answers write nothing");
});

test("C08_ACCEPT_DECLINE a declined invitation adds no card; a withdrawn invitation can no longer be accepted", async (t) => {
  const call = await gateway(t);
  const requestId = await ask(`Morning barista ${TAG}`);
  const declined = await invite(call, requestId, "invited");
  const withdrawn = await invite(call, requestId, "other");

  assert.equal((await call(`${MINE}/${declined}/decline`, "invited", {})).status, 303, "decline: status");
  assert.equal((await invitationOf(requestId, who.invited)).status, "declined", "decline: the invitation is declined");
  assert.deepEqual(await cards(requestId), [], "decline: no pipeline card");
  assert.equal(await requestStatus(requestId), "open", "decline: the request stays open");
  assert.ok((await (await call(`${MINE}/${declined}`, "invited")).text()).includes('<span class="badge">Declined</span>'), "decline: shown as Declined");

  const withdraw = await call(`/recruit/staff/invitations/${withdrawn}/withdraw`, "lead", { requestId });
  assert.equal(withdraw.status, 303, "withdraw: status");
  assert.equal((await invitationOf(requestId, who.other)).status, "withdrawn", "withdraw: the invitation is withdrawn");
  const shown = await (await call(`${MINE}/${withdrawn}`, "other")).text();
  assert.ok(shown.includes('<span class="badge">Withdrawn</span>') && !shown.includes(answerForm(withdrawn, "accept")), "withdraw: shown as Withdrawn, no answers");
  assert.deepEqual((await notices(requestId)).filter(([kind]) => kind !== "invitation.sent"), [["invitation.declined", who.lead], ["invitation.withdrawn", who.other]], "the decline and the withdrawal queue their notices");

  const before = await snapshot();
  assert.equal((await call(`${MINE}/${withdrawn}/accept`, "other", {})).status, 409, "withdrawn: accepting is refused");
  assert.deepEqual(await snapshot(), before, "withdrawn: the refused answer writes nothing");
  assert.deepEqual(await cards(requestId), [], "withdrawn: still no pipeline card");
});

test("C08_ACCEPT_DENIED nobody else sees or answers a person's invitation; unknown sessions are refused; cross-site answers write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const requestId = await ask(`Evening packer ${TAG}`);
  const id = await invite(call, requestId, "invited");
  const before = await snapshot();

  for (const persona of ["other", "caller", "owner", "lead"] as const) {
    assert.equal((await call(`${MINE}/${id}`, persona)).status, 404, `denied: ${persona} invitation page status`);
    for (const to of ["seen", "accept", "decline"] as const) assert.equal((await call(`${MINE}/${id}/${to}`, persona, {})).status, 404, `denied: ${persona} ${to} status`);
  }
  const empty = await call(MINE, "caller");
  assert.equal(empty.status, 200, "caller: their own list opens");
  const emptyPage = await empty.text();
  assert.ok(emptyPage.includes("You have no invitations yet.") && !emptyPage.includes(id), "caller: their list is empty");
  for (const [path, body] of [[MINE, undefined], [`${MINE}/${id}`, undefined], [`${MINE}/${id}/accept`, {}]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.equal((await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who.caller })).status, 404, "inviting a person without the candidate role: refused");
  assert.equal((await call(`/recruit/staff/invitations/${id}/withdraw`, "owner", { requestId })).status, 404, "the company cannot withdraw it");
  const cross = await call(`${MINE}/${id}/accept`, "invited", {}, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site accept status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.equal((await invitationOf(requestId, who.invited)).status, "sent", "the invitation is still unanswered");
});
