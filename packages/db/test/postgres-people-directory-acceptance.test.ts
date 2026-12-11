import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-01 (operator staff's people directory: /workspace/people and
// /workspace/people/:personId). It is not release verification: the row stays "built" until the separate release
// check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. Two candidates save their own name (and one a job search status) through the profile
// editor. Operator staff and the operator admin list them, find one by a word of the name and by status, and open one
// person's page. A bad filter is refused and an unknown person is not found. Candidates, staff granted only for
// themselves, staff of a company and a caller with no role get the not-found page for both, signed-out and unknown
// sessions get the sign-in page. Across these reads principals, grants, person_profiles and
// authorization_mutation_audit hash the same.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a01acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["principals", "grants", "person_profiles", "authorization_mutation_audit"] as const;
const EDIT = "/profile/edit/displayName";
const PEOPLE = "/workspace/people";
const WORD = TAG.replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)]!);
const SEEKER = `Noor Seeker${WORD}`;
const QUIET = `Huda Quiet${WORD}`;

type Persona = "staff" | "admin" | "seeker" | "quiet" | "selfstaff" | "companystaff" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a profile save writes. */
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
  db = await isolatedImportDatabase(URL, "a01", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM principals")).rowCount, 0, "the suite's own database starts with no person");
  assert.equal((await pool.query("SELECT 1 FROM person_profiles")).rowCount, 0, "the suite's own database starts with no profile");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "admin", "seeker", "quiet", "selfstaff", "companystaff", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  for (const key of ["seeker", "quiet"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  await authz.grantMany(who.selfstaff, [{ orgId: ROOT, role: "staff", scope: "self" }]);
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Sultan Co ${TAG}`, parentOrgId: ROOT }));
  await authz.grantMany(who.companystaff, [{ orgId: company, role: "staff", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
  return (path: string, persona: Persona | null, body?: Record<string, string>, options: { origin?: string; cookie?: string } = {}) => {
    const origin = options.origin ?? ORIGIN;
    const cookies = [...(persona ? [`__Host-studenthub_session=${sessions[persona]}`] : []), ...(options.cookie ? [options.cookie] : [])];
    return fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(cookies.length ? { cookie: cookies.join("; ") } : {}), origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

const unescape = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
/** Opens a field's form as `persona` and returns the signed write token the page carries. */
async function openForm(call: Call, persona: Persona, path = EDIT): Promise<string> {
  const res = await call(path, persona);
  assert.equal(res.status, 200, `open ${path}: status`);
  const page = await res.text();
  assert.ok(page.includes(`<form class="p-stack" id="profile-edit-form" method="post" action="${path}/save">`), `open ${path}: the form posts to its save route`);
  const value = /name="token" value="([^"]*)"/.exec(page)?.[1];
  assert.ok(value, `open ${path}: the form carries a write token`);
  return unescape(value);
}
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

/** Saves one field through the profile editor, as the browser does. */
async function save(call: Call, persona: Persona, field: string, value: string): Promise<void> {
  const form = await openForm(call, persona, `/profile/edit/${field}`);
  const res = await call(`/profile/edit/${field}/save`, persona, { token: form, value });
  assert.equal(res.status, 303, `save ${field}: status`);
}

const personLink = (page: string, id: string, name: string) => page.includes(`<th scope="row"><a href="/workspace/people/${encodeURIComponent(id)}">${name}</a>`);
let seeded: Promise<void> | undefined;
/** Both candidates save their own name, and the seeker a job search status, through the profile editor (once). */
function seed(call: Call): Promise<void> {
  seeded ??= (async () => {
    await save(call, "seeker", "displayName", SEEKER);
    await save(call, "seeker", "jobSearchStatus", "open_to_offers");
    await save(call, "quiet", "displayName", QUIET);
  })();
  return seeded;
}
const list = async (call: Call, persona: Persona, query = "") => {
  const res = await call(`${PEOPLE}${query}`, persona);
  assert.equal(res.status, 200, `${persona} list ${query || "(all)"}: status`);
  return res.text();
};

test("A01_ACCEPT_LIST operator staff and the operator admin list people, find one by name and by status, and a bad filter is refused", async (t) => {
  const call = await gateway(t);
  await seed(call);
  const before = await snapshot();
  const all = await list(call, "staff");
  assert.ok(personLink(all, who.seeker, SEEKER) && personLink(all, who.quiet, QUIET), "staff list: both candidates link to their pages");
  const seekerRow = all.slice(all.indexOf(SEEKER), all.indexOf("</tr>", all.indexOf(SEEKER)));
  assert.ok(seekerRow.includes("<td>Open to offers</td>"), "staff list: the seeker's status");
  const quietRow = all.slice(all.indexOf(QUIET), all.indexOf("</tr>", all.indexOf(QUIET)));
  assert.ok(quietRow.includes("<td>Not recorded</td>"), "staff list: the quiet candidate has no status");

  const found = await list(call, "staff", `?q=${encodeURIComponent(`Seeker${WORD}`)}`);
  assert.ok(personLink(found, who.seeker, SEEKER) && !found.includes(QUIET), "search: a word of the name finds only that person");
  const open = await list(call, "staff", "?status=open_to_offers");
  assert.ok(personLink(open, who.seeker, SEEKER) && !open.includes(QUIET), "status filter: only the person open to offers");
  const none = await list(call, "staff", `?q=${encodeURIComponent(`Nobody${WORD}`)}`);
  assert.ok(!none.includes(SEEKER) && !none.includes(QUIET), "search: other words find nobody");
  const admin = await list(call, "admin");
  assert.ok(personLink(admin, who.seeker, SEEKER), "admin list: the seeker links to their page");

  const bad = await call(`${PEOPLE}?status=retired`, "staff");
  assert.equal(bad.status, 400, "an unknown status filter: status");
  assert.deepEqual(await snapshot(), before, "listing: principals, grants, person_profiles and authorization_mutation_audit unchanged");
});

test("A01_ACCEPT_DETAIL operator staff and the admin open one person's page; an unknown person is not found", async (t) => {
  const call = await gateway(t);
  await seed(call);
  const before = await snapshot();
  for (const persona of ["staff", "admin"] as const) {
    const res = await call(`${PEOPLE}/${encodeURIComponent(who.seeker)}`, persona);
    assert.equal(res.status, 200, `${persona} person page: status`);
    const page = await res.text();
    assert.ok(page.includes(SEEKER) && page.includes("Open to offers"), `${persona} person page: the name and status`);
    assert.ok(!page.includes(QUIET), `${persona} person page: nobody else`);
  }
  const unknown = await call(`${PEOPLE}/${encodeURIComponent(`${TAG}-nobody-${randomUUID()}`)}`, "staff");
  assert.equal(unknown.status, 404, "an unknown person: status");
  assert.deepEqual(await snapshot(), before, "opening a person: principals, grants, person_profiles and authorization_mutation_audit unchanged");
});

test("A01_ACCEPT_DENIED candidates, self-scoped staff, company staff and a caller with no role get not-found; signed-out and unknown sessions get the sign-in page", async (t) => {
  const call = await gateway(t);
  await seed(call);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const before = await snapshot();
  const person = `${PEOPLE}/${encodeURIComponent(who.seeker)}`;
  for (const persona of ["seeker", "selfstaff", "companystaff", "caller"] as const) {
    const listRes = await call(PEOPLE, persona);
    assert.equal(listRes.status, 404, `${persona}: list status`);
    assert.ok(!(await listRes.text()).includes(SEEKER), `${persona}: list shows nobody`);
    const personRes = await call(person, persona);
    assert.equal(personRes.status, 404, `${persona}: person page status`);
    assert.ok(!(await personRes.text()).includes(SEEKER), `${persona}: person page shows nothing`);
  }
  for (const path of [PEOPLE, person]) {
    const expected = await signedOut(call, path);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown");
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.deepEqual(await snapshot(), before, "refused reads: principals, grants, person_profiles and authorization_mutation_audit unchanged");
});
