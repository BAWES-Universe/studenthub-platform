import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresFinanceReferenceResolver, PostgresLoginStore, PostgresPayContractStore } from "@studenthub/db";
import { PayContracts } from "@studenthub/pay-contracts";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-12, a company's contracts (/organization/:orgId/contracts and one
// contract). It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Contracts are created and deleted through the pay lane's own service (PayContracts over
// its PostgreSQL store and currency resolver), never written in their final state. Who may read the pages is decided
// only by the real wiring (payContractReadAccess with the default operator organizations). What is asserted as the
// journey is the company view: the company's readers get the company side only, in HTML and JSON, and every reader's
// HTML and contract page shows the company side only. StudentHub staff and admin get the full view in the list JSON;
// that is recorded as observed and unresolved, not approved. The nine watched tables are hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const page = (org: string, id?: string) => `/organization/${org}/contracts${id === undefined ? "" : `/${id}`}`;
// The tables the pages read (contracts, organizations and their ancestors, grants, sessions), plus those the fixture
// fills that a read must not touch (names, stores, the currency catalogue, the write audit).
const READ_TABLES = ["pay_contracts", "principals", "organizations", "organization_profiles", "organization_stores", "catalogue_items",
  "grants", "login_sessions", "authorization_mutation_audit"] as const;
/** What only the person's side, the transfer cost or another company holds: none may appear on a company-side answer. */
const NEVER = ["candidateHourlyRate", "candidateTotal", "transferCost", "createdAt", "updatedAt", "1.250", "300.000", "90.000", "0.777",
  "1.100", "1.900", "1.300", "2.300"];

