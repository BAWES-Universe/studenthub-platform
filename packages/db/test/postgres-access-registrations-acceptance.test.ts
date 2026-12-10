import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A7 (SHU-161): a company signs up and StudentHub staff approve it. It is
// not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A signed-in person with no role sends "Register a company"; operator staff see it on the
// review queue and approve it with a reason. Approval creates the company under the operator organization as active
// and approved to hire, and makes the person who sent it its owner at that company only, in one step. A rejection keeps
// the reason for the person and creates nothing. Staff never decide their own registration; a taken name and a paused
// person are refused. Refused and denied requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Nothing outside that database is read or written, and teardown drops only it, after closing every pool.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a7acc-${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["company_registrations", "organizations", "grants", "access_grant_events", "organization_status_overrides",
  "organization_status_events", "organization_approved_to_hire", "authorization_mutation_audit"] as const;
const REGISTER = "/companies/register";
const QUEUE = "/admin/access/registrations";
const REASON = "Licence and contact checked";

type Persona = "staff" | "otherStaff" | "founder" | "declined" | "namer" | "paused" | "caller" | "companyOwner" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
let elsewhere = "";
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a registration or its review could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query<{ org_id: string; role: string; scope: string }>(
  "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [principalId])).rows;
const registrations = async (principalId: string) => (await pool.query<{ id: string; status: string; reviewed_by: string | null; review_reason: string | null; org_id: string | null }>(
  "SELECT id, status, reviewed_by, review_reason, org_id FROM company_registrations WHERE submitter_principal_id = $1 ORDER BY submitted_at", [principalId])).rows;
const companiesNamed = async (name: string) => (await pool.query<{ id: string; parent_org_id: string | null }>(
  "SELECT id, parent_org_id FROM organizations WHERE lower(name) = lower($1) ORDER BY id", [name])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a7", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "otherStaff", "founder", "declined", "namer", "paused", "caller", "companyOwner"] as const) who[key] = await principal(key);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.otherStaff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  // An owner of another company: owning a company never opens the staff queue.
  elsewhere = `${TAG}-elsewhere-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: elsewhere, name: `Elsewhere ${TAG}`, parentOrgId: ROOT }));
  await authz.grantMany(who.companyOwner, [{ orgId: elsewhere, role: "org-owner", scope: "self" }]);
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

const form = (companyName: string) => ({ companyName, contactName: "Sara Ali", contactPosition: "HR manager", phoneNumber: "+965 2222 3333", companyEmail: "hr@company.example", requestingFor: "Weekend retail staff" });
const review = (id: string, action: "approve" | "reject", reason = REASON) => ({ registrationId: id, action, reason });
/** `persona` sends a registration from the form and is shown it as waiting; returns its id. */
async function register(call: Call, persona: Exclude<Persona, "unknown">, companyName: string): Promise<string> {
  const res = await call(REGISTER, persona, form(companyName));
  assert.equal(res.status, 303, `${persona} sends a registration`);
  assert.equal(res.headers.get("location"), `${REGISTER}?done=submitted`, `${persona}: back to the form with the sent notice`);
  const rows = await registrations(who[persona]);
  assert.equal(rows.length > 0 && rows.at(-1)!.status, "pending", `${persona}'s registration is waiting`);
  return rows.at(-1)!.id;
}
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<string> {
  const res = await call(path, null, body);
  assert.equal(res.status, 404);
  return res.text();
}

test("A7_ACCEPT_APPROVE a person with no role registers a company; staff approve it and the person owns the new active company", async (t) => {
  const call = await gateway(t);
  const name = `Founder Co ${TAG}`;
  assert.deepEqual(await held(who.founder), [], "starting state: the person holds no role");
  const page = await call(REGISTER, "founder");
  assert.equal(page.status, 200, "the form opens for a signed-in person");
  assert.match(await page.text(), /<form method="post" action="\/companies\/register">/, "the form is offered");
  const id = await register(call, "founder", name);
  const waiting = await (await call(`${REGISTER}?done=submitted`, "founder")).text();
  assert.ok(waiting.includes("Your registration is waiting for StudentHub to review it."), "the person sees it waiting");
  assert.ok(!waiting.includes('<form method="post" action="/companies/register">'), "no second form while one is waiting");
  const before = await snapshot();
  const again = await call(REGISTER, "founder", form(`Second ${name}`));
  assert.equal(again.status, 409, "a second registration while one waits: status");
  assert.ok((await again.text()).includes("You already have a registration waiting for review."));
  assert.deepEqual(await snapshot(), before, "the refused second registration writes nothing");
  assert.deepEqual(await held(who.founder), [], "no role before approval");
  assert.deepEqual(await companiesNamed(name), [], "no company before approval");

  const queue = await call(QUEUE, "staff");
  assert.equal(queue.status, 200, "staff open the queue");
  const queueHtml = await queue.text();
  assert.ok(queueHtml.includes(`<input type="hidden" name="registrationId" value="${id}">`), "the queue offers a review form for this registration");
  assert.ok(queueHtml.includes(`href="${QUEUE}/${id}"`), "the queue links the registration's details");
  const detail = await call(`${QUEUE}/${id}`, "staff");
  assert.equal(detail.status, 200, "staff open the details");
  assert.ok((await detail.text()).includes("Waiting for review"));

  const approve = await call(`${QUEUE}/${id}`, "staff", review(id, "approve"));
  assert.equal(approve.status, 303, "approve: status");
  assert.equal(approve.headers.get("location"), `${QUEUE}?done=approved`, "approve: back to the queue with the approved notice");
  const created = await companiesNamed(name);
  assert.equal(created.length, 1, "approve: one company is created");
  const orgId = created[0]!.id;
  assert.equal(created[0]!.parent_org_id, ROOT, "approve: under the operator organization");
  assert.deepEqual((await pool.query("SELECT status FROM organization_status_overrides WHERE org_id = $1", [orgId])).rows, [{ status: "active" }], "approve: the company is active");
  assert.deepEqual((await pool.query("SELECT approved FROM organization_approved_to_hire WHERE org_id = $1", [orgId])).rows, [{ approved: true }], "approve: approved to hire");
  assert.deepEqual(await held(who.founder), [{ org_id: orgId, role: "org-owner", scope: "self" }], "approve: the submitter owns the new company at this organization only");
  assert.deepEqual((await pool.query("SELECT action, role, actor_principal_id FROM access_grant_events WHERE target_principal_id = $1", [who.founder])).rows,
    [{ action: "grant", role: "org-owner", actor_principal_id: who.staff }], "approve: one grant event by the reviewer");
  assert.deepEqual(await registrations(who.founder), [{ id, status: "approved", reviewed_by: who.staff, review_reason: REASON, org_id: orgId }], "approve: the registration records the decision");

  const mine = await (await call(REGISTER, "founder")).text();
  assert.match(mine, /Approved · <a class="text-link" href="\/workspace">Open your workspace<\/a>/, "the person sees it approved");
  const teamPage = await call(`/workspace/companies/${encodeURIComponent(orgId)}/team`, "founder");
  assert.equal(teamPage.status, 200, "the new owner opens their company's Team page");

  const settled = await snapshot();
  const replay = await call(`${QUEUE}/${id}`, "otherStaff", review(id, "approve"));
  assert.equal(replay.status, 409, "replay: status");
  assert.ok((await replay.text()).includes("Someone already decided this registration."), "replay: already decided");
  assert.deepEqual(await snapshot(), settled, "the replayed approval writes nothing");
});

test("A7_ACCEPT_REJECT staff reject with a reason; the person sees it, nothing is created, and they may send another", async (t) => {
  const call = await gateway(t);
  const name = `Declined Co ${TAG}`;
  const id = await register(call, "declined", name);
  const reason = "The company email address does not belong to the company";
  const reject = await call(`${QUEUE}/${id}`, "staff", review(id, "reject", reason));
  assert.equal(reject.status, 303, "reject: status");
  assert.deepEqual(await companiesNamed(name), [], "reject: no company is created");
  assert.equal(reject.headers.get("location"), `${QUEUE}?done=rejected`, "reject: back to the queue with the rejected notice");
  assert.deepEqual(await held(who.declined), [], "reject: no role");
  assert.deepEqual(await registrations(who.declined), [{ id, status: "rejected", reviewed_by: who.staff, review_reason: reason, org_id: null }], "reject: the registration records the decision");
  const mine = await (await call(REGISTER, "declined")).text();
  assert.ok(mine.includes(`<td>Not approved</td><td>${reason}</td>`), "the person sees the rejection and its reason");
  assert.ok(mine.includes('<form method="post" action="/companies/register">'), "the person may send another registration");
  const detail = await (await call(`${QUEUE}/${id}`, "staff")).text();
  assert.ok(detail.includes("<dt>Reason</dt><dd>The company email address does not belong to the company</dd>"), "the details keep the reason");
});

test("A7_ACCEPT_REFUSED staff never decide their own registration; a taken name, a paused person and a missing reason are refused and write nothing", async (t) => {
  const call = await gateway(t);
  // Staff may register a company themselves, but another member of staff decides it.
  const own = await register(call, "otherStaff", `Staff Side Co ${TAG}`);
  // A company with the same name (any case) already exists under the operator organization.
  const takenName = `Taken Co ${TAG}`;
  await authz.upsertOrganization(createOrganization({ id: `${TAG}-taken-${randomUUID()}`, name: takenName, parentOrgId: ROOT }));
  const taken = await register(call, "namer", takenName.toUpperCase());
  // A person whose access staff paused after they sent it.
  const paused = await register(call, "paused", `Paused Co ${TAG}`);
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Synthetic pause for the A7 suite', '[]', '[]')",
    [randomUUID(), who.paused, who.staff]);
  const before = await snapshot();

  const ownReview = await call(`${QUEUE}/${own}`, "otherStaff", review(own, "approve"));
  assert.equal(ownReview.status, 409, "own registration: status");
  assert.ok((await ownReview.text()).includes("You can’t review a registration you sent."), "own registration: text");
  const takenReview = await call(`${QUEUE}/${taken}`, "staff", review(taken, "approve"));
  assert.equal(takenReview.status, 409, "taken name: status");
  assert.ok((await takenReview.text()).includes("A company with this name already exists."), "taken name: text");
  const pausedReview = await call(`${QUEUE}/${paused}`, "staff", review(paused, "approve"));
  assert.equal(pausedReview.status, 409, "paused submitter: status");
  assert.ok((await pausedReview.text()).includes("The person who sent this has their access paused."), "paused submitter: text");
  const noReason = await call(`${QUEUE}/${paused}`, "staff", review(paused, "reject", " "));
  assert.equal(noReason.status, 400, "missing reason: status");
  const mismatched = await call(`${QUEUE}/${paused}`, "staff", review(taken, "reject"));
  assert.equal(mismatched.status, 400, "a form for another registration: status");
  assert.deepEqual(await snapshot(), before, "refused reviews write nothing");
  for (const persona of ["otherStaff", "namer", "paused"] as const) assert.equal((await registrations(who[persona])).at(-1)!.status, "pending", `${persona}: still waiting`);
});

