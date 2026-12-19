import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { PostgresFinanceTransferReads, operatorFinanceGate } from "@studenthub/db/billing";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { PostgresTransferInvoiceEffects } from "@studenthub/db/billing";
import { TransferLifecycleService } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { createFinanceTransfersHttp, handleFinanceTransfers } from "../../../apps/gateway/src/billing/finance-transfers-http.js";
import { handleFinanceWrongHourly } from "../../../apps/gateway/src/billing/finance-wrong-hourly-http.js";

// A-18 Finance transfers against PostgreSQL, with the production gate and per-company rule. Synthetic data only.
const url = process.env.DATABASE_URL;
let admin: pg.Pool, pool: pg.Pool, schema: string, store: string;
const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
const reads = () => new PostgresFinanceTransferReads(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);

before(async () => {
  assert.ok(url, "DATABASE_URL must point to a disposable scratch PostgreSQL database");
  admin = new pg.Pool({ connectionString: url });
});
beforeEach(async () => {
  schema = `finance_transfers_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema} -c statement_timeout=8000` });
  await runMigrations(pool);
  // root is StudentHub; P and its sub-company C sit under it; X is a company outside it.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal',NULL)");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids')");
  for (const id of ["fin", "cfin", "staff", "w1", "w2"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('cfin','P','finance','subtree'),('staff','root','staff','subtree')");
  store = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P','Avenues',$2,$2)", [store, "a".repeat(64)]);
});
afterEach(async () => { await pool?.end(); if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); });
after(async () => { await admin?.end(); });

