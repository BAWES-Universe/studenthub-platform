import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for what an operator sees on the read pages of the Access lane: G-01 the grant
// catalogue, A-15 the people search, G-03 a person's grant audit, G-02 the store manager review step (preview), and
// U-03 the account page. It is not release verification: the rows stay "built" until the separate release check signs
// them off. The grants suite (A1) checks these pages only as open or refused; this suite asserts their content.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a migrated PostgreSQL fixture. Each page is read as the operator admin, as operator staff
// where the page allows them, and refused to a company admin, a person with no role and a signed-out request. The
// read pages and the store preview leave every compared table as it was (the tables are named in each test).
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Every write the suite causes lands in that database; this is not a claim about anything else on the server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 13).toString("base64");
const TAG = `pgacc${randomUUID().slice(0, 6)}`;
const REF = "e".repeat(64);

type Persona = "admin" | "staff" | "coadmin" | "nobody" | "target" | "holder" | "owner" | "zara" | "zane" | "account" | "other";
let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<Persona, string>;
const names = {} as Record<Persona, string>;
let company: string, child: string, store: string;
const companyName = `Company ${TAG}`, childName = `Child ${TAG}`, storeName = `Store ${TAG}`;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(persona: Persona, displayName: string): Promise<string> {
  const id = `${TAG}-${persona}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName, email: `${persona}.${TAG}@example.invalid` }));
  names[persona] = displayName;
  return id;
}

/** Row count and an order-independent hash of each public table in the suite's own database. */
async function snapshot(): Promise<Record<string, string>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY x::text)) AS h FROM ${t} x`);
    out[t] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** Tables whose count or hash differs, over the union of both snapshots' table names (a table that appears or disappears counts). */
