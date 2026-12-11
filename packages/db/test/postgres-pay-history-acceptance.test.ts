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

// Synthetic acceptance evidence for release row C-14, a person's own pay (/pay and one paid line). It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Transfers move through the pay lane's own lifecycle. A person sees only their own lines
// that were paid out (the line is paid and its transfer is distributing or complete), and only their own side: never
// the company's amount, the transfer cost or the note. Nobody, staff and admins included, reads another person's pay
// here. The pages read and never write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/pay";
/** Older paid months for Amal at Avenues, one a month back from July 2026, so the list runs to a second page (ten a page). */
const EXTRA = 10;
// The tables the pages read (lines and transfers, shops, companies and their names) and the sign-in path (people, their
// grants and sessions).
const READ_TABLES = ["pay_transfer_lines", "pay_transfers", "organization_stores", "organizations", "organization_profiles", "principals", "grants", "login_sessions"] as const;
const ENTRY_KEYS = ["companyName", "currencyCode", "lineId", "periodEnd", "periodStart", "status", "storeName", "total"];
/** Only the company's side, another person or the fixture holds these. None may appear in any answer Amal gets. */
const NEVER = ["companyTotal", "company_total", "transferCost", "calculation", "personId", "9.111", "8.222", "7.333", "6.444", "5.555", "4.666", "synthetic-note", "Badr", "3.777"];
const CALC = (hours: string, minutes: number, rate: string) => JSON.stringify({ version: "studenthub.payroll.f2-preview.v1", input: { hours, minutes, rate: { payModel: "hourly", candidateHourlyRate: rate } } });

