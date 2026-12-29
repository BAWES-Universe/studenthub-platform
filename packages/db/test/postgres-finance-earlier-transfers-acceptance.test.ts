import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore, runMigrations } from "@studenthub/db";
import { PostgresFinanceLegacyTransferReads } from "@studenthub/db/billing";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-18, Finance transfers: the transfers imported from the old system
// (/finance/transfers/earlier and its detail pages). It is not release verification: the row stays "built" until the
// separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// freshly migrated PostgreSQL schema of its own, so every company, earlier transfer and grant in it is this suite's and
// every figure is asserted exactly. The earlier transfers are written straight into the M-5 legacy pay history read
// model (migration 0664) as the importer writes them; the importer's own suites prove how they get there. Who may read
// the pages is decided only by the real wiring (the central finance gate and per-company rule); the suite never stubs
// it. The pages read and never write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/transfers/earlier";
const SCHEMA = `earlier_transfers_acceptance_${randomUUID().replaceAll("-", "")}`;
/** Older complete Sultan Co transfers with no lines, one a month back from May 2025, so the list runs to a second page. */
const EXTRA = 100;
const READ_TABLES = ["legacy_pay_history_transfers", "legacy_pay_history_children", "legacy_pay_history_lines", "organizations",
  "organization_profiles", "organization_stores", "principals", "person_profiles", "grants", "login_sessions", "pay_transfers"] as const;
const ENTRY_KEYS = ["candidateTotal", "companyName", "companyTotal", "currencyCode", "legacyTransferId", "lineCount", "orgId", "periodEnd", "periodStart", "personCount", "status"];
const DETAIL_KEYS = [...ENTRY_KEYS, "children", "lines"].sort();
const LINE_KEYS = ["candidateTotal", "companyName", "companyTotal", "legacyLineId", "orgId", "paid", "personId", "personName", "settled", "storeName"];

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let admin: pg.Pool, pool: pg.Pool, logins: PostgresLoginStore, url: string;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const digest = () => (randomUUID() + randomUUID()).replaceAll("-", "");
/** Every earlier transfer the list shows, newest period first. */
const shown: string[] = [];

type Line = readonly [line: string, person: string, org: string, candidate: string, company: string, paid: boolean, settled: boolean];
async function earlier(id: string, company: string, month: string, status: string, candidate: string, total: string, lines: readonly Line[] = [],
  children: readonly (readonly [id: string, org: string, status: string])[] = []): Promise<string> {
  await pool.query(`INSERT INTO legacy_pay_history_transfers(legacy_ref,legacy_transfer_id,org_id,period_start,period_end,currency_code,legacy_status,candidate_total,company_total,digest)
    VALUES('lht:' || $1,$1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD',$4,$5,$6,$7)`, [id, company, `${month}-01`, status, candidate, total, digest()]);
  for (const [child, org, childStatus] of children)
    await pool.query("INSERT INTO legacy_pay_history_children(legacy_transfer_id,transfer_ref,org_id,legacy_status) VALUES($1,'lht:' || $2,$3,$4)", [child, id, org, childStatus]);
  for (const [line, person, org, lineCandidate, lineCompany, paid, settled] of lines)
    await pool.query(`INSERT INTO legacy_pay_history_lines(legacy_ref,legacy_line_id,transfer_ref,person_id,store_id,org_id,currency_code,candidate_total,company_total,contract_type,paid,settled,arithmetic,digest)
      VALUES('lhl:' || $1,$1,'lht:' || $2,$3,$4,$5,'KWD',$6,$7,'MONTHLY_SALARY',$8,$9,'formula',$10)`, [line, id, person, shop[org], org, lineCandidate, lineCompany, paid, settled, digest()]);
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
  await history();
});
after(async () => {
  await logins?.close?.(); await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end(); }
});

/**
 * Sultan Co, as legacy left it: September 2025 complete and split with Sultan Kids (two lines, Amal at Avenues paid and
 * settled, Badr at Marina paid while Sultan Kids' share was still distributing), October 2025 distributing (one line, not
 * paid), two November 2025 transfers (legacy ids 99 and 100, so the larger id is the newer), December 2025 locked with no
 * lines, and EXTRA older complete ones. Outside Co has one complete transfer, outside StudentHub.
 */
