import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { PostgresTransferInvoiceEffects, PostgresTransferInvoiceVoids, listTransferInvoices } from "@studenthub/db/billing";
import { transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-14, a company's account statement (/organization/<org>/statements).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Invoices are issued, paid and reissued by the pay lane's own lifecycle and its invoice
// effects, and one is credited by the credit-note store. Who may read is decided only by the real wiring (the company
// read rule: the company's owners and finance, StudentHub staff and admins, each company of the tree decided on its
// own). The statement reads and never writes: every table it reads is hashed before and after.
//
// Every document is issued today (the lifecycle and the credit note stamp the database's Kuwait date), so the windows
// are today's month (the default), a window after today (everything is opening balance) and a window before today
// (nothing at all).

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const P = "/organization/P/statements", C = "/organization/C/statements";
// The tables the statement reads: invoices and credit notes, the transfers they belong to (payable or not), companies
// (their tree, names and deletions), grants (the read rule) and sessions.
const READ_TABLES = ["transfer_invoice", "transfer_invoice_credit", "pay_transfers", "pay_transfer_lines", "organizations", "organization_profiles",
  "organization_deletions", "principals", "grants", "login_sessions"] as const;
const STATEMENT_KEYS = ["currencies", "entries", "from", "name", "orgId", "to"];
const CURRENCY_KEYS = ["closing", "credited", "currencyCode", "invoiced", "members", "opening", "paid"];
const MEMBER_KEYS = ["closing", "companyName", "credited", "invoiced", "opening", "orgId", "paid"];
const ENTRY_KEYS = ["amount", "companyName", "creditNumber", "currencyCode", "date", "invoiceNumber", "kind", "orgId"];
/**
 * Never on a statement: the people paid and their amounts, the fixture's note and credit reason, an invoice of a draft
 * (7.777, never issued), an invoice whose transfer went back to draft (6.666, not payable), an invoice voided by a
 * relock (8.888, replaced by 5.555), and anything of Outside Co.
 */
const NEVER = ["Amal Synthetic", "candidateTotal", "personId", "0.111", "0.222", "0.333", "synthetic-note", "synthetic-reason",
  "7.777", "6.666", "8.888", "9.000", "Elsewhere", "Outside Co"];

type Persona = "owner" | "financeSelf" | "financeKids" | "staff" | "admin" | "operatorFinance" | "recruiter" | "outsideOwner" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const ids = {} as Record<"september" | "october" | "credited" | "reissued" | "unlocked" | "draft" | "kidsDollar" | "outside", string>;
/** Invoice numbers: September's two (Sultan Co and Sultan Kids), October's, the credited one, its credit note, the reissue, Sultan Kids' dollar one. */
const no = {} as Record<"septemberP" | "septemberC" | "october" | "credited" | "creditNote" | "reissued" | "kidsDollar", string>;
let today = "", yesterday = "", tomorrow = "";

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the statement is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
type Line = readonly [shop: string, candidate: string, company: string];
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
async function move(id: string, ...actions: TransferAction[]): Promise<void> {
  for (const action of actions) assert.equal((await lifecycle().transition({ principalId: "stf", actingAs: false }, id, action)).kind, "changed", action);
}
async function transfer(company: string, month: string, currency: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,$4)",
    [id, company, `${month}-01`, currency]);
  for (const [store, candidate, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,'amal',$3,$4,$5,$6,'synthetic-note','{}')`, [randomUUID(), id, shop[store], currency, candidate, total]);
  await move(id, ...actions);
  return id;
}
const live = async (id: string, org: string) => {
  const found = (await listTransferInvoices(pool, id)).filter((i) => i.orgId === org && !i.deleted);
  assert.equal(found.length, 1, `one standing invoice of ${org} on ${id}`);
  return found[0]!.invoiceNumber;
};

/** Row count and an order-independent hash of every table the statement reads. */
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
  // Every document is stamped with the database's Kuwait date when it is made, and that date can't be set. So the fixture is
  // built and the date read before and after it; if Kuwait midnight fell during setup (documents on two days), the whole
  // database is dropped and built again, so every document carries the one `today` the checks use.
  for (let attempt = 1; ; attempt++) {
    const built = await fixture();
    if (built === today) break;
    try { await logins?.close?.(); } finally { await dropDb?.(); dropDb = undefined; logins = undefined; }
    assert.ok(attempt < 3, "the fixture was built on one Kuwait day within three attempts");
  }
});

/** A fresh database with the whole fixture. Returns the database's Kuwait date read after the last document. */
async function fixture(): Promise<string> {
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "o14", (drop) => { dropDb = drop; }, "pay_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM transfer_invoice) AS i")).rows, [{ g: 0, i: 0 }],
    "the suite's own database starts with no grant and no invoice");
  ({ rows: [{ today, yesterday, tomorrow }] } = await pool.query("SELECT d::text AS today, (d - 1)::text AS yesterday, (d + 1)::text AS tomorrow FROM (SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date AS d) k"));
  // root is StudentHub. Sultan Co (P) sits under it with its sub-company Sultan Kids (C). Outside Co (X) is another company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "C", "Marina"], ["elsewhere", "X", "Elsewhere"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  const people = { owner: "own", financeSelf: "pfin", financeKids: "cfin", staff: "stf", admin: "adm", operatorFinance: "ofin", recruiter: "rec", outsideOwner: "xown", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO principals(id,display_name) VALUES('amal','Amal Synthetic')");
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('pfin','P','finance','self'),('cfin','C','finance','subtree'),
    ('stf','root','staff','subtree'),('adm','root','admin','subtree'),('ofin','root','finance','subtree'),('rec','P','recruiter','subtree'),('xown','X','org-owner','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await documents();
  return kuwaitToday();
}
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Sultan Co, in KWD: September (Avenues 4.000 billed to Sultan Co, Marina 2.500 billed to Sultan Kids) locked and paid;
 * October (3.000) locked and unpaid; a second October (1.250) locked and then credited by StudentHub finance; August
 * locked at 8.888, unlocked, changed to 5.555 and locked again (the first invoice voided, a new one issued); July
 * locked at 6.666 and unlocked (its invoice is no longer payable); November a draft at 7.777 (never invoiced).
 * Sultan Kids, in USD: a locked 1.500. Outside Co: a locked 9.000.
 */
async function documents(): Promise<void> {
  ids.september = await transfer("P", "2026-09", "KWD", [["avenues", "0.111", "4.000"], ["marina", "0.111", "2.500"]], "lock");
  no.septemberP = await live(ids.september, "P"); no.septemberC = await live(ids.september, "C");
  await move(ids.september, "payment_received");
  ids.october = await transfer("P", "2026-10", "KWD", [["avenues", "0.222", "3.000"]], "lock");
  no.october = await live(ids.october, "P");
  ids.credited = await transfer("P", "2026-10", "KWD", [["avenues", "0.222", "1.250"]], "lock");
  no.credited = await live(ids.credited, "P");
  const voids = new PostgresTransferInvoiceVoids({ pool, decision: (rows, orgId, ancestors) => transferInvoiceVoidDecision(rows, orgId, ancestors, ["root"]) });
  const credit = await voids.credit({ actorId: "ofin", invoiceNumber: no.credited, reason: "synthetic-reason" });
  assert.equal(credit.kind, "credited");
  no.creditNote = credit.kind === "credited" ? credit.credit.creditNumber : "";
  ids.reissued = await transfer("P", "2026-08", "KWD", [["avenues", "0.333", "8.888"]], "lock", "admin_unlock");
  await pool.query("UPDATE pay_transfer_lines SET company_total = '5.555' WHERE transfer_id = $1", [ids.reissued]);
  await move(ids.reissued, "lock");
  no.reissued = await live(ids.reissued, "P");
  ids.unlocked = await transfer("P", "2026-07", "KWD", [["avenues", "0.333", "6.666"]], "lock", "admin_unlock");
  ids.draft = await transfer("P", "2026-11", "KWD", [["avenues", "0.333", "7.777"]]);
  ids.kidsDollar = await transfer("C", "2026-10", "USD", [["marina", "0.111", "1.500"]], "lock");
  no.kidsDollar = await live(ids.kidsDollar, "C");
  ids.outside = await transfer("X", "2026-11", "KWD", [["elsewhere", "0.111", "9.000"]], "lock");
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
interface Totals { opening: string; invoiced: string; paid: string; credited: string; closing: string }
interface Member extends Totals { orgId: string; companyName: string }
interface Currency extends Totals { currencyCode: string; members: Member[] }
interface Entry { date: string; kind: string; invoiceNumber: string; creditNumber: string | null; orgId: string; companyName: string; currencyCode: string; amount: string }
interface Statement { orgId: string; name: string; from: string; to: string; currencies: Currency[]; entries: Entry[] }
/** The database's Kuwait date now. */
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
/**
 * A default-window read, whose end is the gateway's own Kuwait today: the date is read before and after it, and the read is
 * repeated if Kuwait midnight fell in between, so the expected end is the date the gateway used. (After a month-end midnight
 * the documents fall in the previous month; byDefault and the page check handle that.)
 */
async function onOneDay<T>(read: () => Promise<T>): Promise<[T, string]> {
  for (;;) {
    const before = await kuwaitToday();
    const got = await read();
    if ((await kuwaitToday()) === before) return [got, before];
  }
}
async function statement(call: Call, persona: Persona, path: string): Promise<Statement> {
  const res = await call(persona, "application/json", "GET", path);
  assert.equal(res.status, 200, `${persona} reads ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
  const raw = await res.text();
  for (const word of NEVER) assert.equal(raw.includes(word), false, `${persona} ${path}: ${word} never leaves`);
  const body = JSON.parse(raw) as Statement;
  assert.deepEqual(Object.keys(body).sort(), STATEMENT_KEYS, `${path}: its fields and no others`);
  for (const c of body.currencies) {
    assert.deepEqual(Object.keys(c).sort(), CURRENCY_KEYS, "a currency's fields and no others");
    for (const m of c.members) assert.deepEqual(Object.keys(m).sort(), MEMBER_KEYS, "a company line's fields and no others");
  }
  for (const e of body.entries) assert.deepEqual(Object.keys(e).sort(), ENTRY_KEYS, "a movement's fields and no others");
  return body;
}
/**
 * The default window (this month to the gateway's today), read on one day. If a month-end midnight has passed since the
 * fixture was built, the default is a new, empty month, so the fixture's month is then opened by name up to the fixture's
 * day instead, and the default itself can't be checked against the fixture.
 */
