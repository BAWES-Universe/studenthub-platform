import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-26, the staff country and university list exports (/workspace/lists,
// POST /exports/catalogue-country|catalogue-university, GET /exports/<id>). It is not release verification: the row
// stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture. The suite's own catalogue entries get known numbers of people, so their CSV lines are
// known exactly; the export lists every active entry in the database, so only the fixture's lines are compared, by id,
// and the row count is checked against the database's active entries. Every export call is checked against the
// export audit table. Plan proposed to GPT Dot on #393 (7569708899).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `listacc-${randomUUID().slice(0, 8)}`;
const COUNTRY = "/exports/catalogue-country", UNIVERSITY = "/exports/catalogue-university";
const HEADER = "ID,Name,Code,Total Candidate";
const FIFTEEN_MINUTES = 15 * 60 * 1000;

type Persona = "admin" | "staff" | "other" | "revoked" | "finance" | "company" | "person" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix}`, email: `${id}@example.invalid` }));
  return id;
}
/** One catalogue entry of the fixture's own, active or deleted. */
async function entry(type: "country" | "university", name: string, code: string | null, status: "active" | "deleted" = "active"): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at,deleted_at)
    VALUES($1,$2,$3,lower($3),$4,$5,$6,$6,now(),now(),CASE WHEN $5 = 'deleted' THEN now() END)`, [id, type, name, code, status, "a".repeat(64)]);
  return id;
}
/** `n` new people whose profile points at the entries given. */
async function people(n: number, nationality: string | null, university: string | null = null): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool.query(`INSERT INTO person_profiles(principal_id,nationality_id,nationality_id_written_at,university_id,university_id_written_at)
      VALUES($1,$2,CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END,$3,CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END)`, [await principal("profile"), nationality, university]);
  }
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "other", "revoked", "finance", "company", "person"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is (it must be at subtree); otherwise grant one and take it back after.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A-26 acceptance suite on a database whose root admin is at subtree or has none`);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  for (const key of ["staff", "other", "revoked"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.finance, [{ orgId: ROOT, role: "finance", scope: "subtree" }]);
  const company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "List company" }));
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  for (const key of ["staff", "other", "revoked"] as const) if (who[key]) await authz.revokeMany(who[key], [{ orgId: ROOT, role: "staff" }] as never);
  if (who.finance) await authz.revokeMany(who.finance, [{ orgId: ROOT, role: "finance" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return (persona: Persona | null, path: string, { method = "GET", accept = "application/json", origin = ORIGIN as string | null, site, contentType = "application/x-www-form-urlencoded" }:
    { method?: string; accept?: string; origin?: string | null; site?: "same-origin" | "cross-site"; contentType?: string } = {}) =>
    fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"), ...(method === "POST" ? { "content-type": contentType } : {}) },
      ...(method === "POST" ? { body: "" } : {}) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Audit { kind: string; filters: unknown; row_count: number; outcome: string; lifetime: number; has_bytes: boolean }

/** Every export audit row of one requester, oldest first. */
async function audits(principal: string): Promise<Audit[]> {
  return (await pool.query<Audit>(`SELECT kind, filters, row_count, outcome, (extract(epoch FROM expires_at - created_at) * 1000)::int AS lifetime, csv_bytes IS NOT NULL AS has_bytes
    FROM exports WHERE requester_principal_id = $1 ORDER BY created_at, id`, [principal])).rows;
}
const exportTotal = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM exports")).rows[0]!.n;
const activeEntries = async (type: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM catalogue_items WHERE catalogue_type = $1 AND status = 'active'", [type])).rows[0]!.n;
async function requestExport(call: Call, persona: Persona, path: string): Promise<{ id: string; downloadUrl: string; rowCount: number }> {
  const res = await call(persona, path, { method: "POST" });
  assert.equal(res.status, 200, `${persona} exports ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as { id: string; downloadUrl: string; rowCount: number };
  assert.deepEqual(Object.keys(body).sort(), ["downloadUrl", "id", "rowCount"]);
  assert.equal(body.downloadUrl, `/exports/${body.id}`);
  return body;
}
async function download(call: Call, persona: Persona | null, url: string): Promise<{ status: number; text: string; headers: Headers }> {
  const res = await call(persona, url);
  // Decoded with the byte order mark kept, so the file's leading BOM is checked too.
  return { status: res.status, text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer()), headers: res.headers };
}

