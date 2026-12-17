import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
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

// Synthetic acceptance evidence for a company's invoices page (/organization/invoices/<org>), each invoice or receipt as
// a PDF (/organization/invoices/<org>/<number>.pdf), and StudentHub Finance voiding an invoice with a credit note
// (POST /organization/invoices/<org>/<number>/void). The statement (O-14) and transfers (O-13) pages link here. It is not
// release verification.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database), dropped afterwards even if setup or a close fails. Invoices are
// issued, paid and reissued by the pay lane's own lifecycle and its invoice effects; one is credited in the fixture by the
// credit-note store. Who may read and who may void is decided only by the real wiring: the company read rule
// (transferInvoiceReadDecision) and the void rule (transferInvoiceVoidDecision), both over DEFAULT_OPERATOR_ORG_IDS.
//
// Every invoice is issued today (the lifecycle stamps the database's Kuwait date), so the fixture is rebuilt if Kuwait
// midnight falls during setup. Each rendered date is taken from that row's own stored value, never from a shared `today`.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const P = "/organization/invoices/P", C = "/organization/invoices/C";
/** Published-format synthetic bank details, so the PDF's bank block can be checked: on an unpaid invoice only. */
const BANK = { accountName: "Synthetic Account", bankName: "Synthetic Bank", iban: "KW00SYNT0000000000000000000000", accountNumber: "0000000000", swiftCode: "SYNTKWKW" };
// What the pages read, and what a void writes: invoices, credit notes and their number series, the transfers they belong
// to (payable or not) and their lines, companies (tree, names, deletions), people, grants (both rules) and sessions.
const WATCHED = ["transfer_invoice", "transfer_invoice_credit", "billing_sequence", "pay_transfers", "pay_transfer_lines", "organizations",
  "organization_profiles", "organization_deletions", "principals", "grants", "login_sessions"] as const;
/** The three tables a void writes; every other watched table stays the same through a void. */
const VOID_WRITES = ["billing_sequence", "transfer_invoice", "transfer_invoice_credit"];
const READER_KEYS = ["companyName", "creditNumber", "creditedOn", "currencyCode", "invoiceDate", "invoiceNumber", "lineCount", "orgId", "paidOn", "status", "total", "transferId"];
const VOIDER_KEYS = ["companyName", "creditNumber", "currencyCode", "invoiceDate", "invoiceNumber", "orgId", "status", "total", "transferId"];
/**
 * Never on a page or a PDF: the person paid, the lines' own amounts and note, the fixture's credit reason, an invoice of a
 * draft (7.777, never issued), an invoice whose transfer went back to draft (6.666, not payable), an invoice voided by a
 * relock (8.888, replaced by 5.555), and anything of Outside Co.
 */
const NEVER = ["Amal Synthetic", "candidateTotal", "personId", "0.111", "0.222", "0.333", "synthetic-note", "synthetic-reason",
  "7.777", "6.666", "8.888", "9.000", "Elsewhere", "Outside Co"];

type Persona = "owner" | "financeSelf" | "financeKids" | "staff" | "admin" | "operatorFinance" | "operatorFinanceSelf" | "mixed" | "recruiter"
  | "outsideOwner" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
type Doc = "septemberP" | "septemberC" | "october" | "credited" | "toVoid" | "reissued" | "kidsDollar" | "replaced" | "unlocked" | "outside";
const ids = {} as Record<Doc | "draft", string>;
/** Invoice numbers, and the fixture's credit note. */
const no = {} as Record<Doc | "creditNote", string>;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read or void is decided by the real gateway wiring.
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

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // Every invoice is stamped with the database's Kuwait date and that date can't be set. If Kuwait midnight fell during
  // setup (invoices on two days, so the newest-first order would mix dates), the database is dropped and built again.
  for (let attempt = 1; ; attempt++) {
    const [start, end] = await fixture();
    if (start === end) break;
    try { await logins?.close?.(); } finally { await dropDb?.(); dropDb = undefined; logins = undefined; }
    assert.ok(attempt < 3, "the fixture was built on one Kuwait day within three attempts");
  }
});

