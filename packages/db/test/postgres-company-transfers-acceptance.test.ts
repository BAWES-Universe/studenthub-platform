import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { PostgresTransferInvoiceEffects } from "@studenthub/db/billing";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-13, a company's transfers (/organization/<org>/transfers, one transfer
// and one line). It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Transfers move through the pay lane's own lifecycle. Who may read is decided only by the real
// wiring (the company read rule: the company's owners and finance, StudentHub staff and admins, each company of the tree
// decided on its own). A company sees what it pays: the company's amount per line and the worked time, never the
// person's own amount, rate or id. The pages read and never write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const P = "/organization/P/transfers", C = "/organization/C/transfers";
// The tables the pages read: transfers and lines, companies (their tree, names, shops and deletions), people and their
// profiles, grants (the read rule) and sessions.
const READ_TABLES = ["pay_transfers", "pay_transfer_lines", "organizations", "organization_profiles", "organization_stores", "organization_deletions",
  "principals", "person_profiles", "grants", "login_sessions"] as const;
const ENTRY_KEYS = ["companyName", "companyTotal", "currencyCode", "lineCount", "orgId", "paymentReceivedOn", "periodEnd", "periodStart", "personCount", "status", "transferId"];
const LINE_KEYS = ["companyTotal", "lineId", "paid", "personName", "storeName", "worked"];
/** Only the person's side holds these: the person's amounts and hourly rate, their ids, the fixture's note. None may appear in any answer. */
const NEVER = ["candidateTotal", "personId", "hourlyRate", "calculation", "0.111", "0.222", "0.333", "0.444", "0.555", "0.666", "synthetic-note", "Elsewhere", "Outside Co"];
const CALC = (hours: string, minutes: number) => JSON.stringify({ version: "studenthub.payroll.f2-preview.v1", input: { hours, minutes, rate: { payModel: "hourly", candidateHourlyRate: "0.444" } } });

type Persona = "owner" | "financeSelf" | "financeKids" | "staff" | "admin" | "operatorFinance" | "recruiter" | "outsideOwner" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const ids = {} as Record<"september" | "october" | "kidsOctober" | "november" | "deleted" | "outside", string>;
const lineIds = {} as Record<"amal" | "badr" | "kids" | "outside", string>;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the pages is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
type Line = readonly [line: string, person: string, shop: string, candidate: string, company: string, calculation: string];
async function transfer(company: string, month: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [line, person, store, candidate, total, calculation] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic-note',$7::jsonb)`, [line, id, person, shop[store], candidate, total, calculation]);
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
  for (const action of actions) assert.equal((await lifecycle.transition({ principalId: "stf", actingAs: false }, id, action)).kind, "changed", action);
  return id;
}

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
  db = await isolatedImportDatabase(BASE_URL, "o13", (drop) => { dropDb = drop; }, "pay_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM pay_transfers) AS t")).rows, [{ g: 0, t: 0 }],
    "the suite's own database starts with no grant and no transfer");
  // root is StudentHub. Sultan Co (P) sits under it with its sub-company Sultan Kids (C). Outside Co (X) is another company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "C", "Marina"], ["elsewhere", "X", "Elsewhere"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  const people = { owner: "own", financeSelf: "pfin", financeKids: "cfin", staff: "stf", admin: "adm", operatorFinance: "ofin", recruiter: "rec", outsideOwner: "xown", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"]] as const) await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('pfin','P','finance','self'),('cfin','C','finance','subtree'),
    ('stf','root','staff','subtree'),('adm','root','admin','subtree'),('ofin','root','finance','subtree'),('rec','P','recruiter','subtree'),('xown','X','org-owner','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await transfers();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Sultan Co: September paid by the company (Amal at Avenues, 5 h 15 min worked, already paid; Badr at Marina with no
 * worked time), October locked, a November draft, and a July transfer deleted. Sultan Kids: October locked (Badr at
 * Marina, 12 h worked). Outside Co: one locked transfer.
 */
