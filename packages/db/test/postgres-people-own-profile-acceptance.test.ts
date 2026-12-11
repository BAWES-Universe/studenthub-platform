import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-01 (a person's own profile: /profile). It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A new candidate's profile shows the name as unavailable and the phone as not recorded,
// and an edit link for each of twelve editable fields. After the candidate saves a name and an Arabic name through the profile editor, /profile shows both, the
// name heads the page, and the update history says "Updated by you". Asking for someone else's profile with
// ?person_id= answers the not-available page without their values, for another candidate and for a signed-in caller
// with no role, whose own profile shows nothing of the candidate's. Signed-out and unknown sessions are refused. Across
// these reads the hashes of person_profiles and authorization_mutation_audit stay the same.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c01acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["person_profiles", "authorization_mutation_audit"] as const;
const EDIT = "/profile/edit/displayName";
const PROFILE = "/profile";

type Persona = "owner" | "target" | "other" | "caller" | "unknown";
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
const displayName = async (principalId: string) => (await pool.query<{ display_name: string | null }>(
  "SELECT display_name FROM person_profiles WHERE principal_id = $1", [principalId])).rows[0]?.display_name ?? null;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c01", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM person_profiles")).rowCount, 0, "the suite's own database starts with no profile");
  assert.equal((await pool.query("SELECT 1 FROM authorization_mutation_audit")).rowCount, 0, "the suite's own database starts with no audit row");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["owner", "target", "other", "caller"] as const) who[key] = await principal(key);
  for (const key of ["owner", "target", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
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
/** The shown value of one field row on /profile. */
const row = (page: string, field: string) => {
  const start = page.indexOf(`<div id="field-${field}" class="p-row"`);
  assert.ok(start >= 0, `the profile has the ${field} row`);
  return page.slice(start, page.indexOf("</dd></div>", start));
};
const EDITABLE = ["objective", "intro", "preferredTime", "displayName", "arabicName", "phone", "handle", "gender", "birthDate", "nationality", "drivingLicence", "university"];

test("C01_ACCEPT_OWN a new candidate's profile shows the name and phone as missing and twelve edit links; saved values then show, with their history", async (t) => {
  const call = await gateway(t);
  assert.equal(await displayName(who.owner), null, "starting state: no saved profile");
  const first = await call(PROFILE, "owner");
  assert.equal(first.status, 200, "new profile: status");
  const empty = await first.text();
  assert.ok(empty.includes('<h2 id="profile-name"><bdi dir="auto">Your StudentHub profile</bdi></h2>'), "new profile: a placeholder heading");
  assert.ok(row(empty, "displayName").includes('data-state="unavailable">Unavailable</bdi>'), "new profile: the name is unavailable");
  assert.ok(row(empty, "phone").includes(">Not recorded</bdi>"), "new profile: the phone is not recorded");
  for (const field of EDITABLE) assert.ok(empty.includes(`<a class="p-edit" href="/profile/edit/${field}"`), `new profile: ${field} has its edit link`);
  assert.ok(empty.includes('href="/profile/background"'), "new profile: links to education and experience");

  await save(call, "owner", "displayName", "Noor Al Sabah");
  await save(call, "owner", "arabicName", "نور الصباح");
  const before = await snapshot();
  const saved = await call(PROFILE, "owner");
  assert.equal(saved.status, 200, "saved profile: status");
  const page = await saved.text();
  assert.ok(page.includes('<h2 id="profile-name"><bdi dir="auto">Noor Al Sabah</bdi></h2>'), "saved profile: the name heads the page");
  assert.ok(row(page, "displayName").includes('<bdi class="p-value" dir="auto">Noor Al Sabah</bdi>'), "saved profile: the name row");
  assert.ok(row(page, "arabicName").includes('<bdi class="p-value" dir="auto">نور الصباح</bdi>'), "saved profile: the Arabic name row");
  assert.ok(page.includes("<dt>Display name</dt><dd>Updated by you on ") && page.includes("<dt>Arabic name</dt><dd>Updated by you on "), "saved profile: both show as updated by the candidate");
  assert.deepEqual(await snapshot(), before, "reading the profile: person_profiles and authorization_mutation_audit unchanged");
});

test("C01_ACCEPT_PRIVATE another candidate and a caller with no role asking for the candidate's profile get the not-available page without the candidate's values", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const name = `Huda ${TAG.replace(/[0-9]/g, "")} Al Ali`;
  await save(call, "target", "displayName", name);
  assert.equal(await displayName(who.target), name, "fixture: the candidate's name is saved");
  const before = await snapshot();

  const own = await call(`${PROFILE}?person_id=${encodeURIComponent(who.target)}`, "target");
  assert.equal(own.status, 200, "the candidate's own person_id: status");
  assert.ok((await own.text()).includes(name), "the candidate's own person_id: the name");
  for (const persona of ["other", "caller"] as const) {
    const res = await call(`${PROFILE}?person_id=${encodeURIComponent(who.target)}`, persona);
    assert.equal(res.status, 404, `${persona}: status`);
    const page = await res.text();
    assert.ok(page.includes("This profile isn’t available."), `${persona}: the not-available page`);
    assert.ok(!page.includes(name) && !page.includes(who.target), `${persona}: none of the candidate's values or id`);
    const theirs = await (await call(PROFILE, persona)).text();
    assert.ok(!theirs.includes(name), `${persona}: their own profile shows nothing of the candidate's`);
  }
  assert.deepEqual(await snapshot(), before, "refused and own reads: person_profiles and authorization_mutation_audit unchanged");
});

test("C01_ACCEPT_DENIED signed-out and unknown sessions get the sign-in page for the profile, with or without person_id", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  for (const path of [PROFILE, `${PROFILE}?person_id=${encodeURIComponent(who.owner)}`]) {
    const expected = await signedOut(call, path);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown");
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  assert.deepEqual(await snapshot(), before, "refused reads: person_profiles and authorization_mutation_audit unchanged");
});