const changed = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "pages", (drop) => { cleanups.push(drop); }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  // Its close is registered at once, before any fixture write or gateway; it runs before the database drop.
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM login_sessions) AS s")).rows,
    [{ p: 0, g: 0, s: 0 }], "the suite's own database starts with no person, grant or session");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  company = `${TAG}-company-${randomUUID()}`;
  child = `${TAG}-child-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: companyName, parentOrgId: ROOT }));
  await authz.upsertOrganization(createOrganization({ id: child, name: childName, parentOrgId: company }));
  store = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, 'Hall 1', $4, $4)", [store, company, storeName, REF]);
  const people: [Persona, string][] = [["admin", `Admin ${TAG}`], ["staff", `Staff ${TAG}`], ["coadmin", `Company admin ${TAG}`], ["nobody", `Nobody ${TAG}`],
    ["target", `Target ${TAG}`], ["holder", `Holder ${TAG}`], ["owner", `Owner ${TAG}`], ["zara", `Zephyrine Zara ${TAG}`], ["zane", `zephyrine Zane ${TAG}`],
    ["account", `Account ${TAG}`], ["other", `Other ${TAG}`]];
  for (const [persona, name] of people) who[persona] = await principal(persona, name);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.coadmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.owner, [{ orgId: company, role: "org-owner", scope: "subtree" }]);
  await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), company, store, who.holder, who.admin]);
  for (const persona of Object.keys(who) as Persona[]) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: who[persona] }); }
});
after(async () => {
  // Last-first: the login store's pool, then the suite's own database (which ends its pool). Every step runs.
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: KEY,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  // The runtime's close is registered as soon as it exists, before the gateway is built. The server, once built,
  // is closed first in the same step.
  const opened = runtime;
  let server: ReturnType<typeof createGatewayServer> | undefined;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await opened.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (path: string, persona: Persona | null | string, body?: Record<string, string>, origin = ORIGIN) => {
    const cookie = persona === null ? undefined : persona in sessions ? sessions[persona as Persona] : persona;
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}), origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    return { status: res.status, html: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const strip = (s: string) => decode(s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
/** The rows of the table with this caption, each as its cells' text. */
function table(html: string, caption: string): string[][] {
  const at = html.indexOf(`<caption>${caption}</caption>`);
  assert.ok(at >= 0, `a table captioned "${caption}"`);
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html.slice(at))![1]!;
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) => [...row[1]!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) => {
    const items = [...cell[1]!.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((li) => strip(li[1]!));
    return items.length ? items.join(" + ") : strip(cell[1]!);
  }));
}
const personHref = (id: string) => `/admin/access/people/${encodeURIComponent(id)}`;
/** The unknown-path 404 page, as a signed-out request to a path no handler answers gets it. */
async function unknown(call: Call): Promise<string> {
  const res = await call(`/no-such-page-${TAG}`, null);
  assert.equal(res.status, 404);
  return res.html;
}
async function refusedToAll(call: Call, path: string) {
  const notFound = await unknown(call);
  for (const persona of ["coadmin", "nobody", null, `unknown-${TAG}`] as const) {
    const res = await call(path, persona);
    assert.deepEqual([res.status, res.html === notFound], [404, true], `${path} is the unknown-path 404 for ${persona ?? "a signed-out request"}`);
  }
}

test("PAGES_ACCEPT_CATALOGUE the grant catalogue shows every role at every scope with who gives it and what it opens, the same for staff, and is refused to everyone else", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const page = await call("/admin/access/catalogue", "admin");
  assert.equal(page.status, 200, "the operator admin opens the catalogue");
  assert.match(page.html, /<div class="eyebrow">CATALOGUE VERSION 1<\/div><h1>Grant catalogue/);
  assert.ok(page.html.includes('<a class="text-link" href="/admin/access/catalogue/finance">Finance</a>'), "each role links to its own page");
  assert.ok(page.html.includes("Scopes: This organization only; This organization and its sub-companies."), "both grant scopes are named");
  const operator = table(page.html, "Roles on StudentHub itself"), onCompany = table(page.html, "Roles on a company");
  assert.deepEqual([operator.length, onCompany.length], [12, 12], "six roles at two scopes, on StudentHub and on a company");
  const row = (rows: string[][], role: string, scope: string) => rows.find((r) => r[0] === role && r[1] === scope);
  assert.deepEqual(row(operator, "Staff", "This organization and its sub-companies"), ["Staff", "This organization and its sub-companies", "StudentHub administrators",
    "Open the Access pages + Review company sign-ups + Pause a person and view as them + Operations reports + Give company roles + Give company roles in sub-companies + See company contacts + Change company contacts + Manage store managers"]);
  assert.deepEqual(row(operator, "Administrator", "This organization only"), ["Administrator", "This organization only", "StudentHub administrators",
    "Open the Access pages + Review company sign-ups + Pause a person and view as them + Pause StudentHub staff and administrators + Manage blocked addresses + Give StudentHub roles"]);
  assert.deepEqual(row(operator, "Candidate", "This organization only"), ["Candidate", "This organization only", "Not given on the Access pages", "Nothing on these pages"]);
  assert.deepEqual(row(onCompany, "Organization owner", "This organization only"), ["Organization owner", "This organization only", "StudentHub staff and administrators",
    "See company contacts + Change company contacts + Manage store managers"], "owner at this organization only is given by staff and administrators");
  assert.deepEqual(row(onCompany, "Organization owner", "This organization and its sub-companies")?.[2], "StudentHub administrators", "owner at sub-companies is given by administrators only");
  assert.deepEqual(row(onCompany, "Administrator", "This organization and its sub-companies")?.slice(2, 3), ["Not given on the Access pages"]);

  const finance = await call("/admin/access/catalogue/finance", "admin");
  assert.equal(finance.status, 200, "a role's own page");
  assert.match(finance.html, /<h1>Finance<span class="accent">/);
  assert.deepEqual(table(finance.html, "Finance on StudentHub itself"), [
    ["This organization only", "StudentHub administrators", "Nothing on these pages"],
    ["This organization and its sub-companies", "StudentHub administrators", "Finance reports + See company contacts"]]);
  assert.deepEqual(table(finance.html, "Finance on a company").map((r) => r.slice(0, 2)), [
    ["This organization only", "StudentHub staff and administrators"], ["This organization and its sub-companies", "StudentHub administrators"]]);

  const staff = await call("/admin/access/catalogue", "staff");
  assert.deepEqual([staff.status, staff.html], [200, page.html], "operator staff see the same catalogue, byte for byte");
  for (const path of ["/admin/access/catalogue/store-manager", "/admin/access/catalogue/operator-reader", `/admin/access/catalogue/no-such-role`]) {
    assert.equal((await call(path, "admin")).status, 404, `${path}: a role outside the catalogue has no page`);
  }
  await refusedToAll(call, "/admin/access/catalogue");
  await refusedToAll(call, "/admin/access/catalogue/finance");
  assert.deepEqual(changed(before, await snapshot()), [], "no public table changed");
});

test("PAGES_ACCEPT_SEARCH people search finds by full email address or a name prefix of 3 or more letters, lists name and email linked to the person, says when no one matches, and is refused to everyone else", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const people = async (q: string, persona: Persona = "admin") => {
    const res = await call(`/admin/access?q=${encodeURIComponent(q)}`, persona);
    assert.equal(res.status, 200, `search "${q}"`);
    return res;
  };
  const byName = await people("ZEPHYRINE");
  assert.deepEqual(table(byName.html, "People (2)"), [[names.zane, `zane.${TAG}@example.invalid`], [names.zara, `zara.${TAG}@example.invalid`]],
    "a name prefix in any case; sorted by name without case");
  for (const persona of ["zane", "zara"] as const) assert.ok(byName.html.includes(`<a class="text-link" href="${personHref(who[persona])}">`), `${persona} links to their Access page`);
  assert.ok(byName.html.includes('value="ZEPHYRINE"'), "the query stays in the search box");

  const byEmail = await people(`ZARA.${TAG}@EXAMPLE.INVALID`);
  assert.deepEqual(table(byEmail.html, "People (1)"), [[names.zara, `zara.${TAG}@example.invalid`]], "a full email address in any case");
  const shortDomain = await people(`zara.${TAG}@example.inv`);
  assert.ok(shortDomain.html.includes(`No one matches “zara.${TAG}@example.inv”.`), "an email address matches whole, not as a prefix");
  const partialEmail = await people(`zara.${TAG}`);
  assert.ok(partialEmail.html.includes(`No one matches “zara.${TAG}”.`), "part of an address is a name search and matches no name");
  const middle = await people("phyrine");
  assert.ok(middle.html.includes("No one matches “phyrine”."), "a name matches from its start only");
  const wildcard = await people("zep%");
  assert.ok(wildcard.html.includes("No one matches “zep%”."), "% is a letter, not a wildcard");
  const short = await people("ze");
  assert.ok(short.html.includes("Enter a full email address or at least 3 letters of a name."), "two letters do not search");
  assert.ok(!short.html.includes("<caption>People"), "and list no one");
  const empty = await call("/admin/access", "admin");
  assert.ok(empty.html.includes("Enter a full email address, or the first 3 or more letters of a name.") && !empty.html.includes('role="status"'), "no query: the form and the hint only");

  // 26 people whose names share a prefix: the first 25 by name are listed, and the caption says so.
  for (let i = 0; i < 26; i++) {
    await authz.registerPrincipal(createPrincipal({ id: `${TAG}-many-${String(i).padStart(2, "0")}`, pbuuids: [], displayName: `Quill ${String(i).padStart(2, "0")} ${TAG}`, email: `quill${i}.${TAG}@example.invalid` }));
  }
  const many = await people("quill");
  const rows = table(many.html, "People (25, first 25)");
  assert.deepEqual([rows.length, rows[0]![0], rows[24]![0]], [25, `Quill 00 ${TAG}`, `Quill 24 ${TAG}`], "the first 25 by name");

  const staff = await people("ZEPHYRINE", "staff");
  assert.deepEqual(table(staff.html, "People (2)"), table(byName.html, "People (2)"), "operator staff find the same people");
  await refusedToAll(call, `/admin/access?q=${encodeURIComponent("zephyrine")}`);
  const after = await snapshot();
  assert.deepEqual(changed(before, after), ["public.authorization_mutation_audit", "public.principals"],
    "only the 26 extra people this test added (and their registration audit rows) changed a table");
});

test("PAGES_ACCEPT_AUDIT a person's grant audit names each ability their roles open and the role that gives it, here and in the companies below, and is refused to everyone else", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const audit = async (persona: Persona, as: Persona = "admin") => {
    const res = await call(`${personHref(who[persona])}/audit`, as);
    assert.equal(res.status, 200, `the audit of ${persona}`);
    return res.html;
  };
  const owner = await audit("owner");
  assert.ok(owner.includes(`<h1>What ${names.owner}’s access does now`), "the person is named");
  assert.ok(owner.includes(`<a class="text-link" href="${personHref(who.owner)}">← ${names.owner}</a>`), "back to their Access page");
  const via = `Organization owner on ${companyName}, this organization and its sub-companies`;
  assert.deepEqual(table(owner, `On ${companyName}`), [["See company contacts", via], ["Change company contacts", via], ["Manage store managers", via]], "on the company");
  assert.deepEqual(table(owner, `In the companies below ${companyName}`), [["See company contacts", via], ["Change company contacts", via], ["Manage store managers", via]],
    "the sub-company scope reaches the companies below");
  assert.ok(owner.includes("Everywhere on StudentHub</h2><p>These do not depend on an organization.</p><p class=\"empty-contexts\">Nothing in the"), "nothing everywhere");

  const staff = await audit("staff");
  const staffVia = "Staff on StudentHub, this organization and its sub-companies";
  assert.deepEqual(table(staff, "Everywhere on StudentHub"), ["Open the Access pages", "Review company sign-ups", "Pause a person and view as them", "Operations reports"]
    .map((ability) => [ability, staffVia]), "operator staff: what does not depend on an organization");
  assert.deepEqual(table(staff, "In the companies below StudentHub"), ["Give company roles", "See company contacts", "Change company contacts", "Manage store managers"]
    .map((ability) => [ability, staffVia]), "and what they reach in the companies below StudentHub");

  const nobody = await audit("nobody");
  assert.ok(nobody.includes(`${names.nobody} holds no roles, so nothing below is open to them.`), "a person with no role");
  const coadmin = await audit("coadmin", "staff");
  assert.deepEqual(table(coadmin, `On ${companyName}`).map((r) => r[0]), ["See company contacts", "Change company contacts", "Manage store managers"], "operator staff read a company admin's audit");

  assert.equal((await call(`${personHref(`${TAG}-nobody-at-all`)}/audit`, "admin")).status, 404, "an unknown person has no audit page");
  await refusedToAll(call, `${personHref(who.owner)}/audit`);
  assert.deepEqual(changed(before, await snapshot()), [], "no public table changed");
});

test("PAGES_ACCEPT_STORE_PREVIEW the store manager review names the person, store and company and carries a single-use confirm form, says when nothing changes, refuses what cannot apply, and changes no access table", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const request = (target: Persona, action: "grant" | "revoke", storeId = store) => ({ action, targetPrincipalId: who[target], storeId, reason: `Store cover ${TAG}` });

  const review = await call("/admin/access/store-preview", "admin", request("target", "grant"));
  assert.equal(review.status, 200, "the operator admin reviews a store manager grant");
  assert.ok(review.html.includes("<h1>Review: give store manager access<span"), "the review heading");
  assert.ok(review.html.includes(`<dl class="profile-fields"><div><dt>Person</dt><dd>${names.target}</dd></div><div><dt>Store</dt><dd>${storeName}</dd></div><div><dt>Company</dt><dd>${companyName}</dd></div><div><dt>Access</dt><dd>Store manager, this store only</dd></div><div><dt>Reason</dt><dd>Store cover ${TAG}</dd></div></dl>`),
    "person, store, company, access and reason");
  assert.ok(review.html.includes(`This gives ${names.target} store manager access to ${storeName}. It covers this store only. Their other access is not changed.`), "what changes for them");
  assert.ok(review.html.includes("Nothing changes until you confirm. Confirm within 15 minutes."));
  const form = /<form method="post" action="\/admin\/access\/store-confirm">([\s\S]*?)<\/form>/.exec(review.html);
  assert.ok(form, "a confirm form");
  const fields = Object.fromEntries([...form[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [decode(m[1]!), decode(m[2]!)]));
  assert.deepEqual([fields.action, fields.targetPrincipalId, fields.storeId, fields.reason], ["grant", who.target, store, `Store cover ${TAG}`], "the confirm form carries the request");
  assert.ok(Object.keys(fields).some((key) => key.startsWith("token.")), "and its single-use token");

  const staff = await call("/admin/access/store-preview", "staff", request("target", "grant"));
  assert.equal(staff.status, 200, "operator staff may review it too");
  const held = await call("/admin/access/store-preview", "admin", request("holder", "grant"));
  assert.equal(held.status, 200);
  assert.ok(held.html.includes("<h1>Nothing to change<span") && held.html.includes(`${names.holder} already manages this store.`), "a store they already manage: nothing to change");
  assert.ok(!held.html.includes("/admin/access/store-confirm"), "and no confirm form");
  const revoke = await call("/admin/access/store-preview", "admin", request("holder", "revoke"));
  assert.ok(revoke.status === 200 && revoke.html.includes(`This takes away ${names.holder}’s store manager access to ${storeName}.`), "taking it away from the holder is reviewed");

  assert.equal((await call("/admin/access/store-preview", "admin", request("target", "revoke"))).status, 409, "taking away access they do not have");
  assert.equal((await call("/admin/access/store-preview", "admin", request("target", "grant", randomUUID()))).status, 404, "an unknown store");
  assert.equal((await call("/admin/access/store-preview", "admin", request("admin", "grant"))).status, 403, "their own access");
  assert.equal((await call("/admin/access/store-preview", "admin", request("target", "grant"), "https://elsewhere.test.invalid")).status, 403, "a cross-site post");
  assert.equal((await call("/admin/access/store-preview", "admin", { ...request("target", "grant"), reason: "no" })).status, 400, "a reason under 3 characters");
  const notFound = await unknown(call);
  for (const persona of ["coadmin", "nobody", null] as const) {
    const res = await call("/admin/access/store-preview", persona, request("target", "grant"));
    assert.deepEqual([res.status, res.html === notFound], [404, true], `the review is the unknown-path 404 for ${persona ?? "a signed-out request"}`);
  }
  const after = await snapshot();
  // The abuse gate counts each signed-in POST per person (A8); that counter is the one table a review touches.
  assert.deepEqual(changed(before, after), ["public.person_request_counts"],
    "only the per-person request counter changed: store_manager_access, grants, access_grant_events and every other public table hold the same rows");
});

test("PAGES_ACCEPT_ACCOUNT the account page names who is signed in, lists this browser first and the person's other sign-ins only, caps the list at 50, and is the unknown-path 404 when signed out", async (t) => {
  const call = await gateway(t);
  const extra = [token(), token()];
  for (const id of extra) await logins!.sessions.put({ id, personId: who.account });
  const before = await snapshot();
  const page = await call("/account", "account");
  assert.equal(page.status, 200);
  assert.ok(page.html.includes(`<h2>Signed in as</h2><dl class="profile-fields"><div><dt>Name</dt><dd>${names.account}</dd></div><div><dt>Email</dt><dd>account.${TAG}@example.invalid</dd></div></dl>`), "name and email");
  assert.ok(page.html.includes("Change them in Universe.") && page.html.includes('<a class="text-link" href="/profile/access">Your roles in StudentHub →</a>'), "where to change them, and a link to their roles");
  assert.ok(page.html.includes("You are signed in to StudentHub in this browser and 2 others."), "three of their sessions, no one else's");
  const rows = table(page.html, "Your StudentHub sign-ins (Kuwait time)");
  assert.deepEqual(rows.map((r) => r[0]), ["This browser", "Another browser or device", "Another browser or device"], "this browser first");
  assert.ok(rows.every((r) => /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/.test(r[1]!) && /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/.test(r[2]!)), "signed-in and end times in Kuwait time");
  assert.ok(page.html.includes('<a class="nav-item active" href="/account" aria-current="page">Account</a>'), "Account is the current page");

  const other = await call("/account", "other");
  assert.ok(other.html.includes("You are signed in to StudentHub only in this browser.") && other.html.includes(`<dd>${names.other}</dd>`), "another person sees only their own");

  // 50 more sign-ins: the list shows the latest 50 and says how many signing out everywhere ends.
  for (let i = 0; i < 50; i++) await logins!.sessions.put({ id: token(), personId: who.account });
  const capped = await call("/account", "account");
  assert.equal(table(capped.html, "Your StudentHub sign-ins (Kuwait time)").length, 50, "50 rows");
  assert.ok(capped.html.includes("Showing the latest 50 of your 53 sign-ins. Signing out everywhere ends all 53."), "the cap is said");
  assert.ok(capped.html.includes("You are signed in to StudentHub in this browser and 52 others."), "the count is every live session");

  const notFound = await unknown(call);
  for (const persona of [null, `unknown-${TAG}`] as const) {
    const res = await call("/account", persona);
    assert.deepEqual([res.status, res.html === notFound], [404, true], `the account page is the unknown-path 404 for ${persona ? "an unknown session" : "a signed-out request"}`);
  }
  const after = await snapshot();
  assert.deepEqual(changed(before, after), ["public.login_sessions"], "only the 50 sign-ins this test added changed a table");
});