test("LIST_ACCEPT_NORMAL staff export the country and university lists, download exact lines within 15 minutes, and every other caller or request shape is refused", async (t) => {
  // Countries: Kuwait (3 people), a formula-looking name with a comma and quotes (1 person, no code), a deleted country
  // (2 people, left out) and one nobody chose. Universities: one with 2 people and a deleted one. People with no answer
  // are counted nowhere.
  const kuwait = await entry("country", `Kuwait ${TAG}`, "KW");
  const tricky = await entry("country", `=SUM(A1), "quoted" ${TAG}`, null);
  const gone = await entry("country", `Gone ${TAG}`, "GN", "deleted");
  const empty = await entry("country", `Nobody ${TAG}`, "NB");
  const uni = await entry("university", `Kuwait University ${TAG}`, "KU");
  const goneUni = await entry("university", `Closed College ${TAG}`, "CC", "deleted");
  await people(3, kuwait, uni);
  await people(1, tricky, uni);
  await people(2, gone, goneUni);
  await people(1, null, null);

  const call = await gateway(t);
  // The Lists page offers both exports as same-site form posts.
  const lists = await call("staff", "/workspace/lists", { accept: "text/html" });
  assert.equal(lists.status, 200);
  assert.equal(lists.headers.get("cache-control"), "no-store");
  const html = await lists.text();
  assert.ok(html.includes('<form method="post" action="/exports/catalogue-country"><button class="button" type="submit">Export countries</button></form>'));
  assert.ok(html.includes('<form method="post" action="/exports/catalogue-university"><button class="button" type="submit">Export universities</button></form>'));

  // Countries, from the page's HTML form: a page with the count and the download link.
  const countries = await activeEntries("country");
  const page = await call("staff", COUNTRY, { method: "POST", accept: "text/html" });
  assert.equal(page.status, 200);
  const ready = await page.text();
  const link = /<a class="button primary" href="(\/exports\/[0-9a-f-]{36})">Download CSV<\/a>/.exec(ready)?.[1];
  assert.ok(link, "the page links the download");
  assert.ok(ready.includes(`<p>${countries} countries exported.</p>`), "the page counts every active country");
  const file = await download(call, "staff", link);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(file.headers.get("content-disposition"), 'attachment; filename="countries.csv"');
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");
  assert.equal(file.headers.get("cache-control"), "no-store");
  assert.ok(file.text.startsWith(`﻿${HEADER}\r\n`) && file.text.endsWith("\r\n"), "a BOM, the header and CRLF lines");
  const lines = file.text.slice(1, -2).split("\r\n");
  assert.equal(lines.length, countries + 1, "one line per active country");
  const line = (id: string) => lines.filter(l => l.startsWith(`${id},`));
  assert.deepEqual(line(kuwait), [`${kuwait},Kuwait ${TAG},KW,3`]);
  assert.deepEqual(line(tricky), [`${tricky},"'=SUM(A1), ""quoted"" ${TAG}",,1`], "a formula is defused, and commas and quotes are escaped");
  assert.deepEqual(line(empty), [`${empty},Nobody ${TAG},NB,0`]);
  assert.deepEqual(line(gone), [], "a deleted country is left out");

  // Universities, as JSON.
  const unis = await activeEntries("university");
  const u = await requestExport(call, "staff", UNIVERSITY);
  assert.equal(u.rowCount, unis);
  const ufile = await download(call, "staff", u.downloadUrl);
  assert.equal(ufile.status, 200);
  assert.equal(ufile.headers.get("content-disposition"), 'attachment; filename="universities.csv"');
  const ulines = ufile.text.slice(1, -2).split("\r\n");
  assert.deepEqual(ulines.filter(l => l.startsWith(`${uni},`)), [`${uni},Kuwait University ${TAG},KU,4`]);
  assert.deepEqual(ulines.filter(l => l.startsWith(`${goneUni},`)), []);

  // The audit: one created row per export, no filters, the row count, the file, and an expiry 15 minutes on.
  assert.deepEqual(await audits(who.staff), [
    { kind: "catalogue-country", filters: {}, row_count: countries, outcome: "created", lifetime: FIFTEEN_MINUTES, has_bytes: true },
    { kind: "catalogue-university", filters: {}, row_count: unis, outcome: "created", lifetime: FIFTEEN_MINUTES, has_bytes: true },
  ]);

  // Only the requester downloads: another staff member, the root admin and everyone else get not found.
  for (const persona of ["other", "admin", "finance", "person", "company", "unknown"] as const) {
    assert.equal((await download(call, persona, link)).status, 404, `${persona} downloads the staff member's export`);
  }
  assert.equal((await download(call, null, link)).status, 404, "signed out downloads the staff member's export");
  // A browser following that link gets the shared not-found page, byte for byte the one an unknown address gets; a JSON
  // caller still gets the JSON error.
  const browserMiss = await call("other", link, { accept: "text/html" }), unknownPage = await call("other", "/no-such-page", { accept: "text/html" });
  assert.equal(browserMiss.status, 404);
  assert.match(browserMiss.headers.get("content-type") ?? "", /^text\/html/, "a browser gets a page");
  const missHtml = await browserMiss.text();
  assert.ok(missHtml.includes("We can’t find that page."), "the shared not-found page");
  assert.equal(missHtml, await unknownPage.text(), "the same page as an unknown address");
  assert.equal(await (await call("other", link)).text(), JSON.stringify({ error: "not_found" }), "JSON callers get the JSON error");

  // A grant taken away after the request stops the download: it is authorized again at download.
  const mine = await requestExport(call, "revoked", COUNTRY);
  assert.equal((await download(call, "revoked", mine.downloadUrl)).status, 200);
  await authz.revokeMany(who.revoked, [{ orgId: ROOT, role: "staff" }] as never);
  assert.equal((await download(call, "revoked", mine.downloadUrl)).status, 404, "a revoked staff member's own export");

  // Refused before the service: a query string, a foreign Origin, no Origin, the own Origin marked cross-site and a
  // body that is not a form. Each is the same not found and writes nothing.
  const before = await exportTotal();
  const refusals: [string, Parameters<Call>[2]][] = [
    [`${COUNTRY}?x=1`, { method: "POST" }],
    [COUNTRY, { method: "POST", origin: "https://elsewhere.test.invalid" }],
    [COUNTRY, { method: "POST", origin: null, site: "same-origin" }],
    [COUNTRY, { method: "POST", site: "cross-site" }],
    [COUNTRY, { method: "POST", contentType: "application/json" }],
  ];
  for (const [path, options] of refusals) {
    const res = await call("staff", path, options);
    assert.equal(res.status, 404, `${path} ${JSON.stringify(options)}`);
    assert.deepEqual(await res.json(), { error: "not_found" });
  }
  assert.equal(await exportTotal(), before, "the refused requests wrote nothing");

  // The link works up to the last moment and is gone at exactly 15 minutes.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const timed = await requestExport(call, "other", COUNTRY);
  t.mock.timers.tick(FIFTEEN_MINUTES - 1);
  assert.equal((await download(call, "other", timed.downloadUrl)).status, 200, "a moment before 15 minutes");
  t.mock.timers.tick(1);
  assert.equal((await download(call, "other", timed.downloadUrl)).status, 404, "at exactly 15 minutes");
});

