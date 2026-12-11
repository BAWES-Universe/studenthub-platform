import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-05, a company's stores (/organization/:orgId/stores and one store).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Who may read the pages is decided only by the real wiring (organizationStoreReadDecision
// inside PostgresOrganizationStoresStore, with its organization liveness check). The pages read and never write: every
// table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const REF = "a".repeat(64);
const page = (org: string, id?: string) => `/organization/${org}/stores${id === undefined ? "" : `/${id}`}`;
// The tables the pages read (organizations and their deletions, stores, brands and malls, grants, sessions), plus the
// people the fixture adds.
const READ_TABLES = ["organizations", "organization_deletions", "organization_stores", "organization_brands", "catalogue_items", "principals",
  "grants", "login_sessions"] as const;
/** Other companies' stores, the removed store and the deleted brand and mall: none may appear on Sultan Co's pages. */
const NEVER = ["Kids Corner", "Elsewhere", "Ghost Shop", "Old Shop", "Old Brand", "Closed Mall"];

type Persona = "owner" | "recruiter" | "ownerSelf" | "staff" | "admin" | "finance" | "ownerX" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop = {} as Record<"avenues" | "bazaar" | "marina" | "old" | "corner" | "elsewhere" | "ghost", string>;
const item = {} as Record<"zahra" | "oldBrand" | "mall" | "closedMall", string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of READ_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "o05", (drop) => { dropDb = drop; }, "org_stores_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM organization_stores) AS s")).rows, [{ g: 0, s: 0 }],
    "the suite's own database starts with no grant and no store");
  // root is StudentHub (the operator). Sultan Co (P) sits under it, with its sub-companies Sultan Kids (C) and Sultan
  // Empty (E, no stores). Outside Co (X) is another company. Gone Co (D) was deleted.
  await pool.query(`INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('C','Sultan Kids','P'),
    ('E','Sultan Empty','P'),('X','Outside Co','root'),('D','Gone Co','root')`);
  await pool.query("INSERT INTO organization_deletions(org_id,receipt_ref) VALUES ('D',$1)", ["d".repeat(64)]);
  for (const [key, type, name, status] of [["zahra", "brand", "Zahra Brand", "active"], ["oldBrand", "brand", "Old Brand", "deleted"],
    ["mall", "mall", "Avenues Mall", "active"], ["closedMall", "mall", "Closed Mall", "deleted"]] as const) {
    item[key] = randomUUID();
    await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,deleted_at,created_by_ref,updated_by_ref,created_at,updated_at)
      VALUES($1,$2,$3,lower($3),$4,CASE WHEN $4='deleted' THEN now() END,$5,$5,now(),now())`, [item[key], type, name, status, REF]);
  }
  await pool.query("INSERT INTO organization_brands(brand_id,org_id,linked_by_ref) VALUES ($1,'P',$3),($2,'P',$3)", [item.zahra, item.oldBrand, REF]);
  // Sultan Co: Marina (location, active brand and mall), Avenues (nothing more), Bazaar (a deleted brand and mall),
  // Old Shop (removed). Each other company has one store.
  for (const [key, org, name, location, brand, mall, removed] of [
    ["marina", "P", "Marina", "Salmiya, block 2", item.zahra, item.mall, false], ["avenues", "P", "Avenues", null, null, null, false],
    ["bazaar", "P", "Bazaar", "Souq Mubarakiya", item.oldBrand, item.closedMall, false], ["old", "P", "Old Shop", "Sharq", null, null, true],
    ["corner", "C", "Kids Corner", null, null, null, false], ["elsewhere", "X", "Elsewhere", null, null, null, false], ["ghost", "D", "Ghost Shop", null, null, null, false],
  ] as const) {
    shop[key] = randomUUID();
    await pool.query(`INSERT INTO organization_stores(id,org_id,name,location,brand_id,mall_id,status,deleted_at,created_by_ref,updated_by_ref)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`, [shop[key], org, name, location, brand, mall, removed ? "deleted" : "active", removed ? new Date() : null, REF]);
  }
  const people = { owner: "own", recruiter: "rec", ownerSelf: "oself", staff: "stf", admin: "adm", finance: "fin", ownerX: "ownx", person: "amal" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('own','D','org-owner','subtree'),
    ('rec','P','recruiter','self'),('oself','P','org-owner','self'),('stf','root','staff','subtree'),('adm','root','admin','subtree'),
    ('fin','P','finance','subtree'),('ownx','X','org-owner','subtree'),('amal','P','candidate','self')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins!.sessions.put({ id: sessions[persona as Persona], personId: id }); }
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
  // Each resource's cleanup is registered as soon as it is acquired, before the next step can fail, and they close in
  // reverse order. Every step runs; the first failure is rethrown.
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
  return (persona: Persona | null, path: string, method = "GET", origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      ...(method === "GET" || method === "HEAD" ? {} : { "content-type": "application/x-www-form-urlencoded" }) }, ...(method === "GET" || method === "HEAD" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** A 200 page, never cached, with nothing that isn't this company's live store data. */
async function shown(call: Call, persona: Persona, path: string, never: readonly string[] = NEVER): Promise<string> {
  const res = await call(persona, path);
  assert.equal(res.status, 200, `${persona} ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${persona} ${path}: never cached`);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/, `${persona} ${path}: a page`);
  const html = await res.text();
  for (const word of never) assert.equal(html.includes(word), false, `${persona} ${path}: ${word} never shows`);
  return html;
}
const row = (name: string, location: string, brand: string, mall: string) => `<tr><th scope="row">${name}</th><td>${location}</td><td>${brand}</td><td>${mall}</td></tr>`;

test("ORG_STORES_ACCEPT_NORMAL a company's owner, recruiter and StudentHub staff read its live stores by name, each on its own page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The list: Sultan Co's three live stores, by name. A deleted brand or mall reads "None"; the removed store and
  // other companies' stores appear nowhere.
  const rows = row("Avenues", "None", "None", "None") + row("Bazaar", "Souq Mubarakiya", "None", "None") + row("Marina", "Salmiya, block 2", "Zahra Brand", "Avenues Mall");
  for (const persona of ["owner", "recruiter", "ownerSelf", "staff", "admin"] as const) {
    const html = await shown(call, persona, page("P"));
    assert.ok(html.includes(`<nav aria-label="Breadcrumb"><a href="/organization/P">Company</a></nav><h1>Stores</h1><table><thead><tr><th>Store</th><th>Location</th><th>Brand</th><th>Mall</th></tr></thead><tbody>${rows}</tbody></table>`),
      `${persona}: the three live stores by name, whole`);
  }
  // A sub-company: the parent's owner (subtree) reads Sultan Kids' own store; an empty sub-company has none.
  assert.ok((await shown(call, "owner", page("C"), NEVER.filter((w) => w !== "Kids Corner"))).includes(`<tbody>${row("Kids Corner", "None", "None", "None")}</tbody>`), "Sultan Kids' store");
  assert.ok((await shown(call, "owner", page("E"))).includes("<h1>Stores</h1><p>No stores yet.</p>"), "an empty company says so");

  // One store on its own page, the same for every reader; an upper-case id is the same store.
  const marina = `<nav aria-label="Breadcrumb"><a href="/organization/P">Company</a><a href="/organization/P/stores">Stores</a></nav><h1>Marina</h1><dl class="profile-fields"><div><dt>Location</dt><dd>Salmiya, block 2</dd></div><div><dt>Brand</dt><dd>Zahra Brand</dd></div><div><dt>Mall</dt><dd>Avenues Mall</dd></div></dl>`;
  for (const persona of ["owner", "recruiter", "staff"] as const) assert.ok((await shown(call, persona, page("P", shop.marina))).includes(marina), `${persona}: Marina's page, whole`);
  assert.ok((await shown(call, "owner", page("P", shop.marina.toUpperCase()))).includes(marina), "an upper-case id opens the same store");
  assert.ok((await shown(call, "owner", page("P", shop.bazaar))).includes(`<h1>Bazaar</h1><dl class="profile-fields"><div><dt>Location</dt><dd>Souq Mubarakiya</dd></div><div><dt>Brand</dt><dd>None</dd></div><div><dt>Mall</dt><dd>None</dd></div></dl>`), "Bazaar's page: no deleted brand or mall");
  // Not on Sultan Co's pages: the removed store, Sultan Kids' and Outside Co's stores, an unknown id and a path that is not an id.
  for (const id of [shop.old, shop.corner, shop.elsewhere, randomUUID(), "not-a-store"]) {
    const res = await call("owner", page("P", id));
    assert.equal(res.status, 404, `${id}: not one of Sultan Co's stores`);
    for (const word of NEVER) assert.equal((await res.clone().text()).includes(word), false, `${id}: ${word} never shows`);
    await res.arrayBuffer();
  }
  const head = await call("owner", page("P"), "HEAD");
  assert.deepEqual([head.status, head.headers.get("cache-control"), await head.text()], [200, "no-store", ""], "HEAD answers without a body");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the watched tables");
});