type Persona = "owner" | "finance" | "ownerSelf" | "staff" | "admin" | "recruiter" | "ownerX" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let currency = "";
const ids = {} as Record<"hourly" | "monthly" | "fixed" | "deleted" | "kids" | "outside", string>;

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
  db = await isolatedImportDatabase(BASE_URL, "o12", (drop) => { dropDb = drop; }, "org_contracts_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM pay_contracts) AS c")).rows, [{ g: 0, c: 0 }],
    "the suite's own database starts with no grant and no contract");
  // root is StudentHub (the operator). Sultan Co (P) sits under it, with its sub-companies Sultan Kids (C) and Sultan
  // Empty (E, no contracts). Outside Co (X) is another company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('E','E legal','P'),('X','X legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('E','Sultan Empty'),('X','Outside Co')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["souq", "P", "Souq"], ["corner", "C", "Kids Corner"], ["elsewhere", "X", "Elsewhere"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  currency = randomUUID();
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'currency','Kuwaiti dinar','kuwaiti dinar','KWD','active',$2,$2,now(),now())`, [currency, "a".repeat(64)]);
  const people = { owner: "own", finance: "fin", ownerSelf: "oself", staff: "stf", admin: "adm", recruiter: "rec", ownerX: "ownx", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"], ["chadi", "Chadi Synthetic"], ["kira", "Kira Synthetic"], ["qasim", "Qasim Synthetic"]] as const)
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('fin','P','finance','self'),
    ('oself','P','org-owner','self'),('stf','root','staff','subtree'),('adm','root','admin','subtree'),('rec','P','recruiter','subtree'),
    ('ownx','X','org-owner','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins!.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await contracts();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Through the pay lane's own service, each with a transfer cost of 0.777: at Sultan Co, Amal hourly at Avenues from
 * September, Badr's October monthly salary at Avenues (inactive), Chadi's November fixed price at Souq, and a December
 * contract at Souq, then deleted; Kira hourly at Sultan Kids; Qasim hourly at Outside Co.
 */
async function contracts(): Promise<void> {
  const service = new PayContracts(new PostgresPayContractStore(pool), new PostgresFinanceReferenceResolver(pool), () => new Date("2026-11-22T10:00:00Z"));
  const create = async (body: Record<string, unknown>) => (await service.create("adm", { currencyId: currency, transferCost: "0.777", ...body })).id;
  ids.hourly = await create({ candidateId: "amal", companyId: "P", storeId: shop.avenues, startDate: "2026-09-01", terms: { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" } });
  ids.monthly = await create({ candidateId: "badr", companyId: "P", storeId: shop.avenues, startDate: "2026-10-01", endDate: "2026-10-31", status: "inactive", autoGenerate: true,
    terms: { payModel: "monthly_salary", candidateTotal: "300.000", companyTotal: "350.000", salaryDay: 25 } });
  ids.fixed = await create({ candidateId: "chadi", companyId: "P", storeId: shop.souq, startDate: "2026-11-01",
    terms: { payModel: "fixed_price", candidateTotal: "90.000", companyTotal: "120.000", completionPercentage: 40 } });
  ids.deleted = await create({ candidateId: "amal", companyId: "P", storeId: shop.souq, startDate: "2026-12-01", terms: { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" } });
  assert.equal((await service.remove("adm", ids.deleted)).status, "deleted");
  ids.kids = await create({ candidateId: "kira", companyId: "C", storeId: shop.corner, startDate: "2026-12-01", terms: { payModel: "hourly", candidateHourlyRate: "1.100", companyHourlyRate: "1.900" } });
  ids.outside = await create({ candidateId: "qasim", companyId: "X", storeId: shop.elsewhere, startDate: "2026-12-15", terms: { payModel: "hourly", candidateHourlyRate: "1.300", companyHourlyRate: "2.300" } });
}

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
  return (persona: Persona | null, path: string, accept = "text/html", method = "GET", origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      ...(method === "GET" || method === "HEAD" ? {} : { "content-type": "application/x-www-form-urlencoded" }) }, ...(method === "GET" || method === "HEAD" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** A 200 answer, never cached, with nothing of the person's side. */
async function shown(call: Call, persona: Persona, path: string, accept = "text/html", never = NEVER): Promise<string> {
  const res = await call(persona, path, accept);
  assert.equal(res.status, 200, `${persona} ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${persona} ${path}: never cached`);
  const raw = await res.text();
  for (const word of never) assert.equal(raw.includes(word), false, `${persona} ${path} ${accept}: ${word} never leaves`);
  return raw;
}
/** The company projection the list and the contract pages may carry, and nothing more. */
const company = (id: string, candidateId: string, org: string, storeId: string, startDate: string, terms: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id, candidateId, companyId: org, storeId, startDate, ...("endDate" in extra ? { endDate: extra.endDate } : {}), currencyId: currency,
    autoGenerate: extra.autoGenerate ?? false, status: extra.status ?? "active", terms });
const row = (start: string, end: string, status: string, model: string, pays: string) => `<tr><td>${start}</td><td>${end}</td><td>${status}</td><td>${model}</td><td>${pays}</td></tr>`;
const ROWS = row("2026-11-01", "Open-ended", "Active", "Fixed price", "120.000 (40% complete)") + row("2026-10-01", "2026-10-31", "Inactive", "Monthly salary", "350.000 (salary day 25)")
  + row("2026-09-01", "Open-ended", "Active", "Hourly", "2.000 per hour");

test("ORG_CONTRACTS_ACCEPT_NORMAL the company view: a company's owner and finance read its contracts, company side only and latest first, and every reader's HTML shows the company side only; staff and admin list JSON is recorded as observed; the nine watched tables are unchanged", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const fixed = company(ids.fixed, "chadi", "P", shop.souq!, "2026-11-01", { payModel: "fixed_price", companyTotal: "120.000", completionPercentage: 40 });
  const monthly = company(ids.monthly, "badr", "P", shop.avenues!, "2026-10-01", { payModel: "monthly_salary", companyTotal: "350.000", salaryDay: 25 }, { endDate: "2026-10-31", autoGenerate: true, status: "inactive" });
  const hourly = company(ids.hourly, "amal", "P", shop.avenues!, "2026-09-01", { payModel: "hourly", companyHourlyRate: "2.000" });

  // JSON: the company's readers get the company view of Sultan Co's three live contracts, latest start first. The
  // deleted one, Sultan Kids' and Outside Co's appear nowhere. The page answers exactly as the company API does.
  for (const persona of ["owner", "finance", "ownerSelf"] as const)
    assert.deepEqual(JSON.parse(await shown(call, persona, page("P"), "application/json")), { view: "company", contracts: [fixed, monthly, hourly] }, `${persona}: the company view`);
  assert.equal(await shown(call, "owner", page("P"), "application/json"), await shown(call, "owner", "/pay-contracts/company/P", "application/json"), "the page's JSON is the company API's");
  // Observed, not approved: StudentHub's staff and admin get the full view in the list JSON, the person's side included.
  // This pins today's behaviour so a change is noticed; whether staff should see it here is an open product question.
  for (const persona of ["staff", "admin"] as const) {
    const body = JSON.parse(await shown(call, persona, page("P"), "application/json", [])) as { view: string; contracts: Array<Record<string, unknown>> };
    assert.equal(body.view, "full", `${persona}: the full view`);
    assert.deepEqual(body.contracts.map((c) => [c.id, c.transferCost, c.terms]), [
      [ids.fixed, "0.777", { payModel: "fixed_price", candidateTotal: "90.000", companyTotal: "120.000", completionPercentage: 40 }],
      [ids.monthly, "0.777", { payModel: "monthly_salary", candidateTotal: "300.000", companyTotal: "350.000", salaryDay: 25 }],
      [ids.hourly, "0.777", { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" }]], `${persona}: observed full view, both sides`);
  }

  // HTML: every reader, staff included, sees only what the company pays, in the same three rows.
  for (const persona of ["owner", "finance", "ownerSelf", "staff", "admin"] as const) {
    const html = await shown(call, persona, page("P"));
    assert.ok(html.includes(`<tbody>${ROWS}</tbody>`), `${persona}: the three rows, latest start first, whole`);
    assert.ok(html.includes(`<nav aria-label="Breadcrumb"><a href="/organization/P">Organization</a></nav><h1>Contracts</h1>`), `${persona}: the breadcrumb`);
  }
  // A sub-company: the parent's owner (subtree) sees Sultan Kids' own contract; an empty sub-company has none.
  const kidsNever = NEVER.filter((w) => w !== "1.900");
  assert.deepEqual(JSON.parse(await shown(call, "owner", page("C"), "application/json", kidsNever)),
    { view: "company", contracts: [company(ids.kids, "kira", "C", shop.corner!, "2026-12-01", { payModel: "hourly", companyHourlyRate: "1.900" })] }, "Sultan Kids' contract only");
  assert.ok((await shown(call, "owner", page("C"), "text/html", kidsNever)).includes(`<tbody>${row("2026-12-01", "Open-ended", "Active", "Hourly", "1.900 per hour")}</tbody>`), "Sultan Kids' row");
  assert.ok((await shown(call, "owner", page("E"))).includes("<p>No contracts yet.</p>"), "an empty company says so");

  // One contract on its own page: the company side only, for staff too.
  for (const entry of [fixed, monthly, hourly]) {
    const { candidateId: _c, companyId: _o, storeId: _s, currencyId: _u, autoGenerate: _a, ...detail } = entry;
    for (const persona of ["owner", "finance", "staff"] as const)
      assert.deepEqual(JSON.parse(await shown(call, persona, page("P", entry.id), "application/json")), { contract: detail }, `${persona}: ${entry.id} on its own page`);
  }
  const detail = await shown(call, "owner", page("P", ids.monthly));
  assert.ok(detail.includes(`<a href="/organization/P">Organization</a> / <a href="/organization/P/contracts">Contracts</a></nav><h1>Contract</h1><dl><dt>Start date</dt><dd>2026-10-01</dd><dt>End date</dt><dd>2026-10-31</dd><dt>Status</dt><dd>Inactive</dd><dt>Pay model</dt><dd>Monthly salary</dd><dt>Company pays</dt><dd>350.000 (salary day 25)</dd></dl>`), "the monthly contract's page, whole");
  // Not on Sultan Co's pages: the deleted contract, Sultan Kids' and Outside Co's, an unknown or upper-case id.
  for (const id of [ids.deleted, ids.kids, ids.outside, randomUUID(), ids.hourly.toUpperCase(), "not-a-contract"])
    assert.equal((await call("owner", page("P", id), "application/json")).status, 404, `${id}: not on Sultan Co's pages`);
  const head = await call("owner", page("P"), "text/html", "HEAD");
  assert.deepEqual([head.status, head.headers.get("cache-control"), await head.text()], [200, "no-store", ""], "HEAD answers without a body");
  assert.deepEqual(await snapshot(), stored, "reading the pages left the nine watched tables unchanged");
});

