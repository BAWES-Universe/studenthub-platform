import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { PostgresBankFileBatchStore, PostgresTransferInvoiceEffects, operatorFinanceGate, type BankFileManifest } from "@studenthub/db/billing";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-19, Finance bank files, for the half that is built: the list of
// transfers by bank file stage (/finance/bank-files) and a transfer's prepared bank file manifests
// (/finance/bank-files/transfers/:id). It is not release verification, and it does not cover making, downloading or
// sending a bank file, which are not built. The row stays "open" in the release matrix.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Transfers move through the pay lane's own lifecycle, and manifests are prepared, voided and
// their payees frozen through the pay lane's own bank file store; nothing is written in its final state. Who may read
// the pages is decided only by the real wiring (the central finance gate and per-company settle rule). The pages read
// and never write: the ten watched tables are hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/bank-files";
const prepared = (id: string, query = "") => `${PATH}/transfers/${id}${query}`;
// The tables the pages read (transfers and lines, companies and their names, the gate's grants, sessions, the manifests
// with their voids, their lines and payee freezes), plus the payees' bank details, which the pages must never read out.
const WATCHED = ["pay_transfers", "pay_transfer_lines", "organizations", "organization_profiles", "grants", "login_sessions",
  "pay_bank_file_batches", "pay_bank_file_batch_lines", "pay_bank_file_payee_freezes", "candidate_bank_details"] as const;
/** Payee and line details (October's own line amounts 1.250 and 0.750 among them): a bank files answer carries none of them. */
const IBAN_1 = "KW81CBKU0000000000001234560101", IBAN_2 = "GB82WEST12345698765432";
const NEVER = [IBAN_1, IBAN_2, "Synthetic Payee One", "Synthetic Payee Two", "Amal Synthetic", "Badr Synthetic", "Outside Co", "SYNTKWKW", "L-"];
/**
 * October's line amounts, matched as whole amounts, never inside a longer number or a timestamp: an ISO instant such
 * as "…:21.250Z" holds "1.250" as text, so a bare substring check would fail on such a timestamp about once in ten
 * thousand. Text (HTML or raw JSON) is matched with no digit or point before the amount and no digit after, so a JSON
 * string, a compact JSON number and a table cell all count. A JSON answer is also parsed and every value checked: a
 * number equal to the amount (however it is written, 1.25 or 1.250) or a string holding it as a whole amount.
 */
const NEVER_AMOUNTS = ["1.250", "0.750"];
const amountIn = (text: string, amount: string) => new RegExp(`(?<![0-9.])${amount.replace(".", "\\.")}(?![0-9])`).test(text);
const amountInJson = (value: unknown, amount: string): boolean =>
  typeof value === "number" ? Math.abs(value - Number(amount)) < 1e-9
  : typeof value === "string" ? amountIn(value, amount)
  : Array.isArray(value) ? value.some((item) => amountInJson(item, amount))
  : value !== null && typeof value === "object" ? Object.entries(value).some(([key, item]) => amountIn(key, amount) || amountInJson(item, amount))
  : false;
// The matchers' own checks. Found: a JSON string, a compact JSON number (raw and parsed, written 1.250 or 1.25), table cells.
for (const text of ['{"companyTotal":"1.250"}', '{"amount":1.250}', '{"amount": 1.250}', "<td>1.250 KWD</td>", "<td>KWD 1.250</td>"])
  assert.ok(amountIn(text, "1.250"), `the text matcher finds 1.250 in ${text}`);
for (const text of ['{"companyTotal":"1.250"}', '{"amount":1.250}', '{"amount":1.25}', '{"lines":[{"total":1.25}]}'])
  assert.ok(amountInJson(JSON.parse(text), "1.250"), `the JSON matcher finds 1.250 in ${text}`);
// Not found: a timestamp, a longer number, another amount.
for (const text of ['{"preparedAt":"2026-12-17T03:53:21.250Z"}', '{"n":11.250}', '{"n":"1.2505"}', '{"n":1.2501}', '{"n":"21.250"}'])
  assert.ok(!amountIn(text, "1.250") && !amountInJson(JSON.parse(text), "1.250"), `neither matcher finds 1.250 in ${text}`);
