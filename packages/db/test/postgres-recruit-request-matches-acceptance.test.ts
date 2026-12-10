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

// Synthetic acceptance evidence for release row O-09 (a request's matches, as its company sees them:
// /recruit/requests/:requestId/matches). It is not release verification: the row stays "built" until the separate
// release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. The recruitment lead suggests people for a company's request and invites people to it
// through the staff forms; the invited people answer through their own invitation forms. The company's owner opens the
// request's matches: suggested people, and invited people with their answer, newest first, each linked to the person's
// page for the request. A suggested person who is also invited is listed once, as invited; a withdrawn invitation and a
// paused person are not listed. The lead, another company's owner, a candidate and a signed-in caller with no role get
// the shared unknown-path answer, an unknown session gets the signed-out answer, and nothing is written.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `o09acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_requests", "recruit_request_events", "recruit_pipeline_cards", "recruit_invitations", "recruit_outbox", "account_pauses"] as const;
const PEOPLE = ["suggested", "both", "fresh", "seen", "accepted", "declined", "withdrawn", "paused"] as const;

type Person = typeof PEOPLE[number];
type Persona = "lead" | "owner" | "rival" | "caller" | Person | "unknown";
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

/** Row count and an order-independent hash of every table a matches page, or a request against it, could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const invitationOf = async (requestId: string, person: Person) => (await pool.query<{ id: string }>(
  "SELECT id FROM recruit_invitations WHERE request_id = $1 AND person_principal_id = $2", [requestId, who[person]])).rows[0]!.id;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "o09", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_requests")).rowCount, 0, "the suite's own database starts with no request");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "owner", "rival", "caller", ...PEOPLE] as const) who[key] = await principal(key);
  // The recruitment lead: an operator admin (pipelineLeadDecision), who suggests and invites people for any request.
  await authz.grantMany(who.lead, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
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

/** A company of its own for each test, owned by `owner`, with one active store and one open request. */
async function company(owner: "owner" | "rival", label: string): Promise<{ orgId: string; name: string; store: string; requestId: string; title: string }> {
  const orgId = `${TAG}-${label}-${randomUUID().slice(0, 8)}`, companyName = `${label} Co ${TAG}`, store = `${label} store ${TAG}`, title = `${label} cashier ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who[owner], [{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(who[owner], orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const created = await requests.create(who[owner], orgId, { storeId, positionTitle: title, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour",
    positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", `fixture: ${companyName} asks for staff`);
  return { orgId, name: companyName, store, requestId: (created as { requestId: string }).requestId, title };
}
async function suggest(call: Call, requestId: string, person: Person) {
  const res = await call(`/recruit/staff/requests/${requestId}/cards`, "lead", { personId: who[person] });
  assert.equal(res.status, 303, `the lead suggests ${person}`);
}
async function invite(call: Call, requestId: string, person: Person): Promise<string> {
  const res = await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who[person] });
  assert.equal(res.status, 303, `the lead invites ${person}`);
  return invitationOf(requestId, person);
}
async function answer(call: Call, id: string, person: Person, to: "seen" | "accept" | "decline") {
  assert.equal((await call(`/recruit/invitations/${id}/${to}`, person, {})).status, 303, `${person} answers ${to}`);
}
/** The matches table's rows, in page order, as [person, label]. */
function rows(page: string, requestId: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /<tr><th scope="row"><a class="text-link" href="\/recruit\/requests\/([^/"]+)\/people\/([^"]+)">([^<]*)<\/a><\/th><td>([^<]*)<\/td>/g;
  for (let m = re.exec(page); m; m = re.exec(page)) {
    assert.equal(m[1], requestId, "each person links to their page for this request");
    const key = (Object.keys(who) as (keyof typeof who)[]).find((k) => who[k] === decodeURIComponent(m![2]!));
    assert.equal(m[3], name(key ?? "?"), "each person is shown by name");
    out.push([key ?? m[2]!, m[4]!]);
  }
  return out;
}
const matches = (requestId: string) => `/recruit/requests/${requestId}/matches`;
async function signedOut(call: Call, path: string): Promise<{ status: number; text: string }> {
  const res = await call(path, null);
  return { status: res.status, text: await res.text() };
}

test("O09_ACCEPT_LIST the company sees suggested and invited people newest first, each once, linked to their page", async (t) => {
  const call = await gateway(t);
  const c = await company("owner", "List");

  const request = await (await call(`/recruit/requests/${c.requestId}`, "owner")).text();
  assert.ok(request.includes(`<a class="text-link" href="${matches(c.requestId)}">Matches</a>`), "request page: the company has a Matches link");
  const first = await call(matches(c.requestId), "owner");
  assert.equal(first.status, 200, "matches before anyone: status");
  const empty = await first.text();
  assert.ok(empty.includes(`<p>${c.title} · ${c.name} · ${c.store} · Open</p>`), "matches: the request, company, store and status");
  assert.ok(empty.includes("<p>No one has been suggested or invited yet.</p>"), "matches before anyone: nobody yet");

  await suggest(call, c.requestId, "suggested");
  await suggest(call, c.requestId, "both");
  await invite(call, c.requestId, "both");
  await invite(call, c.requestId, "fresh");
  await answer(call, await invite(call, c.requestId, "seen"), "seen", "seen");
  const before = await snapshot();
  const res = await call(matches(c.requestId), "owner");
  assert.equal(res.status, 200, "matches: status");
  const page = await res.text();
  assert.deepEqual(rows(page, c.requestId), [["seen", "Invited, seen"], ["fresh", "Invited, not seen yet"], ["both", "Invited, not seen yet"], ["suggested", "Suggested"]],
    "matches: newest first; a suggested person who is invited is listed once, as invited");
  assert.ok(page.includes(`<a class="text-link" href="/recruit/requests/${c.requestId}">Back to the request</a>`), "matches: back to the request");
  assert.deepEqual(await snapshot(), before, "reading the matches writes nothing");
});

test("O09_ACCEPT_ANSWERS answers show on the company's matches; a withdrawn invitation and a paused person are not listed", async (t) => {
  const call = await gateway(t);
  const c = await company("owner", "Answers");
  await answer(call, await invite(call, c.requestId, "accepted"), "accepted", "accept");
  await answer(call, await invite(call, c.requestId, "declined"), "declined", "decline");
  const withdrawn = await invite(call, c.requestId, "withdrawn");
  await suggest(call, c.requestId, "paused");
  const shown = rows(await (await call(matches(c.requestId), "owner")).text(), c.requestId);
  assert.deepEqual(shown, [["paused", "Suggested"], ["withdrawn", "Invited, not seen yet"], ["declined", "Invited, declined"], ["accepted", "Invited, accepted"]], "matches: every answer, newest first");

  assert.equal((await call(`/recruit/staff/invitations/${withdrawn}/withdraw`, "lead", { requestId: c.requestId })).status, 303, "the lead withdraws an invitation");
  const pause = await new PostgresAccessPausesStore({ pool }).apply({ callerId: who.lead, request: { targetPrincipalId: who.paused, action: "pause", reason: `Synthetic pause ${TAG}` }, decide: () => ({ kind: "apply" as const }) });
  assert.equal(pause.kind, "paused", "fixture: the suggested person is paused");
  const after = rows(await (await call(matches(c.requestId), "owner")).text(), c.requestId);
  assert.deepEqual(after, [["declined", "Invited, declined"], ["accepted", "Invited, accepted"]], "matches: no withdrawn invitation and no paused person");
});

test("O09_ACCEPT_DENIED the lead, another company, candidates and people with no role get the unknown-path answer; unknown sessions are signed out; nothing is written", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const c = await company("owner", "Denied");
  const other = await company("rival", "Rival");
  await invite(call, c.requestId, "fresh");
  assert.equal((await call(matches(other.requestId), "rival")).status, 200, "the rival company sees its own request's matches");
  const before = await snapshot();

  for (const persona of ["lead", "rival", "fresh", "caller"] as const) {
    const unknownPath = await call(`/recruit/requests/${c.requestId}/nothing-here`, persona);
    assert.equal(unknownPath.status, 404, `${persona}: an unknown path answers 404`);
    const expected = await unknownPath.text();
    const res = await call(matches(c.requestId), persona);
    assert.equal(res.status, 404, `denied: ${persona} matches status`);
    assert.equal(await res.text(), expected, `denied: ${persona} gets the unknown-path bytes`);
  }
  const missing = await call(matches(randomUUID()), "owner");
  assert.equal(missing.status, 404, "an unknown request: status");
  assert.equal(await missing.text(), await (await call(`/recruit/requests/${c.requestId}/nothing-here`, "owner")).text(), "an unknown request: the unknown-path bytes");
  assert.equal((await call(matches(c.requestId), "owner", {})).status, 404, "a post to the matches: 404");
  const expected = await signedOut(call, matches(c.requestId));
  assert.equal(expected.status, 401, "signed out: matches asks to sign in");
  const res = await call(matches(c.requestId), "unknown");
  assert.equal(res.status, expected.status, "unknown session: status as signed out");
  assert.equal(await res.text(), expected.text, "unknown session: the same bytes as signed out");
  assert.deepEqual(await snapshot(), before, "denied requests write nothing");
});