const allow: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
async function transfer(id: string, company: string, period: string, lines: readonly [string, string, string, string, boolean][], ...actions: ("lock" | "delete")[]) {
  await pool.query(`INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')`, [id, company, period]);
  for (const [line, person, candidate, billed, paid] of lines) {
    await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation,paid) VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic','{}',$7)",
      [line, id, person, store, candidate, billed, paid]);
  }
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, allow, new PostgresTransferInvoiceEffects()), () => new Date());
  for (const action of actions) assert.equal((await lifecycle.transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
}

test("FINANCE_TRANSFERS_PG central Finance lists every company's transfers it settles, newest period first, with counts and totals; a status filter and pages", async () => {
  await transfer("T-sep", "P", "2026-09-01", [["L-1", "w1", "10.000", "12.000", true]]);
  await transfer("T-oct", "C", "2026-10-01", [["L-2", "w1", "10.000", "12.500", false], ["L-3", "w1", "5.000", "6.000", false]]);
  await transfer("T-x", "X", "2026-11-01", [["L-4", "w2", "1.000", "1.000", false]]);
  await transfer("T-gone", "P", "2026-11-01", [["L-5", "w2", "1.000", "1.000", false]], "lock", "delete");
  const page = await reads().list("fin");
  assert.deepEqual(page && [page.transfers.map((t) => [t.transferId, t.companyName, t.lineCount, t.personCount, t.companyTotal, t.status]), page.page, page.more],
    [[["T-oct", "Sultan Kids", 2, 1, "18.500", "draft"], ["T-sep", "Sultan Co", 1, 1, "12.000", "draft"]], 1, false], "a company outside StudentHub and a deleted transfer are not listed; two lines of one person are one person");
  assert.deepEqual((await reads().list("fin", { status: "locked" }))?.transfers, []);
  const small = new PostgresFinanceTransferReads(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
  const first = await small.list("fin", { page: 1 }, 1), second = await small.list("fin", { page: 2 }, 1);
  assert.deepEqual([first?.transfers.map((t) => t.transferId), first?.more, second?.transfers.map((t) => t.transferId), second?.more], [["T-oct"], true, ["T-sep"], false]);
});

test("FINANCE_TRANSFERS_PG_DETAIL a transfer's lines with both amounts and the paid flag; refused readers and unknown transfers are the same null", async () => {
  await transfer("T-oct", "P", "2026-10-01", [["L-2", "w2", "15.000", "18.000", false], ["L-1", "w1", "10.000", "12.000", true]]);
  await transfer("T-x", "X", "2026-10-01", [["L-9", "w2", "1.000", "1.000", false]]);
  const t = await reads().transfer("fin", "T-oct");
  assert.deepEqual(t && [t.companyTotal, t.candidateTotal, t.paidTotal, t.paidCount, t.lines.map((l) => [l.lineId, l.personId, l.storeName, l.candidateTotal, l.companyTotal, l.paid])],
    ["30.000", "25.000", "10.000", 1, [["L-1", "w1", "Avenues", "10.000", "12.000", true], ["L-2", "w2", "Avenues", "15.000", "18.000", false]]]);
  for (const [who, id] of [["cfin", "T-oct"], ["staff", "T-oct"], ["w1", "T-oct"], ["fin", "T-x"], ["fin", "T-none"], ["fin", "bad id"]] as const) {
    assert.equal(await reads().transfer(who, id), null, `${who} ${id}`);
  }
  for (const who of ["cfin", "staff", "w1"]) assert.equal(await reads().list(who), null, who);
});

test("FINANCE_WRONG_HOURLY_PG Finance lists the transfers with a line whose recorded hourly rate is not the person's current rate at that store, with those lines", async () => {
  // Contracts: w1 hourly at Avenues 1.250 now (an older inactive one at 1.000); w2 hourly 2.000 at Avenues (and a newer monthly one); w3 only an inactive hourly one;
  // w4 hourly at another store only. Stores' contract keys are the store row ids, as the contract pages store them.
  const other = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P','Marina',$2,$2)", [other, "a".repeat(64)]);
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency','Kuwaiti dinar','kuwaiti dinar','KWD','active',$2,$2,now(),now())", [currency, "a".repeat(64)]);
  for (const id of ["w3", "w4"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO person_profiles(principal_id,display_name,display_name_written_at) VALUES ('w1','Amal Synthetic',now())");
  const contract = (person: string, storeId: string, start: string, status: string, rate: string) => pool.query(
    `INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
       candidate_hourly_rate,company_hourly_rate,created_at,updated_at,deleted_at)
     VALUES($1,$2,'P',$3,'hourly',$4,$5,0,false,$6,$7,$7::numeric + 1,now(),now(),NULL)`, [randomUUID(), person, storeId, start, currency, status, rate]);
  await contract("w1", store, "2026-01-01", "inactive", "1.000");
  await contract("w1", store, "2026-06-01", "active", "1.250");
  await contract("w2", store, "2026-06-01", "active", "2.000");
  await contract("w3", store, "2026-06-01", "inactive", "9.000");
  await contract("w4", other, "2026-06-01", "active", "4.000");
  // w5's hourly contract at Avenues is in US dollars at 3.000: a KWD line at 3.000 differs by currency alone.
  const dollar = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency','US dollar','us dollar','USD','active',$2,$2,now(),now())", [dollar, "a".repeat(64)]);
  await pool.query("INSERT INTO principals(id) VALUES('w5')");
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
      candidate_hourly_rate,company_hourly_rate,created_at,updated_at) VALUES($1,'w5','P',$2,'hourly','2026-06-01',$3,0,false,'active','3.000','4.000',now(),now())`, [randomUUID(), store, dollar]);
  // Not in effect today: an active w1 contract that starts in the future, and an active w2 one, newer than its current one, whose term ended.
  await contract("w1", store, "2099-01-01", "active", "9.999");
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,end_date,currency_id,transfer_cost,auto_generate,status,
      candidate_hourly_rate,company_hourly_rate,created_at,updated_at) VALUES($1,'w2','P',$2,'hourly','2026-08-01','2026-08-31',$3,0,false,'active','7.000','8.000',now(),now())`, [randomUUID(), store, currency]);
  // A newer monthly contract of w2 at the same store has no hourly rate: w2's current hourly rate is still the hourly contract's.
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
      candidate_total,company_total,salary_day,created_at,updated_at) VALUES($1,'w2','P',$2,'monthly_salary','2026-09-01',$3,0,false,'active','300.000','350.000',25,now(),now())`, [randomUUID(), store, currency]);
  const hourly = (rate: unknown) => JSON.stringify({ input: { rate: { source: "contract", payModel: "hourly", candidateHourlyRate: rate, companyHourlyRate: "9.999" } } });
  const line = async (id: string, transferId: string, person: string, calculation: string) => pool.query(
    "INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,'KWD','1.000','2.000','synthetic',$5::jsonb)",
    [id, transferId, person, store, calculation]);
  const empty = (id: string, company: string, period: string) => transfer(id, company, period, []);
  const move = async (id: string, ...actions: ("lock" | "delete")[]) => {
    const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, allow, new PostgresTransferInvoiceEffects()), () => new Date());
    for (const action of actions) assert.equal((await lifecycle.transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
  };
  // October (locked): w1 calculated at 1.000 (now 1.250) and w2 at its current 2.000. September (draft): w2 at 1.500 (now 2.000).
  await empty("T-oct", "P", "2026-10-01"); await line("L-o1", "T-oct", "w1", hourly("1.000")); await line("L-o2", "T-oct", "w2", hourly("2.000")); await move("T-oct", "lock");
  await empty("T-sep", "C", "2026-09-01"); await line("L-s1", "T-sep", "w2", hourly("1.500"));
  // Never listed: equal rates written differently, a monthly line, a malformed rate, no rate, a person with no active contract here,
  // a contract at another store only, a company outside StudentHub, and a deleted transfer.
  await empty("T-quiet", "P", "2026-11-01");
  await line("L-q1", "T-quiet", "w1", hourly("1.25"));
  await line("L-q2", "T-quiet", "w2", JSON.stringify({ input: { rate: { payModel: "monthly_salary", candidateTotal: "300.000" } } }));
  await line("L-q3", "T-quiet", "w1", hourly("1.2.5"));
  await line("L-q4", "T-quiet", "w2", "{}");
  await line("L-q5", "T-quiet", "w3", hourly("1.000"));
  await line("L-q6", "T-quiet", "w4", hourly("1.000"));
  await empty("T-usd", "P", "2026-07-01"); await line("L-u1", "T-usd", "w5", hourly("3.000"));
  await empty("T-x", "X", "2026-10-01"); await line("L-x", "T-x", "w1", hourly("1.000"));
  await empty("T-gone", "P", "2026-08-01"); await line("L-g", "T-gone", "w1", hourly("1.000")); await move("T-gone", "lock", "delete");
  const kuwaitDay = async () => (await pool.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
  const dayBefore = await kuwaitDay();
  const page = await reads().wrongHourly("fin");
  const dayAfter = await kuwaitDay();
  assert.ok(page && [dayBefore, dayAfter].includes(page.asOf), `the list and its lines take one Kuwait date: ${page?.asOf}`);
  assert.deepEqual(page && [page.page, page.more, page.transfers.map((t) => [t.transferId, t.companyName, t.lineCount, t.wrongLines])], [1, false, [
    ["T-oct", "Sultan Co", 2, [{ lineId: "L-o1", storeName: "Avenues", recordedRate: "1.000", currentRate: "1.250", currentCurrency: "KWD" }]],
    ["T-sep", "Sultan Kids", 1, [{ lineId: "L-s1", storeName: "Avenues", recordedRate: "1.500", currentRate: "2.000", currentCurrency: "KWD" }]],
    ["T-usd", "Sultan Co", 1, [{ lineId: "L-u1", storeName: "Avenues", recordedRate: "3.000", currentRate: "3.000", currentCurrency: "USD" }]],
  ]], "newest period first; each transfer with only its lines whose recorded rate is not the one in effect today");
  const body = JSON.stringify(page);
  for (const never of ["Amal Synthetic", "\"w1\"", "\"w2\"", "9.999", "7.000"]) assert.equal(body.includes(never), false, `${never} never appears`);
  assert.deepEqual((await reads().wrongHourly("fin", { status: "locked" }))?.transfers.map((t) => t.transferId), ["T-oct"], "a status filter");
  const small = new PostgresFinanceTransferReads(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
  const first = await small.wrongHourly("fin", { page: 1 }, 1), second = await small.wrongHourly("fin", { page: 2 }, 1);
  assert.deepEqual([first?.transfers.map((t) => t.transferId), first?.more, second?.transfers.map((t) => t.transferId), second?.more], [["T-oct"], true, ["T-sep"], true], "pages");
  for (const who of ["cfin", "staff", "w1", "nobody"]) assert.equal(await reads().wrongHourly(who), null, `${who} is refused`);
  assert.equal(await reads().wrongHourly("fin", { page: 0 }), null);
  assert.equal(await reads().wrongHourly("fin", { status: "nope" as never }), null);
});

test("FINANCE_TRANSFERS_HTTP_PG wired as production: a Finance-only session lists and opens a transfer; a company's finance user and an unknown transfer read the same", async (t) => {
  await transfer("T-oct", "P", "2026-10-01", [["L-1", "w1", "10.000", "12.000", true]]);
  const FIN = "f".repeat(43), CFIN = "c".repeat(43);
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [CFIN]: { personId: "cfin" } } as Record<string, { personId: string }>)[id] as never }, reads: reads() });
  const server = createServer(async (req, res) => { if (!await handleFinanceTransfers(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, session: string, accept = "text/html") => fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${session}`, accept } });
  const list = await get("/finance/transfers", FIN);
  assert.equal(list.status, 200);
  const link = /<a href="(\/finance\/transfers\/[^"]+)">1 October 2026 to 31 October 2026<\/a>/.exec(await list.text());
  assert.ok(link, "the list links the transfer");
  const detail = await get(link[1]!, FIN);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /<tr id="line-L-1"><td>w1<\/td><td>Avenues<\/td><td>KWD 10\.000<\/td><td>KWD 12\.000<\/td><td>Paid<\/td><\/tr>/);
  const refused = await get("/finance/transfers/T-oct", CFIN, "application/json"), unknown = await get("/finance/transfers/T-none", FIN, "application/json");
  assert.equal(refused.status, 404); assert.equal(unknown.status, 404);
  assert.deepEqual(await refused.json(), await unknown.json());
  assert.equal((await get("/finance/transfers", CFIN)).status, 404);
});