/** A fresh database with the whole fixture. Returns the database's Kuwait date before the first and after the last invoice. */
async function fixture(): Promise<[string, string]> {
  db = await isolatedImportDatabase(BASE_URL, "invoices", (drop) => { dropDb = drop; }, "invoices_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM transfer_invoice) AS i, (SELECT count(*)::int FROM transfer_invoice_credit) AS c")).rows,
    [{ g: 0, i: 0, c: 0 }], "the suite's own database starts with no grant, no invoice and no credit note");
  // root is StudentHub. Sultan Co (P) sits under it with its sub-company Sultan Kids (C). Outside Co (X) is another company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "C", "Marina"], ["elsewhere", "X", "Elsewhere"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  const people = { owner: "own", financeSelf: "pfin", financeKids: "cfin", staff: "stf", admin: "adm", operatorFinance: "ofin", operatorFinanceSelf: "ofself",
    mixed: "mix", recruiter: "rec", outsideOwner: "xown", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO principals(id,display_name) VALUES('amal','Amal Synthetic')");
  // mixed: Sultan Co's own finance on Sultan Co alone, and StudentHub finance over every company.
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('pfin','P','finance','self'),('cfin','C','finance','subtree'),
    ('stf','root','staff','subtree'),('adm','root','admin','subtree'),('ofin','root','finance','subtree'),('ofself','root','finance','self'),
    ('mix','P','finance','self'),('mix','root','finance','subtree'),('rec','P','recruiter','subtree'),('xown','X','org-owner','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  const start = await kuwaitToday();
  await documents();
  return [start, await kuwaitToday()];
}
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Sultan Co, in KWD: September (Avenues 4.000 billed to Sultan Co, Marina 2.500 billed to Sultan Kids) locked and paid;
 * October (3.000) locked and unpaid; a second October (1.250) locked and credited by StudentHub finance; another
 * October (2.750) locked and unpaid, voided in the void test; August locked at 8.888, unlocked, changed to 5.555 and
 * locked again (the first invoice voided, a new one issued); July locked at 6.666 and unlocked (its invoice is no longer
 * payable); November a draft at 7.777 (never invoiced). Sultan Kids, in USD: a locked 1.500. Outside Co: a locked 9.000.
 */
async function documents(): Promise<void> {
  ids.septemberP = ids.septemberC = await transfer("P", "2026-09", "KWD", [["avenues", "0.111", "4.000"], ["marina", "0.111", "2.500"]], "lock");
  no.septemberP = await live(ids.septemberP, "P"); no.septemberC = await live(ids.septemberC, "C");
  await move(ids.septemberP, "payment_received");
  ids.october = await transfer("P", "2026-10", "KWD", [["avenues", "0.222", "3.000"]], "lock");
  no.october = await live(ids.october, "P");
  ids.credited = await transfer("P", "2026-10", "KWD", [["avenues", "0.222", "1.250"]], "lock");
  no.credited = await live(ids.credited, "P");
  const voids = new PostgresTransferInvoiceVoids({ pool, decision: (rows, orgId, ancestors) => transferInvoiceVoidDecision(rows, orgId, ancestors, ["root"]) });
  const credit = await voids.credit({ actorId: "ofin", invoiceNumber: no.credited, reason: "synthetic-reason" });
  assert.equal(credit.kind, "credited", "the fixture's credit note is issued");
  no.creditNote = credit.kind === "credited" ? credit.credit.creditNumber : "";
  ids.toVoid = await transfer("P", "2026-10", "KWD", [["avenues", "0.222", "2.750"]], "lock");
  no.toVoid = await live(ids.toVoid, "P");
  ids.reissued = ids.replaced = await transfer("P", "2026-08", "KWD", [["avenues", "0.333", "8.888"]], "lock");
  no.replaced = await live(ids.replaced, "P");
  await move(ids.reissued, "admin_unlock");
  await pool.query("UPDATE pay_transfer_lines SET company_total = '5.555' WHERE transfer_id = $1", [ids.reissued]);
  await move(ids.reissued, "lock");
  no.reissued = await live(ids.reissued, "P");
  ids.unlocked = await transfer("P", "2026-07", "KWD", [["avenues", "0.333", "6.666"]], "lock");
  no.unlocked = await live(ids.unlocked, "P");
  await move(ids.unlocked, "admin_unlock");
  ids.draft = await transfer("P", "2026-11", "KWD", [["avenues", "0.333", "7.777"]]);
  ids.kidsDollar = await transfer("C", "2026-10", "USD", [["marina", "0.111", "1.500"]], "lock");
  no.kidsDollar = await live(ids.kidsDollar, "C");
  ids.outside = await transfer("X", "2026-11", "KWD", [["elsewhere", "0.111", "9.000"]], "lock");
  no.outside = await live(ids.outside, "X");
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, BILLING_BANK_INFO: JSON.stringify(BANK),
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
  /** A request as `persona`: GET by default; a POST carries `body` as a form unless `type` says JSON. */
  return (persona: Persona | null, path: string, options: { accept?: string; method?: string; origin?: string; body?: string; type?: string } = {}) => {
    const { accept = "text/html", method = "GET", origin = ORIGIN, body = "x=1", type = "application/x-www-form-urlencoded" } = options;
    return fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        "content-type": type }, ...(method === "GET" ? {} : { body }) });
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
const JSON_ACCEPT = { accept: "application/json" };

