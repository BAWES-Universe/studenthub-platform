import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore, runMigrations } from "@studenthub/db";
import { PostgresTransferInvoiceEffects, PostgresTransferInvoiceVoids, listTransferInvoices } from "@studenthub/db/billing";
import { transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-20, Finance settled (/finance/settled). It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over
// a freshly migrated PostgreSQL schema of its own, so every company, invoice and grant in it is this suite's and every
// figure is asserted exactly. Invoices are issued, paid and credited by the pay lane's own lifecycle and credit-note
// store, never written in their final state. Who may read the page is decided only by the real wiring (the central
// finance gate and per-company settle rule); the suite never stubs it. The page reads and never writes: every table
// it reads is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/settled";
const SCHEMA = `settled_acceptance_${randomUUID().replaceAll("-", "")}`;
/** Extra unpaid invoices of Sultan Co, so the invoice list runs to a second page (100 a page). */
const EXTRA = 96;
// The tables the settled page reads: invoices, credit notes, transfers and lines, companies and their names and
// deletions, grants (the finance gate), principals and sessions.
const READ_TABLES = ["transfer_invoice", "transfer_invoice_credit", "pay_transfers", "pay_transfer_lines", "organizations", "organization_profiles",
  "organization_deletions", "grants", "principals", "login_sessions"] as const;
const PAGE_KEYS = ["balances", "deletedOrgIds", "invoices", "more", "page"];
const ENTRY_KEYS = ["companyName", "creditNumber", "creditedOn", "currencyCode", "invoiceDate", "invoiceNumber", "lineCount", "orgId", "paidOn", "status", "total", "transferId"];

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let admin: pg.Pool, pool: pg.Pool, logins: PostgresLoginStore, url: string;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let credited = "";
/** Every invoice the page shows, in the order it was issued (one transfer's invoices together, by number). */
const issued: string[] = [];

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the page is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
async function transfer(company: string, month: string, lines: readonly [org: string, total: string][], ...actions: TransferAction[]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [org, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,'worker',$3,'KWD','0.001',$4,'synthetic','{}')`, [randomUUID(), id, shop[org], total]);
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
  for (const action of actions) assert.equal((await lifecycle.transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
  if (company !== "X" && !actions.includes("admin_unlock"))
    issued.push(...(await listTransferInvoices(pool, id)).filter((i) => !i.deleted).map((i) => i.invoiceNumber).sort());
  return id;
}

/** Row count and an order-independent hash of every table the page reads. */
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
  admin = new pg.Pool({ connectionString: BASE_URL });
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const scoped = new globalThis.URL(BASE_URL);
  scoped.searchParams.set("options", `-c search_path=${SCHEMA}`);
  url = scoped.toString();
  pool = new pg.Pool({ connectionString: url });
  await runMigrations(pool);
  logins = new PostgresLoginStore({ connectionString: url });
  // root is StudentHub. Sultan Co (P) and its sub-company Sultan Kids (C) sit under it, and so does Gone Co (D), deleted
  // once invoiced. Outside Co (X) is a company outside StudentHub.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('D','D legal','root'),('X','X legal',NULL)");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('D','Gone Co'),('X','Outside Co')");
  for (const org of ["P", "C", "D", "X"]) {
    shop[org] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Synthetic shop',$3,$3)", [shop[org], org, "a".repeat(64)]);
  }
  const people = { finance: "fin", admin: "adm", staff: "stf", financeSelf: "fself", financeCompany: "fco", person: "worker" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('adm','root','admin','subtree'),
    ('stf','root','staff','subtree'),('fself','root','finance','self'),('fco','P','finance','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await documents();
});
after(async () => {
  await logins?.close?.(); await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end(); }
});

/**
 * Sultan Co's September transfer (lines at Sultan Co and Sultan Kids) is paid; its October invoice is credited; Sultan
 * Kids' November invoice is unpaid; a November transfer was unlocked again, so its invoice is not due; Outside Co's
 * invoice is outside StudentHub; Gone Co's unpaid invoice stays after the company is deleted; and EXTRA small unpaid
 * August invoices of Sultan Co fill a second page.
 */
async function documents(): Promise<void> {
  await transfer("P", "2026-09", [["P", "4.000"], ["C", "2.500"]], "lock", "payment_received");
  const october = await transfer("P", "2026-10", [["P", "3.000"]], "lock");
  await transfer("P", "2026-11", [["C", "1.250"]], "lock");
  await transfer("P", "2026-11", [["P", "0.500"]], "lock", "admin_unlock");
  await transfer("X", "2026-11", [["X", "9.000"]], "lock");
  await transfer("D", "2026-11", [["D", "0.750"]], "lock");
  for (let i = 0; i < EXTRA; i++) await transfer("P", "2026-08", [["P", "0.001"]], "lock");
  const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
  credited = (await listTransferInvoices(pool, october)).find((i) => !i.deleted)!.invoiceNumber;
  assert.equal((await new PostgresTransferInvoiceVoids({ pool, decision }).credit({ actorId: "fin", invoiceNumber: credited, reason: "Synthetic wrong period" })).kind, "credited");
  await pool.query("INSERT INTO organization_deletions(org_id,receipt_ref) VALUES ('D',$1)", ["d".repeat(64)]);
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: url, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
  return (persona: Persona | null, accept = "text/html", method = "GET", path = PATH, origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Entry { invoiceNumber: string; orgId: string; companyName: string; currencyCode: string; invoiceDate: string; total: string; lineCount: number; status: string; paidOn: string | null; creditNumber: string | null; creditedOn: string | null }
interface PageJson { balances: { orgId: string; companyName: string; currencyCode: string; invoiced: string; paid: string; credited: string; outstanding: string }[]; invoices: Entry[]; page: number; more: boolean; deletedOrgIds: string[] }
async function page(call: Call, query = ""): Promise<PageJson> {
  const res = await call("finance", "application/json", "GET", PATH + query);
  assert.equal(res.status, 200, `finance reads ${PATH}${query}`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as PageJson;
  assert.deepEqual(Object.keys(body).sort(), PAGE_KEYS, `${query || "the page"}: its fields and no others`);
  for (const entry of body.invoices) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "an invoice entry's fields and no others");
  return body;
}
const shape = (i: Entry) => [i.orgId, i.companyName, i.total, i.status, i.creditNumber === null ? null : "credit"];
const BALANCES = [
  { orgId: "D", companyName: "Gone Co", currencyCode: "KWD", invoiced: "0.750", paid: "0.000", credited: "0.000", outstanding: "0.750" },
  { orgId: "P", companyName: "Sultan Co", currencyCode: "KWD", invoiced: "7.096", paid: "4.000", credited: "3.000", outstanding: "0.096" },
  { orgId: "C", companyName: "Sultan Kids", currencyCode: "KWD", invoiced: "3.750", paid: "2.500", credited: "0.000", outstanding: "1.250" },
];

test("SETTLED_ACCEPT_NORMAL central Finance reads every StudentHub company's balance and invoice exactly, by status and page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const first = await page(call);
  // Balances: per company and currency, by company name, all time. A credit note settles like a payment. Outside Co is
  // not StudentHub's to settle; the unlocked transfer's invoice is not due; Gone Co keeps what it still owes.
  assert.deepEqual(first.balances, BALANCES);
  assert.deepEqual(first.deletedOrgIds, ["D"]);
  // Invoices: 101 shown in all (5 named + EXTRA), newest first, 100 on the first page and 1 on the second.
  const second = await page(call, "?page=2");
  assert.deepEqual([first.page, first.more, first.invoices.length, second.page, second.more, second.invoices.length], [1, true, 100, 2, false, 1]);
  const all = [...first.invoices, ...second.invoices];
  assert.equal(new Set(all.map((i) => i.invoiceNumber)).size, 101, "the pages never overlap");
  assert.deepEqual(all.map((i) => i.invoiceNumber), [...issued].reverse(), "newest first: the last issued leads, across both pages");
  const named = all.filter((i) => i.total !== "0.001").map(shape).sort((a, b) => String(a).localeCompare(String(b)));
  assert.deepEqual(named, [
    ["C", "Sultan Kids", "1.250", "unpaid", null],
    ["C", "Sultan Kids", "2.500", "paid", null],
    ["D", "Gone Co", "0.750", "unpaid", null],
    ["P", "Sultan Co", "3.000", "unpaid", "credit"],
    ["P", "Sultan Co", "4.000", "paid", null],
  ], "Outside Co and the unlocked transfer appear nowhere");
  assert.deepEqual(all.filter((i) => i.total === "0.001").map((i) => [i.orgId, i.status]), Array.from({ length: EXTRA }, () => ["P", "unpaid"]));
  for (const i of all) if (i.status === "paid") assert.match(i.paidOn ?? "", /^\d{4}-\d{2}-\d{2}$/, "a paid invoice says when");
  assert.equal(all.find((i) => i.creditNumber)!.invoiceNumber, credited);

  // Filters: a credited invoice is credited, whatever its payment status; unpaid and paid leave it out.
  const of = async (status: string) => (await page(call, `?status=${status}`)).invoices.map(shape);
  assert.deepEqual(await of("credited"), [["P", "Sultan Co", "3.000", "unpaid", "credit"]]);
  assert.deepEqual((await of("paid")).sort(), [["C", "Sultan Kids", "2.500", "paid", null], ["P", "Sultan Co", "4.000", "paid", null]]);
  const unpaid = await page(call, "?status=unpaid");
  assert.deepEqual([unpaid.more, unpaid.invoices.length, unpaid.invoices.filter((i) => i.total !== "0.001").map(shape).sort()],
    [false, EXTRA + 2, [["C", "Sultan Kids", "1.250", "unpaid", null], ["D", "Gone Co", "0.750", "unpaid", null]]]);
  for (const query of ["?status=void", "?page=0", "?page=1&page=2", "?x=1", "?status=paid&status=unpaid"])
    assert.equal((await call("finance", "application/json", "GET", PATH + query)).status, 404, `${query}: not a page`);

  // One company's balances on its own page; a deleted company says so; Outside Co and an unknown id are not found.
  for (const balance of BALANCES) {
    const res = await call("finance", "application/json", "GET", `${PATH}/${balance.orgId}`);
    assert.equal(res.status, 200, balance.orgId);
    assert.deepEqual(await res.json(), { orgId: balance.orgId, companyName: balance.companyName, deleted: balance.orgId === "D", balances: [balance] });
  }
  for (const id of ["X", "root", "nobody", "P?x=1"]) assert.equal((await call("finance", "application/json", "GET", `${PATH}/${id}`)).status, 404, `${id}: not found`);

  // The HTML is the same page, matched on whole cells.
  const html = await (await call("finance")).text();
  assert.ok(html.includes(`<tr><td><a href="/organization/invoices/P">Sultan Co</a></td><td>KWD</td><td>7.096</td><td>4.000</td><td>3.000</td><td>0.096</td></tr>`), "Sultan Co's balance");
  assert.ok(html.includes(`<tr><td><a href="/organization/invoices/C">Sultan Kids</a></td><td>KWD</td><td>3.750</td><td>2.500</td><td>0.000</td><td>1.250</td></tr>`), "Sultan Kids' balance");
  assert.ok(html.includes(`<tr><td>Gone Co (deleted company)</td><td>KWD</td><td>0.750</td><td>0.000</td><td>0.000</td><td>0.750</td></tr>`), "a deleted company, named without a link");
  assert.deepEqual([...new Set([...html.matchAll(/href="(\/organization\/invoices\/[^"]+)"/g)].map((m) => m[1]))].sort(), ["/organization/invoices/C", "/organization/invoices/P"]);
  const credit = all.find((i) => i.creditNumber)!, paid = all.find((i) => i.total === "4.000")!;
  assert.ok(html.includes(`<td>Credited by credit note ${credit.creditNumber} on ${longDate(credit.creditedOn!)}</td>`), "the credited invoice names its credit note");
  assert.ok(html.includes(`<tr><td>${paid.invoiceNumber}</td><td><a href="/organization/invoices/P">Sultan Co</a></td><td>${longDate(paid.invoiceDate)}</td><td>KWD 4.000</td><td>Paid on ${longDate(paid.paidOn!)}</td></tr>`), "a paid invoice row");
  assert.ok(html.includes(`<a href="${PATH}?page=2">Older</a>`), "the next page");
  assert.doesNotMatch(html, /Outside Co|9\.000/, "Outside Co is not on the page");
  assert.deepEqual(await snapshot(), stored, "reading the page wrote nothing");
});

test("SETTLED_ACCEPT_DENIED an operator admin or staff without finance, finance on itself only, a company's finance, a person get the same not found; signed out and unknown sessions sign in; Finance may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const path of [PATH, `${PATH}?status=unpaid`, `${PATH}/P`]) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("finance", accept, "GET", `${PATH}/nobody`);
    assert.equal(missing.status, 404);
    const expected = await missing.text();
    for (const persona of ["admin", "staff", "financeSelf", "financeCompany", "person"] as const) {
      const res = await call(persona, accept, "GET", path);
      assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${path} ${accept}: the same bytes as a page that does not exist`);
    }
    const signedOut = await call(null, accept, "GET", path);
    assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["finance", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) for (const path of [PATH, `${PATH}/P`]) {
    const res = await call(persona, "application/json", "POST", path, origin);
    assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
    assert.equal(res.headers.get("allow"), "GET");
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});