test("ORG_STORES_ACCEPT_DENIED finance, a person, another company's owner, a self-scoped owner on a sub-company, the operator's own page, a deleted company and an unknown one get the same not found; signed out and unknown sessions sign in; the pages only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const missing = await call("staff", page("nope"));
  assert.equal(missing.status, 404, "an unknown company");
  const expected = await missing.text();
  const refusals: Array<[Persona, string]> = [["finance", page("P")], ["finance", page("P", shop.marina)], ["person", page("P")], ["person", page("P", shop.marina)],
    ["ownerX", page("P")], ["ownerX", page("P", shop.marina)], ["recruiter", page("C")], ["ownerSelf", page("C")], ["ownerSelf", page("C", shop.corner)],
    ["owner", page("X")], ["owner", page("D")], ["owner", page("D", shop.ghost)], ["staff", page("D")], ["staff", page("root")], ["admin", page("root")],
    ["staff", page("nope", shop.marina)], ["staff", "/organization/%E0%A4%A/stores"], ["staff", "/organization/a%20b/stores"]];
  for (const [persona, path] of refusals) {
    const res = await call(persona, path);
    assert.equal(res.status, 404, `${persona} ${path}`);
    assert.equal(await res.text(), expected, `${persona} ${path}: the same bytes as a company that does not exist`);
  }
  for (const path of [page("P"), page("P", shop.marina)]) {
    const signedOut = await call(null, path);
    assert.equal(signedOut.status, 401, `signed out ${path}`);
    const signIn = await signedOut.text();
    for (const word of ["Marina", "Avenues", "Bazaar"]) assert.equal(signIn.includes(word), false, `signed out ${path}: ${word} never shows`);
    const unknown = await call("unknown", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path}`);
    const query = await call("owner", `${path}?x=1`);
    assert.equal(query.status, 400, `a query string on ${path}`);
    assert.equal((await query.text()).includes("Marina"), false, `a query string on ${path}: no store data`);
  }
  // The pages only read: other methods are not theirs and fall through to the gateway's own answer for an unknown route.
  for (const method of ["POST", "PUT", "DELETE"]) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) for (const path of [page("P"), page("P", shop.marina)]) {
    const res = await call("owner", path, method, origin), other = await call("owner", "/not-a-route", method, origin);
    assert.ok(res.status >= 400, `${method} ${path} from ${origin} is refused`);
    assert.deepEqual([res.status, await res.text()], [other.status, await other.text()], `${method} ${path} from ${origin}: the same answer as an unknown route`);
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the watched tables");
});