/** A 200 answer read whole: never cached, and nothing on the NEVER list anywhere in it. */
async function shown(call: Call, persona: Persona, path: string, accept = "text/html"): Promise<string> {
  const res = await call(persona, path, { accept });
  assert.equal(res.status, 200, `${persona} ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: never cached`);
  const body = await res.text();
  for (const word of NEVER) assert.equal(body.includes(word), false, `${persona} ${path} ${accept}: ${word} never appears`);
  return body;
}
interface Entry { invoiceNumber: string; transferId: string; orgId: string; companyName: string; currencyCode: string; invoiceDate: string; total: string;
  lineCount?: number; status: string; paidOn?: string | null; creditNumber: string | null; creditedOn?: string | null }
interface Page { orgId: string; name: string; invoices: Entry[] }
async function listed(call: Call, persona: Persona, path: string, keys = READER_KEYS): Promise<Page> {
  const body = JSON.parse(await shown(call, persona, path, "application/json")) as Page;
  assert.deepEqual(Object.keys(body).sort(), ["invoices", "name", "orgId"], `${persona} ${path}: the page's fields and no others`);
  for (const entry of body.invoices) assert.deepEqual(Object.keys(entry).sort(), keys, `${persona} ${path}: an invoice's fields and no others`);
  return body;
}

const COMPANY: Record<string, string> = { P: "Sultan Co", C: "Sultan Kids" };
const BILLED: Record<Doc, { org: string; currency: string; total: string; lines: number }> = {
  septemberP: { org: "P", currency: "KWD", total: "4.000", lines: 1 }, septemberC: { org: "C", currency: "KWD", total: "2.500", lines: 1 },
  october: { org: "P", currency: "KWD", total: "3.000", lines: 1 }, credited: { org: "P", currency: "KWD", total: "1.250", lines: 1 },
  toVoid: { org: "P", currency: "KWD", total: "2.750", lines: 1 }, reissued: { org: "P", currency: "KWD", total: "5.555", lines: 1 },
  kidsDollar: { org: "C", currency: "USD", total: "1.500", lines: 1 }, replaced: { org: "P", currency: "KWD", total: "8.888", lines: 1 },
  unlocked: { org: "P", currency: "KWD", total: "6.666", lines: 1 }, outside: { org: "X", currency: "KWD", total: "9.000", lines: 1 },
};
/** An invoice as a reader sees it: the fixture's values, and its dates from its own stored row and credit note. */
async function readerEntry(doc: Doc): Promise<Entry> {
  const { rows: [row] } = await pool.query<{ issued: string; paid: string | null; credit: string | null; credited: string | null }>(
    `SELECT i.invoice_date::text AS issued, (i.paid_at AT TIME ZONE 'Asia/Kuwait')::date::text AS paid, c.credit_number AS credit, c.credit_date::text AS credited
      FROM transfer_invoice i LEFT JOIN transfer_invoice_credit c ON c.invoice_number = i.invoice_number WHERE i.invoice_number = $1`, [no[doc]]);
  const b = BILLED[doc];
  return { invoiceNumber: no[doc], transferId: ids[doc], orgId: b.org, companyName: COMPANY[b.org]!, currencyCode: b.currency, invoiceDate: row!.issued, total: b.total,
    lineCount: b.lines, status: doc.startsWith("september") ? "paid" : "unpaid", paidOn: row!.paid, creditNumber: row!.credit, creditedOn: row!.credited };
}
/** The same invoice as one who may only void sees it. */
const voiderEntry = ({ lineCount: _l, paidOn: _p, creditedOn: _c, ...rest }: Entry): Entry => rest;
/** Newest first: every invoice is issued today, so that is the order the series numbered them in. */
const newestFirst = (entries: Entry[]) => [...entries].sort((a, b) => b.invoiceNumber.localeCompare(a.invoiceNumber));
const STANDING_P: Doc[] = ["septemberP", "october", "credited", "toVoid", "reissued"], STANDING_C: Doc[] = ["septemberC", "kidsDollar"];

