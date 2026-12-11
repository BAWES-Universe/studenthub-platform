import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-03, a company owner's edit page (/organization/:orgId/edit, with its
// preview and confirm). It is not release verification: the row stays "built" until the separate release check signs
// it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Who may open the page is decided by the real navigation (the org-owner context); who may
// write is decided by the real profile safe write (organizationOwnerDecision inside PostgresOrganizationProfileStore).
// A change is made through the page's own preview and confirm forms, with the token the preview issues.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const page = (org: string, rest = "") => `/organization/${org}/edit${rest}`;
// The tables the pages read or write: profiles and their write audit, organizations and their deletions, people, grants
// and sessions.
const WATCHED = ["organization_profiles", "authorization_mutation_audit", "organizations", "organization_deletions", "principals", "grants", "login_sessions"] as const;
/** Other companies' details: none may appear on Sultan Co's pages. */
const NEVER = ["Sultan Kids", "Outside Co", "Gone Co", "kids.example", "outside.example"];
const TOKEN_KEYS = ["changeSetDigest", "expectedBeforeDigest", "expiresAt", "issuedAt", "mac", "principalRef", "tokenId"];

type Persona = "owner" | "ownerSelf" | "staff" | "admin" | "recruiter" | "finance" | "ownerX" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const profile = async (org: string) => (await pool.query("SELECT name_en, name_ar, description_en, description_ar, website FROM organization_profiles WHERE org_id=$1", [org])).rows[0];

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "o03", (drop) => { dropDb = drop; }, "org_edit_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM organization_profiles) AS n")).rows, [{ g: 0, n: 0 }],
    "the suite's own database starts with no grant and no profile");
  // root is StudentHub (the operator). Sultan Co (P) sits under it, with its sub-companies Sultan Kids (C) and Sultan
  // Sultan Kids (C). Outside Co (X) is another company. Gone Co (D) was deleted. The registry names differ from the
  // common names the owner edits.
  await pool.query(`INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Trading W.L.L.','root'),('C','Sultan Kids W.L.L.','P'),
    ('X','Outside Co W.L.L.','root'),('D','Gone Co W.L.L.','root')`);
  await pool.query("INSERT INTO organization_deletions(org_id,receipt_ref) VALUES ('D',$1)", ["d".repeat(64)]);
  await pool.query(`INSERT INTO organization_profiles(org_id,name_en,name_ar,description_en,website) VALUES ('P','Sultan Co','سلطان','Retail <stores> & cafes.','https://sultan.example'),
    ('C','Sultan Kids',NULL,NULL,'https://kids.example'),('X','Outside Co',NULL,NULL,'https://outside.example'),('D','Gone Co',NULL,NULL,NULL)`);
  const people = { owner: "own", ownerSelf: "oself", staff: "stf", admin: "adm", recruiter: "rec", finance: "fin", ownerX: "ownx", person: "amal" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('adm','root','admin','subtree'),
    ('own','P','org-owner','subtree'),('own','D','org-owner','subtree'),('oself','P','org-owner','self'),('rec','P','recruiter','subtree'),('fin','P','finance','subtree'),('ownx','X','org-owner','subtree'),('amal','P','candidate','self')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins!.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** The gateway; without a safe-write key the profile write is not wired. */
async function gateway(t: TestContext, signing = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(signing ? { SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64") } : {}),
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
  const call = (persona: Persona | null, path: string, method = "GET", form?: Record<string, string> | string, origin = ORIGIN, type = "application/x-www-form-urlencoded") =>
    fetch(base + path, { method, redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form === undefined ? {} : { "content-type": type }) },
      ...(form === undefined ? {} : { body: typeof form === "string" ? form : new URLSearchParams(form).toString() }) });
  /** A page with the given status, never cached, with no other company's details. */
  const shown = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string> | string, never: readonly string[] = NEVER, origin = ORIGIN) => {
    const res = await call(persona, path, form === undefined ? "GET" : "POST", form, origin);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${persona} ${path}: never cached`);
    const html = await res.text();
    for (const word of never) assert.equal(html.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return html;
  };
  return { call, shown };
}
const item = (type: string, at: string, text: string) => `<li><strong>${type}</strong> <time datetime="${at}">${at}</time><p>${text}</p></li>`;
/** The hidden fields of a preview page's confirm form. */
function hidden(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    out[name!] = value!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  return out;
}


const FORMS = (org: string, v: { name_en: string; name_ar: string; description_en: string; description_ar: string; website: string }, off = "") =>
  `<form method="post" action="/organization/${org}/edit/preview" data-field="name_en"><input type="hidden" name="field" value="name_en"><label for="edit-name_en">Common name</label><input id="edit-name_en" name="value" type="text" maxlength="255" value="${v.name_en}"${off}><button class="button" type="submit"${off}>Preview change</button></form>`
  + `<form method="post" action="/organization/${org}/edit/preview" data-field="name_ar"><input type="hidden" name="field" value="name_ar"><label for="edit-name_ar">Common name (Arabic)</label><input id="edit-name_ar" name="value" type="text" maxlength="255" value="${v.name_ar}"${off}><button class="button" type="submit"${off}>Preview change</button></form>`
  + `<form method="post" action="/organization/${org}/edit/preview" data-field="description_en"><input type="hidden" name="field" value="description_en"><label for="edit-description_en">Description</label><textarea id="edit-description_en" name="value" maxlength="2000" rows="5"${off}>${v.description_en}</textarea><button class="button" type="submit"${off}>Preview change</button></form>`
  + `<form method="post" action="/organization/${org}/edit/preview" data-field="description_ar"><input type="hidden" name="field" value="description_ar"><label for="edit-description_ar">Description (Arabic)</label><textarea id="edit-description_ar" name="value" maxlength="2000" rows="5"${off}>${v.description_ar}</textarea><button class="button" type="submit"${off}>Preview change</button></form>`
  + `<form method="post" action="/organization/${org}/edit/preview" data-field="website"><input type="hidden" name="field" value="website"><label for="edit-website">Website</label><input id="edit-website" name="value" type="text" maxlength="2000" value="${v.website}"${off}><button class="button" type="submit"${off}>Preview change</button></form>`;
const SULTAN = { name_en: "Sultan Co", name_ar: "سلطان", description_en: "Retail &lt;stores&gt; &amp; cafes.", description_ar: "", website: "https://sultan.example" };
const LEGAL = `<dl class="profile-fields"><div><dt>Company name</dt><dd class="read-only">Sultan Trading W.L.L.</dd></div></dl>`;
const CONFLICT = "The company changed while you were reviewing. Open it again and retry.";

test("ORG_EDIT_ACCEPT_NORMAL a company's owner sees its details and changes one through preview and confirm, once; a stale preview can't overwrite a newer change", async (t) => {
  const { call, shown } = await gateway(t);
  const held = await snapshot();
  // The page: the registry name read-only, and one form per editable field holding its current value, escaped.
  for (const persona of ["owner", "ownerSelf"] as const)
    assert.ok((await shown(persona, page("P"))).includes(`<main id="main" class="profile-main"><h1>Edit company details</h1>${LEGAL}${FORMS("P", SULTAN)}<a class="text-link" href="/organization/P">Back to company</a></main>`), `${persona}: the whole page`);
  const head = await call("owner", page("P"), "HEAD");
  assert.deepEqual([head.status, head.headers.get("cache-control"), await head.text()], [200, "no-store", ""], "HEAD answers without a body");
  assert.deepEqual(await snapshot(), held, "opening the page left the seven watched tables unchanged");

  // A change: the preview shows the current and new value and carries a token; it saves nothing.
  const preview = await shown("owner", page("P", "/preview"), 200, { field: "website", value: "https://sultan.test" });
  assert.ok(preview.includes(`<h1>Review company change</h1><dl class="profile-fields"><div><dt>Field</dt><dd class="field-label">Website</dd></div><div><dt>Current value</dt><dd class="current-value">https://sultan.example</dd></div><div><dt>New value</dt><dd class="new-value">https://sultan.test</dd></div></dl><form method="post" action="/organization/P/edit/confirm">`), "the review, whole");
  const form = hidden(preview);
  assert.deepEqual(Object.keys(form).sort(), ["orgId", "field", "value", ...TOKEN_KEYS.map((k) => `token.${k}`)].sort(), "the confirm form carries the change and its token");
  assert.deepEqual(await snapshot(), held, "a preview left the seven watched tables unchanged");
  const saved = await call("owner", page("P", "/confirm"), "POST", form);
  assert.deepEqual([saved.status, saved.headers.get("location"), saved.headers.get("cache-control")], [303, "/organization/P/edit?saved=website", "no-store"], "saved, back to the page");
  assert.deepEqual(await profile("P"), { name_en: "Sultan Co", name_ar: "سلطان", description_en: "Retail <stores> & cafes.", description_ar: null, website: "https://sultan.test" }, "only the website changed");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE operation='organization.profile.safe_write'")).rows[0].n, 1, "one audit row for the write");
  assert.ok((await shown("owner", page("P", "?saved=website"))).includes(`<h1>Edit company details</h1><section class="notice" role="status"><strong>Saved.</strong> <span>Website: <span class="saved-value">https://sultan.test</span></span></section>${LEGAL}${FORMS("P", { ...SULTAN, website: "https://sultan.test" })}`), "the saved notice and the new value");
  // The same token again is refused and saves nothing more.
  const once = await snapshot();
  assert.ok((await shown("owner", page("P", "/confirm"), 409, form)).includes(CONFLICT), "a token works once");
  assert.deepEqual(await snapshot(), once, "the replay left the seven watched tables unchanged");

  // Two owners: a preview made before the other owner's change can't overwrite it.
  const stale = hidden(await shown("owner", page("P", "/preview"), 200, { field: "description_ar", value: "متاجر" }));
  const newer = hidden(await shown("ownerSelf", page("P", "/preview"), 200, { field: "description_ar", value: "متاجر ومقاهي" }));
  assert.equal((await call("ownerSelf", page("P", "/confirm"), "POST", newer)).status, 303, "the other owner saves first");
  const settled = await snapshot();
  assert.ok((await shown("owner", page("P", "/confirm"), 409, stale)).includes(CONFLICT), "the stale preview is refused");
  assert.deepEqual(await snapshot(), settled, "the stale preview left the seven watched tables unchanged");
  assert.equal((await profile("P")).description_ar, "متاجر ومقاهي", "the newer change stands");
});

