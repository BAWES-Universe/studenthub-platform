import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresFinanceReferenceResolver, PostgresLoginStore, PostgresPayContractStore } from "@studenthub/db";
import { PayContracts } from "@studenthub/pay-contracts";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-17, Finance contracts (/finance/contracts and one contract). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. So every contract in it is this suite's and every figure is asserted exactly. Contracts are created and deleted through the pay lane's own service (PayContracts over its PostgreSQL store
// and currency resolver), never written in their final state. Who may read the pages is decided only by the real
// wiring (the central finance gate and per-company settle rule). The pages show the company's side of a contract only:
// nothing the person is paid, and no transfer cost, ever leaves. The pages read and never write: every table they read
// is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/contracts";
/** Older hourly contracts of one person at Avenues, one a month back from August 2026, so the list runs to a second page. */
const EXTRA = 98;
// The tables the contract pages read: contracts, people and their profiles, companies, their names and shops, the
// currency catalogue, grants (the finance gate) and sessions.
const READ_TABLES = ["pay_contracts", "principals", "person_profiles", "organizations", "organization_profiles", "organization_stores",
  "catalogue_items", "grants", "login_sessions"] as const;
/** Every key the company projection may carry. Anything else (the person's rate or total, transfer cost, timestamps) must never leave. */
const COMPANY_KEYS = ["autoGenerate", "candidateId", "companyId", "currencyId", "endDate", "id", "startDate", "status", "storeId", "terms"];
/** Values only the person's side or another company holds: none may appear in any answer. */
const NEVER = ["candidateHourlyRate", "candidateTotal", "transferCost", "createdAt", "updatedAt", "1.250", "300.000", "90.000", "0.100", "0.777", "Elsewhere"];

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let currency = "";
/** Every contract the list shows, latest start first. */
const shown: string[] = [];
const ids = {} as Record<"hourly" | "monthly" | "fixed" | "deleted" | "outside", string>;

/** Row count and an order-independent hash of every table the pages read. */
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
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a17", (drop) => { dropDb = drop; }, "finance_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM pay_contracts) AS c")).rows, [{ g: 0, c: 0 }],
    "the suite's own database starts with no grant and no contract");
  // root is StudentHub. Sultan Co (P) and its sub-company Sultan Kids (C) sit under it. Outside Co (X) is outside StudentHub.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal',NULL)");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["souq", "P", "Souq"], ["elsewhere", "X", "Elsewhere"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  currency = randomUUID();
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'currency','Kuwaiti dinar','kuwaiti dinar','KWD','active',$2,$2,now(),now())`, [currency, "a".repeat(64)]);
  const people = { finance: "fin", admin: "adm", staff: "stf", financeSelf: "fself", financeCompany: "fco", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"], ["chadi", "Chadi Synthetic"], ["dana", "Dana Synthetic"]] as const)
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('adm','root','admin','subtree'),
    ('stf','root','staff','subtree'),('fself','root','finance','self'),('fco','P','finance','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins!.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await contracts();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Through the pay lane's own service: Amal hourly at Avenues from September; Badr's October monthly salary at Sultan
 * Kids under an imported store key, inactive; Chadi's November fixed price at Sultan Co naming Outside Co's shop (the
 * page must show the stored key, never that shop's name); a December contract at Souq, then deleted; Amal at Outside
 * Co; and EXTRA older monthly hourly contracts of Dana at Avenues.
 */
async function contracts(): Promise<void> {
  const service = new PayContracts(new PostgresPayContractStore(pool), new PostgresFinanceReferenceResolver(pool), () => new Date("2026-11-22T10:00:00Z"));
  const create = async (body: Record<string, unknown>) => (await service.create("adm", { currencyId: currency, transferCost: "0.777", ...body })).id;
  const older: string[] = [];
  for (let i = 0; i < EXTRA; i++) {
    const start = new Date(Date.UTC(2026, 7 - i, 1)), end = new Date(Date.UTC(2026, 8 - i, 0));
    older.push(await create({ candidateId: "dana", companyId: "P", storeId: shop.avenues, startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10),
      terms: { payModel: "hourly", candidateHourlyRate: "0.100", companyHourlyRate: "0.500" } }));
  }
  ids.hourly = await create({ candidateId: "amal", companyId: "P", storeId: shop.avenues, startDate: "2026-09-01", terms: { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" } });
  ids.monthly = await create({ candidateId: "badr", companyId: "C", storeId: "legacy-store-7", startDate: "2026-10-01", endDate: "2026-10-31", status: "inactive", autoGenerate: true,
    terms: { payModel: "monthly_salary", candidateTotal: "300.000", companyTotal: "350.000", salaryDay: 25 } });
  ids.fixed = await create({ candidateId: "chadi", companyId: "P", storeId: shop.elsewhere, startDate: "2026-11-01",
    terms: { payModel: "fixed_price", candidateTotal: "90.000", companyTotal: "120.000", completionPercentage: 40 } });
  ids.deleted = await create({ candidateId: "amal", companyId: "P", storeId: shop.souq, startDate: "2026-12-01", terms: { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" } });
  assert.equal((await service.remove("adm", ids.deleted)).status, "deleted");
  ids.outside = await create({ candidateId: "amal", companyId: "X", storeId: shop.elsewhere, startDate: "2026-12-15", terms: { payModel: "hourly", candidateHourlyRate: "1.250", companyHourlyRate: "2.000" } });
  shown.push(ids.fixed, ids.monthly, ids.hourly, ...older);
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (persona: Persona | null, accept = "text/html", method = "GET", path = PATH, origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Entry { personName: string; companyName: string; storeName: string; currencyCode: string; contract: Record<string, unknown> & { id: string } }
interface ListJson { contracts: Entry[]; page: number; more: boolean }
async function read(call: Call, path: string): Promise<{ body: unknown; raw: string }> {
  const res = await call("finance", "application/json", "GET", path);
  assert.equal(res.status, 200, `finance reads ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const raw = await res.text();
  for (const word of NEVER) assert.equal(raw.includes(word), false, `${path}: ${word} never leaves`);
  return { body: JSON.parse(raw), raw };
}
async function list(call: Call, query = ""): Promise<ListJson> {
  const body = (await read(call, PATH + query)).body as ListJson;
  assert.deepEqual(Object.keys(body).sort(), ["contracts", "more", "page"], `${query || "the list"}: its fields and no others`);
  for (const entry of body.contracts) {
    assert.deepEqual(Object.keys(entry).sort(), ["companyName", "contract", "currencyCode", "personName", "storeName"]);
    assert.ok(Object.keys(entry.contract).every((k) => COMPANY_KEYS.includes(k)), `${entry.contract.id}: company fields only`);
  }
  return body;
}

