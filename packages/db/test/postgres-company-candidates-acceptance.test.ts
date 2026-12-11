import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService, kuwaitDate } from "../../work/src/index.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-07, a company's candidates (/organization/<orgId>/candidates and
// /organization/<orgId>/candidates/<personId>). It is not release verification: the row stays "built" until the separate
// release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements are made by the work lane's own PlacementService as
// StudentHub staff. StudentHub staff and a company's owners and recruiters list the people placed at the company's
// stores, those working now first, and open one person's placements there; a sub-company's people show only with a
// subtree grant. A person never placed at the company, another company's owner, a candidate, a caller with no grant and
// an unknown company get the same not found; signed-out and unknown sessions get the sign-in page. Across these reads
// the hashes of the seven tables listed in READ_TABLES stay the same.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
// The tables the pages read: placements, stores, companies, people (and their profile names), grants and sessions.
const READ_TABLES = ["work_assignments", "organization_stores", "organizations", "principals", "person_profiles", "grants", "login_sessions"] as const;
/** Never on a company's candidates pages: contracts and the email the fixture gives every person. (Links carry the person's id.) */
const NEVER = ["pay_contract", "payContractId", "contract", "@example.invalid"];
const ABEER = `Abeer <b>"Q"</b> & Co`;

type Persona = "staff" | "groupOwner" | "owner" | "recruiter" | "otherOwner" | "amal" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "kids" | "souq", string> = { avenues: "", marina: "", kids: "", souq: "" };
const who: Record<"amal" | "badr" | "abeer" | "eman" | "stf" | "groupOwner" | "owner" | "recruiter" | "otherOwner" | "caller", string> =
  { amal: "", badr: "", abeer: "", eman: "", stf: "", groupOwner: "", owner: "", recruiter: "", otherOwner: "", caller: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/**
 * The gateway sorts placements into "Working now", "Starts later" and "Ended" by kuwaitDate(new Date()) on its own clock,
 * not by the fixture's `today`. Every placement edge is at least five days from `today`, so the expected markup holds for
 * any gateway date from day(-5) to day(5); this checks the gateway's Kuwait date before and after each page.
 */
async function onGatewayDay<T>(read: () => Promise<T>): Promise<T> {
  const first = kuwaitDate(new Date());
  const out = await read();
  for (const seen of [first, kuwaitDate(new Date())])
    assert.ok(seen >= day(-5) && seen <= day(5), `the gateway's Kuwait date ${seen} is within five days of the fixture's ${today}`);
  return out;
}

/** Row count and an order-independent hash of each table in READ_TABLES. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of READ_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
async function contract(person: string, org: string, store: string): Promise<void> {
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
    [currency, `kwd-${currency}`, "a".repeat(64)]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
    VALUES($1,$2,$3,$4,'hourly','2026-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, org, store, currency]);
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "o07", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_assignments) AS a")).rows, [{ g: 0, a: 0 }],
    "the suite's own database starts with no grant and no placement");
  today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  // root is StudentHub; Sultan Co (P) is a company under it, Kids Co (K) a sub-company of P, Other Co (Q) another company, and
  // Empty Co (E) a company with no placements.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('K','Kids Co','P'),('Q','Other Co','root'),('E','Empty Co','root')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "P", "Marina"], ["kids", "K", "Kids Mall"], ["souq", "Q", "Souq"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  const names: Record<keyof typeof who, string> = { amal: "Amal Saleh", badr: "Badr Ali", abeer: ABEER, eman: "Eman Nasser", stf: "Staff One",
    groupOwner: "Group Owner", owner: "Shop Owner", recruiter: "Shop Recruiter", otherOwner: "Other Owner", caller: "No Grant" };
  for (const key of Object.keys(who) as (keyof typeof who)[]) {
    who[key] = `o07-${key.toLowerCase()}-${randomUUID()}`;
    await pool.query("INSERT INTO principals(id,display_name,email) VALUES($1,$2,$3)", [who[key], names[key], `${who[key]}@example.invalid`]);
  }
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ($1,'root','staff','subtree'),($2,'P','org-owner','subtree'),($3,'P','org-owner','self'),
    ($4,'P','recruiter','self'),($5,'Q','org-owner','self'),($6,'root','candidate','self')`, [who.stf, who.groupOwner, who.owner, who.recruiter, who.otherOwner, who.amal]);
  for (const [persona, id] of [["staff", who.stf], ["groupOwner", who.groupOwner], ["owner", who.owner], ["recruiter", who.recruiter], ["otherOwner", who.otherOwner],
    ["amal", who.amal], ["caller", who.caller]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [who.caller])).rowCount, 0, "the caller starts with no grant");
  await placements();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Amal: Avenues ended, Marina now (both P). Abeer: Avenues ended (P). Badr: Kids Mall now (K, a sub-company of P).
 * Eman: Souq now (Q, another company). All placed by StudentHub staff.
 */
async function placements(): Promise<void> {
  for (const [person, org, store] of [[who.amal, "P", shop.avenues], [who.amal, "P", shop.marina], [who.abeer, "P", shop.avenues], [who.badr, "K", shop.kids], [who.eman, "Q", shop.souq]] as const)
    await contract(person, org, store);
  // Fixture only: the work lane's own service makes the placements, as StudentHub staff.
  const service = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  const place = async (personId: string, storeId: string, startDate: string, endDate: string | null) => {
    const out = await service.place(who.stf, { personId, storeId, startDate, endDate });
    assert.equal(out.kind, "placed", `placed ${personId}: ${JSON.stringify(out)}`);
  };
  await place(who.amal, shop.avenues, day(-90), day(-61));
  await place(who.amal, shop.marina, day(-30), null);
  await place(who.abeer, shop.avenues, day(-50), day(-20));
  await place(who.badr, shop.kids, day(-10), day(30));
  await place(who.eman, shop.souq, day(-15), null);
}

async function gateway(t: TestContext, enabled = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
    ...(enabled ? { WORK_LANE_ENABLED: "true" } : {}),
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const login = runtime;
  t.after(() => login.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (persona: Persona | null, path: string) => fetch(base + path, { redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin" } });
}
type Call = Awaited<ReturnType<typeof gateway>>;
const list = (org: string) => `/organization/${org}/candidates`;
const person = (org: string, id: string) => `${list(org)}/${encodeURIComponent(id)}`;
/** A page: 200, and none of NEVER anywhere in the whole response. */
async function page(call: Call, persona: Persona, path: string): Promise<string> {
  const res = await onGatewayDay(() => call(persona, path));
  assert.equal(res.status, 200, `${persona} opens ${path}`);
  const text = await res.text();
  for (const word of NEVER) assert.equal(text.includes(word), false, `${persona} ${path}: ${word} never shows`);
  return text;
}
const row = (id: string, name: string, store: string, status: string) =>
  `<tr><th scope="row"><a href="/organization/P/candidates/${esc(encodeURIComponent(id))}">${esc(name)}</a></th><td>${store}</td><td>${status}</td></tr>`;
const linked = (html: string) => html.match(/href="\/organization\/P\/candidates\/[^"]+"/g)?.length ?? 0;

test("O07_ACCEPT_LIST staff and a subtree owner list the company's people with the sub-company's, working now first; a self-scoped owner and a recruiter see the company's own", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const amal = row(who.amal, "Amal Saleh", "Marina", "Working now");
  const badr = row(who.badr, "Badr Ali", "Kids Mall", "Working now");
  const abeer = row(who.abeer, ABEER, "Avenues", esc(`${longDate(day(-50))} to ${longDate(day(-20))}`));
  for (const persona of ["staff", "groupOwner"] as const) {
    const html = await page(call, persona, list("P"));
    assert.ok(html.includes(`<h1>Candidates</h1>`), `${persona}: the Candidates page`);
    assert.ok(html.includes(`<tbody>${amal}${badr}${abeer}</tbody>`), `${persona}: Amal and Badr working now, then Abeer, in that order`);
    assert.equal(linked(html), 3, `${persona}: exactly three people linked`);
    assert.equal(html.includes("Eman Nasser") || html.includes("Souq") || html.includes(who.eman), false, `${persona}: nothing of another company's people`);
  }
  for (const persona of ["owner", "recruiter"] as const) {
    const html = await page(call, persona, list("P"));
    assert.ok(html.includes(`<tbody>${amal}${abeer}</tbody>`), `${persona}: the company's own people, Amal then Abeer`);
    assert.equal(html.includes("Badr Ali") || html.includes("Kids Mall") || html.includes(who.badr), false, `${persona}: no sub-company people without a subtree grant`);
  }
  // The sub-company's own page lists its own people for the subtree owner and staff.
  const kids = await page(call, "groupOwner", list("K"));
  assert.ok(kids.includes(`<a href="/organization/K/candidates/${esc(encodeURIComponent(who.badr))}">Badr Ali</a>`) && !kids.includes("Amal Saleh"), "Kids Co: Badr only");
  // A company with no placements says so.
  const empty = await page(call, "staff", list("E"));
  assert.ok(empty.includes("<p>No one has been placed at this company yet.</p>"), "an empty company: no one placed yet");
  assert.deepEqual(await snapshot(), before, "listing: the seven read tables unchanged");
});

test("O07_ACCEPT_DETAIL a person's placements at the company, newest first; the sub-company's person only with a subtree grant", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const amal = await page(call, "owner", person("P", who.amal));
  assert.ok(amal.includes(`<h1>Amal Saleh</h1>`), "the person's name is the title");
  assert.ok(amal.includes(`<nav aria-label="Breadcrumb"><a href="/organization/P">Company</a><a href="/organization/P/candidates">Candidates</a></nav>`), "breadcrumbs back to the company and the list");
  assert.ok(amal.includes(`<tbody><tr><th scope="row">Marina</th><td>${esc(`From ${longDate(day(-30))}`)}</td><td>Working now</td></tr>`
    + `<tr><th scope="row">Avenues</th><td>${esc(`${longDate(day(-90))} to ${longDate(day(-61))}`)}</td><td>Ended</td></tr></tbody>`), "Marina now, then Avenues ended");
  const abeer = await page(call, "recruiter", person("P", who.abeer));
  assert.ok(abeer.includes(`<h1>${esc(ABEER)}</h1>`) && !abeer.includes("<b>"), "a name with markup is escaped");
  const badr = await page(call, "groupOwner", person("P", who.badr));
  assert.ok(badr.includes(`<tr><th scope="row">Kids Mall</th><td>${esc(`${longDate(day(-10))} to ${longDate(day(30))}`)}</td><td>Working now</td></tr>`), "the subtree owner sees Badr at Kids Mall");
  const notFound = await call("owner", person("P", `o07-nobody-${randomUUID()}`));
  assert.equal(notFound.status, 404, "a person never placed anywhere: not found");
  const missing = await notFound.text();
  for (const [persona, path] of [["owner", person("P", who.badr)], ["owner", person("P", who.eman)], ["staff", person("P", who.eman)]] as const) {
    const res = await call(persona, path);
    assert.deepEqual([res.status, await res.text()], [404, missing], `${persona} ${path}: the same page as a person never placed`);
  }
  assert.deepEqual(await snapshot(), before, "opening a person: the seven read tables unchanged");
});

test("O07_ACCEPT_DENIED another company's owner, a candidate, a caller with no grant and an unknown company get not found; a query string is refused; signed-out and unknown sessions sign in", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const unknown = await call("staff", list(`nowhere-${randomUUID()}`));
  assert.equal(unknown.status, 404, "an unknown company: not found");
  const missing = await unknown.text();
  for (const persona of ["otherOwner", "amal", "caller"] as const)
    for (const path of [list("P"), person("P", who.amal)]) {
      const res = await call(persona, path);
      const text = await res.text();
      assert.equal(res.status, 404, `${persona} ${path}: status`);
      assert.equal(text, missing, `${persona} ${path}: the same page as an unknown company`);
    }
  // Q's owner sees their own company's people and nothing of P's.
  const own = await page(call, "otherOwner", list("Q"));
  assert.ok(own.includes("Eman Nasser") && !own.includes("Amal Saleh"), "Other Co's owner: Eman only");
  const query = await call("staff", `${list("P")}?all=1`);
  assert.equal(query.status, 400, "a query string: status");
  assert.equal((await query.text()).includes("Amal Saleh"), false, "a query string: no names");
  for (const path of [list("P"), person("P", who.amal)]) {
    const signedOut = await call(null, path);
    const body = await signedOut.text();
    assert.equal(signedOut.status, 401, `signed out ${path}: status`);
    const res = await call("unknown", path);
    assert.deepEqual([res.status, await res.text()], [401, body], `an unknown session ${path}: the same as signed out`);
  }
  assert.deepEqual(await snapshot(), before, "refused reads: the seven read tables unchanged");
});

test("O07_ACCEPT_OFF with the work lane switched off the pages answer unavailable, even to staff", async (t) => {
  const call = await gateway(t, false);
  for (const path of [list("P"), person("P", who.amal)]) {
    const res = await call("staff", path);
    assert.equal(res.status, 503, `${path}: unavailable`);
    const body = await res.text();
    assert.ok(body.includes("<h1>Candidates unavailable</h1>"), `${path}: unavailable page`);
    assert.equal(body.includes("Amal Saleh"), false, `${path}: nothing of the people`);
  }
});