const BANK = "00000000-0000-4000-8000-0000000000a1";
/** Earlier manifests of October, each prepared and then voided in error, so its prepared files run to a second page (20 a page). */
const EARLIER = 21;

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const ids = {} as Record<"august" | "september" | "october" | "novemberKids" | "decemberDraft" | "julyDeleted" | "outside", string>;
/** October's manifests, oldest first: EARLIER voided in error, then the live one with its payees frozen. */
const october: BankFileManifest[] = [];
let july: BankFileManifest;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the pages is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
const batches = () => new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date());
const version = async (id: string) => (await pool.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id = $1", [id])).rows[0]!.version;
type Line = readonly [person: string, org: string, candidate: string, company: string];
async function transfer(company: string, month: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = `T-${randomUUID()}`;
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [person, org, candidate, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic','{}')`, [`L-${randomUUID()}`, id, person, shop[org], candidate, total]);
  await act(id, ...actions);
  return id;
}
async function act(id: string, ...actions: TransferAction[]) {
  for (const action of actions) assert.equal((await lifecycle().transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
}
async function prepare(id: string): Promise<BankFileManifest> {
  const result = await batches().prepare("fin", id, await version(id), randomUUID());
  return result.kind === "prepared" ? result.manifest : assert.fail(JSON.stringify(result));
}

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "a19", (drop) => { dropDb = drop; }, "bank_files_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM pay_transfers) AS t, (SELECT count(*)::int FROM pay_bank_file_batches) AS b")).rows,
    [{ g: 0, t: 0, b: 0 }], "the suite's own database starts with no grant, no transfer and no manifest");
  // root is StudentHub. Sultan Co (P) and its sub-company Sultan Kids (C) sit under it. Outside Co (X) is outside StudentHub.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal',NULL)");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [org, name] of [["P", "Avenues"], ["C", "Marina"], ["X", "Elsewhere"]] as const) {
    shop[org] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[org], org, name, "a".repeat(64)]);
  }
  const people = { finance: "fin", admin: "adm", staff: "stf", financeSelf: "fself", financeCompany: "fco", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"]] as const) await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('adm','root','admin','subtree'),
    ('stf','root','staff','subtree'),('fself','root','finance','self'),('fco','P','finance','subtree')`);
  // The payees' own bank details (synthetic, published test IBANs), which the live manifest's payee freeze copies.
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'bank','Synthetic Bank','synthetic bank','active',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  await pool.query(`INSERT INTO catalogue_bank_payment_details(bank_id,swift_code,iban_bank_code,abk_code,transfer_type,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'SYNTKWKW','CBKU','7','local',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  for (const [person, iban, name] of [["amal", IBAN_1, "Synthetic Payee One"], ["badr", IBAN_2, "Synthetic Payee Two"]])
    await pool.query("INSERT INTO candidate_bank_details(principal_id,bank_id,iban,beneficiary_name) VALUES($1,$2,$3,$4)", [person, BANK, iban, name]);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await fixture();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Sultan Co: August received and being paid out, September sent to the bank, October locked (waiting for a file, two
 * lines, EARLIER manifests prepared and voided in error, then a live one with its payees frozen), a December draft, and a
 * July transfer prepared and then deleted. Sultan Kids: November locked, with no manifest. Outside Co: one locked
 * transfer, outside StudentHub (StudentHub's Finance can't prepare it, so it has no manifest).
 */
async function fixture(): Promise<void> {
  ids.august = await transfer("P", "2026-08", [["amal", "P", "1.000", "4.000"]], "lock", "payment_received");
  ids.september = await transfer("P", "2026-09", [["badr", "C", "0.700", "2.500"]], "lock", "payment_sent");
  ids.october = await transfer("P", "2026-10", [["amal", "P", "1.250", "3.000"], ["badr", "C", "0.750", "1.500"]], "lock");
  for (let i = 0; i < EARLIER; i++) {
    const m = await prepare(ids.october);
    const voided = await batches().void("fin", m.batchId, randomUUID());
    october.push(voided.kind === "voided" ? voided.manifest : assert.fail(JSON.stringify(voided)));
  }
  const live = await prepare(ids.october);
  assert.equal((await batches().freezePayees("fin", live.batchId, randomUUID())).kind, "frozen", "the live manifest's payees freeze");
  october.push(live);
  ids.novemberKids = await transfer("C", "2026-11", [["amal", "C", "0.500", "1.000"]], "lock");
  ids.decemberDraft = await transfer("P", "2026-12", [["badr", "P", "0.300", "0.600"]]);
  ids.julyDeleted = await transfer("P", "2026-07", [["amal", "P", "0.900", "1.800"]], "lock");
  july = await prepare(ids.julyDeleted);
  await act(ids.julyDeleted, "delete");
  ids.outside = await transfer("X", "2026-11", [["amal", "X", "2.000", "9.000"]], "lock");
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
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** Finance's 200 answer, read whole: never cached, and none of the payee or line details anywhere in it. */
async function shown(call: Call, path: string, accept = "text/html"): Promise<string> {
  const res = await call("finance", path, accept);
  assert.equal(res.status, 200, `finance ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: never cached`);
  const body = await res.text();
  for (const word of NEVER) assert.equal(body.includes(word), false, `${path} ${accept}: ${word} never appears`);
  for (const amount of NEVER_AMOUNTS) assert.equal(amountIn(body, amount), false, `${path} ${accept}: ${amount} never appears`);
  if (accept === "application/json") {
    const parsed: unknown = JSON.parse(body);
    for (const amount of NEVER_AMOUNTS) assert.equal(amountInJson(parsed, amount), false, `${path} ${accept}: ${amount} is no JSON value`);
  }
  return body;
}
const KUWAIT_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuwait", dateStyle: "long", timeStyle: "short" });
/** The row a manifest gets, from that manifest's own stored instants. */
async function manifestRow(m: BankFileManifest): Promise<string> {
  const { rows: [r] } = await pool.query<{ prepared_at: Date; voided_at: Date | null; reason: string | null; frozen_at: Date | null; payees: number | null }>(
    `SELECT b.prepared_at, b.voided_at, b.void_reason AS reason, f.frozen_at, f.payee_count AS payees FROM pay_bank_file_batches b
      LEFT JOIN pay_bank_file_payee_freezes f ON f.batch_id = b.id WHERE b.id = $1`, [m.batchId]);
  const at = (d: Date) => KUWAIT_TIME.format(d);
  const state = r!.voided_at ? `Voided on ${at(r!.voided_at)}: prepared in error` : "Live";
  const payees = r!.frozen_at ? `Frozen on ${at(r!.frozen_at)} (${r!.payees})` : "Not frozen";
  return `<tr><td>${at(r!.prepared_at)}</td><td>${m.transferVersion}</td><td>${m.lineCount}</td><td>${m.candidateTotal} KWD</td>`
    + `<td><code>${m.manifestSha256.slice(0, 12)}</code></td><td>${state}</td><td>${payees}</td><td>Not set</td></tr>`;
}
interface Summary { batchId: string; transferVersion: number; lineCount: number; candidateTotal: string; currencyCode: string; manifestSha256: string;
  preparedAt: string; voided: { reason: string; at: string } | null; payees: { payeeCount: number; frozenAt: string } | null; facts: unknown }

test("BANK_FILES_ACCEPT_NORMAL central Finance reads the transfers by bank file stage and each transfer's prepared files, newest first, by page, with no payee or line detail; reading leaves the ten watched tables unchanged", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();

  // The list, by stage: waiting is locked, sent is payment sent, paying is received. Newest period first. The draft, the
  // deleted transfer and Outside Co's appear on none.
  const stage = async (query: string) => {
    const body = JSON.parse(await shown(call, PATH + query, "application/json")) as { stage: string; page: number; more: boolean; transfers: Array<Record<string, unknown>> };
    return [body.stage, body.page, body.more, body.transfers.map((e) => [e.transferId, e.status, e.companyName, e.lineCount, e.personCount])];
  };
  assert.deepEqual(await stage(""), ["waiting", 1, false, [[ids.novemberKids, "locked", "Sultan Kids", 1, 1], [ids.october, "locked", "Sultan Co", 2, 2]]], "waiting: November then October");
  assert.deepEqual(await stage("?stage=waiting"), await stage(""), "waiting is the default stage");
  assert.deepEqual(await stage("?stage=sent"), ["sent", 1, false, [[ids.september, "payment_sent", "Sultan Co", 1, 1]]], "sent: September");
  assert.deepEqual(await stage("?stage=paying"), ["paying", 1, false, [[ids.august, "distributing", "Sultan Co", 1, 1]]], "paying: August");
  assert.deepEqual(await stage("?stage=paying&page=2"), ["paying", 2, false, []], "a page past the end is empty");

  // The list's HTML, matched on whole rows.
  const list = await shown(call, PATH);
  const row = (id: string, start: string, end: string, company: string, people: number, lines: number) =>
    `<tr><td><a href="/finance/transfers/${id}">${longDate(start)} to ${longDate(end)}</a></td><td>${company}</td><td>${people}</td><td>${lines}</td><td>KWD</td>`
    + `<td><a href="/finance/bank-results/transfers/${id}">Bank payments</a></td><td><a href="${prepared(id)}">Prepared files</a></td></tr>`;
  assert.ok(list.includes(`<caption>Waiting for a bank file</caption>`), "the waiting caption");
  assert.ok(list.includes(`<tbody>${row(ids.novemberKids, "2026-11-01", "2026-11-30", "Sultan Kids", 1, 1)}${row(ids.october, "2026-10-01", "2026-10-31", "Sultan Co", 2, 2)}</tbody>`), "the two waiting rows, whole");
  assert.ok(list.includes(`<a href="${PATH}" aria-current="page">Waiting for a bank file</a> · <a href="${PATH}?stage=sent">Sent to the bank</a> · <a href="${PATH}?stage=paying">Received, paying salaries</a>`), "the stage tabs");
  assert.ok(list.includes("<p>Making and downloading a bank file isn't switched on yet: each bank's file format and the approval steps still need to be confirmed. "), "it says files can't be made yet");

  // October's prepared files: 22 manifests, newest first, 20 then 2; the live one first, its payees frozen for two people.
  const page = async (query = "") => JSON.parse(await shown(call, prepared(ids.october, query), "application/json")) as { transferId: string; transferDeleted: boolean; next: string | null; manifests: Summary[] };
  const first = await page();
  const newest = [...october].reverse();
  assert.deepEqual([first.transferId, first.transferDeleted, first.manifests.length, first.next], [ids.october, false, 20, newest[19]!.batchId], "the first page and its cursor");
  const second = await page(`?after=${first.next}`);
  assert.deepEqual([second.transferDeleted, second.manifests.length, second.next], [false, 2, null], "the second page ends the list");
  const all = [...first.manifests, ...second.manifests];
  assert.deepEqual(all.map((m) => m.batchId), newest.map((m) => m.batchId), "every manifest once, newest first, across both pages");
  for (const m of all) assert.deepEqual(Object.keys(m).sort(), ["batchId", "candidateTotal", "currencyCode", "facts", "lineCount", "manifestSha256", "payees", "preparedAt", "transferVersion", "voided"], "a summary's fields and no others");
  const live = all[0]!;
  assert.deepEqual([live.lineCount, live.candidateTotal, live.currencyCode, live.manifestSha256, live.voided, live.payees?.payeeCount, live.facts],
    [2, "2.000", "KWD", october.at(-1)!.manifestSha256, null, 2, null], "the live manifest: two lines, 2.000, payees frozen for two, no file facts");
  for (const m of all.slice(1)) assert.deepEqual([m.voided?.reason, m.payees, m.facts], ["prepared_in_error", null, null], `${m.batchId}: voided in error`);

  // The HTML: the newest page's first two rows whole, the older link, then the second page's rows and the newest link.
  const html = await shown(call, prepared(ids.october));
  assert.ok(html.includes(`<tbody>${await manifestRow(newest[0]!)}${await manifestRow(newest[1]!)}`), "the live manifest, then the newest voided one, whole");
  assert.ok(html.includes(`<a href="${prepared(ids.october, `?after=${first.next}`)}">Older</a>`), "the older page");
  assert.ok(!html.includes(">Newest</a>"), "no newest link on the newest page");
  const older = await shown(call, prepared(ids.october, `?after=${first.next}`));
  assert.ok(older.includes(`<tbody>${await manifestRow(newest[20]!)}${await manifestRow(newest[21]!)}</tbody>`), "the two oldest, whole");
  assert.ok(older.includes(`<a href="${prepared(ids.october)}">Newest</a>`) && !older.includes(">Older</a>"), "back to the newest, no older page");

  // A transfer with no manifest, and the deleted July transfer, kept as history and said to be deleted.
  assert.ok((await shown(call, prepared(ids.september))).includes("<p>No file has been prepared for this transfer.</p>"), "September has none");
  const deleted = JSON.parse(await shown(call, prepared(ids.julyDeleted), "application/json")) as { transferDeleted: boolean; manifests: Summary[]; next: null };
  assert.deepEqual([deleted.transferDeleted, deleted.manifests.map((m) => m.batchId), deleted.next], [true, [july.batchId], null], "the deleted transfer's manifest, as history");
  assert.ok((await shown(call, prepared(ids.julyDeleted))).includes("<p><strong>This transfer was deleted.</strong> Its prepared files are kept here as history.</p>"), "says it was deleted");

  // Not found for Finance: Outside Co's transfer, an unknown transfer, a cursor of another transfer's manifest, an unknown cursor.
  for (const path of [prepared(ids.outside), prepared(`T-${randomUUID()}`), prepared(ids.october, `?after=${july.batchId}`), prepared(ids.october, `?after=${randomUUID()}`)]) {
    const res = await call("finance", path, "application/json");
    assert.deepEqual([res.status, await res.text()], [404, JSON.stringify({ error: "not_found" })], `${path}: not found`);
  }
  assert.deepEqual(await snapshot(), stored, "reading the pages left the ten watched tables unchanged");
});

test("BANK_FILES_ACCEPT_DENIED an operator admin or staff without finance, finance on itself only, a company's own finance and a person get the same not found; bad queries are not found; signed out and unknown sessions get 401; other methods get 405; the ten watched tables are unchanged", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const accept of ["text/html", "application/json"]) {
    const html = accept === "text/html";
    // Each refusal's format is asserted: an HTML page saying why, or a JSON error object, never cached.
    const format = (res: Response, body: string, title: string, message: string, error: string, label: string) => {
      assert.equal(res.headers.get("cache-control"), "no-store", `${label}: never cached`);
      if (html) {
        assert.match(res.headers.get("content-type") ?? "", /^text\/html/, `${label}: an HTML page`);
        assert.ok(body.includes(`<main><h1>${title}</h1><p>${message}</p></main>`), `${label}: the HTML page says "${message}"`);
      } else {
        assert.equal(res.headers.get("content-type"), "application/json", `${label}: JSON`);
        assert.equal(body, JSON.stringify({ error }), `${label}: the JSON error ${error}`);
      }
    };
    const missing = await call("finance", prepared(`T-${randomUUID()}`), accept);
    assert.equal(missing.status, 404);
    const expected = await missing.text();
    format(missing, expected, "Not found", "This page does not exist.", "not_found", `an unknown transfer ${accept}`);
    for (const path of [PATH, `${PATH}?stage=sent`, prepared(ids.october), prepared(ids.october, `?after=${october[0]!.batchId}`)]) {
      for (const persona of ["admin", "staff", "financeSelf", "financeCompany", "person"] as const) {
        const res = await call(persona, path, accept);
        assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
        assert.equal(await res.text(), expected, `${persona} ${path} ${accept}: the same bytes as a transfer that does not exist`);
      }
      const signedOut = await call(null, path, accept);
      assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
      const signIn = await signedOut.text();
      format(signedOut, signIn, "Sign in", "Sign in to see bank files.", "unauthorized", `signed out ${path} ${accept}`);
      const unknown = await call("unknown", path, accept);
      assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}: the same status and body as signed out`);
    }
    // Bad queries and paths are not found, even for Finance, with the same bytes.
    for (const path of [`${PATH}?stage=draft`, `${PATH}?page=0`, `${PATH}?stage=sent&stage=paying`, `${PATH}?x=1`, `${PATH}/transfers`, `${PATH}/other`,
      prepared(ids.october, "?after=not-a-batch"), prepared(ids.october, `?after=${october[0]!.batchId}&after=${october[1]!.batchId}`), prepared(ids.october, "?page=2"),
      `${PATH}/transfers/%E0%A4%A`, `${PATH}/transfers/${ids.october}/extra`]) {
      const res = await call("finance", path, accept);
      assert.deepEqual([res.status, await res.text()], [404, expected], `${path} ${accept}: not found`);
    }
  }
  // The pages only read: other methods, same-origin or cross-site, get 405 with Allow: GET, before any read.
  for (const persona of ["finance", "person"] as const) for (const method of ["POST", "PUT", "DELETE"]) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [PATH, prepared(ids.october)]) {
      const res = await call(persona, path, "application/json", method, origin);
      assert.deepEqual([res.status, res.headers.get("allow")], [405, "GET"], `${persona} ${method} ${path} from ${origin}`);
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call changed the ten watched tables");
});