async function history(): Promise<void> {
  const older: string[] = [];
  for (let i = 0; i < EXTRA; i++) older.push(await earlier(String(5000 + i), "P", new Date(Date.UTC(2025, 4 - i, 1)).toISOString().slice(0, 7), "complete", "0.000", "0.000"));
  await earlier("9001", "P", "2025-09", "complete", "1.700", "6.500",
    [["71", "badr", "C", "0.700", "2.500", true, false], ["70", "amal", "P", "1.000", "4.000", true, true]], [["9002", "C", "distributing"]]);
  await earlier("9100", "P", "2025-10", "distributing", "1.250", "3.000", [["80", "amal", "P", "1.250", "3.000", false, false]]);
  await earlier("99", "P", "2025-11", "payment_sent", "0.000", "0.000");
  await earlier("100", "P", "2025-11", "payment_sent", "0.000", "0.000");
  await earlier("9200", "P", "2025-12", "locked", "0.000", "0.000");
  await earlier("7777", "X", "2025-11", "complete", "2.000", "9.000", [["90", "amal", "X", "2.000", "9.000", true, true]]);
  shown.push("9200", "100", "99", "9100", "9001", ...older);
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
interface Entry { legacyTransferId: string; orgId: string; companyName: string; periodStart: string; periodEnd: string; currencyCode: string; status: string; candidateTotal: string; companyTotal: string; lineCount: number; personCount: number }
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
  for (const entry of body.transfers) assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS, "an earlier transfer's fields and no others");
  return body;
}

test("EARLIER_TRANSFERS_ACCEPT_NORMAL central Finance reads every StudentHub earlier transfer, its split and each line exactly, by status and page, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  // The list: 105 earlier transfers, newest period first (the larger legacy id first within a period), 100 then 5;
  // Outside Co's appears nowhere.
  const first = await list(call), second = await list(call, "?page=2");
  assert.deepEqual([first.page, first.more, first.transfers.length, second.page, second.more, second.transfers.length], [1, true, 100, 2, false, 5]);
  const all = [...first.transfers, ...second.transfers];
  assert.deepEqual(all.map((e) => e.legacyTransferId), shown, "every earlier transfer once, newest period first, across both pages");
  const at = (id: string) => all.find((e) => e.legacyTransferId === id)!;
  assert.deepEqual(["9001", "9100", "100", "9200"].map((id) => { const e = at(id); return [e.status, e.periodStart, e.periodEnd, e.lineCount, e.personCount, e.candidateTotal, e.companyTotal, e.companyName, e.orgId, e.currencyCode]; }), [
    ["complete", "2025-09-01", "2025-09-30", 2, 2, "1.700", "6.500", "Sultan Co", "P", "KWD"],
    ["distributing", "2025-10-01", "2025-10-31", 1, 1, "1.250", "3.000", "Sultan Co", "P", "KWD"],
    ["payment_sent", "2025-11-01", "2025-11-30", 0, 0, "0.000", "0.000", "Sultan Co", "P", "KWD"],
    ["locked", "2025-12-01", "2025-12-31", 0, 0, "0.000", "0.000", "Sultan Co", "P", "KWD"],
  ]);

  // Filters: one legacy status each; anything else is not a page.
  const of = async (status: string) => (await list(call, `?status=${status}`)).transfers.map((e) => e.legacyTransferId);
  assert.deepEqual(await of("locked"), ["9200"]);
  assert.deepEqual(await of("payment_sent"), ["100", "99"]);
  assert.deepEqual(await of("distributing"), ["9100"]);
  assert.deepEqual(await of("complete"), ["9001", ...shown.slice(5, 104)], "Outside Co's complete transfer is not StudentHub's");
  assert.deepEqual((await list(call, "?status=complete&page=2")).transfers.map((e) => e.legacyTransferId), shown.slice(104), "the 101st complete transfer is on page 2");
  assert.equal(shown.slice(104).length, 1);
  for (const query of ["?status=draft", "?status=cancelled", "?page=0", "?page=01", "?page=1&page=2", "?x=1", "?status=locked&status=complete"])
    assert.equal((await call("finance", "application/json", "GET", PATH + query)).status, 404, `${query}: not a page`);

  // The detail: its split and both lines, by person name, billed to their own company, with legacy's paid and settled.
  const detail = await read<Record<string, unknown> & { lines: Record<string, unknown>[] }>(call, "/finance/transfers/earlier/9001");
  assert.deepEqual(Object.keys(detail).sort(), DETAIL_KEYS);
  for (const line of detail.lines) assert.deepEqual(Object.keys(line).sort(), LINE_KEYS);
  const amal = { legacyLineId: "70", personId: "amal", personName: "Amal Synthetic", storeName: "Avenues", orgId: "P", companyName: "Sultan Co", candidateTotal: "1.000", companyTotal: "4.000", paid: true, settled: true };
  const badr = { legacyLineId: "71", personId: "badr", personName: "Badr Synthetic", storeName: "Marina", orgId: "C", companyName: "Sultan Kids", candidateTotal: "0.700", companyTotal: "2.500", paid: true, settled: false };
  assert.deepEqual(detail, { ...at("9001"), children: [{ legacyTransferId: "9002", orgId: "C", companyName: "Sultan Kids", status: "distributing" }], lines: [amal, badr] });
  assert.deepEqual(await read(call, `${PATH}/9200`), { ...at("9200"), children: [], lines: [] }, "a transfer with no lines");
  // Not found: Outside Co's transfer, a child's own id, an unknown id, a non-legacy id, anything below a transfer, any query.
  for (const path of [`${PATH}/7777`, `${PATH}/9002`, `${PATH}/123456`, `${PATH}/0`, `${PATH}/abc`, `${PATH}/9001/lines/70`, `${PATH}/9001?x=1`, `${PATH}/`])
    assert.equal((await call("finance", "application/json", "GET", path)).status, 404, `${path}: not found`);

  // The HTML, matched on whole cells.
  const html = await (await call("finance")).text();
  assert.ok(html.includes(`<tr><td><a href="${PATH}/9001">${longDate("2025-09-01")} to ${longDate("2025-09-30")}</a></td><td>Sultan Co</td><td>2</td><td>KWD 6.500</td><td>Transfer completed</td></tr>`), "September row");
  assert.ok(html.includes(`<tr><td><a href="${PATH}/9200">${longDate("2025-12-01")} to ${longDate("2025-12-31")}</a></td><td>Sultan Co</td><td>0</td><td>KWD 0.000</td><td>Locked</td></tr>`), "December row");
  assert.ok(html.includes(`<a href="${PATH}?page=2">Older</a>`), "the next page");
  assert.ok(html.includes("no bank file, payment or invoice can be made from them here"), "says the rows are read only");
  assert.doesNotMatch(html, /Outside Co|9\.000|<form|<button/, "Outside Co is not on the page, and nothing on it acts");
  const firstComplete = await (await call("finance", "text/html", "GET", `${PATH}?status=complete`)).text();
  assert.ok(firstComplete.includes(`<a href="${PATH}?status=complete&amp;page=2">Older</a>`) && !firstComplete.includes("Newer"), "the next page keeps the status");
  const filtered = await (await call("finance", "text/html", "GET", `${PATH}?status=complete&page=2`)).text();
  assert.ok(filtered.includes(`<a href="${PATH}?status=complete">Newer</a>`) && !filtered.includes("Older"), "paging keeps the status");
  const page = await (await call("finance", "text/html", "GET", `${PATH}/9001`)).text();
  assert.ok(page.includes(`<p>Billed to the company: KWD 6.500. Salaries for 2 people: KWD 1.700, 2 lines.</p>`), "detail totals");
  assert.ok(page.includes("<p>Split with Sultan Kids (Received, paying salaries).</p>"), "the split");
  assert.ok(page.includes(`<tr id="line-70"><td>Amal Synthetic</td><td>Avenues</td><td>Sultan Co</td><td>KWD 1.000</td><td>KWD 4.000</td><td>Paid</td></tr>`), "Amal's line");
  assert.ok(page.includes(`<tr id="line-71"><td>Badr Synthetic</td><td>Marina</td><td>Sultan Kids</td><td>KWD 0.700</td><td>KWD 2.500</td><td>Paid</td></tr>`), "Badr's line");
  assert.doesNotMatch(page, /<form|<button|bank-results/, "nothing on an earlier transfer acts");
  // The native transfers list links here.
  const native = await (await call("finance", "text/html", "GET", "/finance/transfers")).text();
  assert.ok(native.includes(`<a href="${PATH}">Earlier transfers (from the old system)</a>`), "the native list links to the earlier transfers");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing");
});

