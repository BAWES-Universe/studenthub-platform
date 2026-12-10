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

// Synthetic acceptance evidence for release row A-10 (staff matches and staff jobs: /recruit/staff/matches,
// /recruit/staff/jobs, /recruit/staff/jobs/:id, /recruit/staff/jobs/:id/applications/:applicationId and
// /recruit/staff/applications/:id/(shortlist|reject)). It is not release verification: the row stays "built" until the
// separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. The recruitment lead suggests and invites people for open requests; StudentHub staff
// and recruiters see the open matches across requests (suggested, not yet seen, seen), and not accepted, withdrawn or
// closed-request matches. Staff publish jobs for a request, list them by status and by request, and decide on a
// candidate's application: shortlist, then reject, each queuing the candidate's notice; a decision no longer allowed is
// refused. Company owners, candidates, a self-scoped staff grant and people with no role get the unknown-path answer
// on the matches and 404 on the jobs pages and forms; recruiters, who see matches, get 404 on jobs. Unknown sessions get
// the signed-out answer and cross-site decisions are refused.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a10acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_requests", "recruit_pipeline_cards", "recruit_invitations", "recruit_jobs", "recruit_job_applications", "recruit_outbox"] as const;
const PEOPLE = ["suggested", "fresh", "seen", "accepted", "withdrawn", "closed", "applicant"] as const;
const MATCHES = "/recruit/staff/matches", JOBS = "/recruit/staff/jobs";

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

/** Row count and an order-independent hash of every table a matches page, a jobs page or a decision could write. */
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
const application = async (jobId: string) => (await pool.query<{ id: string; status: string; decided_by_principal_id: string | null }>(
  "SELECT id, status, decided_by_principal_id FROM recruit_job_applications WHERE job_id = $1", [jobId])).rows;
const notices = async (applicationId: string) => (await pool.query<{ kind: string; recipient_principal_id: string }>(
  "SELECT kind, recipient_principal_id FROM recruit_outbox WHERE subject_id = $1 ORDER BY id", [applicationId])).rows.map((r) => [r.kind, r.recipient_principal_id]);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a10", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_requests")).rowCount, 0, "the suite's own database starts with no request");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["lead", "staff", "recruiter", "staffSelf", "owner", "caller", ...PEOPLE] as const) who[key] = await principal(key);
  // The recruitment lead: an operator admin (pipelineLeadDecision), who suggests and invites people for any request.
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

