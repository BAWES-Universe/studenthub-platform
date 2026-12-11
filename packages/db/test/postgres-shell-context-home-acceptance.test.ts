import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row U-01, the context home (/workspace): the list of the signed-in person's
// own organizations and roles, and the selection of one of them. It is not release verification: the row stays "built"
// until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions, grants in
// PostgreSQL) runs over a synthetic fixture in a database of its own. A person sees exactly their own live contexts,
// selects each one and sees it as the active workspace; a revoked grant or a deleted organization drops out on the very
// next request. Each refusal tested here (no session, a malformed selection, someone else's or a forged context, another
// method, a database that cannot be reached) is checked for its status and the response fields named in the test, and
// for leaving five tables unchanged: grants, authorization_mutation_audit, organization_deletions, login_sessions and
// organizations. Nothing else is compared.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `ctxacc-${randomUUID().slice(0, 8)}`;
// The run's word is the tag spelled in letters, so it can sit in organization names.
const WORD = `W${TAG.slice(7).replace(/[0-9]/g, d => "ghijklmnop"[Number(d)]!)}`;

type Persona = "noor" | "lina" | "sara" | "omar" | "unknown" | null;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<"noor" | "lina" | "sara" | "omar", string>;
const sessions = {} as Record<Exclude<Persona, null>, string>;
const ORGS = ["alpha", "child", "beta", "private", "gone", "late"] as const;
const org = {} as Record<typeof ORGS[number], { id: string; name: string }>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  db = await isolatedImportDatabase(BASE_URL, "u01", (drop) => { dropDb = drop; }, "context_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  // Alpha's name carries markup, an ampersand and quotes, so every place it is shown must escape it. Child sits under
  // Alpha. Gone is already deleted. Late is deleted during the normal journey; nothing else uses it.
  const names = { alpha: `Alpha <b>${WORD}</b> & "Co"`, child: `Alpha child ${WORD}`, beta: `Beta ${WORD}`, private: `Private ${WORD}`, gone: `Gone ${WORD}`, late: `Late ${WORD}` };
  for (const key of ORGS) {
    org[key] = { id: `${TAG}-${key}`, name: names[key] };
    await authz.upsertOrganization(createOrganization({ id: org[key].id, name: org[key].name, ...(key === "child" ? { parentOrgId: org.alpha.id } : {}) }));
  }
  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [org.gone.id, `${TAG}-receipt`]);
  for (const key of ["noor", "lina", "sara", "omar"] as const) {
    who[key] = `${TAG}-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  sessions.unknown = token();
  // Noor: candidate and staff at Alpha (Alpha only, not its child), recruiter at Beta, staff at the deleted Gone.
  // Lina: staff at Alpha with its subtree, and staff at Late. Sara: admin at Private. Omar: no grant at all.
  await authz.grantMany(who.noor, [{ orgId: org.alpha.id, role: "candidate" }, { orgId: org.alpha.id, role: "staff" }, { orgId: org.beta.id, role: "recruiter" }, { orgId: org.gone.id, role: "staff" }]);
  await authz.grantMany(who.lina, [{ orgId: org.alpha.id, role: "staff", scope: "subtree" }, { orgId: org.late.id, role: "staff" }]);
  await authz.grantMany(who.sara, [{ orgId: org.private.id, role: "admin" }]);
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * The gateway over this run's own database; with `unreachable`, over a URL for the same database name on a port where no
 * PostgreSQL listens (127.0.0.1:1), so its queries fail.
 */
async function gateway(t: TestContext, unreachable = false) {
  const own = db!.own(URL), dead = new globalThis.URL(own);
  dead.hostname = "127.0.0.1"; dead.port = "1";
  // A host, hostaddr or port query parameter would override that address, so the dead URL drops them.
  for (const key of ["host", "hostaddr", "port"]) dead.searchParams.delete(key);
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: unreachable ? dead.toString() : own, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  // Each resource's cleanup is registered as soon as it is acquired, so a later setup failure cannot leak it. The steps
  // run in reverse order of acquisition; every step runs, and the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const runtime = createRuntimeLoginFromEnv(env)!;
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (persona: Persona, path: string, { method = "GET", accept = "text/html" }: { method?: string; accept?: string } = {}) => {
    const session = persona ? sessions[persona] : "";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
type Key = typeof ORGS[number];
const ROLE_NAME = { candidate: "Candidate", staff: "Staff", recruiter: "Recruiter", admin: "Admin" } as const;
type Role = keyof typeof ROLE_NAME;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const sel = (key: Key | { id: string }, role: string) => `/workspace?${new URLSearchParams({ org_id: typeof key === "string" ? org[key].id : key.id, role })}`;
/** A context exactly as the page lists it: the organization's id and stored name, and the role. */
const ctx = (key: Key, role: Role) => ({ orgId: org[key].id, role, organizationName: org[key].name });
const json = async (call: Call, persona: Persona, path: string) => {
  const answer = await call(persona, path, { accept: "application/json" });
  assert.equal(answer.headers.get("content-type"), "application/json", `${path} answers JSON`);
  assert.equal(answer.headers.get("cache-control"), "no-store", `${path} is not cached`);
  assert.equal(answer.headers.get("vary"), "Accept", `${path} varies by Accept`);
  return { status: answer.status, body: JSON.parse(answer.text) as Record<string, unknown> };
};
/** The context options a page lists, in order: href, organization name and role as shown, and whether it is current. */
function options(page: Answer) {
  return [...page.text.matchAll(/<a class="context-option( active)?" href="([^"]*)"( aria-current="page")?><span>([^<]*)<\/span><strong>([^<]*)<\/strong>/g)]
    .map(([, active, href, current, name, role]) => ({ href, name, role, current: Boolean(active) && Boolean(current), marked: Boolean(active) !== Boolean(current) }));
}
/** The options a page must list for these contexts, with `current` marking the selected one. */
const listed = (contexts: readonly { orgId: string; role: Role; organizationName: string }[], current?: { orgId: string; role: Role }) =>
  contexts.map((c) => ({ href: esc(`/workspace?${new URLSearchParams({ org_id: c.orgId, role: c.role })}`), name: esc(c.organizationName), role: ROLE_NAME[c.role],
    current: c.orgId === current?.orgId && c.role === current?.role, marked: false }));
function isPage(page: Answer, status: number, title: string, label: string) {
  assert.equal(page.status, status, label);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8", label);
  assert.equal(page.headers.get("cache-control"), "no-store", label);
  assert.ok(page.text.includes(`<title>${title} · StudentHub</title>`), `${label}: ${title}`);
  assert.equal(page.headers.get("set-cookie"), null, `${label} sets no cookie`);
}
/** The five compared tables, every row whole and unfiltered: grants, authorization audit, deletions, sessions and organizations. */
async function stored() {
  const rows = async (sql: string) => (await pool.query<{ r: string }>(sql)).rows.map((row) => row.r);
  return {
    grants: await rows("SELECT g::text AS r FROM grants g ORDER BY g.id"),
    audits: await rows("SELECT a::text AS r FROM authorization_mutation_audit a ORDER BY a.id"),
    deletions: await rows("SELECT d::text AS r FROM organization_deletions d ORDER BY d.org_id"),
    sessions: await rows("SELECT s::text AS r FROM login_sessions s ORDER BY s.id"),
    organizations: await rows("SELECT o::text AS r FROM organizations o ORDER BY o.id"),
  };
}
const UNAVAILABLE = "<h1>This workspace isn’t available.</h1><p>Your access may have changed. Choose one of your current workspaces to continue.</p><a class=\"button primary\" href=\"/workspace\">Choose a workspace</a>";

test("CONTEXT_ACCEPT_NORMAL a person sees exactly their own live organizations and roles, selects each one, and a revoked grant or deleted organization drops out on the next request", async (t) => {
  const call = await gateway(t);
  const noorContexts = [ctx("alpha", "candidate"), ctx("alpha", "staff"), ctx("beta", "recruiter")];

  // The list: Noor's own contexts in name order, Gone (deleted) left out, nothing of anyone else's, nothing selected.
  assert.deepEqual(await json(call, "noor", "/workspace"), { status: 200, body: { contexts: noorContexts, active: null } });
  const page = await call("noor", "/workspace");
  isPage(page, 200, "Your workspaces", "Noor's list");
  assert.deepEqual(options(page), listed(noorContexts), "the page lists the same contexts, escaped, none current");
  assert.ok(page.text.includes("<h1>Your workspaces<span class=\"accent\">.</span></h1><p>Choose the organization and role you want to use. You can switch without signing in again.</p>"));
  assert.ok(page.text.includes('<a class="nav-item active" href="/workspace" aria-current="page">Workspaces</a>'), "Workspaces is the current page");
  assert.ok(!page.text.includes(`<b>${WORD}`) && !page.text.includes(org.gone.name) && !page.text.includes(org.private.name), "names are escaped, and nothing deleted or someone else's is shown");

  // Each of Noor's contexts can be selected; the selection is the resolver's own context, and the organization card is
  // the one the role may see (a candidate gets none, staff the staff view, a recruiter the employer view).
  const card = { candidate: null, staff: "staff", recruiter: "employer", admin: "admin" } as const;
  for (const active of noorContexts) {
    const chosen = await json(call, "noor", sel({ id: active.orgId }, active.role));
    assert.equal(chosen.status, 200);
    assert.deepEqual(chosen.body.contexts, noorContexts, `selecting ${active.role} keeps the same list`);
    assert.deepEqual(chosen.body.active, active, `${active.role} at ${active.orgId} is active`);
    const organization = chosen.body.organization as { kind: string; view?: { audience: string; orgId: string; parentOrgId: string | null; registryName: string } };
    if (card[active.role] === null) assert.deepEqual(organization, { kind: "not_applicable" }, "a candidate gets no organization card");
    else assert.deepEqual([organization.kind, organization.view?.audience, organization.view?.orgId, organization.view?.parentOrgId, organization.view?.registryName],
      ["found", card[active.role], active.orgId, null, active.organizationName], `${active.role} sees the ${card[active.role]} view of that organization only`);

    const selected = await call("noor", sel({ id: active.orgId }, active.role));
    isPage(selected, 200, `${ROLE_NAME[active.role]} workspace`, `Noor as ${active.role}`);
    assert.deepEqual(options(selected), listed(noorContexts, active), `only ${active.role} at ${active.orgId} is marked current`);
    assert.ok(selected.text.includes(`<p>You’re viewing StudentHub as ${ROLE_NAME[active.role].toLowerCase()} at ${esc(active.organizationName)}.</p>`), "the page says which workspace is open");
    assert.ok(selected.text.includes('<a class="nav-item active" href="/workspace">Workspaces</a>'), "Workspaces is no longer the current page");
  }

  // A subtree grant reaches the child organization; the child shows as a child of Alpha.
  const linaContexts = [ctx("alpha", "staff"), ctx("child", "staff"), ctx("late", "staff")];
  assert.deepEqual(await json(call, "lina", "/workspace"), { status: 200, body: { contexts: linaContexts, active: null } });
  const child = await json(call, "lina", sel("child", "staff"));
  assert.deepEqual(child.body.active, ctx("child", "staff"));
  const childView = (child.body.organization as { view: { orgId: string; parentOrgId: string } }).view;
  assert.deepEqual([childView.orgId, childView.parentOrgId], [org.child.id, org.alpha.id], "the child is shown under Alpha");

  // A person with no grant still has a home: no context, and a way to their profile.
  assert.deepEqual(await json(call, "omar", "/workspace"), { status: 200, body: { contexts: [], active: null } });
  const empty = await call("omar", "/workspace");
  isPage(empty, 200, "Your workspaces", "Omar's list");
  assert.deepEqual(options(empty), []);
  assert.ok(empty.text.includes('<h2 id="context-title">No workspaces assigned</h2><p class="empty-contexts">Your personal profile is available. An organization will appear here when you’re given access.</p><a class="text-link" href="/profile">Open my profile →</a>'));

  // Revoking Beta: the very next bookmarked request for it is refused, and the rest still work. Granting it again
  // brings it back.
  await authz.revokeMany(who.noor, [{ orgId: org.beta.id, role: "recruiter" }]);
  assert.deepEqual(await json(call, "noor", sel("beta", "recruiter")), { status: 403, body: { error: "context_forbidden" } });
  assert.deepEqual(await json(call, "noor", "/workspace"), { status: 200, body: { contexts: noorContexts.slice(0, 2), active: null } });
  assert.deepEqual((await json(call, "noor", sel("alpha", "staff"))).body.active, ctx("alpha", "staff"), "the other grants still work");
  await authz.grantMany(who.noor, [{ orgId: org.beta.id, role: "recruiter" }]);
  assert.deepEqual((await json(call, "noor", sel("beta", "recruiter"))).body.active, ctx("beta", "recruiter"), "granted again, Beta is back");

  // Deleting Late: it leaves Lina's list and cannot be selected, on the very next request.
  assert.deepEqual((await json(call, "lina", sel("late", "staff"))).body.active, ctx("late", "staff"));
  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [org.late.id, `${TAG}-late`]);
  assert.deepEqual(await json(call, "lina", "/workspace"), { status: 200, body: { contexts: linaContexts.slice(0, 2), active: null } });
  assert.deepEqual(await json(call, "lina", sel("late", "staff")), { status: 403, body: { error: "context_forbidden" } });
});

test("CONTEXT_ACCEPT_DENIED no session, a malformed selection, someone else's or a forged context, another method and an unreachable database each answer as checked and leave the five compared tables unchanged", async (t) => {
  const call = await gateway(t);
  const before = await stored();

  // Signed out and an unknown session: the same sign-in answer, byte for byte, for the list and for a selection.
  const out = await call(null, "/workspace");
  isPage(out, 401, "Account access", "signed out");
  assert.ok(out.text.includes("<h1>Let’s get you signed in.</h1>"));
  for (const path of ["/workspace", sel("alpha", "staff")]) {
    assert.equal((await call("unknown", path)).text, out.text, `an unknown session gets the signed-out page for ${path}`);
    assert.equal((await call(null, path)).text, out.text, `signed out gets the same page for ${path}`);
    for (const persona of [null, "unknown"] as const)
      assert.deepEqual(await json(call, persona, path), { status: 401, body: { error: "unauthorized" } });
  }

  // A selection must be exactly one org_id and one role, both present: anything else is refused, never guessed.
  const refused = await call("noor", sel("private", "admin"));
  isPage(refused, 403, "Workspace unavailable", "a forbidden selection");
  assert.ok(refused.text.includes(UNAVAILABLE));
  const a = org.alpha.id;
  for (const query of [`org_id=${a}`, "role=staff", `org_id=${a}&org_id=${a}&role=staff`, `org_id=${a}&role=staff&role=staff`, `org_id=${a}&role=staff&x=1`,
    "org_id=&role=staff", `org_id=${a}&role=`, `ORG_ID=${a}&ROLE=staff`, `org_id=${a}&role=staff&org_id=${org.beta.id}`]) {
    assert.deepEqual(await json(call, "noor", `/workspace?${query}`), { status: 400, body: { error: "invalid_context_selection" } }, query);
    const page = await call("noor", `/workspace?${query}`);
    isPage(page, 400, "Workspace unavailable", query);
    assert.equal(page.text, refused.text, `${query} shows the same unavailable page`);
  }

  // Someone else's organization, a role Noor does not hold, a child without a subtree grant, an unknown organization,
  // a role that does not exist and a deleted organization are each the same refusal, with nothing about the organization.
  for (const [persona, path] of [["noor", sel("private", "admin")], ["noor", sel("private", "staff")], ["noor", sel("alpha", "admin")], ["noor", sel("beta", "staff")],
    ["noor", sel("child", "staff")], ["noor", sel("child", "candidate")], ["noor", sel({ id: `${TAG}-nowhere` }, "staff")], ["noor", sel("alpha", "owner")],
    ["noor", sel("gone", "staff")], ["omar", sel("alpha", "candidate")], ["sara", sel("alpha", "staff")], ["lina", sel("beta", "recruiter")]] as const) {
    assert.deepEqual(await json(call, persona, path), { status: 403, body: { error: "context_forbidden" } }, `${persona} ${path}`);
    const page = await call(persona, path);
    assert.equal(page.status, 403, `${persona} ${path}`);
    assert.equal(page.text, refused.text, `${persona} ${path} shows the same unavailable page`);
  }
  assert.ok(!refused.text.includes(org.private.name) && !refused.text.includes(WORD), "the refusal names no organization");

  // Only GET serves the context home: other methods and a trailing slash get the gateway's wildcard answer for that
  // method, byte for byte.
  for (const [method, path] of [["POST", "/workspace"], ["PUT", "/workspace"], ["DELETE", "/workspace"], ["PATCH", sel("alpha", "staff")], ["HEAD", "/workspace"], ["GET", "/workspace/"]] as const) {
    const answer = await call("noor", path, { method });
    const wildcard = await call("noor", `/no-such-path-${randomUUID()}`, { method });
    assert.equal(answer.status, 404, `${method} ${path}`);
    assert.equal(answer.text, wildcard.text, `${method} ${path} answers like any unknown path`);
    assert.equal(answer.headers.get("content-type"), wildcard.headers.get("content-type"), `${method} ${path}`);
  }

  // The database cannot be reached: a private 503, as a page and as JSON, with nothing partial.
  const dead = await gateway(t, true);
  assert.deepEqual(await json(dead, "noor", "/workspace"), { status: 503, body: { error: "context_unavailable" } });
  assert.deepEqual(await json(dead, "noor", sel("alpha", "staff")), { status: 503, body: { error: "context_unavailable" } });
  const down = await dead("noor", sel("alpha", "staff"));
  isPage(down, 503, "Account access", "the database is down");
  assert.ok(down.text.includes("<h1>We couldn’t load that just now.</h1>") && !down.text.includes(WORD), "a private failure page with no organization");

  // None of the refusals above changed a row of the five compared tables (grants, audits, deletions, sessions,
  // organizations). No other table or side effect is compared.
  assert.deepEqual(await stored(), before, "the five compared tables are unchanged by the refusals");
});