test("ORG_CONTRACTS_ACCEPT_DENIED another company's owner, a recruiter, a person, a self-scoped owner on a sub-company, the operator's own page and an unknown company get the same not found (an HTML page or JSON not_found); signed out and unknown sessions get 401; a query string gets 400; other methods answer as an unknown route; the nine watched tables are unchanged", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const accept of ["text/html", "application/json"]) {
    const html = accept === "text/html";
    // Each refusal's format is asserted: an HTML page saying why, or a JSON error object, never cached.
    const format = (res: Response, body: string, message: string, error: string, label: string) => {
      assert.equal(res.headers.get("cache-control"), "no-store", `${label}: never cached`);
      if (html) {
        assert.match(res.headers.get("content-type") ?? "", /^text\/html/, `${label}: an HTML page`);
        assert.ok(body.includes(`<main><h1>Contracts</h1><p>${message}</p></main>`), `${label}: the HTML page says "${message}"`);
      } else {
        assert.equal(res.headers.get("content-type"), "application/json", `${label}: JSON`);
        assert.equal(body, JSON.stringify({ error }), `${label}: the JSON error ${error}`);
      }
    };
    const missing = await call("staff", page("nope"), accept);
    assert.equal(missing.status, 404, `an unknown company ${accept}`);
    const expected = await missing.text();
    format(missing, expected, "The page could not be found.", "not_found", `an unknown company ${accept}`);
    const refusals: Array<[Persona, string]> = [["ownerX", page("P")], ["ownerX", page("P", ids.hourly)], ["recruiter", page("P")], ["recruiter", page("P", ids.hourly)],
      ["person", page("P")], ["person", page("P", ids.hourly)], ["ownerSelf", page("C")], ["ownerSelf", page("C", ids.kids)], ["finance", page("C")],
      ["owner", page("X")], ["staff", page("root")], ["admin", page("root")], ["staff", page("nope", ids.hourly)],
      ["staff", "/organization/%E0%A4%A/contracts"], ["staff", "/organization/a%20b/contracts"]];
    for (const [persona, path] of refusals) {
      const res = await call(persona, path, accept);
      assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(await res.text(), expected, `${persona} ${path} ${accept}: the same bytes as a company that does not exist`);
    }
    for (const path of [page("P"), page("P", ids.hourly)]) {
      const signedOut = await call(null, path, accept);
      assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
      const signIn = await signedOut.text();
      format(signedOut, signIn, "Sign in to see contracts.", "unauthorized", `signed out ${path} ${accept}`);
      const unknown = await call("unknown", path, accept);
      assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
      const query = await call("owner", `${path}?x=1`, accept);
      assert.equal(query.status, 400, `a query string on ${path} ${accept}`);
      format(query, await query.text(), "The request is not valid.", "invalid_request", `a query string on ${path} ${accept}`);
    }
  }
  // The pages only read: other methods are not theirs and fall through to the gateway's own answer for an unknown route.
  for (const method of ["POST", "PUT", "DELETE"]) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) for (const path of [page("P"), page("P", ids.hourly)]) {
    const res = await call("owner", path, "application/json", method, origin), other = await call("owner", "/not-a-route", "application/json", method, origin);
    assert.ok(res.status >= 400, `${method} ${path} from ${origin} is refused`);
    assert.deepEqual([res.status, await res.text()], [other.status, await other.text()], `${method} ${path} from ${origin}: the same answer as an unknown route`);
  }
  assert.deepEqual(await snapshot(), stored, "no denied call changed the nine watched tables");
});