/** A company of its own for each test, owned by the owner, with one store and the given open requests. */
async function company(label: string, titles: readonly string[]): Promise<{ orgId: string; name: string; store: string; requestIds: string[] }> {
  const orgId = `${TAG}-${label}-${randomUUID().slice(0, 8)}`, companyName = `${label} Co ${TAG}`, store = `${label} store ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const storeId = ((await stores.create(who.owner, orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const requestIds: string[] = [];
  for (const title of titles) {
    const created = await requests.create(who.owner, orgId, { storeId, positionTitle: title, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour",
      positionType: "part_time", headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
    assert.equal(created.kind, "created", `fixture: ${companyName} asks for ${title}`);
    requestIds.push((created as { requestId: string }).requestId);
  }
  return { orgId, name: companyName, store, requestIds };
}
async function suggest(call: Call, requestId: string, person: Person) {
  assert.equal((await call(`/recruit/staff/requests/${requestId}/cards`, "lead", { personId: who[person] })).status, 303, `the lead suggests ${person}`);
}
async function invite(call: Call, requestId: string, person: Person): Promise<string> {
  assert.equal((await call(`/recruit/staff/requests/${requestId}/invitations`, "lead", { personId: who[person] })).status, 303, `the lead invites ${person}`);
  return invitationOf(requestId, person);
}
async function answer(call: Call, id: string, person: Person, to: "seen" | "accept") {
  assert.equal((await call(`/recruit/invitations/${id}/${to}`, person, {})).status, 303, `${person} answers ${to}`);
}
/** The open-matches rows for these requests only (other tests' rows are left out), in page order: [person, request, label]. */
function matchRows(page: string, requestIds: readonly string[]): [string, string, string][] {
  const out: [string, string, string][] = [];
  const re = /<tr><th scope="row"><a class="text-link" href="\/recruit\/requests\/([^/"]+)\/people\/([^"]+)">([^<]*)<\/a><\/th><td><a class="text-link" href="\/recruit\/staff\/requests\/([^"]+)">[^<]*<\/a><br>[^<]*<\/td><td>([^<]*)<\/td>/g;
  for (let m = re.exec(page); m; m = re.exec(page)) {
    if (!requestIds.includes(m[1]!)) continue;
    assert.equal(m[4], m[1], "each match links the request's staff page");
    const key = (Object.keys(who) as (keyof typeof who)[]).find((k) => who[k] === decodeURIComponent(m![2]!));
    assert.equal(m[3], name(key ?? "?"), "each match is shown by name");
    out.push([key ?? m[2]!, m[1]!, m[5]!]);
  }
  return out;
}
/** The staff job form as the browser sends it. */
const jobForm = (requestId: string, position: string, status: "draft" | "active" | "closed") => ({
  requestId, position, positionAr: "", description: `Serve customers at the till ${TAG}`, descriptionAr: "", areaId: "", hoursPerDay: "6", daysPerWeek: "5",
  compensationType: "hourly", compensationAmount: "3 KWD", compensationDescription: "", compensationDescriptionAr: "", minAge: "18", maxAge: "30", gender: "any",
  availableFrom: "", availableTo: "", skills: "Arabic\nEnglish", status,
});
async function publish(call: Call, requestId: string, position: string, status: "draft" | "active"): Promise<string> {
  const res = await call(JOBS, "staff", jobForm(requestId, position, status));
  assert.equal(res.status, 303, `staff save ${position}`);
  const id = /^\/recruit\/staff\/jobs\/([0-9a-f-]{36})$/.exec(res.headers.get("location") ?? "")?.[1];
  assert.ok(id, `staff save ${position}: redirected to the job`);
  return id;
}
const jobListed = (page: string, jobId: string) => page.includes(`<a class="text-link" href="/recruit/staff/jobs/${jobId}">`);
const decideForm = (applicationId: string, to: "shortlist" | "reject") => `<form method="post" action="/recruit/staff/applications/${applicationId}/${to}">`;
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("A10_ACCEPT_MATCHES staff and recruiters see open suggestions and unanswered invitations on open requests, newest first", async (t) => {
  const call = await gateway(t);
  const c = await company("Matches", [`Cashier ${TAG}`, `Stocker ${TAG}`]);
  const [cashier, stocker] = c.requestIds as [string, string];
  await suggest(call, cashier, "suggested");
  await invite(call, cashier, "fresh");
  await answer(call, await invite(call, stocker, "seen"), "seen", "seen");
  await answer(call, await invite(call, stocker, "accepted"), "accepted", "accept");
  const withdrawn = await invite(call, stocker, "withdrawn");
  assert.equal((await call(`/recruit/staff/invitations/${withdrawn}/withdraw`, "lead", { requestId: stocker })).status, 303, "the lead withdraws an invitation");
  const closing = await company("Closing", [`Closing cashier ${TAG}`]);
  await invite(call, closing.requestIds[0]!, "closed");
  const mine = [cashier, stocker, closing.requestIds[0]!];
  assert.ok(matchRows(await (await call(MATCHES, "staff")).text(), mine).some(([p, r, label]) => p === "closed" && r === closing.requestIds[0] && label === "Invited, not seen yet"), "before the close: the closing request's match is listed");
  assert.equal((await call(`/recruit/requests/${closing.requestIds[0]}/transition`, "owner", { to: "closed", closeReason: "cancelled" })).status, 303, "the company closes a request");

  const before = await snapshot();
  const res = await call(MATCHES, "staff");
  assert.equal(res.status, 200, "staff matches: status");
  const page = await res.text();
  assert.ok(page.includes("<h1>Matches<span class=\"accent\">.</span></h1>"), "staff matches: the page");
  assert.deepEqual(matchRows(page, mine), [["seen", stocker, "Invited, seen"], ["fresh", cashier, "Invited, not seen yet"], ["suggested", cashier, "Suggested"]],
    "staff matches: open matches newest first; not accepted, withdrawn or on a closed request");
  assert.ok(page.includes(`<a class="text-link" href="/recruit/staff/requests/${stocker}">Stocker ${TAG}</a><br>${c.name} · ${c.store}</td>`), "staff matches: the request with its company and store");
  assert.deepEqual(matchRows(await (await call(MATCHES, "recruiter")).text(), mine).map(([p]) => p), ["seen", "fresh", "suggested"], "a recruiter sees the same matches");
  assert.deepEqual(await snapshot(), before, "reading the matches writes nothing");
});

test("A10_ACCEPT_JOBS staff list jobs by status and request, and shortlist then reject an application, each with the candidate's notice", async (t) => {
  const call = await gateway(t);
  const c = await company("Jobs", [`Barista ${TAG}`, `Packer ${TAG}`]);
  const [barista, packer] = c.requestIds as [string, string];
  const published = await publish(call, barista, `Morning barista ${TAG}`, "active");
  const draft = await publish(call, barista, `Evening barista ${TAG}`, "draft");
  const other = await publish(call, packer, `Night packer ${TAG}`, "active");

  const all = await call(JOBS, "staff");
  assert.equal(all.status, 200, "staff jobs: status");
  const list = await all.text();
  assert.ok(list.includes(`<a class="text-link" href="/recruit/staff/jobs/${published}">Morning barista ${TAG}</a> · ${c.name} · ${c.store} · Published · 0 applied</li>`), "staff jobs: the job, company, store, status and applications");
  assert.ok(jobListed(list, draft) && jobListed(list, other), "staff jobs: the draft and the other request's job");
  const drafts = await (await call(`${JOBS}?status=draft`, "staff")).text();
  assert.ok(jobListed(drafts, draft) && !jobListed(drafts, published) && !jobListed(drafts, other), "status filter: drafts only");
  const forRequest = await (await call(`${JOBS}?request=${barista}`, "staff")).text();
  assert.ok(jobListed(forRequest, published) && jobListed(forRequest, draft) && !jobListed(forRequest, other), "request filter: that request's jobs only");

  assert.equal((await call(`/recruit/jobs/${published}/apply`, "applicant", { note: `I can start Sunday ${TAG}` })).status, 303, "the candidate applies with a note");
  const [applied] = await application(published);
  assert.equal(applied?.status, "interested", "fixture: one application");
  const jobPage = await (await call(`${JOBS}/${published}`, "staff")).text();
  assert.ok(jobPage.includes(`<li>${name("applicant")} · Applied · `) && jobPage.includes(`I can start Sunday ${TAG}`), "job page: the applicant, Applied, and the note");
  assert.ok(jobPage.includes(decideForm(applied!.id, "shortlist")) && jobPage.includes(decideForm(applied!.id, "reject")), "job page: Shortlist and Reject");
  const one = await call(`${JOBS}/${published}/applications/${applied!.id}`, "staff");
  assert.equal(one.status, 200, "application page: status");
  assert.ok((await one.text()).includes("<div><dt>Status</dt><dd>Applied</dd></div>"), "application page: the status");
  assert.ok((await (await call(JOBS, "staff")).text()).includes(`Morning barista ${TAG}</a> · ${c.name} · ${c.store} · Published · 1 applied</li>`), "staff jobs: 1 applied");

  const shortlisted = await call(`/recruit/staff/applications/${applied!.id}/shortlist`, "staff", { jobId: published });
  assert.equal(shortlisted.status, 303, "shortlist: status");
  assert.equal(shortlisted.headers.get("location"), `${JOBS}/${published}`, "shortlist: back to the job");
  assert.deepEqual(await application(published), [{ id: applied!.id, status: "shortlisted", decided_by_principal_id: who.staff }], "shortlist: the application, decided by staff");
  const afterShortlist = await (await call(`${JOBS}/${published}`, "staff")).text();
  assert.ok(afterShortlist.includes(" · Shortlisted · ") && !afterShortlist.includes(decideForm(applied!.id, "shortlist")) && afterShortlist.includes(decideForm(applied!.id, "reject")), "after shortlisting: Reject only");
  assert.equal((await call(`/recruit/staff/applications/${applied!.id}/reject`, "staff", { jobId: published })).status, 303, "reject: status");
  assert.equal((await application(published))[0]?.status, "rejected", "reject: the application");
  assert.deepEqual(await notices(applied!.id), [["application.shortlisted", who.applicant], ["application.rejected", who.applicant]], "each decision queues the candidate's notice");
  const afterReject = await (await call(`${JOBS}/${published}`, "staff")).text();
  assert.ok(afterReject.includes(" · Not selected · ") && !afterReject.includes(decideForm(applied!.id, "reject")), "after rejecting: no decision is offered");

  const before = await snapshot();
  const again = await call(`/recruit/staff/applications/${applied!.id}/shortlist`, "staff", { jobId: published });
  assert.equal(again.status, 409, "shortlisting a rejected application: refused");
  assert.deepEqual(await snapshot(), before, "the refused decision writes nothing");
});

test("A10_ACCEPT_DENIED companies, candidates, self-scoped staff and people with no role see neither; recruiters get no jobs; unknown sessions are signed out; cross-site decisions write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const c = await company("Denied", [`Guard ${TAG}`]);
  const requestId = c.requestIds[0]!;
  await suggest(call, requestId, "suggested");
  const jobId = await publish(call, requestId, `Night guard ${TAG}`, "active");
  assert.equal((await call(`/recruit/jobs/${jobId}/apply`, "applicant", { note: "" })).status, 303, "fixture: the candidate applies");
  const applicationId = (await application(jobId))[0]!.id;
  const before = await snapshot();

  for (const persona of ["owner", "applicant", "staffSelf", "caller"] as const) {
    const unknownPath = await call(`${MATCHES}/nothing-here`, persona);
    assert.equal(unknownPath.status, 404, `${persona}: an unknown path answers 404`);
    const expected = await unknownPath.text();
    const res = await call(MATCHES, persona);
    assert.equal(res.status, 404, `denied: ${persona} matches status`);
    assert.equal(await res.text(), expected, `denied: ${persona} matches gets the unknown-path bytes`);
  }
  for (const persona of ["recruiter", "owner", "applicant", "staffSelf", "caller"] as const) {
    for (const path of [JOBS, `${JOBS}/${jobId}`, `${JOBS}/${jobId}/applications/${applicationId}`]) assert.equal((await call(path, persona)).status, 404, `denied: ${persona} ${path} status`);
    assert.equal((await call(`/recruit/staff/applications/${applicationId}/shortlist`, persona, { jobId })).status, 404, `denied: ${persona} shortlist status`);
    assert.equal((await call(JOBS, persona, jobForm(requestId, `Taken over ${TAG}`, "active"))).status, 404, `denied: ${persona} new job status`);
  }
  for (const [path, body] of [[MATCHES, undefined], [JOBS, undefined], [`${JOBS}/${jobId}`, undefined], [`/recruit/staff/applications/${applicationId}/reject`, { jobId }]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.equal((await call(`/recruit/staff/applications/${applicationId}/shortlist`, "staff", { jobId }, "https://elsewhere.test.invalid")).status, 403, "cross-site shortlist status");
  assert.equal((await call(MATCHES, "staff", {})).status, 404, "a post to the matches: 404");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.equal((await application(jobId))[0]?.status, "interested", "the application is still undecided");
});
