import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore, runMigrations } from "@studenthub/db";
import { PostgresTransferInvoiceReads } from "@studenthub/db/billing";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row O-13, a company's transfers: the transfers imported from the old system
// (/organization/<org>/transfers/earlier and one of them). It is not release verification: the row stays "built" until
// the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// freshly migrated PostgreSQL schema of its own, so every company, earlier transfer and grant in it is this suite's and
// every figure is asserted exactly. The earlier transfers are written straight into the M-5 legacy pay history read model
// (migration 0664) as the importer writes them. Who may read is decided only by the real wiring (the company read rule:
// the company's owners and finance, StudentHub staff and admins, each company of the tree decided on its own). A company
// sees what it was billed, never the person's own amount or id. The pages read and never write: every table they read is
// hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const P = "/organization/P/transfers/earlier", C = "/organization/C/transfers/earlier";
const SCHEMA = `company_earlier_acceptance_${randomUUID().replaceAll("-", "")}`;
/** Older complete Sultan Co transfers with no lines, one a month back from May 2025, so the list runs to a second page. */
const EXTRA = 100;
const READ_TABLES = ["legacy_pay_history_transfers", "legacy_pay_history_children", "legacy_pay_history_lines", "organizations", "organization_profiles",
  "organization_stores", "organization_deletions", "principals", "person_profiles", "grants", "login_sessions"] as const;
const ENTRY_KEYS = ["companyName", "companyTotal", "currencyCode", "legacyTransferId", "lineCount", "orgId", "periodEnd", "periodStart", "personCount", "status"];
const DETAIL_KEYS = [...ENTRY_KEYS, "children", "lines"].sort();
const LINE_KEYS = ["companyName", "companyTotal", "legacyLineId", "orgId", "paid", "personName", "storeName"];
/** The person's side and legacy's own transfer totals: the person's amounts, their ids, settled, Outside Co. None may appear in any answer. */
const NEVER = ["candidateTotal", "personId", "settled", "amal\"", "badr\"", "0.111", "0.222", "0.333", "0.555", "0.444", "7.777", "Elsewhere", "Outside Co"];

type Persona = "owner" | "financeSelf" | "financeKids" | "staff" | "admin" | "operatorFinance" | "recruiter" | "outsideOwner" | "person" | "unknown";
let admin: pg.Pool, pool: pg.Pool, logins: PostgresLoginStore, url: string;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const digest = () => (randomUUID() + randomUUID()).replaceAll("-", "");
/** Sultan Co's tree as its owner sees it, newest period first. */
const tree: string[] = [];

type Line = readonly [line: string, person: string, org: string, candidate: string, company: string, paid: boolean];
async function earlier(id: string, company: string, month: string, status: string, lines: readonly Line[] = [], children: readonly (readonly [id: string, org: string, status: string])[] = []): Promise<string> {
  // Legacy's own transfer totals are stored as 0.444 and 7.777, which no page may show: a company sees the sum of its lines.
  await pool.query(`INSERT INTO legacy_pay_history_transfers(legacy_ref,legacy_transfer_id,org_id,period_start,period_end,currency_code,legacy_status,candidate_total,company_total,digest)
    VALUES('lht:' || $1,$1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD',$4,0.444,7.777,$5)`, [id, company, `${month}-01`, status, digest()]);
  for (const [child, org, childStatus] of children)
    await pool.query("INSERT INTO legacy_pay_history_children(legacy_transfer_id,transfer_ref,org_id,legacy_status) VALUES($1,'lht:' || $2,$3,$4)", [child, id, org, childStatus]);
  for (const [line, person, org, candidate, total, paid] of lines)
    await pool.query(`INSERT INTO legacy_pay_history_lines(legacy_ref,legacy_line_id,transfer_ref,person_id,store_id,org_id,currency_code,candidate_total,company_total,contract_type,paid,settled,arithmetic,digest)
      VALUES('lhl:' || $1,$1,'lht:' || $2,$3,$4,$5,'KWD',$6,$7,'MONTHLY_SALARY',$8,$8,'formula',$9)`, [line, id, person, shop[org], org, candidate, total, paid, digest()]);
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
  // root is StudentHub. Sultan Co (P) sits under it with its sub-company Sultan Kids (C). Outside Co (X) is another company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [org, name] of [["P", "Avenues"], ["C", "Marina"], ["X", "Elsewhere"]] as const) {
    shop[org] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[org], org, name, "a".repeat(64)]);
  }
  const people = { owner: "own", financeSelf: "pfin", financeKids: "cfin", staff: "stf", admin: "adm", operatorFinance: "ofin", recruiter: "rec", outsideOwner: "xown", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"]] as const) await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('own','P','org-owner','subtree'),('pfin','P','finance','self'),('cfin','C','finance','subtree'),
    ('stf','root','staff','subtree'),('adm','root','admin','subtree'),('ofin','root','finance','subtree'),('rec','P','recruiter','subtree'),('xown','X','org-owner','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  await history();
});
after(async () => {
  await logins?.close?.(); await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end(); }
});