async function transfers(): Promise<void> {
  lineIds.amal = `line-${randomUUID()}`; lineIds.badr = `line-${randomUUID()}`; lineIds.kids = `line-${randomUUID()}`; lineIds.outside = `line-${randomUUID()}`;
  ids.deleted = await transfer("P", "2026-07", [], "delete");
  ids.september = await transfer("P", "2026-09", [[lineIds.badr, "badr", "marina", "0.111", "2.500", "{}"], [lineIds.amal, "amal", "avenues", "0.222", "4.000", CALC("5", 15)]],
    "lock", "payment_received");
  // The paid flag is set by the bank result files in production (their own suites); here it is set directly, as fixture.
  await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE id = $1", [lineIds.amal]);
  ids.october = await transfer("P", "2026-10", [[`line-${randomUUID()}`, "amal", "avenues", "0.333", "3.000", "{}"]], "lock");
  ids.kidsOctober = await transfer("C", "2026-10", [[lineIds.kids, "badr", "marina", "0.555", "1.750", CALC("12", 0)]], "lock");
  ids.november = await transfer("P", "2026-11", []);
  ids.outside = await transfer("X", "2026-11", [[lineIds.outside, "amal", "elsewhere", "0.666", "9.000", "{}"]], "lock");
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
  return (persona: Persona | null, accept = "text/html", method = "GET", path = P, origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Entry { transferId: string; orgId: string; companyName: string; periodStart: string; periodEnd: string; currencyCode: string; status: string; lineCount: number; personCount: number; companyTotal: string; paymentReceivedOn: string | null }
async function read<T>(call: Call, persona: Persona, path: string): Promise<T> {
  const res = await call(persona, "application/json", "GET", path);
  assert.equal(res.status, 200, `${persona} reads ${path}`);
  const raw = await res.text();
  for (const word of NEVER) assert.equal(raw.includes(word), false, `${persona} ${path}: ${word} never leaves`);
  return JSON.parse(raw) as T;
}
async function list(call: Call, persona: Persona, path = P): Promise<Entry[]> {
  const body = await read<{ orgId: string; name: string; transfers: Entry[] }>(call, persona, path);
  assert.deepEqual(Object.keys(body).sort(), ["name", "orgId", "transfers"], `${path}: its fields and no others`);
  for (const entry of body.transfers) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "a transfer entry's fields and no others");
  return body.transfers;
}

test("COMPANY_TRANSFERS_ACCEPT_NORMAL a company's owners, finance, and StudentHub staff and admins read its transfers, each line's company side and worked time, exactly, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The two October transfers share a period, so the id breaks the tie, highest first.
  const octobers = [ids.october, ids.kidsOctober].sort().reverse();
  const tree = [ids.november, ...octobers, ids.september];
  for (const persona of ["owner", "staff", "admin"] as const)
    assert.deepEqual((await list(call, persona)).map((e) => e.transferId), tree, `${persona}: Sultan Co's and Sultan Kids' transfers, newest period first, the deleted one nowhere`);
  // A grant on the company itself does not reach its sub-company; a grant on the sub-company reads only the sub-company.
  assert.deepEqual((await list(call, "financeSelf")).map((e) => e.transferId), [ids.november, ids.october, ids.september], "finance on Sultan Co itself: Sultan Co only");
  assert.deepEqual((await list(call, "financeKids", C)).map((e) => e.transferId), [ids.kidsOctober], "finance on Sultan Kids: Sultan Kids only");
  const all = await list(call, "owner");
  const at = (id: string) => all.find((e) => e.transferId === id)!;
  const september = at(ids.september);
  assert.match(september.paymentReceivedOn ?? "", /^\d{4}-\d{2}-\d{2}$/, "the September transfer says when payment was received");
  assert.deepEqual([ids.september, ids.october, ids.kidsOctober, ids.november].map((id) => { const e = at(id); return [e.orgId, e.companyName, e.status, e.periodStart, e.periodEnd, e.lineCount, e.personCount, e.companyTotal, e.currencyCode]; }), [
    ["P", "Sultan Co", "distributing", "2026-09-01", "2026-09-30", 2, 2, "6.500", "KWD"],
    ["P", "Sultan Co", "locked", "2026-10-01", "2026-10-31", 1, 1, "3.000", "KWD"],
    ["C", "Sultan Kids", "locked", "2026-10-01", "2026-10-31", 1, 1, "1.750", "KWD"],
    ["P", "Sultan Co", "draft", "2026-11-01", "2026-11-30", 0, 0, "0.000", "KWD"],
  ]);
  assert.deepEqual([at(ids.october).paymentReceivedOn, at(ids.november).paymentReceivedOn], [null, null]);

  // One transfer: the list entry plus each line, by person name: store, worked time, the company's amount, paid or not.
  const amal = { lineId: lineIds.amal, personName: "Amal Synthetic", storeName: "Avenues", worked: { hours: "5", minutes: 15 }, companyTotal: "4.000", paid: true };
  const badr = { lineId: lineIds.badr, personName: "Badr Synthetic", storeName: "Marina", worked: null, companyTotal: "2.500", paid: false };
  for (const persona of ["owner", "financeSelf", "staff"] as const) {
    const detail = await read<Entry & { lines: Record<string, unknown>[] }>(call, persona, `${P}/${ids.september}`);
    for (const line of detail.lines) assert.deepEqual(Object.keys(line).sort(), LINE_KEYS);
    assert.deepEqual(detail, { ...september, lines: [amal, badr] }, `${persona}: September exactly`);
  }
  const kids = { lineId: lineIds.kids, personName: "Badr Synthetic", storeName: "Marina", worked: { hours: "12", minutes: 0 }, companyTotal: "1.750", paid: false };
  assert.deepEqual(await read(call, "owner", `${P}/${ids.kidsOctober}`), { ...at(ids.kidsOctober), lines: [kids] }, "the owner opens Sultan Kids' transfer from Sultan Co's page");
  assert.deepEqual(await read(call, "financeKids", `${C}/${ids.kidsOctober}`), { ...at(ids.kidsOctober), lines: [kids] });
  // One line on its own page, with only the transfer's heading fields.
  assert.deepEqual(await read(call, "owner", `${P}/${ids.september}/lines/${lineIds.badr}`), { transfer: { transferId: ids.september, orgId: "P", companyName: "Sultan Co",
    periodStart: "2026-09-01", periodEnd: "2026-09-30", currencyCode: "KWD", status: "distributing" }, line: badr });
  // Not found for a reader of the company: the deleted transfer, Outside Co's, Sultan Kids' for finance on Sultan Co
  // itself, an unknown id, a line of another transfer, an unknown line, an extra segment.
  for (const [persona, path] of [["owner", `${P}/${ids.deleted}`], ["owner", `${P}/${ids.outside}`], ["owner", `${P}/${ids.outside}/lines/${lineIds.outside}`],
    ["financeSelf", `${P}/${ids.kidsOctober}`], ["financeSelf", `${P}/${ids.kidsOctober}/lines/${lineIds.kids}`], ["owner", `${P}/${randomUUID()}`],
    ["owner", `${P}/${ids.october}/lines/${lineIds.badr}`], ["owner", `${P}/${ids.september}/lines/line-missing`], ["owner", `${P}/${ids.september}/extra/x`]] as const)
    assert.equal((await call(persona, "application/json", "GET", path)).status, 404, `${persona} ${path}: not found`);

  // The HTML, matched on whole cells, with nothing of the person's side.
  /** An HTML page: 200, not cached, and nothing of the person's side anywhere in the whole response. */
  const htmlOf = async (path: string) => {
    const res = await call("owner", "text/html", "GET", path);
    assert.equal(res.status, 200, `the owner opens ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
    const text = await res.text();
    for (const word of NEVER) assert.equal(text.includes(word), false, `${path}: ${word} never shows`);
    return text;
  };
  const html = await htmlOf(P);
  assert.ok(html.includes(`<tr><td><a href="${P}/${ids.september}">${longDate("2026-09-01")} to ${longDate("2026-09-30")}</a></td><td>Sultan Co</td><td>2</td><td>KWD 6.500</td><td>Received, paying salaries (payment received ${longDate(september.paymentReceivedOn!)})</td></tr>`), "September row");
  assert.ok(html.includes(`<tr><td><a href="${P}/${ids.kidsOctober}">${longDate("2026-10-01")} to ${longDate("2026-10-31")}</a></td><td>Sultan Kids</td><td>1</td><td>KWD 1.750</td>`), "Sultan Kids' October row");
  assert.ok(html.includes(`<a href="/organization/invoices/P">Invoices</a>`), "the invoices link");
  const page = await htmlOf(`${P}/${ids.september}`);
  assert.ok(page.includes(`<p>Amount: KWD 6.500 for 2 people.</p>`), "the amount");
  assert.ok(page.includes(`<tr><td>Amal Synthetic</td><td>Avenues</td><td>5 h 15 min</td><td>KWD 4.000</td><td>Paid</td></tr>`), "Amal's paid line");
  assert.ok(page.includes(`<tr><td>Badr Synthetic</td><td>Marina</td><td></td><td>KWD 2.500</td><td>Not paid yet</td></tr>`), "Badr's unpaid line");
  const linePage = await htmlOf(`${P}/${ids.september}/lines/${lineIds.amal}`);
  assert.ok(linePage.includes(`<dl><dt>Store</dt><dd>Avenues</dd><dt>Worked</dt><dd>5 h 15 min</dd><dt>Amount</dt><dd>KWD 4.000</dd><dt>Status</dt><dd>Paid</dd></dl>`), "Amal's line page");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the ten tables they read");
});

test("COMPANY_TRANSFERS_ACCEPT_DENIED StudentHub finance, a recruiter, another company's owner, a person and anyone on StudentHub itself get the same not found; signed out and unknown sessions sign in; everyone may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const denied = [["operatorFinance", P], ["recruiter", P], ["outsideOwner", P], ["person", P], ["financeKids", P], ["admin", "/organization/root/transfers"], ["staff", "/organization/root/transfers"]] as const;
  for (const [persona, base] of denied) for (const path of [base, `${base}/${ids.september}`, `${base}/${ids.september}/lines/${lineIds.amal}`])
    for (const accept of ["text/html", "application/json"]) {
      const missing = await call("owner", accept, "GET", `${P}/${randomUUID()}`);
      assert.equal(missing.status, 404);
      const res = await call(persona, accept, "GET", path);
      assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
      assert.equal(await res.text(), await missing.text(), `${persona} ${path} ${accept}: the same bytes as a transfer that does not exist`);
    }
  for (const path of [P, `${P}/${ids.september}`, `${P}/${ids.september}/lines/${lineIds.amal}`]) for (const accept of ["text/html", "application/json"]) {
    const signedOut = await call(null, accept, "GET", path);
    assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["owner", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [P, `${P}/${ids.september}`, `${P}/${ids.september}/lines/${lineIds.amal}`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the ten tables the pages read");
});