test("ORG_EDIT_ACCEPT_DENIED StudentHub staff, a company's other people, another company, a deleted company and unknown ones can't open or change the details; signed out, cross-site, malformed and tampered requests are refused and change nothing", async (t) => {
  const { call, shown } = await gateway(t);
  const held = await snapshot();
  const expected = await shown("staff", page("nope"), 404);
  const refusals: Array<[Persona, string]> = [];
  for (const persona of ["staff", "admin", "recruiter", "finance", "ownerX", "person"] as const) refusals.push([persona, page("P")]);
  refusals.push(["ownerSelf", page("C")], ["owner", page("X")], ["owner", page("D")], ["staff", page("root")], ["owner", page("nope")],
    ["owner", "/organization/%E0%A4%A/edit"], ["owner", "/organization/a%20b/edit"]);
  for (const [persona, path] of refusals) assert.equal(await shown(persona, path, 404), expected, `${persona} ${path}: the same bytes as a company that does not exist`);
  const change = { field: "website", value: "https://hijack.example" };
  for (const persona of ["staff", "admin", "recruiter", "finance", "ownerX"] as const)
    assert.equal(await shown(persona, page("P", "/preview"), 404, change), expected, `${persona} can't preview a change`);
  assert.equal(await shown("owner", page("D", "/preview"), 404, change), expected, "no change to a deleted company");
  // Observed, not judged here: Sultan Co's owner (subtree) opens Sultan Kids' edit page, but the write refuses a
  // preview, because only an owner grant on the company itself may write its details.
  const kids = await shown("owner", page("C"), 200, undefined, ["Outside Co", "Gone Co", "outside.example"]);
  assert.ok(kids.includes(`<dd class="read-only">Sultan Kids W.L.L.</dd>`), "the sub-company's page opens");
  assert.equal(await shown("owner", page("C", "/preview"), 404, change), expected, "but its preview is refused");
  for (const path of [page("P"), page("P", "/preview")]) {
    const form = path.endsWith("/preview") ? change : undefined;
    const signIn = await shown(null, path, 401, form);
    assert.equal(await shown("unknown", path, 401, form), signIn, `an unknown session ${path}`);
  }
  for (const query of ["?x=1", "?saved=legal_name", "?saved=website&saved=website"]) assert.ok((await shown("owner", page("P", query), 400)).includes("<h1>The change wasn’t saved</h1>"), `${query}: not a page`);
  assert.ok((await shown("owner", page("P", "/preview"), 403, change, NEVER, "https://elsewhere.test.invalid")).includes("This change must be made from StudentHub itself."), "a cross-site preview");
  for (const bad of [{ field: "legal_name", value: "Renamed" }, "field=website", "field=website&value=a&extra=1", { field: "website", value: "x".repeat(2001) }])
    assert.equal((await call("owner", page("P", "/preview"), "POST", bad)).status, 400, `${JSON.stringify(bad).slice(0, 60)}: not a change`);
  const json = await call("owner", page("P", "/preview"), "POST", JSON.stringify(change), ORIGIN, "application/json");
  assert.equal(json.status, 400, "a JSON body on the form"); await json.arrayBuffer();
  // A token for one change can't save another, at another company, or for someone else.
  const form = hidden(await shown("owner", page("P", "/preview"), 200, { field: "website", value: "https://previewed.example" }));
  assert.ok((await shown("owner", page("P", "/confirm"), 409, { ...form, value: "https://changed.example" })).includes(CONFLICT), "a changed value");
  assert.equal((await call("owner", page("P", "/confirm"), "POST", { ...form, orgId: "C" })).status, 400, "a form naming another company");
  assert.ok((await shown("owner", page("C", "/confirm"), 409, { ...form, orgId: "C" }, ["Outside Co", "Gone Co", "outside.example"])).includes(CONFLICT), "the token at another company");
  assert.equal(await shown("ownerX", page("P", "/confirm"), 404, form), expected, "another company's owner can't use the token");
  assert.ok((await shown("ownerSelf", page("P", "/confirm"), 409, form)).includes(CONFLICT), "another owner of the company can't use the token");
  // Other methods are not the page's and fall through to the gateway's answer for an unknown route.
  for (const method of ["PUT", "DELETE"]) {
    const res = await call("owner", page("P"), method), other = await call("owner", "/not-a-route", method);
    assert.ok(res.status >= 400, `${method} is refused`);
    assert.deepEqual([res.status, await res.text()], [other.status, await other.text()], `${method}: the same answer as an unknown route`);
  }
  assert.deepEqual(await snapshot(), held, "no denied call changed the watched tables");
});

test("ORG_EDIT_ACCEPT_OFF without a safe-write key the owner sees the details with editing switched off, and a change is unavailable", async (t) => {
  const { shown } = await gateway(t, false);
  const held = await snapshot();
  const off = await shown("owner", page("P"));
  assert.ok(off.includes(`<h1>Edit company details</h1><section class="notice" role="status"><strong>Editing is unavailable right now.</strong></section>${LEGAL}`), "editing is off");
  assert.equal((off.match(/ disabled>/g) ?? []).length, 10, "every field and button is disabled");
  assert.ok((await shown("owner", page("P", "/preview"), 503, { field: "website", value: "https://sultan.test" })).includes("<h1>Editing unavailable</h1>"), "a change is unavailable");
  assert.deepEqual(await snapshot(), held, "the seven watched tables are unchanged with editing off");
});