/** The text drawn on a PDF's pages, a line per string. */
function pdfText(bytes: Buffer): string[] {
  const raw = bytes.toString("latin1"), out: string[] = [];
  for (const m of raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    const body = m[1]!; let text = body;
    try { text = inflateSync(Buffer.from(body, "latin1")).toString("latin1"); } catch { /* not compressed */ }
    for (const t of text.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)) out.push(t[1]!.replace(/\\([()\\])/g, "$1").replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}
/** One invoice's PDF as `persona`: a no-store attachment named for what it is, with nothing on the NEVER list in its text. */
async function pdf(call: Call, persona: Persona, org: string, number: string, kind: "invoice" | "receipt"): Promise<string[]> {
  const res = await call(persona, `/organization/invoices/${org}/${number}.pdf`, { accept: "*/*" });
  assert.equal(res.status, 200, `${persona} opens ${number}.pdf`);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("content-disposition"), `attachment; filename="studenthub-${kind}-${number}.pdf"`, `${number}: a ${kind}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${number}.pdf: never cached`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(res.headers.get("content-length"), String(bytes.length));
  assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-");
  const text = pdfText(bytes);
  for (const word of NEVER) assert.equal(text.join("\n").includes(word), false, `${number}.pdf: ${word} never appears`);
  return text;
}
/** The row a reader's list shows for an invoice, whole, with its document link. */
function readerRow(e: Entry, base: string, voidable = false): string {
  const status = e.status === "paid" ? `Paid${e.paidOn ? ` on ${longDate(e.paidOn)}` : ""}` : "Unpaid";
  const credit = e.creditNumber ? `, voided by credit note ${e.creditNumber}${e.creditedOn ? ` on ${longDate(e.creditedOn)}` : ""}` : "";
  return `<tr><td>${e.invoiceNumber}</td><td>${e.companyName}</td><td>${e.transferId}</td><td>${longDate(e.invoiceDate)}</td><td>${e.currencyCode} ${e.total}</td><td>${status}${credit}</td>`
    + `<td><a href="${base}/${e.invoiceNumber}.pdf">${e.status === "paid" ? "Receipt" : "Invoice"} (PDF)</a></td>${voidable ? `<td>${voidForm(e, base)}</td>` : ""}</tr>`;
}
const voidForm = (e: Entry, base: string) => e.creditNumber ? ""
  : `<form method="post" action="${base}/${e.invoiceNumber}/void"><label>Reason <input name="reason" required></label> <button>Void with a credit note</button></form>`;

test("COMPANY_INVOICES_ACCEPT_NORMAL a company's owners, finance, StudentHub staff and admins read its invoices, newest first, and open each as an invoice or a receipt; reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const p = await Promise.all(STANDING_P.map(readerEntry)), c = await Promise.all(STANDING_C.map(readerEntry));
  // The owner, staff and admin: every standing invoice of Sultan Co and Sultan Kids, newest first. Never the invoice a
  // relock replaced, the one whose transfer went back to draft, a draft's, or Outside Co's.
  const all = { orgId: "P", name: "Sultan Co", invoices: newestFirst([...p, ...c]) };
  for (const persona of ["owner", "staff", "admin"] as const) assert.deepEqual(await listed(call, persona, P), all, `${persona}: every standing invoice, newest first`);
  // A grant on the company itself does not reach its sub-company; a grant on the sub-company reads only the sub-company.
  assert.deepEqual(await listed(call, "financeSelf", P), { orgId: "P", name: "Sultan Co", invoices: newestFirst(p) }, "finance on Sultan Co itself: Sultan Co only");
  assert.deepEqual(await listed(call, "financeKids", C), { orgId: "C", name: "Sultan Kids", invoices: newestFirst(c) }, "finance on Sultan Kids: Sultan Kids only");
  // The fixture's credit note shows on the invoice it voided.
  const credited = p.find((e) => e.invoiceNumber === no.credited)!;
  assert.equal(credited.creditNumber, no.creditNote, "the credited invoice names its credit note");

  // The owner's HTML, matched on whole rows: the document column, no void column.
  const html = await shown(call, "owner", P);
  assert.ok(html.includes("<main><h1>Invoices</h1><p>Sultan Co: invoices for its transfers and its sub-companies' transfers, newest first.</p>"), "the heading");
  assert.ok(html.includes("<thead><tr><th>Invoice number</th><th>Billed to</th><th>Transfer</th><th>Issue date</th><th>Amount</th><th>Status</th><th>Document</th></tr></thead>"),
    "the owner's columns: a document, no void");
  for (const entry of all.invoices) assert.ok(html.includes(readerRow(entry, P)), `the owner's row for ${entry.invoiceNumber}`);
  assert.equal(html.split("<tr><td>").length - 1, all.invoices.length, "one row per standing invoice");
  assert.equal(html.includes("/void"), false, "the owner is offered no void");

  // mixed reads Sultan Co as its own finance and may void every company as StudentHub finance: Sultan Co's rows have their
  // PDF and a void form; Sultan Kids' rows have a void form only, and in JSON only the fields one who voids may see.
  const mixedJson = JSON.parse(await shown(call, "mixed", P, "application/json")) as Page;
  assert.deepEqual(mixedJson, { orgId: "P", name: "Sultan Co", invoices: newestFirst([...p, ...c.map(voiderEntry)]) }, "mixed: Sultan Co in full, Sultan Kids as one who voids");
  const mixedHtml = await shown(call, "mixed", P);
  assert.ok(mixedHtml.includes("<th>Status</th><th>Document</th><th>Void</th></tr></thead>"), "mixed: a document and a void column");
  for (const e of p) assert.ok(mixedHtml.includes(readerRow(e, P, true)), `mixed: Sultan Co's ${e.invoiceNumber} with its PDF and void form`);
  for (const e of c) {
    const row = `<tr><td>${e.invoiceNumber}</td><td>Sultan Kids</td><td>${e.transferId}</td><td>${longDate(e.invoiceDate)}</td><td>${e.currencyCode} ${e.total}</td>`
      + `<td>${e.status === "paid" ? "Paid" : "Unpaid"}</td><td></td><td>${voidForm(e, P)}</td></tr>`;
    assert.ok(mixedHtml.includes(row), `mixed: Sultan Kids' ${e.invoiceNumber} with no PDF link`);
  }

  // The PDFs: an unpaid invoice with its terms and the bank block; a receipt with its payment date and no bank block; a
  // credited invoice naming its credit note, with no bank block.
  const october = p.find((e) => e.invoiceNumber === no.october)!;
  const invoice = await pdf(call, "owner", "P", no.october, "invoice");
  for (const line of ["Invoice", "Bill to", "Sultan Co", `Invoice number: ${no.october}`, `Transfer number: ${ids.october}`, `Issue date: ${longDate(october.invoiceDate)}`,
    "Payment terms: Due immediately", "Amount due in KWD: 3.000", "For time period: 1 October 2026 to 31 October 2026", "Amount Due for 1 intern", "KWD 3.000",
    "Bank Info", BANK.accountName, BANK.bankName, `IBAN: ${BANK.iban}`, `Account #: ${BANK.accountNumber}`, `Swift: ${BANK.swiftCode}`])
    assert.ok(invoice.includes(line), `the October invoice says ${line}`);
  const septemberP = p.find((e) => e.invoiceNumber === no.septemberP)!;
  const receipt = await pdf(call, "owner", "P", no.septemberP, "receipt");
  for (const line of ["Receipt", `Invoice number: ${no.septemberP}`, `Payment date: ${longDate(septemberP.paidOn!)}`, "Amount paid in KWD: 4.000",
    "No payment is required. This is a confirmation that we have received the requested amount."])
    assert.ok(receipt.includes(line), `the September receipt says ${line}`);
  for (const absent of ["Bank Info", `IBAN: ${BANK.iban}`, "Payment terms: Due immediately"]) assert.equal(receipt.includes(absent), false, `Bank Info never on a receipt: ${absent}`);
  const voided = await pdf(call, "owner", "P", no.credited, "invoice");
  const creditLine = `Voided by credit note ${no.creditNote} on ${longDate(credited.creditedOn!)}`;
  for (const line of [creditLine, "Amount invoiced in KWD: 1.250", `${creditLine}. No payment is required.`]) assert.ok(voided.includes(line), `the credited invoice says ${line}`);
  for (const absent of ["Bank Info", "Payment terms: Due immediately"]) assert.equal(voided.includes(absent), false, `a credited invoice asks for no payment: ${absent}`);
  // Sultan Kids' own finance opens its receipt through its own page; staff open Sultan Kids' from Sultan Co's.
  assert.ok((await pdf(call, "financeKids", "C", no.septemberC, "receipt")).includes("Amount paid in KWD: 2.500"), "Sultan Kids' finance: its receipt");
  assert.ok((await pdf(call, "staff", "P", no.kidsDollar, "invoice")).includes("Amount due in USD: 1.500"), "staff: Sultan Kids' dollar invoice through Sultan Co");
  assert.deepEqual(await snapshot(), stored, "reading the invoices and their PDFs wrote nothing to the eleven watched tables");
});

