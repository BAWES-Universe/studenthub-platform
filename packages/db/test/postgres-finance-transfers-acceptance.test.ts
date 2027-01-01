import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore, runMigrations } from "@studenthub/db";
import { PostgresTransferInvoiceEffects } from "@studenthub/db/billing";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-18, Finance transfers (/finance/transfers, its detail and line pages).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over
// a freshly migrated PostgreSQL schema of its own, so every company, transfer and grant in it is this suite's and every
// figure is asserted exactly. Transfers move through the pay lane's own lifecycle. Who may read the pages is decided
// only by the real wiring (the central finance gate and per-company settle rule); the suite never stubs it. The pages
// read and never write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/transfers";
const SCHEMA = `transfers_acceptance_${randomUUID().replaceAll("-", "")}`;
/** Older Sultan Co drafts, one a month back from June 2026, so the list runs to a second page (100 a page). */
const EXTRA = 97;
// The tables the transfer pages read: transfers and lines, companies, their names and shops, people and their profiles,
// grants (the finance gate) and sessions.
const READ_TABLES = ["pay_transfers", "pay_transfer_lines", "organizations", "organization_profiles", "organization_stores", "principals",
  "person_profiles", "grants", "login_sessions"] as const;
const ENTRY_KEYS = ["companyName", "companyTotal", "currencyCode", "lineCount", "orgId", "paymentReceivedOn", "periodEnd", "periodStart", "personCount", "status", "transferId"];
const DETAIL_KEYS = [...ENTRY_KEYS, "candidateTotal", "lines", "paidCount", "paidTotal", "version"].sort();
const LINE_KEYS = ["candidateTotal", "companyTotal", "lineId", "paid", "personId", "personName", "storeName"];

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let admin: pg.Pool, pool: pg.Pool, logins: PostgresLoginStore, url: string;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
/** Every transfer the list shows, newest period first. */
const shown: string[] = [];
const ids = {} as Record<"september" | "october" | "novemberDraft" | "decemberCancelled" | "deleted" | "outside", string>;
const lineIds = {} as Record<"amal" | "badr" | "outside", string>;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the pages is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
type Line = readonly [line: string, person: string, org: string, candidate: string, company: string];
async function transfer(company: string, month: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [line, person, org, candidate, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic','{}')`, [line, id, person, shop[org], candidate, total]);
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
  for (const action of actions) assert.equal((await lifecycle.transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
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
  admin = new pg.Pool({ connectionString: BASE_URL });
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const scoped = new globalThis.URL(BASE_URL);
  scoped.searchParams.set("options", `-c search_path=${SCHEMA}`);
  url = scoped.toString();
  pool = new pg.Pool({ connectionString: url });
  await runMigrations(pool);
  logins = new PostgresLoginStore({ connectionString: url });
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
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await transfers();
});
after(async () => {
  await logins?.close?.(); await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end(); }
});

/**
 * Sultan Co: September paid by the company (two lines, Amal at Avenues and Badr at Marina, Amal's line already paid),
 * October locked, a November draft, a December draft cancelled, a July transfer deleted, and EXTRA older drafts. Outside
 * Co has one locked transfer, outside StudentHub.
 */
async function transfers(): Promise<void> {
  const older: string[] = [];
  for (let i = 0; i < EXTRA; i++) {
    const month = new Date(Date.UTC(2026, 5 - i, 1)).toISOString().slice(0, 7);
    older.push(await transfer("P", month, []));
  }
  ids.deleted = await transfer("P", "2026-07", [], "delete");
  lineIds.amal = `line-${randomUUID()}`; lineIds.badr = `line-${randomUUID()}`; lineIds.outside = `line-${randomUUID()}`;
  ids.september = await transfer("P", "2026-09", [[lineIds.badr, "badr", "C", "0.700", "2.500"], [lineIds.amal, "amal", "P", "1.000", "4.000"]], "lock", "payment_received");
  // The paid flag is set by the bank result files in production (their own suites); here it is set directly, as fixture.
  await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE id = $1", [lineIds.amal]);
  ids.october = await transfer("P", "2026-10", [[`line-${randomUUID()}`, "amal", "P", "1.250", "3.000"]], "lock");
  ids.novemberDraft = await transfer("P", "2026-11", [[`line-${randomUUID()}`, "badr", "C", "0.500", "1.000"]]);
  ids.decemberCancelled = await transfer("P", "2026-12", [], "cancel");
  ids.outside = await transfer("X", "2026-11", [[lineIds.outside, "amal", "X", "2.000", "9.000"]], "lock");
  shown.push(ids.decemberCancelled, ids.novemberDraft, ids.october, ids.september, ...older);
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
interface Entry { transferId: string; orgId: string; companyName: string; periodStart: string; periodEnd: string; currencyCode: string; status: string; lineCount: number; personCount: number; companyTotal: string; paymentReceivedOn: string | null }
interface ListJson { transfers: Entry[]; page: number; more: boolean }
async function read<T>(call: Call, path: string): Promise<T> {
  const res = await call("finance", "application/json", "GET", path);
  assert.equal(res.status, 200, `finance reads ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  return await res.json() as T;
}
async function list(call: Call, query = ""): Promise<ListJson> {
  const body = await read<ListJson>(call, PATH + query);
  assert.deepEqual(Object.keys(body).sort(), ["more", "page", "transfers"], `${query || "the list"}: its fields and no others`);
  for (const entry of body.transfers) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "a transfer entry's fields and no others");
  return body;
}

test("TRANSFERS_ACCEPT_NORMAL central Finance reads every StudentHub transfer, its lines and each line exactly, by status and page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The list: 101 transfers, newest period first, 100 then 1; the deleted one and Outside Co's appear nowhere.
  const first = await list(call), second = await list(call, "?page=2");
  assert.deepEqual([first.page, first.more, first.transfers.length, second.page, second.more, second.transfers.length], [1, true, 100, 2, false, 1]);
  const all = [...first.transfers, ...second.transfers];
  assert.deepEqual(all.map((e) => e.transferId), shown, "every transfer once, newest period first, across both pages");
  const at = (id: string) => all.find((e) => e.transferId === id)!;
  const september = at(ids.september);
  assert.match(september.paymentReceivedOn ?? "", /^\d{4}-\d{2}-\d{2}$/, "the September transfer says when payment was received");
  assert.deepEqual([ids.september, ids.october, ids.novemberDraft, ids.decemberCancelled].map((id) => { const e = at(id); return [e.status, e.periodStart, e.periodEnd, e.lineCount, e.personCount, e.companyTotal, e.companyName, e.orgId]; }), [
    ["distributing", "2026-09-01", "2026-09-30", 2, 2, "6.500", "Sultan Co", "P"],
    ["locked", "2026-10-01", "2026-10-31", 1, 1, "3.000", "Sultan Co", "P"],
    ["draft", "2026-11-01", "2026-11-30", 1, 1, "1.000", "Sultan Co", "P"],
    ["cancelled", "2026-12-01", "2026-12-31", 0, 0, "0.000", "Sultan Co", "P"],
  ]);
  assert.deepEqual([at(ids.october).paymentReceivedOn, at(ids.novemberDraft).paymentReceivedOn], [null, null]);

  // Filters: one status each; an empty status is an empty page; anything else is not a page.
  const of = async (status: string) => (await list(call, `?status=${status}`)).transfers.map((e) => e.transferId);
  assert.deepEqual(await of("locked"), [ids.october], "Outside Co's locked transfer is not StudentHub's to settle");
  assert.deepEqual(await of("distributing"), [ids.september]);
  assert.deepEqual(await of("cancelled"), [ids.decemberCancelled]);
  assert.deepEqual(await of("complete"), []);
  assert.deepEqual(await of("draft"), [ids.novemberDraft, ...shown.slice(4)]);
  for (const query of ["?status=deleted", "?page=0", "?page=1&page=2", "?x=1", "?status=draft&status=locked"])
    assert.equal((await call("finance", "application/json", "GET", PATH + query)).status, 404, `${query}: not a page`);

  // The detail: both lines, by person name, with the paid flag; totals are the lines' sums, paid only the paid ones.
  const detail = await read<Record<string, unknown> & { lines: Record<string, unknown>[] }>(call, `${PATH}/${ids.september}`);
  assert.deepEqual(Object.keys(detail).sort(), DETAIL_KEYS);
  for (const line of detail.lines) assert.deepEqual(Object.keys(line).sort(), LINE_KEYS);
  const { version } = (await pool.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id = $1", [ids.september])).rows[0]!;
  assert.deepEqual({ ...detail, lines: undefined }, { ...september, candidateTotal: "1.700", paidTotal: "1.000", paidCount: 1, version, lines: undefined });
  const amal = { lineId: lineIds.amal, personId: "amal", personName: "Amal Synthetic", storeName: "Avenues", candidateTotal: "1.000", companyTotal: "4.000", paid: true };
  const badr = { lineId: lineIds.badr, personId: "badr", personName: "Badr Synthetic", storeName: "Marina", candidateTotal: "0.700", companyTotal: "2.500", paid: false };
  assert.deepEqual(detail.lines, [amal, badr]);
  // One line on its own page, with only the transfer's heading fields.
  const line = await read<unknown>(call, `${PATH}/${ids.september}/lines/${lineIds.badr}`);
  assert.deepEqual(line, { transfer: { transferId: ids.september, orgId: "P", companyName: "Sultan Co", periodStart: "2026-09-01", periodEnd: "2026-09-30", currencyCode: "KWD", status: "distributing" }, line: badr });
  // Not found: Outside Co's transfer and line, the deleted transfer, an unknown id, a line of another transfer, an unknown line.
  for (const path of [`${PATH}/${ids.outside}`, `${PATH}/${ids.outside}/lines/${lineIds.outside}`, `${PATH}/${ids.deleted}`, `${PATH}/${randomUUID()}`,
    `${PATH}/${ids.october}/lines/${lineIds.badr}`, `${PATH}/${ids.september}/lines/line-missing`, `${PATH}/${ids.september}/extra/x`])
    assert.equal((await call("finance", "application/json", "GET", path)).status, 404, `${path}: not found`);

  // The HTML, matched on whole cells.
  const html = await (await call("finance")).text();
  assert.ok(html.includes(`<tr><td><a href="${PATH}/${ids.september}">${longDate("2026-09-01")} to ${longDate("2026-09-30")}</a></td><td>Sultan Co</td><td>2</td><td>KWD 6.500</td><td>Received, paying salaries (payment received ${longDate(september.paymentReceivedOn!)})</td></tr>`), "September row");
  assert.ok(html.includes(`<tr><td><a href="${PATH}/${ids.decemberCancelled}">${longDate("2026-12-01")} to ${longDate("2026-12-31")}</a></td><td>Sultan Co</td><td>0</td><td>KWD 0.000</td><td>Cancelled</td></tr>`), "December row");
  assert.ok(html.includes(`<a href="${PATH}?page=2">Older</a>`), "the next page");
  assert.doesNotMatch(html, /Outside Co|9\.000/, "Outside Co is not on the page");
  const page = await (await call("finance", "text/html", "GET", `${PATH}/${ids.september}`)).text();
  assert.ok(page.includes(`<p>Billed to the company: KWD 6.500. Salaries for 2 people: KWD 1.700. Paid so far: KWD 1.000, 1 of 2 lines.</p>`), "detail totals");
  assert.ok(page.includes(`<tr id="line-${lineIds.amal}"><td>Amal Synthetic</td><td>Avenues</td><td>KWD 1.000</td><td>KWD 4.000</td><td>Paid</td></tr>`), "Amal's paid line");
  assert.ok(page.includes(`<tr id="line-${lineIds.badr}"><td>Badr Synthetic</td><td>Marina</td><td>KWD 0.700</td><td>KWD 2.500</td><td>Not paid yet</td></tr>`), "Badr's unpaid line");
  assert.ok(page.includes(`<a href="/finance/bank-results/transfers/${ids.september}">Bank payments for this transfer</a>`), "the bank payments link");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing");
});

test("TRANSFERS_ACCEPT_DENIED an operator admin or staff without finance, finance on itself only, a company's finance, a person get the same not found; signed out and unknown sessions sign in; Finance may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const path of [PATH, `${PATH}?status=locked`, `${PATH}/${ids.september}`, `${PATH}/${ids.september}/lines/${lineIds.amal}`]) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("finance", accept, "GET", `${PATH}/${randomUUID()}`);
    assert.equal(missing.status, 404);
    const expected = await missing.text();
    for (const persona of ["admin", "staff", "financeSelf", "financeCompany", "person"] as const) {
      const res = await call(persona, accept, "GET", path);
      assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${path} ${accept}: the same bytes as a transfer that does not exist`);
    }
    const signedOut = await call(null, accept, "GET", path);
    assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["finance", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [PATH, `${PATH}/${ids.september}`, `${PATH}/${ids.september}/lines/${lineIds.amal}`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});
