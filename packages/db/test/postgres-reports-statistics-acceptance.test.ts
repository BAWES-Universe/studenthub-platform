import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-25, staff statistics (/workspace/statistics) and its firing hit map
// (/workspace/statistics/firings, a company's detail, and the spike email switch). It is not release verification: the
// row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture with the clock pinned to one Kuwait day. The suite's own companies get placements that end
// in known months, with controls on the far side of every cutoff, so each cell, level, total and average of the
// fixture's rows is known. The map lists every company in the database, so only the fixture's rows are compared.
// Plan proposed to GPT Dot on #393 (7556810270).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `statacc-${randomUUID().slice(0, 8)}`;
const DAY = "1990-06-15";
const MONTHS = ["1990-06", "1990-05", "1990-04", "1990-03", "1990-02", "1990-01", "1989-12", "1989-11", "1989-10", "1989-09", "1989-08", "1989-07"];
const NAME = "Firing & Sons <Main>";
const FIRINGS = "/workspace/statistics/firings";
const MAP_KEYS = ["companies", "day", "months", "spikeEmail", "status"];

type Persona = "admin" | "staff" | "bystander" | "finance" | "company" | "person" | "unknown";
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
async function organization(name: string, parentOrgId?: string): Promise<{ id: string; shop: string }> {
  const id = `${TAG}-org-${randomUUID()}`, shop = randomUUID();
  await authz.upsertOrganization(createOrganization({ id, name, ...(parentOrgId ? { parentOrgId } : {}) }));
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [shop, id, "a".repeat(64)]);
  return { id, shop };
}
async function deleted(org: string): Promise<void> {
  await pool.query("INSERT INTO organization_deletions(org_id, receipt_ref) VALUES($1, $2)", [org, `${TAG}-receipt-${randomUUID()}`]);
}
/** One placement at `org`, started well before and ended on `end` (null: still running). */
async function placement(org: { id: string; shop: string }, end: string | null): Promise<void> {
  await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
    VALUES($1,$2,$3,$4,'{}','1988-01-01',$5,'staff',$6)`, [randomUUID(), await principal("placed"), org.id, org.shop, end, who.staff]);
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "bystander", "finance", "company", "person"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is (it must be at subtree); otherwise grant one and take it back after.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A-25 acceptance suite on a database whose root admin is at subtree or has none`);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  for (const key of ["staff", "bystander"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.finance, [{ orgId: ROOT, role: "finance", scope: "subtree" }]);
  // The company admin: an admin grant at a company of the suite's own (no parent, so root's children are unchanged).
  const company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Statistics company" }));
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  for (const key of ["staff", "bystander"] as const) if (who[key]) await authz.revokeMany(who[key], [{ orgId: ROOT, role: "staff" }] as never);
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
  // Midday in Kuwait on the suite's day for every read and write.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`${DAY}T09:00:00Z`) });
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return (persona: Persona | null, path: string, { method = "GET", accept = "application/json", body, origin = ORIGIN as string | null, site }: { method?: string; accept?: string; body?: string; origin?: string | null; site?: "same-origin" | "cross-site" } = {}) =>
    fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"), ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }) },
      ...(body === undefined ? {} : { body }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Row { orgId: string; name: string; cells: { month: string; total: number; level: string | null }[]; total: number; average: number }
interface HitMap { status: string; day: string; months: string[]; companies: Row[]; spikeEmail: boolean | null }

async function hitMap(call: Call, persona: Persona): Promise<HitMap> {
  const res = await call(persona, FIRINGS);
  assert.equal(res.status, 200, `${persona} reads the hit map`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as HitMap;
  assert.deepEqual(Object.keys(body).sort(), MAP_KEYS, `${persona}: the hit map's fields and no others`);
  return body;
}
const subscribed = async (principal: string) => (await pool.query("SELECT 1 FROM firing_spike_subscriptions WHERE principal_id = $1", [principal])).rowCount;
const subscriptions = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM firing_spike_subscriptions")).rows[0]!.n;

test("STAT_ACCEPT_NORMAL staff read statistics and the firing hit map with known cells, open a company's detail, and switch the spike email on and off", async (t) => {
  // The fixture: a top-level company with a live and a deleted sub-company, a deleted top-level company, and a second
  // live company with nothing ended. Twelve placements count (sum 12, average 1): June 5 (danger: 60 > 24), April 2
  // (warning: 24 > 12, not > 24), March 1 (unmarked: 12 is not > 12) and July 1989 4 (danger), the oldest month shown.
  const main = await organization(NAME), sub = await organization("Firing branch", main.id), gone = await organization("Closed branch", main.id);
  await deleted(gone.id);
  const dead = await organization("Deleted company"), quiet = await organization("Quiet company");
  await deleted(dead.id);
  for (const end of ["1990-06-01", "1990-06-15", "1990-06-10"]) await placement(main, end);      // today counts (its end date has come)
  await placement(sub, "1990-06-02");                                                             // a sub-company rolls up
  await placement(gone, "1990-06-03");                                                            // so does a deleted sub-company
  for (const end of ["1990-04-01", "1990-04-30"]) await placement(main, end);
  await placement(main, "1990-03-31");
  for (const end of ["1989-07-01", "1989-07-31", "1989-07-15", "1989-07-02"]) await placement(sub, end);
  // Not counted: an end date still to come this month, the month before the oldest shown, a running placement, and the
  // deleted top-level company's placement (it is left out altogether).
  await placement(main, "1990-06-16");
  await placement(main, "1989-06-30");
  await placement(main, null);
  await placement(dead, "1990-06-05");

  const call = await gateway(t);
  // The statistics page itself: the pinned day, and the links into the hit map and the staff report.
  const stats = await call("staff", "/workspace/statistics", { accept: "text/html" });
  assert.equal(stats.status, 200);
  assert.equal(stats.headers.get("cache-control"), "no-store");
  const statsHtml = await stats.text();
  assert.match(statsHtml, /<h1>Statistics<\/h1><p>Counted from the records as of 1990-06-15 \(Kuwait time\)\.<\/p>/);
  assert.match(statsHtml, /<a href="\/workspace\/statistics\/firings">Placements ended per company, last 12 months<\/a>/);
  const statsJson = await call("staff", "/workspace/statistics");
  assert.equal(statsJson.status, 200);
  assert.equal((await statsJson.json() as { day: string }).day, DAY);

  // The hit map: twelve months newest first, the fixture's companies with known cells, the deleted one left out.
  const map = await hitMap(call, "staff");
  assert.equal(map.day, DAY);
  assert.deepEqual(map.months, MONTHS);
  assert.equal(map.spikeEmail, false, "a new staff member does not get the spike email");
  // The company admin's own company is a top-level company too; the journey's companies are the "-org-" ones.
  const ours = map.companies.filter(r => r.orgId.startsWith(`${TAG}-org-`));
  assert.deepEqual(ours.map(r => r.orgId).sort(), [main.id, quiet.id].sort(), "only top-level live companies are rows");
  const expected = [5, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 4];
  const levels = ["danger", null, "warning", null, null, null, null, null, null, null, null, "danger"];
  assert.deepEqual(ours.find(r => r.orgId === main.id), { orgId: main.id, name: NAME, total: 12, average: 1,
    cells: MONTHS.map((month, i) => ({ month, total: expected[i], level: levels[i] })) });
  assert.deepEqual(ours.find(r => r.orgId === quiet.id), { orgId: quiet.id, name: "Quiet company", total: 0, average: 0,
    cells: MONTHS.map(month => ({ month, total: 0, level: null })) });
  // Most ended first: the fixture's busy company is listed before its quiet one.
  assert.ok(map.companies.findIndex(r => r.orgId === main.id) < map.companies.findIndex(r => r.orgId === quiet.id));

  const page = await call("staff", FIRINGS, { accept: "text/html" });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(!html.includes(NAME), "the company name is escaped");
  assert.match(html, /<th scope="row">Firing &amp; Sons &lt;Main&gt;<\/th><td class="danger"><strong>5<\/strong> <small>\(more than twice the average\)<\/small><\/td><td>0<\/td><td class="warning"><strong>2<\/strong> <small>\(more than the average\)<\/small><\/td><td>1<\/td>/);
  assert.ok(html.includes(`<a href="${FIRINGS}/${encodeURIComponent(main.id)}">View Firing &amp; Sons &lt;Main&gt; ended placements</a>`));
  assert.match(html, /<input type="hidden" name="email" value="on"><p>You do not get an email when a company's month is marked\.<\/p>/);

  // A company's detail: the same cells; a sub-company, a deleted company, an unknown id and a query string are not found.
  const detail = await call("staff", `${FIRINGS}/${encodeURIComponent(main.id)}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), { status: "ok", day: DAY, months: MONTHS, company: ours.find(r => r.orgId === main.id) });
  const detailHtml = await (await call("staff", `${FIRINGS}/${encodeURIComponent(main.id)}`, { accept: "text/html" })).text();
  assert.match(detailHtml, /<h1>Firing &amp; Sons &lt;Main&gt;<\/h1>/);
  assert.match(detailHtml, /<tr><th scope="row">1990-04<\/th><td>2 <small>\(more than the average\)<\/small><\/td><\/tr><tr><th scope="row">1990-03<\/th><td>1<\/td><\/tr>/);
  for (const path of [`${FIRINGS}/${encodeURIComponent(sub.id)}`, `${FIRINGS}/${encodeURIComponent(dead.id)}`, `${FIRINGS}/${TAG}-missing`, `${FIRINGS}/${encodeURIComponent(main.id)}?x=1`]) {
    const res = await call("staff", path);
    assert.equal(res.status, 404, path);
    await res.arrayBuffer();
  }

  // A second staff member is subscribed throughout, so turning one person's email off must leave theirs alone.
  const bystander = await call("bystander", FIRINGS, { method: "POST", body: "email=on" });
  assert.deepEqual([bystander.status, await bystander.json()], [200, { status: "ok", spikeEmail: true }]);
  assert.equal(await subscribed(who.bystander), 1);

  // The spike email: refused from anywhere but the site itself, and refused with anything but one email=on|off field.
  const count = await subscriptions();
  for (const [origin, site] of [["https://elsewhere.test.invalid", undefined], [null, "same-origin"], [ORIGIN, "cross-site"]] as const) {
    const res = await call("staff", FIRINGS, { method: "POST", origin, site, body: "email=on" });
    assert.equal(res.status, 403, `spike email from ${origin} (${site ?? "default"})`);
    await res.arrayBuffer();
  }
  for (const body of ["email=maybe", "email=on&email=on", "email=on&extra=1", ""]) {
    const res = await call("staff", FIRINGS, { method: "POST", body });
    assert.equal(res.status, 400, `spike email body ${JSON.stringify(body)}`);
    assert.deepEqual(await res.json(), { status: "invalid", field: "email" });
  }
  assert.equal(await subscriptions(), count, "a refused switch writes nothing");
  assert.equal(await subscribed(who.staff), 0);

  const on = await call("staff", FIRINGS, { method: "POST", accept: "text/html", body: "email=on" });
  assert.equal(on.status, 303);
  assert.equal(on.headers.get("location"), FIRINGS);
  assert.equal(await subscribed(who.staff), 1);
  assert.equal((await hitMap(call, "staff")).spikeEmail, true);
  assert.match(await (await call("staff", FIRINGS, { accept: "text/html" })).text(), /<input type="hidden" name="email" value="off"><p>You get an email when a company's month is marked/);
  // Switching on again keeps the one row.
  const again = await call("staff", FIRINGS, { method: "POST", body: "email=on" });
  assert.deepEqual([again.status, await again.json()], [200, { status: "ok", spikeEmail: true }]);
  assert.equal(await subscriptions(), count + 1, "exactly one subscription row, the staff member's");
  const off = await call("staff", FIRINGS, { method: "POST", body: "email=off" });
  assert.deepEqual([off.status, await off.json()], [200, { status: "ok", spikeEmail: false }]);
  assert.equal(await subscribed(who.staff), 0);
  assert.equal(await subscribed(who.bystander), 1, "turning one person's email off leaves everyone else's on");
  assert.equal(await subscriptions(), count);
  assert.equal((await hitMap(call, "staff")).spikeEmail, false);
  assert.equal((await hitMap(call, "bystander")).spikeEmail, true);
  const done = await call("bystander", FIRINGS, { method: "POST", body: "email=off" });
  assert.deepEqual([done.status, await done.json()], [200, { status: "ok", spikeEmail: false }]);
  assert.equal(await subscribed(who.bystander), 0);

  // Other methods are not allowed.
  const put = await call("staff", FIRINGS, { method: "PUT" });
  assert.deepEqual([put.status, put.headers.get("allow")], [405, "GET, POST"]);
  await put.arrayBuffer();
});

test("STAT_ACCEPT_DENIED signed out, an unknown session, a person, a company admin and operator finance get the same not found as signed out; nothing is written", async (t) => {
  const main = await organization("Denied company");
  await placement(main, "1990-06-01");
  const call = await gateway(t);
  const count = await subscriptions();
  const paths = ["/workspace/statistics", FIRINGS, `${FIRINGS}/${encodeURIComponent(main.id)}`, "/workspace/statistics/recruiters"];
  for (const path of paths) for (const accept of ["text/html", "application/json"]) {
    for (const method of ["GET", "POST"]) {
      const body = method === "POST" ? "email=on" : undefined;
      // A signed-out reference for each path, representation and method.
      const nobody = await call(null, path, { accept, method, body });
      assert.equal(nobody.status, 404, `signed out ${method} ${path} ${accept}`);
      const expected = await nobody.text();
      for (const persona of ["unknown", "person", "company", "finance"] as const) {
        const res = await call(persona, path, { accept, method, body });
        assert.equal(res.status, 404, `${persona} ${method} ${path} ${accept}`);
        assert.equal(await res.text(), expected, `${persona} ${method} ${path} ${accept}: same bytes as a signed-out ${method}`);
      }
    }
  }
  // Cross-site posts from people who may not read the page are not found too, before the origin is looked at.
  const cross = await call("finance", FIRINGS, { method: "POST", origin: "https://elsewhere.test.invalid", body: "email=on" });
  assert.equal(cross.status, 404);
  await cross.arrayBuffer();
  for (const persona of ["person", "company", "finance"] as const) assert.equal(await subscribed(who[persona]), 0, `${persona} has no subscription`);
  assert.equal(await subscriptions(), count, "the denied calls wrote nothing");
  // The root admin is staff and reads the map; the fixture's company is there.
  assert.ok((await hitMap(call, "admin")).companies.some(r => r.orgId === main.id));
});
