import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { InMemoryApprovedProfileAdapter, SYNTHETIC_PROFILE_FIXTURES } from "../../profile/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A9 (SHU-156): staff view a person's account read-only for 15 minutes,
// with a reason. It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. Staff start a view from the person's Access page with a reason, see the person's own
// profile with every form, script and link taken out, and never hold a session as the person. The person sees the date
// of the view, never the staff member. Refused and denied requests write nothing.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a9acc-${randomUUID().slice(0, 8)}`;
const nameOf = (id: string) => `Person ${id.split("-")[2]} ${TAG}`;
/** The person's own My profile document, as the gateway renders it for them. */
const MY_PROFILE = /<title>My profile · StudentHub<\/title>[\s\S]*<h1 id="profile-heading">My profile<\/h1>/;
/** Distinct synthetic profile values for the target and for the staff member, read through the existing profile adapter. */
const TARGET_MARKER = `Target objective ${TAG}`;
const STAFF_MARKER = `Staff objective ${TAG}`;
const WRITE_TABLES = ["staff_views", "login_sessions", "grants", "person_profiles"] as const;

type Persona = "admin" | "staff" | "target" | "operator" | "company" | "reader" | "caller" | "victim" | "expired" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let grantedRootAdmin: string | undefined, profiles: InMemoryApprovedProfileAdapter;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a view could write. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const views = async (target: string) => (await pool.query<{ staff_principal_id: string; reason: string; minutes: number; fresh: boolean }>(
  `SELECT staff_principal_id, reason, extract(epoch FROM expires_at - started_at)::int / 60 AS minutes,
          started_at > clock_timestamp() - interval '1 minute' AS fresh
     FROM staff_views WHERE target_principal_id = $1 ORDER BY started_at`, [target])).rows;
const sessionsOf = async (target: string) => Number((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM login_sessions WHERE person_id = $1", [target])).rows[0]!.n);
const held = async (target: string) => (await pool.query<{ role: string }>("SELECT role FROM grants WHERE principal_id = $1", [target])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  // The journey needs the root admin at "this organization and its sub-companies". A reused database whose root admin
  // holds another scope cannot run it: stop with that reason before the suite writes anything, and leave someone else's
  // grant alone.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A9 acceptance suite on a database whose root admin is at subtree or has none`);
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "target", "operator", "company", "reader", "caller", "victim", "expired"] as const) who[key] = await principal(key);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.operator, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  const company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentOrgId: ROOT }));
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), who.reader, who.admin]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
  profiles = new InMemoryApprovedProfileAdapter({
    links: [{ principalId: who.target, candidateRef: `${TAG}-target` }, { principalId: who.staff, candidateRef: `${TAG}-staff` },
      { principalId: who.expired, candidateRef: `${TAG}-expired` }],
    rows: new Map([
      [`${TAG}-target`, { ...SYNTHETIC_PROFILE_FIXTURES.populated, candidate_objective: TARGET_MARKER, candidate_language_pref: "en" }],
      [`${TAG}-staff`, { ...SYNTHETIC_PROFILE_FIXTURES.populated, candidate_objective: STAFF_MARKER, candidate_language_pref: "en" }],
      [`${TAG}-expired`, { ...SYNTHETIC_PROFILE_FIXTURES.populated, candidate_objective: `Expired objective ${TAG}`, candidate_language_pref: "en" }],
    ]),
  });
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env, profiles)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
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

const viewPath = (id: string) => `/admin/access/people/${encodeURIComponent(id)}/view`;
/** Whether the view page offers `persona` the form to start a view. */
const offered = async (call: Call, persona: Persona, target: string) =>
  /<form method="post" action="\/admin\/access\/people\/[^"]+\/view">/.test(await (await call(viewPath(target), persona)).text());

test("A9_ACCEPT_VIEW staff start a view with a reason and see the person's own profile read-only; no session as the person; the person sees the date, not who", async (t) => {
  const call = await gateway(t);
  const target = who.target;
  const sessionsBefore = await sessionsOf(target);
  // The adapter is live and tells the two apart: each person's own My profile shows their own value only.
  const targetOwn = await (await call("/profile", "target")).text();
  assert.ok(targetOwn.includes(TARGET_MARKER) && !targetOwn.includes(STAFF_MARKER), "the target's own profile shows the target's value");
  const staffOwn = await (await call("/profile", "staff")).text();
  assert.ok(staffOwn.includes(STAFF_MARKER) && !staffOwn.includes(TARGET_MARKER), "the staff member's own profile shows the staff value");
  const start = await call(viewPath(target), "staff");
  assert.equal(start.status, 200);
  const startHtml = await start.text();
  assert.match(startHtml, new RegExp(`View as ${nameOf(target)} for 15 minutes`), "the start form names the person and the 15 minutes");
  assert.doesNotMatch(startHtml, MY_PROFILE, "before a view: the profile is not shown");
  assert.ok(!startHtml.includes(TARGET_MARKER), "before a view: none of the profile's values are shown");

  const reason = `Support ticket ${TAG}`;
  const started = await call(viewPath(target), "staff", { targetPrincipalId: target, reason });
  assert.equal(started.status, 303, "starting a view redirects");
  assert.equal(started.headers.get("location"), viewPath(target));
  const recorded = await views(target);
  assert.deepEqual(recorded, [{ staff_principal_id: who.staff, reason, minutes: 15, fresh: true }], "one view row: both identities, the reason, 15 minutes");

  const page = await call(viewPath(target), "staff");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'none'/, "the browser refuses any form submission from the view");
  const html = await page.text();
  assert.match(html, MY_PROFILE, "the view shows the person's own My profile document");
  assert.ok(html.includes(TARGET_MARKER), "the view shows the target's own profile values");
  assert.ok(!html.includes(STAFF_MARKER), "the view shows none of the staff member's own profile values");
  assert.match(html, new RegExp(`Viewing as ${nameOf(target)}, read-only, until \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC\\.`), "the banner says read-only and until when");
  assert.doesNotMatch(html, /<form\b|<script\b|<input\b|<button\b|<textarea\b|<select\b/i, "nothing on the view can act");
  assert.deepEqual([...html.matchAll(/<a\b[^>]*href="([^"]*)"/gi)].map((m) => m[1]), [`/admin/access/people/${encodeURIComponent(target)}`], "the only link is the banner's way back");
  assert.equal(await sessionsOf(target), sessionsBefore, "staff never hold a session as the person");

  // The person's own Access page says a view happened, and when, never who.
  const own = await (await call("/profile/access", "target")).text();
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(own.includes(`StudentHub staff opened a view of your account on ${today}`), "the person sees the date of the view");
  assert.ok(!own.includes("Person staff") && !own.includes(who.staff) && !own.includes(reason), "the person does not see who viewed or why");
});