test("A7_ACCEPT_DENIED a zero-grant caller, a company owner and an unknown session get the signed-out 404 on the queue; cross-site posts write nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.deepEqual(await held(who.caller), [], "starting state: the caller holds no role");
  const target = await register(call, "companyOwner", `Owner Side Co ${TAG}`);
  const before = await snapshot();

  const paths: [string, Record<string, string> | undefined][] = [
    [QUEUE, undefined],
    [`${QUEUE}/${target}`, undefined],
    [`${QUEUE}/${target}`, review(target, "approve")],
    [`${QUEUE}/${target}`, review(target, "reject")],
  ];
  for (const persona of ["caller", "companyOwner", "unknown"] as const) {
    for (const [path, body] of paths) {
      const expected = await signedOut(call, path, body);
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `denied: ${persona} ${body ? `POST ${body.action}` : "GET"} ${path} status`);
      assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
    }
  }
  const signedOutForm = await call(REGISTER, null);
  assert.equal(signedOutForm.status, 200, "signed out: the register page asks to sign in");
  assert.ok((await signedOutForm.text()).includes("Sign in first"), "signed out: no form");
  const signedOutPost = await call(REGISTER, null, form(`Anonymous Co ${TAG}`));
  assert.equal(signedOutPost.status, 200, "signed out: a posted registration is not taken");

  const crossReview = await call(`${QUEUE}/${target}`, "staff", review(target, "approve"), "https://elsewhere.test.invalid");
  assert.equal(crossReview.status, 400, "cross-site approve status");
  const crossRegister = await call(REGISTER, "caller", form(`Cross Co ${TAG}`), "https://elsewhere.test.invalid");
  assert.equal(crossRegister.status, 400, "cross-site register status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.deepEqual(await registrations(who.caller), [], "the caller sent nothing");
  assert.equal((await registrations(who.companyOwner))[0]!.status, "pending", "the target registration is still waiting");
});