/**
 * Sultan Co, as legacy left it: September 2025 complete and split with Sultan Kids (child 9002, still distributing):
 * Amal at Avenues, billed to Sultan Co, and Badr at Marina, billed to Sultan Kids, both paid. October 2025 distributing
 * (Amal, unpaid). Two November 2025 transfers (legacy ids 99 and 100). EXTRA older complete ones. Sultan Kids: its own
 * October 2025 transfer, locked (Badr). Outside Co: one complete transfer.
 */
async function history(): Promise<void> {
  const older: string[] = [];
  for (let i = 0; i < EXTRA; i++) older.push(await earlier(String(5000 + i), "P", new Date(Date.UTC(2025, 4 - i, 1)).toISOString().slice(0, 7), "complete"));
  await earlier("9001", "P", "2025-09", "complete", [["71", "badr", "C", "0.111", "2.500", true], ["70", "amal", "P", "0.222", "4.000", true]], [["9002", "C", "distributing"]]);
  await earlier("9100", "P", "2025-10", "distributing", [["80", "amal", "P", "0.333", "3.000", false]]);
  await earlier("9300", "C", "2025-10", "locked", [["85", "badr", "C", "0.555", "1.750", false]]);
  await earlier("99", "P", "2025-11", "payment_sent");
  await earlier("100", "P", "2025-11", "payment_sent");
  await earlier("7777", "X", "2025-11", "complete", [["90", "amal", "X", "0.111", "9.000", true]]);
  tree.push("100", "99", "9300", "9100", "9001", ...older);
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
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (persona: Persona | null, accept = "text/html", method = "GET", path = P, origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Entry { legacyTransferId: string; orgId: string; companyName: string; periodStart: string; periodEnd: string; currencyCode: string; status: string; lineCount: number; personCount: number; companyTotal: string }
async function read<T>(call: Call, persona: Persona, path: string): Promise<T> {
  const res = await call(persona, "application/json", "GET", path);
  assert.equal(res.status, 200, `${persona} reads ${path}`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const raw = await res.text();
  for (const word of NEVER) assert.equal(raw.includes(word), false, `${persona} ${path}: ${word} never leaves`);
  return JSON.parse(raw) as T;
}
async function list(call: Call, persona: Persona, path = P): Promise<{ entries: Entry[]; page: number; more: boolean }> {
  const body = await read<{ orgId: string; name: string; transfers: Entry[]; page: number; more: boolean }>(call, persona, path);
  assert.deepEqual(Object.keys(body).sort(), ["more", "name", "orgId", "page", "transfers"], `${path}: its fields and no others`);
  for (const entry of body.transfers) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "an earlier transfer's fields and no others");
  return { entries: body.transfers, page: body.page, more: body.more };
}
const ids = (l: { entries: Entry[] }) => l.entries.map((e) => e.legacyTransferId);

test("COMPANY_EARLIER_ACCEPT_NORMAL a company's owners, finance, and StudentHub staff and admins read its earlier transfers and each line's company side, exactly, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // Sultan Co's tree: 105 earlier transfers, 100 then 5. Within a period the larger legacy id is newer. Sultan Kids'
  // share of September is inside Sultan Co's own transfer, so it is not listed again.
  for (const persona of ["owner", "staff", "admin"] as const) {
    const first = await list(call, persona), second = await list(call, persona, `${P}?page=2`);
    assert.deepEqual([first.page, first.more, first.entries.length, second.page, second.more, second.entries.length], [1, true, 100, 2, false, 5], persona);
    assert.deepEqual([...ids(first), ...ids(second)], tree, `${persona}: Sultan Co's and Sultan Kids' earlier transfers, newest period first`);
  }
  const all = [...(await list(call, "owner")).entries, ...(await list(call, "owner", `${P}?page=2`)).entries];
  const at = (id: string) => all.find((e) => e.legacyTransferId === id)!;
  assert.deepEqual(["9001", "9100", "9300", "100"].map((id) => { const e = at(id); return [e.orgId, e.companyName, e.status, e.periodStart, e.periodEnd, e.lineCount, e.personCount, e.companyTotal, e.currencyCode]; }), [
    ["P", "Sultan Co", "complete", "2025-09-01", "2025-09-30", 2, 2, "6.500", "KWD"],
    ["P", "Sultan Co", "distributing", "2025-10-01", "2025-10-31", 1, 1, "3.000", "KWD"],
    ["C", "Sultan Kids", "locked", "2025-10-01", "2025-10-31", 1, 1, "1.750", "KWD"],
    ["P", "Sultan Co", "payment_sent", "2025-11-01", "2025-11-30", 0, 0, "0.000", "KWD"],
  ]);
  // A grant on the company itself does not reach its sub-company: September shows only Sultan Co's own line.
  const self = await list(call, "financeSelf");
  assert.deepEqual(ids(self), tree.filter((id) => id !== "9300").slice(0, 100), "finance on Sultan Co itself: Sultan Co only");
  const selfSeptember = self.entries.find((e) => e.legacyTransferId === "9001")!;
  assert.deepEqual([selfSeptember.lineCount, selfSeptember.personCount, selfSeptember.companyTotal], [1, 1, "4.000"], "only the line billed to Sultan Co");
  // A grant on the sub-company reads only the sub-company: its own transfer, and its share of Sultan Co's September.
  const kids = await list(call, "financeKids", C);
  assert.deepEqual([ids(kids), kids.more], [["9300", "9002"], false], "finance on Sultan Kids: Sultan Kids only");
  assert.deepEqual(kids.entries[1], { legacyTransferId: "9002", orgId: "C", companyName: "Sultan Kids", periodStart: "2025-09-01", periodEnd: "2025-09-30",
    currencyCode: "KWD", status: "distributing", lineCount: 1, personCount: 1, companyTotal: "2.500" }, "Sultan Kids' share, with its own status");

  // One earlier transfer: its entry, the sub-companies the reader sees that shared it, and each line's company side.
  const amal = { legacyLineId: "70", personName: "Amal Synthetic", storeName: "Avenues", orgId: "P", companyName: "Sultan Co", companyTotal: "4.000", paid: true };
  const badr = { legacyLineId: "71", personName: "Badr Synthetic", storeName: "Marina", orgId: "C", companyName: "Sultan Kids", companyTotal: "2.500", paid: true };
  const split = [{ legacyTransferId: "9002", orgId: "C", companyName: "Sultan Kids", status: "distributing" }];
  for (const persona of ["owner", "staff"] as const) {
    const detail = await read<Record<string, unknown> & { lines: Record<string, unknown>[] }>(call, persona, "/organization/P/transfers/earlier/9001");
    assert.deepEqual(Object.keys(detail).sort(), DETAIL_KEYS);
    for (const line of detail.lines) assert.deepEqual(Object.keys(line).sort(), LINE_KEYS);
    assert.deepEqual(detail, { ...at("9001"), children: split, lines: [amal, badr] }, `${persona}: September exactly`);
  }
  assert.deepEqual(await read(call, "financeSelf", `${P}/9001`), { ...selfSeptember, children: [], lines: [amal] }, "finance on Sultan Co itself: its own line, no split");
  assert.deepEqual(await read(call, "financeKids", `${C}/9002`), { ...kids.entries[1], children: [], lines: [badr] }, "Sultan Kids opens its share");
  assert.deepEqual(await read(call, "owner", `${P}/9300`), { ...at("9300"), children: [], lines: [{ legacyLineId: "85", personName: "Badr Synthetic", storeName: "Marina", orgId: "C",
    companyName: "Sultan Kids", companyTotal: "1.750", paid: false }] }, "the owner opens Sultan Kids' own transfer from Sultan Co's page");
  // Not found for a reader of the company, with the same bytes as an earlier transfer that does not exist.
  const missing = await (await call("owner", "application/json", "GET", `${P}/123456`)).text();
  for (const [persona, path] of [["owner", `${P}/7777`], ["owner", `${P}/9002`], ["financeSelf", `${P}/9300`], ["financeKids", `${C}/9001`], ["owner", `${P}/123456`],
    ["owner", `${P}/0`], ["owner", `${P}/abc`], ["owner", `${P}/9001/lines/70`], ["owner", `${P}/lines/70`], ["owner", `${P}/9001?x=1`], ["owner", `${P}/`],
    ["owner", `${P}?page=0`], ["owner", `${P}?page=01`], ["owner", `${P}?page=1&page=2`], ["owner", `${P}?x=1`]] as const)
  {
    const res = await call(persona, "application/json", "GET", path);
    assert.deepEqual([res.status, await res.text()], [404, missing], `${persona} ${path}: the same not found as a transfer that does not exist`);
  }

  // The HTML, matched on whole cells, with nothing of the person's side.
  const htmlOf = async (path: string, persona: Persona = "owner") => {
    const res = await call(persona, "text/html", "GET", path);
    assert.equal(res.status, 200, `${persona} opens ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
    const text = await res.text();
    for (const word of NEVER) assert.equal(text.includes(word), false, `${path}: ${word} never shows`);
    return text;
  };
  const html = await htmlOf(P);
  assert.ok(html.includes(`<tr><td><a href="${P}/9001">${longDate("2025-09-01")} to ${longDate("2025-09-30")}</a></td><td>Sultan Co</td><td>2</td><td>KWD 6.500</td><td>Transfer completed</td></tr>`), "September row");
  assert.ok(html.includes(`<tr><td><a href="${P}/9300">${longDate("2025-10-01")} to ${longDate("2025-10-31")}</a></td><td>Sultan Kids</td><td>1</td><td>KWD 1.750</td><td>Locked</td></tr>`), "Sultan Kids' October row");
  assert.ok(html.includes(`<a href="${P}?page=2">Older</a>`) && !html.includes("Newer"), "the next page");
  assert.ok((await htmlOf(`${P}?page=2`)).includes(`<a href="${P}">Newer</a>`), "back to the first page");
  assert.ok(html.includes("no invoice or payment can be made from them here"), "says the rows are read only");
  assert.doesNotMatch(html, /<form|<button/, "nothing on the page acts");
  const page = await htmlOf(`${P}/9001`);
  assert.ok(page.includes("<p>Amount: KWD 6.500 for 2 people.</p>"), "the amount");
  assert.ok(page.includes("<p>Split with Sultan Kids (Received, paying salaries).</p>"), "the split");
  assert.ok(page.includes("<tr><td>Amal Synthetic</td><td>Avenues</td><td>Sultan Co</td><td>KWD 4.000</td><td>Paid</td></tr>"), "Amal's line");
  assert.ok(page.includes("<tr><td>Badr Synthetic</td><td>Marina</td><td>Sultan Kids</td><td>KWD 2.500</td><td>Paid</td></tr>"), "Badr's line");
  assert.doesNotMatch(page, /<form|<button|invoices\//, "nothing on an earlier transfer acts");
  const kidsPage = await htmlOf(`${C}/9002`, "financeKids");
  assert.ok(kidsPage.includes("<p>Amount: KWD 2.500 for 1 person.</p>") && !kidsPage.includes("Amal"), "Sultan Kids sees only its own line");
  // The company's transfers page links here.
  const native = await htmlOf("/organization/P/transfers");
  assert.ok(native.includes(`<a href="${P}">Earlier transfers (from the old system)</a>`), "the transfers page links to the earlier transfers");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing");
});

test("COMPANY_EARLIER_ACCEPT_DENIED StudentHub finance, a recruiter, another company's owner, a person, a sub-company's finance on the parent and anyone on StudentHub itself get the same not found; signed out and unknown sessions sign in; everyone may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const root = "/organization/root/transfers/earlier";
  const denied = [["operatorFinance", P], ["recruiter", P], ["outsideOwner", P], ["person", P], ["financeKids", P], ["financeSelf", C], ["admin", root], ["staff", root]] as const;
  for (const [persona, base] of denied) for (const path of [base, `${base}?page=2`, `${base}/9001`]) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("owner", accept, "GET", `${P}/123456`);
    assert.equal(missing.status, 404);
    const res = await call(persona, accept, "GET", path);
    assert.equal(res.status, 404, `${persona} ${path} ${accept}`);
    assert.equal(await res.text(), await missing.text(), `${persona} ${path} ${accept}: the same bytes as a transfer that does not exist`);
  }
  for (const path of [P, `${P}/9001`]) for (const accept of ["text/html", "application/json"]) {
    const signedOut = await call(null, accept, "GET", path);
    assert.equal(signedOut.status, 401, `signed out ${path} ${accept}`);
    const signIn = await signedOut.text();
    const unknown = await call("unknown", accept, "GET", path);
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${path} ${accept}`);
  }
  for (const persona of ["owner", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [P, `${P}/9001`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});

test("COMPANY_EARLIER_ACCEPT_VOLUME the company list picks its page before counting lines, and the detail reads lines by transfer, at the size of legacy's history", async () => {
  // Plan shape only, never a time: 6,000 more transfers with 60,000 lines in a schema of their own, ANALYZEd.
  const vol = `${SCHEMA}_vol`;
  await admin.query(`CREATE SCHEMA ${vol}`);
  const scoped = new globalThis.URL(BASE_URL); scoped.searchParams.set("options", `-c search_path=${vol}`);
  const v = new pg.Pool({ connectionString: scoped.toString() });
  try {
    await runMigrations(v);
    await v.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root')");
    await v.query("INSERT INTO principals(id) SELECT 'p' || g FROM generate_series(1, 500) g");
    const store = randomUUID();
    await v.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P','Avenues',$2,$2)", [store, "a".repeat(64)]);
    await v.query(`INSERT INTO legacy_pay_history_transfers(legacy_ref,legacy_transfer_id,org_id,period_start,period_end,currency_code,legacy_status,candidate_total,company_total,digest)
      SELECT 'lht:' || g, g::text, 'P', date '2000-01-01' + g, date '2000-01-01' + g, 'KWD', 'complete', 1, 1, repeat('a', 64) FROM generate_series(1, 6000) g`);
    await v.query(`INSERT INTO legacy_pay_history_lines(legacy_ref,legacy_line_id,transfer_ref,person_id,store_id,org_id,currency_code,candidate_total,company_total,contract_type,paid,settled,arithmetic,digest)
      SELECT 'lhl:' || g, g::text, 'lht:' || (1 + g % 6000), 'p' || (1 + g % 500), $1, 'P', 'KWD', 1, 1, 'MONTHLY_SALARY', true, true, 'formula', repeat('a', 64) FROM generate_series(1, 60000) g`, [store]);
    await v.query("ANALYZE");
    // The real reader's own statements, captured as it runs, with a gate and rule that admit everything (only the plans
    // are under test here; who may read is the two tests above). The reader's own grant and tree queries are on the pool.
    const seen: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const [q, values] = args as [string | { text: string; values?: unknown[] }, unknown[] | undefined];
      if (typeof q === "string") seen.push({ text: q, values: values ?? [] }); else if (q && typeof q === "object" && "text" in q) seen.push({ text: q.text, values: q.values ?? values ?? [] });
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    const reader = new PostgresTransferInvoiceReads({ pool: v, decision: () => true });
    let listed, detail;
    try { listed = await reader.companyEarlierTransfers("fin", "P"); detail = await reader.companyEarlierTransfer("fin", "P", "17"); } finally { pg.Client.prototype.query = original; }
    assert.deepEqual([listed?.transfers.length, listed?.more, listed?.transfers[0]?.legacyTransferId, detail?.lines.length], [100, true, "6000", 10], "the reader ran at volume");
    const lineReads = seen.filter((q) => q.text.includes("legacy_pay_history_lines"));
    assert.equal(lineReads.length, 3, "the list, the detail heading and the detail lines read lines");
    type Node = { "Node Type": string; "Relation Name"?: string; Plans?: Node[] };
    const nodes = (n: Node, path: Node[] = []): [Node, Node[]][] => [[n, path], ...(n.Plans ?? []).flatMap((c) => nodes(c, [...path, n]))];
    for (const mode of ["force_custom_plan", "force_generic_plan"]) {
      const client = await v.connect();
      try {
        // A long-lived pool runs a generic plan once a statement is prepared and reused; both must keep the shape.
        await client.query(`SET plan_cache_mode = ${mode}`);
        for (const [i, q] of lineReads.entries()) {
          // EXPLAIN of a statement with its values plans for those values, so each read is prepared and its plan explained
          // through EXECUTE: under force_generic_plan that is the generic plan a reused statement runs.
          const name = `plan_${mode}_${i}`;
          await client.query(`PREPARE ${name} AS ${q.text}`);
          // EXECUTE takes no bind parameters: each value goes as an untyped literal, which takes the statement's parameter type.
          const literal = (v: unknown): string => v === null || v === undefined ? "NULL"
            : client.escapeLiteral(Array.isArray(v) ? `{${v.map((x) => `"${String(x).replace(/["\\]/g, "\\$&")}"`).join(",")}}` : String(v));
          const plan = (await client.query<{ "QUERY PLAN": [{ Plan: Node }] }>(`EXPLAIN (FORMAT JSON) EXECUTE ${name}(${q.values.map(literal).join(", ")})`)).rows[0]!["QUERY PLAN"][0].Plan;
          const kind = (await client.query<{ generic_plans: string; custom_plans: string }>("SELECT generic_plans::text, custom_plans::text FROM pg_prepared_statements WHERE name = $1", [name])).rows[0]!;
          assert.deepEqual(mode === "force_generic_plan" ? [kind.generic_plans !== "0", kind.custom_plans] : [kind.custom_plans !== "0", kind.generic_plans], [true, "0"],
            `${mode} statement ${i} was explained as a ${mode === "force_generic_plan" ? "generic" : "custom"} plan`);
          await client.query(`DEALLOCATE ${name}`);
          const all = nodes(plan), lineScans = all.filter(([n]) => n["Relation Name"] === "legacy_pay_history_lines");
          assert.ok(lineScans.length > 0, `${mode} statement ${i} reads lines`);
          for (const [n] of lineScans) assert.notEqual(n["Node Type"], "Seq Scan", `${mode} statement ${i}: lines are read by transfer, never by scanning every line`);
          if (i === 0) {
            // The page is chosen from transfers alone: no line is read under the page's limit.
            const limits = all.filter(([n]) => n["Node Type"] === "Limit");
            assert.equal(limits.length, 1, `${mode}: one limit, the page choice`);
            for (const [, path] of lineScans) assert.ok(!path.includes(limits[0]![0]), `${mode}: no line is counted inside the page choice`);
          }
        }
      } finally { client.release(); }
    }
  } finally { await v.end(); await admin.query(`DROP SCHEMA IF EXISTS ${vol} CASCADE`); }
});