async function byDefault(call: Call, persona: Persona, path: string): Promise<[Statement, string]> {
  const [got, now] = await onOneDay(() => statement(call, persona, path));
  if (now.slice(0, 7) === today.slice(0, 7)) return [got, now];
  return [await statement(call, persona, `${path}?from=${today.slice(0, 8)}01&to=${today}`), today];
}
const totals = (opening: string, invoiced: string, paid: string, credited: string, closing: string): Totals => ({ opening, invoiced, paid, credited, closing });

test("COMPANY_STATEMENT_ACCEPT_NORMAL a company's owners, finance, and StudentHub staff and admins read its statement, each balance and movement exactly, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const month = `${today.slice(0, 8)}01`;
  const sultan = { orgId: "P", companyName: "Sultan Co" }, kids = { orgId: "C", companyName: "Sultan Kids" };
  // This month, as the owner sees it: Sultan Co and Sultan Kids, per currency, with every movement of today.
  const kwd = { currencyCode: "KWD", ...totals("0.000", "16.305", "6.500", "1.250", "8.555"),
    members: [{ ...kids, ...totals("0.000", "2.500", "2.500", "0.000", "0.000") }, { ...sultan, ...totals("0.000", "13.805", "4.000", "1.250", "8.555") }] };
  const usd = { currencyCode: "USD", ...totals("0.000", "1.500", "0.000", "0.000", "1.500"), members: [{ ...kids, ...totals("0.000", "1.500", "0.000", "0.000", "1.500") }] };
  const move = (kind: string, invoiceNumber: string, who: { orgId: string; companyName: string }, amount: string, currencyCode = "KWD", creditNumber: string | null = null) =>
    ({ date: today, kind, invoiceNumber, creditNumber, ...who, currencyCode, amount });
  // Same day: invoices first, then payments, then credit notes, each by invoice number.
  const issued = [move("invoice", no.septemberP, sultan, "4.000"), move("invoice", no.septemberC, kids, "2.500"), move("invoice", no.october, sultan, "3.000"),
    move("invoice", no.credited, sultan, "1.250"), move("invoice", no.reissued, sultan, "5.555"), move("invoice", no.kidsDollar, kids, "1.500", "USD")]
    .sort((a, b) => a.invoiceNumber.localeCompare(b.invoiceNumber));
  const paid = [move("payment", no.septemberP, sultan, "4.000"), move("payment", no.septemberC, kids, "2.500")].sort((a, b) => a.invoiceNumber.localeCompare(b.invoiceNumber));
  const entries = [...issued, ...paid, move("credit", no.credited, sultan, "1.250", "KWD", no.creditNote)];
  const thisMonth = { orgId: "P", name: "Sultan Co", from: month, to: today, currencies: [kwd, usd], entries };
  for (const persona of ["owner", "staff", "admin"] as const) {
    const [got, now] = await byDefault(call, persona, P);
    assert.deepEqual(got, { ...thisMonth, to: now }, `${persona}: this month by default, exactly`);
    assert.deepEqual(await statement(call, persona, `${P}?from=${today}&to=${today}`), { ...thisMonth, from: today }, `${persona}: today alone`);
  }
  // A grant on the company itself does not reach its sub-company; a grant on the sub-company reads only the sub-company.
  const [self, selfNow] = await byDefault(call, "financeSelf", P);
  assert.deepEqual(self, { ...thisMonth, to: selfNow, currencies: [{ currencyCode: "KWD", ...totals("0.000", "13.805", "4.000", "1.250", "8.555"), members: [kwd.members[1]] }],
    entries: entries.filter((e) => e.orgId === "P") }, "finance on Sultan Co itself: Sultan Co only");
  const [kidsOwn, kidsNow] = await byDefault(call, "financeKids", C);
  assert.deepEqual(kidsOwn, { orgId: "C", name: "Sultan Kids", from: month, to: kidsNow,
    currencies: [{ currencyCode: "KWD", ...totals("0.000", "2.500", "2.500", "0.000", "0.000"), members: [kwd.members[0]] }, usd],
    entries: entries.filter((e) => e.orgId === "C") }, "finance on Sultan Kids: Sultan Kids only");
  // After today, everything is the opening balance and there is no movement; before today there is nothing at all.
  const later = await statement(call, "owner", `${P}?from=${tomorrow}&to=${tomorrow}`);
  assert.deepEqual(later, { orgId: "P", name: "Sultan Co", from: tomorrow, to: tomorrow, entries: [], currencies: [
    { currencyCode: "KWD", ...totals("8.555", "0.000", "0.000", "0.000", "8.555"),
      members: [{ ...kids, ...totals("0.000", "0.000", "0.000", "0.000", "0.000") }, { ...sultan, ...totals("8.555", "0.000", "0.000", "0.000", "8.555") }] },
    { currencyCode: "USD", ...totals("1.500", "0.000", "0.000", "0.000", "1.500"), members: [{ ...kids, ...totals("1.500", "0.000", "0.000", "0.000", "1.500") }] }] },
  "a window after today opens on today's closing balance");
  assert.deepEqual(await statement(call, "owner", `${P}?from=${yesterday}&to=${yesterday}`), { orgId: "P", name: "Sultan Co", from: yesterday, to: yesterday, currencies: [], entries: [] },
    "a window before today has nothing");

  // The HTML, matched on whole cells, with nothing that is not the company's account.
  /** An HTML page: 200, not cached, and nothing outside the statement anywhere in the whole response. */
  const htmlOf = async (path: string) => {
    const res = await call("owner", "text/html", "GET", path);
    assert.equal(res.status, 200, `the owner opens ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
    const text = await res.text();
    for (const word of NEVER) assert.equal(text.includes(word), false, `${path}: ${word} never shows`);
    return text;
  };
  const [byDefaultHtml, onDay] = await onOneDay(() => htmlOf(P));
  // As for byDefault: after a month-end midnight the fixture's month is opened by name, up to the fixture's day.
  const [html, htmlNow] = onDay.slice(0, 7) === today.slice(0, 7) ? [byDefaultHtml, onDay] : [await htmlOf(`${P}?from=${month}&to=${today}`), today];
  assert.ok(html.includes(`<p>Sultan Co, ${longDate(month)} to ${longDate(htmlNow)}. Amounts owed for transfers of the company and its sub-companies.</p>`), "the heading");
  assert.ok(html.includes(`<tr><td>Sultan Co</td><td>KWD 0.000</td><td>KWD 13.805</td><td>KWD 4.000</td><td>KWD 1.250</td><td>KWD 8.555</td></tr>`), "Sultan Co's KWD line");
  assert.ok(html.includes(`<tfoot><tr><th>Total</th><th>KWD 0.000</th><th>KWD 16.305</th><th>KWD 6.500</th><th>KWD 1.250</th><th>KWD 8.555</th></tr></tfoot>`), "the KWD total");
  assert.ok(html.includes(`<tr><td>Sultan Kids</td><td>USD 0.000</td><td>USD 1.500</td><td>USD 0.000</td><td>USD 0.000</td><td>USD 1.500</td></tr>`), "Sultan Kids' USD line");
  const day = longDate(today);
  assert.ok(html.includes(`<tr><td>${day}</td><td>Invoice issued</td><td>${no.reissued}</td><td>Sultan Co</td><td>KWD 5.555</td></tr>`), "the reissued invoice");
  assert.ok(html.includes(`<tr><td>${day}</td><td>Payment received</td><td>${no.septemberC}</td><td>Sultan Kids</td><td>−KWD 2.500</td></tr>`), "Sultan Kids' payment");
  assert.ok(html.includes(`<tr><td>${day}</td><td>Credit note ${no.creditNote}</td><td>${no.credited}</td><td>Sultan Co</td><td>−KWD 1.250</td></tr>`), "the credit note");
  assert.ok(html.includes(`<a href="/organization/invoices/P">Invoices</a>`), "the invoices link");
  assert.ok((await htmlOf(`${P}?from=${yesterday}&to=${yesterday}`)).includes("<p>Nothing was owed or invoiced in this period.</p>"), "an empty window says so");
  assert.deepEqual(await snapshot(), stored, "reading the statement wrote nothing to the ten tables it reads");
});

test("COMPANY_STATEMENT_ACCEPT_DENIED StudentHub finance, a recruiter, another company's owner, a person and anyone on StudentHub itself get the same not found; a bad period is refused; signed out and unknown sessions sign in; everyone may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const denied = [["operatorFinance", P], ["recruiter", P], ["outsideOwner", P], ["person", P], ["financeKids", P], ["financeSelf", C],
    ["admin", "/organization/root/statements"], ["staff", "/organization/root/statements"]] as const;
  for (const [persona, path] of denied) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("owner", accept, "GET", "/organization/missing/statements");
    assert.equal(missing.status, 404);
    const res = await call(persona, accept, "GET", path);
    assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
    assert.equal(await res.text(), await missing.text(), `${persona} ${path} ${accept}: the same bytes as a company that does not exist`);
  }
  // A period ends on or after it starts, is at most 366 days long and uses real dates, checked before any read.
  for (const query of [`from=${tomorrow}&to=${today}`, "from=2025-01-01&to=2026-01-03", "from=2026-02-30&to=2026-03-01", "from=1999-12-31&to=2000-01-01", "from=today"]) {
    const res = await call("owner", "application/json", "GET", `${P}?${query}`);
    assert.equal(res.status, 400, `${query}: refused`);
    assert.equal((await res.json() as { error?: string }).error, "invalid_period", `${query}: an invalid period`);
  }
  assert.equal((await call("owner", "application/json", "GET", `${P}?from=2025-01-01&to=2026-01-02`)).status, 200, "366 days is allowed");
  for (const accept of ["text/html", "application/json"]) {
    const signedOut = await call(null, accept, "GET", P);
    assert.equal(signedOut.status, 401, `signed out ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", P);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${accept}`);
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["owner", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) {
    const res = await call(persona, "application/json", "POST", P, origin);
    assert.equal(res.status, 405, `${persona} POST from ${origin}`);
    assert.equal(res.headers.get("allow"), "GET");
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the ten tables the statement reads");
});
