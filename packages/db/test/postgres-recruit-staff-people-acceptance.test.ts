import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-09 (staff search for people looking for work: /recruit/staff/people).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. StudentHub staff search people by name: people actively looking and open to offers
// with complete profiles are found, people not looking are never found, and incomplete profiles are found only when
// asked for, after the complete ones. Facets (area, nationality, university, availability, driving licence, gender)
// narrow the results and show counts. Staff with a self-scoped grant, a company owner, a candidate and a signed-in
// caller with no role get 404, an unknown session gets the signed-out answer, an unknown parameter is refused, and
// searching writes nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a09acc${randomUUID().slice(0, 8)}`;
const REF = "c".repeat(64);
const READ_TABLES = ["grants", "person_profiles", "person_locations", "person_civil_ids", "candidate_profile_records", "catalogue_items"] as const;
const SEARCH = "/recruit/staff/people";

type Persona = "staff" | "recruiter" | "staffSelf" | "owner" | "candidate" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
/** A fresh letters-only word for each test's people, so each test searches only its own. */
const word = () => randomUUID().replaceAll("-", "").slice(0, 10).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)]!);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table the search reads (it should write none of them). */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of READ_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a09", (drop) => { dropDb = drop; }, "recruit_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM person_profiles")).rowCount, 0, "the suite's own database starts with no profile");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "recruiter", "staffSelf", "owner", "candidate", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.recruiter, [{ orgId: ROOT, role: "recruiter", scope: "subtree" }]);
  await authz.grantMany(who.staffSelf, [{ orgId: ROOT, role: "staff", scope: "self" }]);
  await authz.grantMany(who.candidate, [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Sultan Co ${TAG}`, parentOrgId: ROOT }));
  await authz.grantMany(who.owner, [{ orgId: company, role: "org-owner", scope: "subtree" }]);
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

async function catalogue(type: "country" | "area" | "university", name: string, code: string | null = null): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at) VALUES($1, $2, $3, $3, $4, 'active', $5, $5, now(), now())", [id, type, name, code, REF]);
  return id;
}
interface Seeker { name: string; status?: string; gender?: string; licence?: boolean; nationality: string; area: string | null; universities?: string[]; complete?: boolean }
/** A person with a profile: complete unless `complete: false` (no civil id, education or skill record). */
async function seeker(p: Seeker): Promise<string> {
  const id = `${TAG}-seeker-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  const phone = `+965${String(Math.floor(Math.random() * 1e8)).padStart(8, "1")}`;
  await pool.query(`INSERT INTO person_profiles(principal_id, display_name, display_name_written_at, arabic_name, arabic_name_written_at, gender, gender_written_at, objective, objective_written_at, birth_date, birth_date_written_at,
    phone, phone_written_at, driving_licence, driving_licence_written_at, job_search_status, job_search_status_written_at, nationality_id, nationality_id_written_at)
    VALUES($1, $2, now(), 'نور صباح', now(), $3, now(), 'Retail work on weekends', now(), '2000-01-01', now(), $4, now(), $5, now(), $6, now(), $7, now())`,
    [id, p.name, p.gender ?? "female", phone, p.licence ?? true, p.status ?? "active", p.nationality]);
  if (p.area) await pool.query("INSERT INTO person_locations(principal_id, area_id, revision, written_at, updated_at) VALUES($1, $2, 1, now(), now())", [id, p.area]);
  if (p.complete !== false) {
    await pool.query("INSERT INTO person_civil_ids(principal_id, country, number_ciphertext, number_hash, key_version, expiry_date, revision) VALUES($1, 'KW', '\\xaa', $2, 1, '2030-01-01', 1)", [id, Buffer.from(randomUUID().replaceAll("-", "").repeat(2), "hex")]);
    await pool.query("INSERT INTO candidate_profile_records(id, owner_principal_id, kind, status, fields, created_at, updated_at) VALUES($1, $2, 'skill', 'active', '{}', now(), now())", [randomUUID(), id]);
    for (const u of p.universities?.length ? p.universities : [""]) {
      await pool.query("INSERT INTO candidate_profile_records(id, owner_principal_id, kind, status, fields, created_at, updated_at) VALUES($1, $2, 'education', 'active', $3, now(), now())", [randomUUID(), id, u ? { educationType: "standard", universityId: u } : { educationType: "not_studying" }]);
    }
  }
  return id;
}
/** The people on a results page, in order, as [person id, shown name]. */
function found(page: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /<li><p><strong>([^<]*)<\/strong>[\s\S]*?Person id \(to invite or add to a pipeline\): <code>([^<]*)<\/code><\/p><\/li>/g;
  for (let m = re.exec(page); m; m = re.exec(page)) out.push([m[2]!, m[1]!]);
  return out;
}
const box = (facet: string, value: string, label: string, count: number, checked = false) =>
  `<li><label><input type="checkbox" name="${facet}" value="${value}"${checked ? " checked" : ""}> ${label} <span class="muted">(${count})</span></label></li>`;
async function signedOut(call: Call, path: string): Promise<{ status: number; text: string }> {
  const res = await call(path, null);
  return { status: res.status, text: await res.text() };
}

test("A09_ACCEPT_SEARCH staff find people looking for work by name; people not looking are never found; incomplete profiles only when asked, after complete ones", async (t) => {
  const call = await gateway(t);
  const w = word(), kw = await catalogue("country", `Kuwait ${w}`, "KW"), salmiya = await catalogue("area", `Salmiya ${w}`), ku = await catalogue("university", `Kuwait University ${w}`);
  const active = await seeker({ name: `Noor ${w}`, nationality: kw, area: salmiya, universities: [ku] });
  const open = await seeker({ name: `Sara ${w}`, nationality: kw, area: salmiya, status: "open_to_offers", licence: false });
  const notLooking = await seeker({ name: `Lina ${w}`, nationality: kw, area: salmiya, status: "not_looking" });
  const incomplete = await seeker({ name: `Maha ${w}`, nationality: kw, area: salmiya, complete: false });
  const before = await snapshot();

  const res = await call(`${SEARCH}?q=${w}`, "staff");
  assert.equal(res.status, 200, "search: status");
  const page = await res.text();
  assert.ok(page.includes("<h1>Find people<span class=\"accent\">.</span></h1>") && page.includes(`<input id="q" name="q" maxlength="200" value="${w}">`), "search: the form keeps the words");
  assert.deepEqual(found(page), [[active, `Noor ${w}`], [open, `Sara ${w}`]], "search: the complete people looking for work, by name");
  assert.ok(page.includes("<h2>2 people</h2>"), "search: the count");
  assert.ok(page.includes(`<p class="muted">Actively looking · Salmiya ${w} · Kuwait ${w} · Kuwait University ${w} · Driving licence</p>`), "search: availability, area, nationality, university and licence");
  assert.ok(page.includes(`<p class="muted">Open to offers · Salmiya ${w} · Kuwait ${w}</p>`) && page.includes('<span dir="rtl" lang="ar">نور صباح</span>'), "search: open to offers, and the Arabic name");
  assert.ok(!page.includes(notLooking) && !page.includes(incomplete), "search: not the person not looking, nor the incomplete profile");

  const prefix = await (await call(`${SEARCH}?q=${encodeURIComponent(`noo ${w.slice(0, 5)}`)}`, "recruiter")).text();
  assert.deepEqual(found(prefix), [[active, `Noor ${w}`]], "a recruiter searches by the first letters of every word");
  const withIncomplete = await (await call(`${SEARCH}?q=${w}&includeIncomplete=1`, "staff")).text();
  assert.deepEqual(found(withIncomplete).map(([id]) => id), [active, open, incomplete], "include incomplete: after the complete profiles");
  assert.ok(withIncomplete.includes(`<strong>Maha ${w}</strong> <span dir="rtl" lang="ar">نور صباح</span> <span class="muted">(profile incomplete)</span>`), "include incomplete: marked as incomplete");
  assert.ok(!withIncomplete.includes(notLooking), "include incomplete: still not the person not looking");
  assert.deepEqual(await snapshot(), before, "searching writes nothing");
});

test("A09_ACCEPT_FILTERS facets narrow the results and show counts; values within a facet are alternatives and facets combine", async (t) => {
  const call = await gateway(t);
  const w = word(), kw = await catalogue("country", `Kuwait ${w}`, "KW"), salmiya = await catalogue("area", `Salmiya ${w}`), hawalli = await catalogue("area", `Hawalli ${w}`);
  const ku = await catalogue("university", `Kuwait University ${w}`), auk = await catalogue("university", `AUK ${w}`);
  const amal = await seeker({ name: `Amal ${w}`, nationality: kw, area: salmiya, universities: [ku], gender: "female" });
  const bader = await seeker({ name: `Bader ${w}`, nationality: kw, area: hawalli, universities: [ku, auk], gender: "male", licence: false, status: "open_to_offers" });
  const dana = await seeker({ name: `Dana ${w}`, nationality: kw, area: salmiya, universities: [auk], gender: "female" });

  const all = await (await call(`${SEARCH}?q=${w}`, "staff")).text();
  assert.deepEqual(found(all).map(([id]) => id), [amal, bader, dana], "no filter: everyone, by name");
  assert.ok(all.includes(box("area", salmiya, `Salmiya ${w}`, 2)) && all.includes(box("area", hawalli, `Hawalli ${w}`, 1)), "no filter: area counts");
  assert.ok(all.includes(box("gender", "female", "Female", 2)) && all.includes(box("drivingLicence", "no", "No driving licence", 1)), "no filter: gender and licence counts");

  const salmiyaOnly = await call(`${SEARCH}?q=${w}&area=${salmiya}`, "staff");
  assert.equal(salmiyaOnly.status, 200, "area filter: status");
  const salmiyaPage = await salmiyaOnly.text();
  assert.deepEqual(found(salmiyaPage).map(([id]) => id), [amal, dana], "area filter: only Salmiya");
  assert.ok(salmiyaPage.includes(box("area", salmiya, `Salmiya ${w}`, 2, true)) && salmiyaPage.includes(box("area", hawalli, `Hawalli ${w}`, 1)), "area filter: checked, and the area counts ignore the area choice");
  const either = await (await call(`${SEARCH}?q=${w}&area=${salmiya}&area=${hawalli}&university=${auk}`, "staff")).text();
  assert.deepEqual(found(either).map(([id]) => id), [bader, dana], "two areas and a university: either area, with that university");
  const narrow = await (await call(`${SEARCH}?q=${w}&gender=female&drivingLicence=yes&availability=active&university=${ku}`, "staff")).text();
  assert.deepEqual(found(narrow).map(([id]) => id), [amal], "gender, licence, availability and university combine");
  const none = await (await call(`${SEARCH}?q=${w}&gender=male&drivingLicence=yes`, "staff")).text();
  assert.ok(found(none).length === 0 && none.includes("<p>No one matches this search.</p>"), "no match: the empty answer");
});

test("A09_ACCEPT_DENIED staff with a self grant, company owners, candidates and people with no role get 404; unknown sessions are signed out; bad searches are refused; nothing is written", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const w = word(), kw = await catalogue("country", `Kuwait ${w}`, "KW"), area = await catalogue("area", `Salmiya ${w}`);
  const hidden = await seeker({ name: `Hidden ${w}`, nationality: kw, area });
  const before = await snapshot();

  for (const persona of ["staffSelf", "owner", "candidate", "caller"] as const) {
    const res = await call(`${SEARCH}?q=${w}`, persona);
    assert.equal(res.status, 404, `denied: ${persona} status`);
    const text = await res.text();
    assert.ok(text.includes("This isn’t available to you.") && !text.includes(hidden) && !text.includes(`Hidden ${w}`), `denied: ${persona} sees nobody`);
  }
  const expected = await signedOut(call, `${SEARCH}?q=${w}`);
  assert.equal(expected.status, 401, "signed out: asks to sign in");
  const res = await call(`${SEARCH}?q=${w}`, "unknown");
  assert.equal(res.status, expected.status, "unknown session: status as signed out");
  assert.equal(await res.text(), expected.text, "unknown session: the same bytes as signed out");
  assert.equal((await call(`${SEARCH}?q=${w}&phone=1`, "staff")).status, 400, "an unknown parameter: refused");
  assert.equal((await call(`${SEARCH}?q=${w}&area=not-an-id`, "staff")).status, 400, "an area that is not an id: refused");
  assert.equal((await call(`${SEARCH}?q=${w}&page=0`, "staff")).status, 400, "page 0: refused");
  assert.equal((await call(SEARCH, "staff", {})).status, 404, "a post to the search: 404");
  assert.deepEqual(await snapshot(), before, "denied and refused searches write nothing");
});