test("CONTRACTS_ACCEPT_NORMAL central Finance reads every StudentHub contract, company side only, exactly, by status and page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The list: 101 contracts, latest start first, 100 then 1; the deleted one and Outside Co's appear nowhere.
  const first = await list(call), second = await list(call, "?page=2");
  assert.deepEqual([first.page, first.more, first.contracts.length, second.page, second.more, second.contracts.length], [1, true, 100, 2, false, 1]);
  const all = [...first.contracts, ...second.contracts];
  assert.deepEqual(all.map((e) => e.contract.id), shown, "every contract once, latest start first, across both pages");
  const fixed = { personName: "Chadi Synthetic", companyName: "Sultan Co", storeName: shop.elsewhere, currencyCode: "KWD", contract: { id: ids.fixed, candidateId: "chadi", companyId: "P",
    storeId: shop.elsewhere, startDate: "2026-11-01", currencyId: currency, autoGenerate: false, status: "active", terms: { payModel: "fixed_price", companyTotal: "120.000", completionPercentage: 40 } } };
  const monthly = { personName: "Badr Synthetic", companyName: "Sultan Kids", storeName: "legacy-store-7", currencyCode: "KWD", contract: { id: ids.monthly, candidateId: "badr", companyId: "C",
    storeId: "legacy-store-7", startDate: "2026-10-01", endDate: "2026-10-31", currencyId: currency, autoGenerate: true, status: "inactive", terms: { payModel: "monthly_salary", companyTotal: "350.000", salaryDay: 25 } } };
  const hourly = { personName: "Amal Synthetic", companyName: "Sultan Co", storeName: "Avenues", currencyCode: "KWD", contract: { id: ids.hourly, candidateId: "amal", companyId: "P",
    storeId: shop.avenues, startDate: "2026-09-01", currencyId: currency, autoGenerate: false, status: "active", terms: { payModel: "hourly", companyHourlyRate: "2.000" } } };
  assert.deepEqual(all.slice(0, 3), [fixed, monthly, hourly], "the company side of each contract, a store of another company named only by its key");
  assert.deepEqual(all.slice(3).map((e) => [e.personName, e.storeName, e.contract.terms]), Array.from({ length: EXTRA }, () => ["Dana Synthetic", "Avenues", { payModel: "hourly", companyHourlyRate: "0.500" }]));

  // Filters: one status each; anything else is not a page.
  const of = async (status: string) => (await list(call, `?status=${status}`));
  assert.deepEqual((await of("inactive")).contracts.map((e) => e.contract.id), [ids.monthly]);
  const active = await of("active");
  assert.deepEqual([active.more, active.contracts.map((e) => e.contract.id)], [false, shown.filter((id) => id !== ids.monthly)], "exactly 100 active: one full page, no older one");
  for (const query of ["?status=deleted", "?page=0", "?page=1&page=2", "?x=1", "?status=active&status=inactive"])
    assert.equal((await call("finance", "application/json", "GET", PATH + query)).status, 404, `${query}: not a page`);

  // One contract on its own page, the same entry; the deleted one, Outside Co's, an unknown or upper-case id and a query string are not found.
  for (const entry of [fixed, monthly, hourly]) assert.deepEqual((await read(call, `${PATH}/${entry.contract.id}`)).body, entry);
  for (const path of [`${PATH}/${ids.deleted}`, `${PATH}/${ids.outside}`, `${PATH}/${randomUUID()}`, `${PATH}/${ids.hourly.toUpperCase()}`, `${PATH}/${ids.hourly}?x=1`, `${PATH}/not-a-contract`])
    assert.equal((await call("finance", "application/json", "GET", path)).status, 404, `${path}: not found`);

  // The HTML, matched on whole cells, with nothing of the person's side.
  const html = await (await call("finance")).text();
  for (const word of NEVER) assert.equal(html.includes(word), false, `the list page: ${word} never shows`);
  assert.ok(html.includes(`<tr><td><a href="${PATH}/${ids.hourly}">Amal Synthetic</a></td><td>Sultan Co</td><td>Avenues</td><td>Hourly</td><td>KWD 2.000 an hour</td><td>From ${longDate("2026-09-01")}</td><td>Active</td></tr>`), "the hourly row");
  assert.ok(html.includes(`<tr><td><a href="${PATH}/${ids.monthly}">Badr Synthetic</a></td><td>Sultan Kids</td><td>legacy-store-7</td><td>Monthly salary</td><td>KWD 350.000 a month, on day 25</td><td>${longDate("2026-10-01")} to ${longDate("2026-10-31")}</td><td>Inactive</td></tr>`), "the monthly row");
  assert.ok(html.includes(`<tr><td><a href="${PATH}/${ids.fixed}">Chadi Synthetic</a></td><td>Sultan Co</td><td>${shop.elsewhere}</td><td>Fixed price</td><td>KWD 120.000 in total, 40% complete</td><td>From ${longDate("2026-11-01")}</td><td>Active</td></tr>`), "the fixed-price row");
  assert.ok(html.includes(`<a href="${PATH}?page=2">Older</a>`), "the next page");
  const page = await (await call("finance", "text/html", "GET", `${PATH}/${ids.monthly}`)).text();
  for (const word of NEVER) assert.equal(page.includes(word), false, `the contract page: ${word} never shows`);
  assert.ok(page.includes(`<tr><th scope="row">Billed to the company</th><td>KWD 350.000 a month, on day 25</td></tr>`), "billed");
  assert.ok(page.includes(`<tr><th scope="row">Monthly payout generated automatically</th><td>Yes</td></tr>`), "the monthly payout");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the nine tables they read");
});

test("CONTRACTS_ACCEPT_DENIED an operator admin or staff without finance, finance on itself only, a company's finance, a person get the same not found; signed out and unknown sessions sign in; Finance may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const path of [PATH, `${PATH}?status=active`, `${PATH}/${ids.hourly}`]) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("finance", accept, "GET", `${PATH}/${randomUUID()}`);
    assert.equal(missing.status, 404);
    const expected = await missing.text();
    for (const persona of ["admin", "staff", "financeSelf", "financeCompany", "person"] as const) {
      const res = await call(persona, accept, "GET", path);
      assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${path} ${accept}: the same bytes as a contract that does not exist`);
    }
    const signedOut = await call(null, accept, "GET", path);
    assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["finance", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [PATH, `${PATH}/${ids.hourly}`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the nine tables the pages read");
});
