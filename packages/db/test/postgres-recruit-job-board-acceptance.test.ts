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

// Synthetic acceptance evidence for release row C-06 (job board: /recruit/jobs and /recruit/jobs/:jobId). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. Operator staff publish a job and keep a draft through the staff job form; a candidate
// finds the published job on the board and by search, opens it and applies with a note. The job then leaves their
// board and shows under "My applications" as applied; applying again adds nothing. Once staff close the job, the
// applicant still sees it and another candidate neither sees it nor applies. People without the candidate role and
// unknown sessions are refused, and refused requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c06acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["recruit_jobs", "recruit_job_applications", "recruit_outbox"] as const;
const BOARD = "/recruit/jobs";
const STAFF_JOBS = "/recruit/staff/jobs";
const COMPANY = `Sultan Co ${TAG}`;
const STORE = `Avenues ${TAG}`;

type Persona = "staff" | "owner" | "applicant" | "other" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
let requestId = "";
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table the board, a job page or an application could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const applications = async (jobId: string) => (await pool.query<{ id: string; person_principal_id: string; status: string; note: string | null }>(
  "SELECT id, person_principal_id, status, note FROM recruit_job_applications WHERE job_id = $1 ORDER BY created_at, id", [jobId])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c06", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_jobs")).rowCount, 0, "the suite's own database starts with no job");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "owner", "applicant", "other", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  for (const key of ["applicant", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  // The company that asked for staff, with one store and one open request that jobs are published for.
  const orgId = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name: COMPANY, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  const storeId = ((await stores.create(who.owner, orgId, { name: STORE, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  });
  const created = await requests.create(who.owner, orgId, { storeId, positionTitle: "Cashier", description: "Weekend cashiers", compensationText: "3 KWD an hour", positionType: "part_time",
    headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", "fixture: the company's request is open");
  requestId = (created as { requestId: string }).requestId;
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

/** The staff job form as the browser sends it. */
const jobForm = (position: string, status: "draft" | "active" | "closed") => ({
  requestId, position, positionAr: "", description: `Serve customers at the till ${TAG}`, descriptionAr: "", areaId: "", hoursPerDay: "6", daysPerWeek: "5",
  compensationType: "hourly", compensationAmount: "3 KWD", compensationDescription: "", compensationDescriptionAr: "", minAge: "18", maxAge: "30", gender: "any",
  availableFrom: "", availableTo: "", skills: "Arabic\nEnglish", status,
});
/** Staff publish (or save) a job through the staff form; returns its id. */
async function publish(call: Call, position: string, status: "draft" | "active"): Promise<string> {
  const res = await call(STAFF_JOBS, "staff", jobForm(position, status));
  assert.equal(res.status, 303, `staff save ${position}`);
  const id = /^\/recruit\/staff\/jobs\/([0-9a-f-]{36})$/.exec(res.headers.get("location") ?? "")?.[1];
  assert.ok(id, `staff save ${position}: redirected to the job`);
  return id;
}
const listed = (page: string, jobId: string) => page.includes(`href="/recruit/jobs/${jobId}"`);
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("C06_ACCEPT_BOARD staff publish a job and keep a draft; a candidate finds the published job on the board and by search and opens it", async (t) => {
  const call = await gateway(t);
  const position = `Weekend cashier ${TAG}`;
  const live = await publish(call, position, "active");
  const draft = await publish(call, `Draft stocker ${TAG}`, "draft");

  const board = await call(BOARD, "applicant");
  assert.equal(board.status, 200, "board: status");
  const page = await board.text();
  assert.ok(listed(page, live), "board: the published job is listed");
  assert.ok(page.includes(`${COMPANY} · ${STORE}`), "board: with its company and store");
  assert.ok(!listed(page, draft), "board: the draft is not listed");

  const found = await (await call(`${BOARD}?q=${encodeURIComponent("weekend")}`, "applicant")).text();
  assert.ok(listed(found, live), "search: a word of the position finds it");
  const missed = await call(`${BOARD}?q=${encodeURIComponent(`nothing-${TAG}`)}`, "applicant");
  assert.equal(missed.status, 200, "search: status");
  const missedPage = await missed.text();
  assert.ok(!listed(missedPage, live) && missedPage.includes("No jobs match right now."), "search: other words find nothing");

  const opened = await call(`${BOARD}/${live}`, "applicant");
  assert.equal(opened.status, 200, "job page: status");
  const job = await opened.text();
  assert.ok(job.includes(`<h1>${position}<span class="accent">.</span></h1>`), "job page: the position");
  assert.ok(job.includes("3 KWD hourly") && job.includes("6 hours a day, 5 days a week") && job.includes("Arabic, English"), "job page: pay, schedule and skills");
  assert.ok(job.includes(`<form method="post" action="/recruit/jobs/${live}/apply">`), "job page: the candidate may apply");
  assert.ok(!job.includes("Manage this job"), "job page: no staff link for a candidate");

  const hidden = await call(`${BOARD}/${draft}`, "applicant");
  assert.equal(hidden.status, 404, "draft job page: status");
});

test("C06_ACCEPT_APPLY a candidate applies once with a note; the job moves to My applications; a closed job stays with its applicant only", async (t) => {
  const call = await gateway(t);
  const position = `Morning barista ${TAG}`;
  const jobId = await publish(call, position, "active");
  assert.deepEqual(await applications(jobId), [], "starting state: nobody has applied");

  const applied = await call(`${BOARD}/${jobId}/apply`, "applicant", { note: "I can work weekends" });
  assert.equal(applied.status, 303, "apply: status");
  assert.equal(applied.headers.get("location"), `${BOARD}/${jobId}`, "apply: back to the job");
  const rows = await applications(jobId);
  assert.deepEqual(rows.map((r) => [r.person_principal_id, r.status, r.note]), [[who.applicant, "interested", "I can work weekends"]], "apply: one application, with the note");

  const job = await (await call(`${BOARD}/${jobId}`, "applicant")).text();
  assert.ok(job.includes('<span class="badge">Applied</span>') && !job.includes(`action="/recruit/jobs/${jobId}/apply"`), "after applying: the job page shows Applied and no form");
  assert.ok(!listed(await (await call(BOARD, "applicant")).text(), jobId), "after applying: the job leaves the board");
  const mine = await (await call(`${BOARD}?applied=1`, "applicant")).text();
  assert.ok(listed(mine, jobId) && mine.includes("<h1>My applications"), "after applying: the job is under My applications");
  assert.ok(listed(await (await call(BOARD, "other")).text(), jobId), "another candidate still sees the job on the board");

  const again = await call(`${BOARD}/${jobId}/apply`, "applicant", { note: "Second try" });
  assert.equal(again.status, 303, "apply again: status");
  assert.deepEqual(await applications(jobId), rows, "apply again: nothing is added or changed");

  const closed = await call(`${STAFF_JOBS}/${jobId}`, "staff", jobForm(position, "closed"));
  assert.equal(closed.status, 303, "staff close the job");
  const kept = await call(`${BOARD}/${jobId}`, "applicant");
  assert.equal(kept.status, 200, "closed: the applicant still opens the job");
  assert.ok((await kept.text()).includes('<span class="badge">Applied</span>'), "closed: with the application status");
  assert.ok(listed(await (await call(`${BOARD}?applied=1`, "applicant")).text(), jobId), "closed: still under My applications");
  assert.ok(!listed(await (await call(BOARD, "other")).text(), jobId), "closed: gone from another candidate's board");
  const before = await snapshot();
  assert.equal((await call(`${BOARD}/${jobId}`, "other")).status, 404, "closed: another candidate cannot open it");
  const late = await call(`${BOARD}/${jobId}/apply`, "other", { note: "" });
  assert.equal(late.status, 409, "closed: another candidate's application is refused");
  assert.deepEqual(await snapshot(), before, "closed: the refused application writes nothing");
});

test("C06_ACCEPT_DENIED people without the candidate role and unknown sessions get no board, no job and no application; cross-site applying writes nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const jobId = await publish(call, `Evening packer ${TAG}`, "active");
  const draft = await publish(call, `Draft cleaner ${TAG}`, "draft");
  const before = await snapshot();

  for (const persona of ["caller", "owner"] as const) {
    assert.equal((await call(BOARD, persona)).status, 404, `denied: ${persona} board status`);
    assert.equal((await call(`${BOARD}/${jobId}`, persona)).status, 404, `denied: ${persona} job page status`);
    assert.equal((await call(`${BOARD}/${jobId}/apply`, persona, { note: "" })).status, 404, `denied: ${persona} apply status`);
  }
  for (const [path, body] of [[BOARD, undefined], [`${BOARD}/${jobId}`, undefined], [`${BOARD}/${jobId}/apply`, { note: "" }]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.equal((await call(`${BOARD}/${draft}/apply`, "applicant", { note: "" })).status, 404, "a draft job: the candidate's application is refused");
  const cross = await call(`${BOARD}/${jobId}/apply`, "applicant", { note: "" }, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site apply status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.deepEqual(await applications(jobId), [], "nobody applied to the job");
});