type Persona = "amal" | "badr" | "nobody" | "admin" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
/** Amal's paid lines, newest first. */
const shown: string[] = [];
const lineIds = {} as Record<"septemberAvenues" | "septemberMarina" | "kids" | "unpaid" | "locked" | "deleted" | "badr", string>;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who reads which line is decided by the real gateway wiring.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
type Line = readonly [line: string, person: string, shop: string, candidate: string, company: string, calculation: string, paid: boolean];
async function transfer(company: string, month: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [line, person, store, candidate, total, calculation] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic-note',$7::jsonb)`, [line, id, person, shop[store], candidate, total, calculation]);
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
  for (const action of actions) {
    // The paid flag is set by the bank result files in production (their own suites); here it is set directly, as
    // fixture, once the company has paid and before the transfer completes.
    assert.equal((await lifecycle.transition({ principalId: "adm", actingAs: false }, id, action)).kind, "changed", action);
    if (action === "payment_received") for (const [line, , , , , , paid] of lines) if (paid) await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE id = $1", [line]);
  }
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
  db = await isolatedImportDatabase(BASE_URL, "c14", (drop) => { dropDb = drop; }, "pay_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM pay_transfer_lines) AS l, (SELECT count(*)::int FROM pay_transfers) AS t")).rows, [{ l: 0, t: 0 }],
    "the suite's own database starts with no transfer and no line");
  // root is StudentHub. Sultan Co (P) sits under it with its sub-company Sultan Kids (C).
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "C", "Marina"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  await pool.query("INSERT INTO principals(id,display_name) VALUES ('amal','Amal Synthetic'),('badr','Badr Synthetic'),('nobody',NULL),('adm',NULL)");
  // An operator admin holds every StudentHub grant there is to hold; it still reads only its own pay here.
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('adm','root','admin','subtree'),('adm','root','finance','subtree'),('adm','root','staff','subtree')");
  for (const [persona, id] of [["amal", "amal"], ["badr", "badr"], ["nobody", "nobody"], ["admin", "adm"]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  await transfers();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Amal: September at Sultan Co, two paid lines (Avenues, 5 h 15 min at 0.250 an hour; Marina, no worked time) in one
 * transfer; Sultan Kids' October, complete and paid (12 h at 0.300); EXTRA older paid months. Not Amal's to see: an
 * unpaid line in September, a paid line of a locked transfer, a paid line of a deleted transfer, and Badr's line.
 */
async function transfers(): Promise<void> {
  for (const key of Object.keys({ septemberAvenues: 0, septemberMarina: 0, kids: 0, unpaid: 0, locked: 0, deleted: 0, badr: 0 }) as (keyof typeof lineIds)[])
    lineIds[key] = `line-${randomUUID()}`;
  const older: string[] = [];
  for (let i = 0; i < EXTRA; i++) {
    const line = `line-${randomUUID()}`;
    await transfer("P", new Date(Date.UTC(2026, 6 - i, 1)).toISOString().slice(0, 7), [[line, "amal", "avenues", "0.100", "4.666", "{}", true]], "lock", "payment_received");
    older.push(line);
  }
  await transfer("P", "2026-09", [
    [lineIds.septemberAvenues, "amal", "avenues", "1.250", "9.111", CALC("5", 15, "0.250"), true],
    [lineIds.septemberMarina, "amal", "marina", "0.900", "8.222", "{}", true],
    [lineIds.unpaid, "amal", "avenues", "0.700", "7.333", "{}", false],
    [lineIds.badr, "badr", "avenues", "3.777", "6.444", "{}", true],
  ], "lock", "payment_received");
  await transfer("C", "2026-10", [[lineIds.kids, "amal", "marina", "2.000", "5.555", CALC("12", 0, "0.300"), true]], "lock", "payment_received", "complete");
  // A paid line of a transfer that is only locked, and a paid line of a transfer later deleted, never count as paid out.
  await transfer("P", "2026-11", [[lineIds.locked, "amal", "avenues", "0.600", "4.666", "{}", false]], "lock");
  await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE id = $1", [lineIds.locked]);
  // The lifecycle deletes only draft, cancelled or locked transfers, so a deleted transfer is never paid out: its line,
  // marked paid while locked, stays hidden.
  await transfer("P", "2026-08", [[lineIds.deleted, "amal", "avenues", "0.500", "4.666", "{}", false]], "lock");
  await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE id = $1", [lineIds.deleted]);
  const gone = (await pool.query<{ id: string }>("SELECT transfer_id AS id FROM pay_transfer_lines WHERE id = $1", [lineIds.deleted])).rows[0]!.id;
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
  assert.equal((await lifecycle.transition({ principalId: "adm", actingAs: false }, gone, "delete")).kind, "changed", "delete");
  // September's two lines share a period, so the line id breaks the tie, highest first.
  shown.push(lineIds.kids, ...[lineIds.septemberAvenues, lineIds.septemberMarina].sort().reverse(), ...older);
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
interface Entry { lineId: string; companyName: string; storeName: string; periodStart: string; periodEnd: string; currencyCode: string; total: string; status: string }
interface Page { page: number; pageCount: number; total: number; entries: Entry[] }
/** A JSON answer: 200, and nothing of the company's side or another person's anywhere in it. */
async function read<T>(call: Call, persona: Persona, path: string): Promise<T> {
  const res = await call(persona, "application/json", "GET", path);
  assert.equal(res.status, 200, `${persona} reads ${path}`);
  const raw = await res.text();
  if (persona === "amal") for (const word of NEVER) assert.equal(raw.includes(word), false, `${path}: ${word} never leaves`);
  return JSON.parse(raw) as T;
}
async function list(call: Call, persona: Persona, query = ""): Promise<Page> {
  const body = await read<Page>(call, persona, PATH + query);
  assert.deepEqual(Object.keys(body).sort(), ["entries", "page", "pageCount", "total"], `${query || "the list"}: its fields and no others`);
  for (const entry of body.entries) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "an entry's fields and no others");
  return body;
}

test("PAY_HISTORY_ACCEPT_NORMAL a person reads their own paid-out lines only, their own side only, exactly, by page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The list: Amal's 13 paid-out lines, newest period first, ten then three; page 3 is past the end and empty.
  const first = await list(call, "amal"), second = await list(call, "amal", "?page=2"), third = await list(call, "amal", "?page=3");
  assert.deepEqual([first.page, first.pageCount, first.total, first.entries.length, second.page, second.entries.length, third.page, third.pageCount, third.entries.length],
    [1, 2, 13, 10, 2, 3, 3, 2, 0]);
  assert.deepEqual([...first.entries, ...second.entries].map((e) => e.lineId), shown, "every paid-out line once, newest period first, across both pages");
  const all = [...first.entries, ...second.entries];
  const at = (id: string) => all.find((e) => e.lineId === id)!;
  const september = { companyName: "Sultan Co", periodStart: "2026-09-01", periodEnd: "2026-09-30", currencyCode: "KWD", status: "paid" };
  const avenues = { lineId: lineIds.septemberAvenues, ...september, storeName: "Avenues", total: "1.250" };
  const marina = { lineId: lineIds.septemberMarina, ...september, storeName: "Marina", total: "0.900" };
  const kids = { lineId: lineIds.kids, companyName: "Sultan Kids", storeName: "Marina", periodStart: "2026-10-01", periodEnd: "2026-10-31", currencyCode: "KWD", total: "2.000", status: "paid" };
  assert.deepEqual([at(lineIds.septemberAvenues), at(lineIds.septemberMarina), at(lineIds.kids)], [avenues, marina, kids]);
  assert.deepEqual(all.slice(3).map((e) => [e.companyName, e.storeName, e.total]), Array.from({ length: EXTRA }, () => ["Sultan Co", "Avenues", "0.100"]));
  // One line: the entry plus the worked time and the person's own hourly rate, when the line came from an hourly contract.
  assert.deepEqual(await read(call, "amal", `${PATH}/${lineIds.septemberAvenues}`), { ...avenues, worked: { hours: "5", minutes: 15, hourlyRate: "0.250" } });
  assert.deepEqual(await read(call, "amal", `${PATH}/${lineIds.kids}`), { ...kids, worked: { hours: "12", minutes: 0, hourlyRate: "0.300" } });
  assert.deepEqual(await read(call, "amal", `${PATH}/${lineIds.septemberMarina}`), { ...marina, worked: null });
  // Not found: an unpaid line, a paid line of a locked or deleted transfer, Badr's line, an unknown or malformed id, an extra segment.
  for (const path of [`${PATH}/${lineIds.unpaid}`, `${PATH}/${lineIds.locked}`, `${PATH}/${lineIds.deleted}`, `${PATH}/${lineIds.badr}`, `${PATH}/line-missing`,
    `${PATH}/${"x".repeat(129)}`, `${PATH}/${lineIds.kids}/extra`])
    assert.equal((await call("amal", "application/json", "GET", path)).status, 404, `${path}: not found`);
  // Pages: anything but a plain positive number is not a page.
  for (const query of ["?page=0", "?page=01", "?page=-1", "?page=x", "?page=1000000"])
    assert.equal((await call("amal", "application/json", "GET", PATH + query)).status, 404, `${query}: not a page`);

  // Each person sees only their own: Badr his one line, a person with no pay and an operator admin nothing.
  assert.deepEqual((await list(call, "badr")).entries.map((e) => e.lineId), [lineIds.badr]);
  for (const persona of ["nobody", "admin"] as const) assert.deepEqual(await list(call, persona), { page: 1, pageCount: 1, total: 0, entries: [] }, `${persona}: no pay`);

  /** An HTML page: 200, not cached, and nothing of the company's side or another person's anywhere in the whole response. */
  const htmlOf = async (path: string) => {
    const res = await call("amal", "text/html", "GET", path);
    assert.equal(res.status, 200, `Amal opens ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
    const text = await res.text();
    for (const word of NEVER) assert.equal(text.includes(word), false, `${path}: ${word} never shows`);
    return text;
  };
  const html = await htmlOf(PATH);
  assert.ok(html.includes(`<tr><td>${longDate("2026-10-01")} to ${longDate("2026-10-31")}</td><td>Sultan Kids</td><td>Marina</td><td>KWD 2.000</td><td>Paid</td><td><a href="${PATH}/${lineIds.kids}">Details</a></td></tr>`), "Sultan Kids' row");
  assert.ok(html.includes(`<tr><td>${longDate("2026-09-01")} to ${longDate("2026-09-30")}</td><td>Sultan Co</td><td>Avenues</td><td>KWD 1.250</td><td>Paid</td><td><a href="${PATH}/${lineIds.septemberAvenues}">Details</a></td></tr>`), "September at Avenues");
  assert.ok(html.includes("<p>Page 1 of 2</p>") && html.includes(`<a href="${PATH}?page=2">Older</a>`), "the next page");
  const older = await htmlOf(`${PATH}?page=2`);
  assert.ok(older.includes("<p>Page 2 of 2</p>") && older.includes(`<a href="${PATH}?page=1">Newer</a>`) && !older.includes(">Older<"), "the last page");
  const detail = await htmlOf(`${PATH}/${lineIds.septemberAvenues}`);
  assert.ok(detail.includes("<dt>Hours worked</dt><dd>5 h 15 min</dd><dt>Hourly rate</dt><dd>KWD 0.250</dd><dt>Amount</dt><dd>KWD 1.250</dd><dt>Status</dt><dd>Paid</dd>"), "the line's worked time, rate and amount");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the eight tables they read");
});

test("PAY_HISTORY_ACCEPT_DENIED another person's line is the same not found as a missing one, for its owner's peers and an operator admin alike; signed out and unknown sessions sign in; everyone may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const accept of ["text/html", "application/json"]) {
    const missing = await call("amal", accept, "GET", `${PATH}/line-missing`);
    assert.equal(missing.status, 404);
    const expected = await missing.text();
    for (const [persona, line] of [["amal", lineIds.badr], ["badr", lineIds.septemberAvenues], ["nobody", lineIds.septemberAvenues], ["admin", lineIds.septemberAvenues], ["admin", lineIds.badr]] as const) {
      const res = await call(persona, accept, "GET", `${PATH}/${line}`);
      assert.equal(res.status, 404, `${persona} ${line} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${accept}: the same bytes as a line that does not exist`);
    }
    for (const path of [PATH, `${PATH}?page=2`, `${PATH}/${lineIds.septemberAvenues}`]) {
      const signedOut = await call(null, accept, "GET", path);
      assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
      const signIn = await signedOut.text();
      const unknown = await call("unknown", accept, "GET", path);
      assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
    }
  }
  // Anyone may only read: a POST (same-origin or cross-site) is refused before any read and stores nothing.
  for (const persona of ["amal", "admin", "nobody"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [PATH, `${PATH}/${lineIds.septemberAvenues}`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the eight tables the pages read");
});