test("EARLIER_TRANSFERS_ACCEPT_DENIED an operator admin or staff without finance, finance on itself only, a company's finance, a person get the same not found; signed out and unknown sessions sign in; Finance may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const path of [PATH, `${PATH}?status=complete`, `${PATH}/9001`]) for (const accept of ["text/html", "application/json"]) {
    const missing = await call("finance", accept, "GET", `${PATH}/123456`);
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
  for (const persona of ["finance", "admin", "person"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"])
    for (const path of [PATH, `${PATH}/9001`]) {
      const res = await call(persona, "application/json", "POST", path, origin);
      assert.equal(res.status, 405, `${persona} POST ${path} from ${origin}`);
      assert.equal(res.headers.get("allow"), "GET");
      await res.arrayBuffer();
    }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});

test("EARLIER_TRANSFERS_ACCEPT_VOLUME the list picks its page before counting lines, and the detail reads lines by transfer, at the size of legacy's history", async () => {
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
    // are under test here; who may read is the two tests above).
    const seen: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const [q, values] = args as [string | { text: string; values?: unknown[] }, unknown[] | undefined];
      if (typeof q === "string") seen.push({ text: q, values: values ?? [] }); else if (q && typeof q === "object" && "text" in q) seen.push({ text: q.text, values: q.values ?? values ?? [] });
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    const reader = new PostgresFinanceLegacyTransferReads(v, async () => true, () => true);
    let listed, detail;
    try { listed = await reader.list("fin", {}); detail = await reader.transfer("fin", "17"); } finally { pg.Client.prototype.query = original; }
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