test("LIST_ACCEPT_DENIED a person, a company admin, operator finance, an unknown session and signed out get the same not found; signed-in refusals are audited", async (t) => {
  const call = await gateway(t);
  const before = await exportTotal();
  const requests: [string, string][] = [["GET", "/workspace/lists"], ["POST", "/workspace/lists"], ["POST", COUNTRY], ["POST", UNIVERSITY], ["GET", `/exports/${randomUUID()}`]];
  for (const [method, path] of requests) for (const accept of ["text/html", "application/json"]) {
    // A signed-out reference for each path, method and representation.
    const nobody = await call(null, path, { method, accept });
    assert.equal(nobody.status, 404, `signed out ${method} ${path} ${accept}`);
    const expected = await nobody.text();
    for (const persona of ["unknown", "person", "company", "finance"] as const) {
      const res = await call(persona, path, { method, accept });
      assert.equal(res.status, 404, `${persona} ${method} ${path} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${method} ${path} ${accept}: same bytes as a signed-out ${method}`);
    }
  }
  // Each signed-in export request was refused at authorization and audited with no file: two kinds, two representations.
  const refused = (kind: string) => ({ kind, filters: {}, row_count: 0, outcome: "refused_authorization", lifetime: FIFTEEN_MINUTES, has_bytes: false });
  for (const persona of ["person", "company", "finance"] as const) {
    assert.deepEqual(await audits(who[persona]), [refused("catalogue-country"), refused("catalogue-country"), refused("catalogue-university"), refused("catalogue-university")], persona);
  }
  // Unknown and signed-out calls have no one to audit: the only rows written are the twelve above.
  assert.equal(await exportTotal(), before + 12);
});