test("COMPANY_INVOICES_ACCEPT_VOID StudentHub finance sees the void list without documents and voids an unpaid invoice and a paid receipt with credit notes; a repeat answers the same credit note; bad reasons and cross-site posts change nothing", async (t) => {
  const call = await gateway(t);
  const p = await Promise.all(STANDING_P.map(readerEntry)), c = await Promise.all(STANDING_C.map(readerEntry));
  // StudentHub finance: every standing invoice with only the fields needed to void, no PDF link, a form on each standing one.
  assert.deepEqual(await listed(call, "operatorFinance", P, VOIDER_KEYS), { orgId: "P", name: "Sultan Co", invoices: newestFirst([...p, ...c].map(voiderEntry)) },
    "StudentHub finance: the void list");
  const html = await shown(call, "operatorFinance", P);
  assert.ok(html.includes("<thead><tr><th>Invoice number</th><th>Billed to</th><th>Transfer</th><th>Issue date</th><th>Amount</th><th>Status</th><th>Void</th></tr></thead>"),
    "StudentHub finance's columns: a void, no document");
  assert.equal(html.includes(".pdf"), false, "StudentHub finance gets no PDF link");
  for (const e of [...p, ...c]) {
    const row = `<tr><td>${e.invoiceNumber}</td><td>${e.companyName}</td><td>${e.transferId}</td><td>${longDate(e.invoiceDate)}</td><td>${e.currencyCode} ${e.total}</td>`
      + `<td>${e.status === "paid" ? "Paid" : "Unpaid"}${e.creditNumber ? `, voided by credit note ${e.creditNumber}` : ""}</td><td>${voidForm(e, P)}</td></tr>`;
    assert.ok(html.includes(row), `StudentHub finance's row for ${e.invoiceNumber}`);
  }

  const before = await snapshot();
  const post = (path: string, body: string, options: { type?: string; origin?: string; accept?: string } = {}) =>
    call("operatorFinance", path, { method: "POST", body, accept: "application/json", ...options });
  const toVoid = `${P}/${no.toVoid}/void`;
  // Refused before anything is written: a cross-site post, and reasons that are empty, blank, on two lines or over 500
  // characters, or a body that is not an object.
  const crossSite = await post(toVoid, "reason=Billed+twice", { origin: "https://elsewhere.test.invalid" });
  assert.deepEqual([crossSite.status, await crossSite.text()], [403, '{"error":"forbidden"}'], "a cross-site void is forbidden");
  for (const [body, type, error, label] of [
    ["reason=", "application/x-www-form-urlencoded", "invalid_reason", "an empty reason"],
    [JSON.stringify({ reason: "   " }), "application/json", "invalid_reason", "a blank reason"],
    [JSON.stringify({ reason: "a\nb" }), "application/json", "invalid_reason", "a reason on two lines"],
    [JSON.stringify({ reason: "𝔞".repeat(501) }), "application/json", "invalid_reason", "a reason of 501 characters"],
    [JSON.stringify({}), "application/json", "invalid_reason", "no reason"],
    ["[]", "application/json", "invalid_request", "a body that is not an object"],
  ] as const) {
    const res = await post(toVoid, body, { type });
    assert.equal(res.status, 400, `${label}: refused`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), JSON.stringify({ error }), `${label}: ${error}`);
  }
  assert.deepEqual(await snapshot(), before, "a refused void wrote nothing to the eleven watched tables");

  // The form void of the unpaid October invoice goes back to the list; the credit note is stored with the actor and reason.
  const invoiceRow = async (n: string) => (await pool.query("SELECT * FROM transfer_invoice WHERE invoice_number = $1", [n])).rows[0] as Record<string, unknown>;
  const unpaidBefore = await invoiceRow(no.toVoid), paidBefore = await invoiceRow(no.septemberC);
  const dayBefore = await kuwaitToday();
  const form = await post(toVoid, "reason=Billed+twice+in+error", { accept: "text/html" });
  assert.deepEqual([form.status, form.headers.get("location"), form.headers.get("cache-control")], [303, P, "no-store"], "the form post goes back to the list");
  const dayAfter = await kuwaitToday();
  const credits = async (n: string) => (await pool.query(`SELECT credit_number, org_id, currency_code, credit_date::text AS credit_date, total::text AS total, reason, actor_id
    FROM transfer_invoice_credit WHERE invoice_number = $1`, [n])).rows as Array<Record<string, string>>;
  const [first] = await credits(no.toVoid);
  assert.ok(first, "a credit note for the October invoice");
  assert.ok([dayBefore, dayAfter].includes(first.credit_date!), "the credit note is dated the day it was issued");
  assert.deepEqual({ ...first, credit_date: undefined }, { credit_number: first.credit_number, org_id: "P", currency_code: "KWD", credit_date: undefined, total: "2.750",
    reason: "Billed twice in error", actor_id: "ofin" }, "the credit note reverses the invoice in full, with the actor and the reason");
  assert.match(first.credit_number!, /^SH-[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{6,12}$/, "the credit note is numbered in the invoice series");
  assert.ok(first.credit_number! > no.outside, "after every invoice already issued");
  assert.deepEqual(await invoiceRow(no.toVoid), { ...unpaidBefore, deleted: true, void_reason: "credited" }, "the invoice keeps every field and is void as credited");

  // Voiding again answers the first credit note and writes nothing.
  const between = await snapshot();
  const again = await post(toVoid, JSON.stringify({ reason: "Again" }), { type: "application/json" });
  assert.deepEqual([again.status, await again.json()], [200, { kind: "already_credited", creditNumber: first.credit_number }], "voiding again answers the first credit note");
  assert.deepEqual(await snapshot(), between, "a repeat void writes nothing");

  // A paid receipt is credited too, by JSON, with a reason of exactly 500 characters (counted as characters, not UTF-16 units).
  const reason = "𝔞".repeat(500);
  const paid = await post(`${P}/${no.septemberC}/void`, JSON.stringify({ reason }), { type: "application/json" });
  assert.equal(paid.status, 201, "a paid receipt is credited");
  const receipt = await paid.json() as { kind: string; creditNumber: string };
  assert.deepEqual(Object.keys(receipt).sort(), ["creditNumber", "kind"], "the receipt is the outcome and the credit note number only");
  const [second] = await credits(no.septemberC);
  assert.deepEqual({ kind: receipt.kind, creditNumber: receipt.creditNumber, org: second?.org_id, total: second?.total, reason: second?.reason, actor: second?.actor_id },
    { kind: "credited", creditNumber: second?.credit_number, org: "C", total: "2.500", reason, actor: "ofin" }, "a paid receipt is credited, billed to Sultan Kids");
  assert.deepEqual(await invoiceRow(no.septemberC), { ...paidBefore, deleted: true, void_reason: "credited" }, "the receipt stays paid and is void as credited");
  const after = await snapshot();
  for (const table of WATCHED) {
    if (VOID_WRITES.includes(table)) continue;
    assert.equal(after[table], before[table], `${table}: a void leaves it unchanged`);
  }
  assert.equal(Number(after.transfer_invoice_credit!.split(":")[0]), Number(before.transfer_invoice_credit!.split(":")[0]) + 2, "two credit notes, no more");
  assert.equal(after.transfer_invoice!.split(":")[0], before.transfer_invoice!.split(":")[0], "no invoice added or removed");

  // The owner now sees both voided, each with its credit note and date, and the PDF of the unpaid one names it.
  const ownerHtml = await shown(call, "owner", P);
  for (const doc of ["toVoid", "septemberC"] as const) {
    const entry = await readerEntry(doc);
    assert.ok(entry.creditNumber && entry.creditedOn, `${doc}: credited`);
    assert.ok(ownerHtml.includes(readerRow(entry, P)), `the owner's row for ${doc} names its credit note`);
  }
  const text = await pdf(call, "owner", "P", no.toVoid, "invoice");
  const credited = await readerEntry("toVoid");
  assert.ok(text.includes(`Voided by credit note ${first.credit_number} on ${longDate(credited.creditedOn!)}`), "the voided invoice's PDF names its credit note");
  assert.equal(text.includes("Bank Info"), false, "a voided invoice asks for no payment");
  // StudentHub finance's list now offers no form on either.
  const after2 = await shown(call, "operatorFinance", P);
  for (const n of [no.toVoid, no.septemberC]) assert.equal(after2.includes(`${n}/void`), false, `${n}: no void form once credited`);
});