test("A9_ACCEPT_EXPIRY a view older than 15 minutes shows nothing of the profile; starting again records a new view", async (t) => {
  const call = await gateway(t);
  const target = who.expired;
  // A view this staff member started 20 minutes ago (the table is append-only, so the fixture writes it already ended).
  await pool.query(`INSERT INTO staff_views (id, staff_principal_id, target_principal_id, reason, started_at, expires_at)
    SELECT $1, $2, $3, 'Earlier ticket', t, t + interval '15 minutes' FROM (SELECT clock_timestamp() - interval '20 minutes' AS t) x`, [randomUUID(), who.staff, target]);
  const ended = await (await call(viewPath(target), "staff")).text();
  assert.doesNotMatch(ended, MY_PROFILE, "an ended view shows nothing of the profile");
  assert.ok(!ended.includes(`Expired objective ${TAG}`), "an ended view shows none of the profile's values");
  assert.match(ended, /for 15 minutes<\/button>/, "an ended view offers a new one");
  const started = await call(viewPath(target), "staff", { targetPrincipalId: target, reason: `New ticket ${TAG}` });
  assert.equal(started.status, 303);
  assert.equal((await views(target)).length, 2, "a new view is its own row");
  const renewed = await (await call(viewPath(target), "staff")).text();
  assert.match(renewed, MY_PROFILE, "the new view shows the profile");
  assert.ok(renewed.includes(`Expired objective ${TAG}`), "the new view shows the person's own values");
});

test("A9_ACCEPT_GUARDS staff cannot view StudentHub staff or themselves; an admin can view staff; refused views write nothing", async (t) => {
  const call = await gateway(t);
  assert.equal(await offered(call, "staff", who.operator), false, "staff are not offered a view of other StudentHub staff");
  assert.equal(await offered(call, "staff", who.staff), false, "nobody is offered a view of themselves");
  const before = await snapshot();
  for (const [persona, target, label] of [["staff", who.operator, "staff viewing staff"], ["staff", who.staff, "staff viewing themselves"], ["admin", who.admin, "admin viewing themselves"]] as const) {
    const res = await call(viewPath(target), persona, { targetPrincipalId: target, reason: "Not allowed" });
    assert.equal(res.status, 403, `${label} status`);
    assert.match(await res.text(), /Nothing was started\./);
  }
  const bad = await call(viewPath(who.target), "staff", { targetPrincipalId: who.target, reason: "x" });
  assert.equal(bad.status, 400, "a reason under 3 characters starts nothing");
  assert.deepEqual(await snapshot(), before, "refused views write nothing");

  assert.equal(await offered(call, "admin", who.operator), true, "an admin is offered a view of StudentHub staff");
  const started = await call(viewPath(who.operator), "admin", { targetPrincipalId: who.operator, reason: `Audit ${TAG}` });
  assert.equal(started.status, 303);
  assert.deepEqual((await views(who.operator)).map((v) => v.staff_principal_id), [who.admin]);
});

test("A9_ACCEPT_DENIED people without an operator grant get the signed-out 404 on the view and write nothing; a cross-site start is refused", async (t) => {
  const call = await gateway(t);
  // A signed-in caller with no grant and the person they try to view: fresh people the earlier cases did not touch.
  const victim = who.victim, target = who.target;
  assert.deepEqual(await held(who.caller), [], "the caller starts with no grant");
  assert.deepEqual(await views(victim), [], "nobody has viewed the victim");
  assert.equal(await sessionsOf(who.caller), 1, "the caller is signed in");
  assert.equal((await call("/profile/access", "caller")).status, 200, "the caller's session works");
  const before = await snapshot();
  for (const id of [target, victim]) {
    for (const body of [undefined, { targetPrincipalId: id, reason: "Denied view" }]) {
      const signedOut = await call(viewPath(id), null, body);
      assert.equal(signedOut.status, 404, `signed out ${body ? "POST" : "GET"}`);
      const expected = await signedOut.text();
      for (const persona of ["unknown", "caller", "company", "reader"] as const) {
        const res = await call(viewPath(id), persona, body);
        assert.equal(res.status, 404, `denied: ${persona} ${body ? "POST" : "GET"} status`);
        assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
      }
    }
  }
  const cross = await call(viewPath(target), "staff", { targetPrincipalId: target, reason: "Cross site" }, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 400, "cross-site start status");
  assert.match(await cross.text(), /Nothing was started\./);
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
});