test("FINANCE_WRONG_HOURLY_HTTP_PG wired as production: Finance opens the wrong hourly list and follows a line to its page; a company's finance user gets not found", async (t) => {
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency','Kuwaiti dinar','kuwaiti dinar','KWD','active',$2,$2,now(),now())", [currency, "a".repeat(64)]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
      candidate_hourly_rate,company_hourly_rate,created_at,updated_at) VALUES($1,'w1','P',$2,'hourly','2026-06-01',$3,0,false,'active','1.250','2.000',now(),now())`, [randomUUID(), store, currency]);
  await transfer("T-oct", "P", "2026-10-01", []);
  await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES('L-1','T-oct','w1',$1,'KWD','10.000','12.000','synthetic',$2::jsonb)",
    [store, JSON.stringify({ input: { rate: { payModel: "hourly", candidateHourlyRate: "1.000" } } })]);
  const FIN = "f".repeat(43), CFIN = "c".repeat(43);
  const service = createFinanceTransfersHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [CFIN]: { personId: "cfin" } } as Record<string, { personId: string }>)[id] as never }, reads: reads() });
  const server = createServer(async (req, res) => {
    if (!await handleFinanceWrongHourly(req, res, service) && !await handleFinanceTransfers(req, res, service)) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, session: string, accept = "text/html") => fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${session}`, accept } });
  const list = await get("/finance/wrong-hourly", FIN);
  assert.equal(list.status, 200);
  const html = await list.text();
  assert.match(html, /<td>Avenues<\/td><td>KWD 1\.000<\/td><td>KWD 1\.250<\/td><\/tr>/);
  const link = /<a href="(\/finance\/transfers\/T-oct\/lines\/L-1)">L-1<\/a>/.exec(html);
  assert.equal(html.includes("w1"), false, "the list names no person");
  assert.ok(link, "the list links the line");
  const line = await get(link[1]!, FIN);
  assert.equal(line.status, 200);
  assert.match(await line.text(), /<dt>Salary<\/dt><dd>KWD 10\.000<\/dd>/);
  const refused = await get("/finance/wrong-hourly", CFIN, "application/json"), bad = await get("/finance/wrong-hourly?page=0", FIN, "application/json");
  assert.equal(refused.status, 404);
  assert.deepEqual(await refused.json(), await bad.json());
});