test("COMPANY_INVOICES_ACCEPT_DENIED a recruiter, another company's owner, a person, finance outside its company and anyone on StudentHub itself get the same not found; StudentHub finance never opens a document; only StudentHub finance voids, and only what its list shows; signed out and unknown sessions sign in; each path takes one method", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The not-found answer, pinned once per format from a company that does not exist.
  const missing: Record<string, string> = {};
  for (const [accept, type, bodyText] of [["text/html", "text/html; charset=utf-8", "<main><h1>Not found</h1><p>The page could not be found.</p></main>"],
    ["application/json", "application/json", '{"error":"not_found"}']] as const) {
    const res = await call("owner", "/organization/invoices/missing", { accept });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), type);
    assert.equal(res.headers.get("cache-control"), "no-store");
    missing[accept] = await res.text();
    assert.ok(accept === "text/html" ? missing[accept]!.includes(bodyText) : missing[accept] === bodyText, `the not-found ${accept}`);
  }
  const notFound = async (persona: Persona, path: string, method = "GET", accept = "application/json", body = "x=1") => {
    const res = await call(persona, path, { method, accept, body });
    assert.equal(res.status, 404, `${persona} ${method} ${path} ${accept}`);
    assert.equal(await res.text(), missing[accept], `${persona} ${method} ${path} ${accept}: the same bytes as a company that does not exist`);
  };
  // The list.
  for (const [persona, path] of [["recruiter", P], ["outsideOwner", P], ["person", P], ["financeSelf", C], ["financeKids", P], ["operatorFinanceSelf", P],
    ["owner", "/organization/invoices/X"], ["admin", "/organization/invoices/root"], ["staff", "/organization/invoices/root"],
    ["operatorFinance", "/organization/invoices/root"]] as const) for (const accept of ["text/html", "application/json"]) await notFound(persona, path, "GET", accept);
  // The PDF: StudentHub finance may void but never opens a document; an invoice a relock replaced, one whose transfer went
  // back to draft and another company's are not found through a company's page; a self grant does not open a sub-company's.
  for (const [persona, org, n] of [["operatorFinance", "P", no.october], ["mixed", "P", no.septemberC], ["owner", "P", no.replaced], ["owner", "P", no.unlocked],
    ["owner", "P", no.outside], ["staff", "P", no.outside], ["financeSelf", "P", no.septemberC], ["financeKids", "C", no.october], ["recruiter", "P", no.october],
    ["owner", "P", "SH-2026-13-000001"]] as const) for (const accept of ["text/html", "application/json"]) await notFound(persona, `/organization/invoices/${org}/${n}.pdf`, "GET", accept);
  // The void: no one but StudentHub finance, and StudentHub finance only on an invoice its list shows.
  const reason = "reason=synthetic";
  for (const persona of ["owner", "financeSelf", "staff", "admin", "operatorFinanceSelf", "recruiter", "person"] as const)
    await notFound(persona, `${P}/${no.october}/void`, "POST", "application/json", reason);
  for (const n of [no.unlocked, no.replaced, no.outside]) await notFound("operatorFinance", `${P}/${n}/void`, "POST", "application/json", reason);
  await notFound("operatorFinance", `/organization/invoices/root/${no.october}/void`, "POST", "application/json", reason);
  await notFound("operatorFinance", `${P}/not-a-number/void`, "POST", "application/json", reason);
  // Signed out and unknown sessions are asked to sign in, with the same status and body.
  for (const [path, method, html] of [[P, "GET", "<p>Sign in to see your company&#39;s invoices.</p>"], [`${P}/${no.october}.pdf`, "GET", "<p>Sign in to see your company&#39;s invoices.</p>"],
    [`${P}/${no.october}/void`, "POST", "<p>Sign in to void an invoice.</p>"]] as const) for (const accept of ["text/html", "application/json"]) {
    const signedOut = await call(null, path, { method, accept, body: reason });
    assert.equal(signedOut.status, 401, `signed out ${method} ${path} ${accept}`);
    assert.equal(signedOut.headers.get("cache-control"), "no-store");
    const signIn = await signedOut.text();
    if (accept === "text/html") assert.ok(signIn.includes(html), `signed out ${path}: ${html}`);
    else assert.equal(signIn, '{"error":"unauthorized"}', `signed out ${path}: unauthorized`);
    const unknown = await call("unknown", path, { method, accept, body: reason });
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${method} ${path} ${accept}: the same status and body`);
  }
  // A cross-site void is forbidden before the session is read, for anyone.
  for (const persona of ["operatorFinance", "owner", null] as const) {
    const res = await call(persona, `${P}/${no.october}/void`, { method: "POST", accept: "application/json", body: reason, origin: "https://elsewhere.test.invalid" });
    assert.deepEqual([res.status, await res.text()], [403, '{"error":"forbidden"}'], `${persona ?? "signed out"}: a cross-site void is forbidden`);
  }
  // Each path takes one method, sent as JSON requests, same-origin: the list and the PDF are read only, the void is post only.
  for (const [path, method, allow] of [[P, "POST", "GET"], [P, "DELETE", "GET"], [`${P}/${no.october}.pdf`, "POST", "GET"], [`${P}/${no.october}/void`, "GET", "POST"],
    [`${P}/${no.october}/void`, "PUT", "POST"]] as const) for (const persona of ["owner", "operatorFinance"] as const) {
    const res = await call(persona, path, { method, accept: "application/json", body: reason });
    assert.equal(res.status, 405, `${persona} ${method} ${path}`);
    assert.equal(res.headers.get("allow"), allow, `${method} ${path}: allows ${allow}`);
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the eleven watched tables");
});
