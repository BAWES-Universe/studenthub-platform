import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { PostgresBankFileBatchStore, PostgresTransferInvoiceEffects, operatorFinanceGate } from "@studenthub/db/billing";
import type { BankFileFormat, BankFileRenderInput } from "@studenthub/pay-contracts";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createFinanceBankFileWritesHttp, handleFinanceBankFileWrites } from "../../../apps/gateway/src/billing/finance-bank-file-writes-http.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-19's write half: preparing a locked transfer's bank file manifest
// (/finance/bank-files/transfers/:id/prepare), freezing its payees (/finance/bank-files/batches/:id/payees) and its
// file facts (/finance/bank-files/batches/:id/facts), and downloading it (/finance/bank-files/batches/:id/download). It
// is not release verification. The real gateway approves one format, the legacy ABK workbook exactly as the legacy
// export makes it (BANK_FILE_WRITES_ACCEPT_ABK); any other format's facts freeze and download hold.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database), made new and empty, migrated, and dropped afterwards. Who
// may write is decided only by the real wiring (the central finance gate and per-company settle rule). A format that
// exists in this test only (not a bank format) shows the download path past the hold, on the same handler over a store
// given that format, and that the gateway itself, which doesn't approve it, still holds the same file.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
/** A conspicuously synthetic debit account, set as the deploy secret: no answer may carry it. */
const DEBIT = "SYNTHETIC-DEBIT-ACCOUNT-0000";
const IBAN_1 = "KW81CBKU0000000000001234560101", IBAN_2 = "GB82WEST12345698765432";
const NEVER = [DEBIT, IBAN_1, IBAN_2, "Synthetic Payee One", "Synthetic Payee Two", "amal", "badr", "L-"];
const WATCHED = ["pay_transfers", "pay_transfer_lines", "pay_bank_file_batches", "pay_bank_file_batch_lines", "pay_bank_file_payee_freezes", "pay_bank_file_payees",
  "pay_bank_file_batch_facts", "candidate_bank_details"] as const;
const BANK = "00000000-0000-4000-8000-0000000000a1";

type Persona = "finance" | "admin" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<string, string> = {};
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const ids = {} as Record<"september" | "october" | "november" | "december" | "draft" | "outside", string>;
/** September's manifest, prepared and its payees frozen in setup through the store, for the refusals to aim at. */
let september: string;

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test.
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date());
const version = async (id: string) => (await pool.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id = $1", [id])).rows[0]!.version;
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
// A format that exists in this test only, to show the download path; not a bank format.
const TEST_FORMAT: BankFileFormat = { id: "test-only", version: "1", render: (i: BankFileRenderInput) => ({ kind: "rendered", lineCount: i.lineCount, candidateTotal: i.candidateTotal,
  files: [{ name: `T${i.facts.serial}.txt`, mediaType: "text/plain; charset=utf-8",
    bytes: new TextEncoder().encode(`H,${i.facts.serial},${i.facts.effectiveDate}\n${i.lines.map((l, n) => `${l.position},${i.payees[n]!.iban},${l.candidateTotal}\n`).join("")}`) }] }) };

type Line = readonly [person: string, org: string, candidate: string, company: string];
async function transfer(company: string, month: string, lines: readonly Line[], ...actions: TransferAction[]): Promise<string> {
  const id = `T-${randomUUID()}`;
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
    [id, company, `${month}-01`]);
  for (const [person, org, candidate, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$6,'synthetic','{}')`, [`L-${randomUUID()}`, id, person, shop[org], candidate, total]);
  for (const action of actions) assert.equal((await lifecycle().transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
  return id;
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
  db = await isolatedImportDatabase(BASE_URL, "a19w", (drop) => { dropDb = drop; }, "bank_file_writes_");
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
  for (const [id, name] of [["amal", "Amal Synthetic"], ["badr", "Badr Synthetic"], ["cyra", "Cyra Synthetic"]] as const) await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('adm','root','admin','subtree'),
    ('stf','root','staff','subtree'),('fself','root','finance','self'),('fco','P','finance','subtree')`);
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'bank','Synthetic Bank','synthetic bank','active',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  await pool.query(`INSERT INTO catalogue_bank_payment_details(bank_id,swift_code,iban_bank_code,abk_code,transfer_type,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'SYNTKWKW','CBKU','7','local',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  // amal and badr have bank details; cyra has none.
  for (const [person, iban, name] of [["amal", IBAN_1, "Synthetic Payee One"], ["badr", IBAN_2, "Synthetic Payee Two"]])
    await pool.query("INSERT INTO candidate_bank_details(principal_id,bank_id,iban,beneficiary_name) VALUES($1,$2,$3,$4)", [person, BANK, iban, name]);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  ids.september = await transfer("P", "2026-09", [["amal", "P", "0.900", "1.800"]], "lock");
  const store = new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
  const made = await store.prepare("fin", ids.september, await version(ids.september), randomUUID());
  september = made.kind === "prepared" ? made.manifest.batchId : assert.fail(JSON.stringify(made));
  assert.equal((await store.freezePayees("fin", september, randomUUID())).kind, "frozen");
  ids.october = await transfer("P", "2026-10", [["amal", "P", "1.250", "3.000"], ["badr", "C", "0.750", "1.500"]], "lock");
  ids.november = await transfer("P", "2026-11", [["amal", "P", "0.500", "1.000"], ["cyra", "P", "0.400", "0.800"]], "lock");
  ids.december = await transfer("C", "2026-12", [["badr", "C", "0.300", "0.600"]], "lock");
  ids.draft = await transfer("P", "2027-01", [["amal", "P", "0.100", "0.200"]]);
  ids.outside = await transfer("X", "2026-11", [["amal", "X", "2.000", "9.000"]], "lock");
});
after(async () => {
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

type Call = (persona: Persona | null, path: string, form?: Record<string, string>, origin?: string, accept?: string) => Promise<Response>;
function caller(base: string): Call {
  return (persona, path, form, origin = ORIGIN, accept = "application/json") => fetch(base + path, { method: form ? "POST" : "GET", redirect: "manual",
    headers: { accept, origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}),
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
}
async function gateway(t: TestContext, debit: string | undefined = DEBIT): Promise<Call> {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(debit === undefined ? {} : { BANK_FILE_DEBIT_ACCOUNT: debit }),
  };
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
  return caller(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}
/** The answer's status and parsed body, read whole: never cached, and no account, name, person or line anywhere in it. */
async function answer(res: Response): Promise<[number, Record<string, unknown>]> {
  assert.equal(res.headers.get("cache-control"), "no-store", `${res.url}: never cached`);
  const text = await res.text();
  for (const word of NEVER) assert.equal(text.includes(word), false, `${res.url}: ${word} never appears`);
  return [res.status, JSON.parse(text) as Record<string, unknown>];
}
const prepare = (id: string) => `/finance/bank-files/transfers/${id}/prepare`;
const batchPath = (batch: string, what: "payees" | "facts" | "void" | "download") => `/finance/bank-files/batches/${batch}/${what}`;

test("BANK_FILE_WRITES_ACCEPT_NORMAL central Finance prepares October at the version it saw and freezes its payees; the facts freeze and the download hold while no format is approved", async (t) => {
  const call = await gateway(t);
  const v = await version(ids.october), command = randomUUID();
  // A version Finance did not see is refused, and writes nothing.
  const before = await snapshot();
  assert.deepEqual(await answer(await call("finance", prepare(ids.october), { version: String(v - 1), command: randomUUID() })), [409, { error: "version_changed" }]);
  assert.deepEqual(await snapshot(), before, "a stale prepare writes nothing");
  const [status, made] = await answer(await call("finance", prepare(ids.october), { version: String(v), command }));
  assert.equal(status, 201);
  const batchId = made.batchId as string;
  const { rows: [stored] } = await pool.query("SELECT transfer_id, transfer_version, line_count, candidate_total::text AS total, prepared_by FROM pay_bank_file_batches WHERE id = $1", [batchId]);
  assert.deepEqual(stored, { transfer_id: ids.october, transfer_version: v, line_count: 2, total: "2.000", prepared_by: "fin" }, "the manifest is October's, at that version, by Finance");
  assert.deepEqual(Object.keys(made).sort(), ["batchId", "candidateTotal", "currencyCode", "lineCount", "manifestSha256", "preparedAt", "transferId", "transferVersion", "voided"]);
  assert.deepEqual([made.transferId, made.transferVersion, made.lineCount, made.candidateTotal, made.currencyCode, made.voided], [ids.october, v, 2, "2.000", "KWD", null]);
  // The same form replays the same manifest; another form for the same version is told which manifest exists.
  assert.deepEqual(await answer(await call("finance", prepare(ids.october), { version: String(v), command })), [201, made], "the same command replays");
  assert.deepEqual(await answer(await call("finance", prepare(ids.october), { version: String(v), command: randomUUID() })), [409, { error: "already_prepared", batchId }]);

  const freeze = randomUUID();
  const [frozen, payees] = await answer(await call("finance", batchPath(batchId, "payees"), { command: freeze }));
  assert.equal(frozen, 201);
  assert.deepEqual(Object.keys(payees).sort(), ["batchId", "frozenAt", "payeeCount", "payeesSha256"]);
  assert.deepEqual([payees.batchId, payees.payeeCount], [batchId, 2]);
  assert.deepEqual((await pool.query(`SELECT l.person_id AS person, p.iban FROM pay_bank_file_payees p JOIN pay_bank_file_batch_lines l USING (batch_id, position)
    WHERE p.batch_id = $1 ORDER BY l.person_id`, [batchId])).rows,
    [{ person: "amal", iban: IBAN_1 }, { person: "badr", iban: IBAN_2 }], "the stored payees are each line's person's bank details, in the manifest's positions");
  assert.deepEqual(await answer(await call("finance", batchPath(batchId, "payees"), { command: freeze })), [201, payees], "the same command replays");

  // The facts freeze holds: no format is approved, whatever is asked for, and nothing is stored.
  const held = await snapshot();
  const today = await kuwaitToday();
  for (const format of ["test-only", "legacy-abk-workbook", "abk"])
    assert.deepEqual(await answer(await call("finance", batchPath(batchId, "facts"), { format, formatVersion: "1", effectiveDate: today, command: randomUUID() })),
      [409, { error: "format_not_approved", hold: true }], `${format} is not approved`);
  // The file has no facts, so the download holds before any format is looked for.
  assert.deepEqual(await answer(await call("finance", batchPath(batchId, "download"))), [409, { error: "facts_missing" }]);
  const page = await call("finance", batchPath(batchId, "download"), undefined, ORIGIN, "text/html");
  assert.ok((await page.text()).includes("Its file facts are not set yet."), "the page says why");
  assert.deepEqual(await snapshot(), held, "a held facts freeze and a held download write nothing");

  // November: one person has no bank details, so nothing is frozen, and the positions are named.
  const [, nov] = await answer(await call("finance", prepare(ids.november), { version: String(await version(ids.november)), command: randomUUID() }));
  const beforeHeld = await snapshot();
  const { rows: [cyra] } = await pool.query<{ position: number }>("SELECT position FROM pay_bank_file_batch_lines WHERE batch_id = $1 AND person_id = 'cyra'", [nov.batchId]);
  assert.deepEqual(await answer(await call("finance", batchPath(nov.batchId as string, "payees"), { command: randomUUID() })), [409, { error: "payee_missing", positions: [cyra!.position] }]);
  assert.deepEqual(await snapshot(), beforeHeld, "a held payee freeze writes nothing");
  // A draft can't be prepared.
  assert.deepEqual(await answer(await call("finance", prepare(ids.draft), { version: String(await version(ids.draft)), command: randomUUID() })), [409, { error: "not_locked" }]);
});

test("BANK_FILE_WRITES_ACCEPT_DENIED no one else writes, and nothing else gets past a cross-site post or a missing session", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const today = await kuwaitToday();
  const writes = (command: string): Array<[string, Record<string, string> | undefined]> => [[prepare(ids.december), { version: "1", command }], [batchPath(september, "payees"), { command }],
    [batchPath(september, "facts"), { format: "test-only", formatVersion: "1", effectiveDate: today, command }], [batchPath(september, "download"), undefined]];
  // A company's own finance, StudentHub's admin and staff, finance on itself only, someone with no grant: not found.
  for (const persona of ["financeCompany", "admin", "staff", "financeSelf", "person"] as const)
    for (const [path, form] of writes(randomUUID())) assert.deepEqual(await answer(await call(persona, path, form)), [404, { error: "not_found" }], `${persona} ${path}`);
  // Outside Co is not StudentHub's to settle: Finance gets not found too.
  assert.deepEqual(await answer(await call("finance", prepare(ids.outside), { version: String(await version(ids.outside)), command: randomUUID() })), [404, { error: "not_found" }]);
  for (const [path, form] of writes(randomUUID())) {
    assert.deepEqual(await answer(await call("unknown", path, form)), [401, { error: "unauthorized" }], `unknown session ${path}`);
    assert.deepEqual(await answer(await call(null, path, form)), [401, { error: "unauthorized" }], `no session ${path}`);
  }
  for (const [path, form] of writes(randomUUID()).filter(([, f]) => f))
    assert.deepEqual(await answer(await call("finance", path, form, "https://elsewhere.test.invalid")), [403, { error: "forbidden" }], `cross-site ${path}`);
  assert.deepEqual(await snapshot(), stored, "no refused write changed a watched table");
});

test("BANK_FILE_WRITES_ACCEPT_RENDER a file in a test-only format downloads through the store's render only with the debit account set; the gateway, on the canonical formats, holds the same file", async (t) => {
  // December: prepared, payees frozen and facts set in the test-only format, through the routes, on a store given it.
  const store = new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision, [TEST_FORMAT]);
  let debit: string | undefined;
  const service = createFinanceBankFileWritesHttp({ sessions: logins!.sessions, store, origin: ORIGIN, debitAccount: () => debit });
  const server = createServer(async (req, res) => { if (!await handleFinanceBankFileWrites(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const call = caller(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const [, made] = await answer(await call("finance", prepare(ids.december), { version: String(await version(ids.december)), command: randomUUID() }));
  const batchId = made.batchId as string;
  assert.equal((await answer(await call("finance", batchPath(batchId, "payees"), { command: randomUUID() })))[0], 201);
  const today = await kuwaitToday();
  const [factsStatus, facts] = await answer(await call("finance", batchPath(batchId, "facts"), { format: "test-only", formatVersion: "1", effectiveDate: today, command: randomUUID() }));
  assert.deepEqual([factsStatus, facts.formatId, facts.formatVersion, facts.effectiveDate, typeof facts.serial], [201, "test-only", "1", today, "number"]);

  // No debit account: the file renders but does not leave.
  assert.deepEqual(await answer(await call("finance", batchPath(batchId, "download"))), [409, { error: "debit_account_unset", hold: true }]);
  debit = DEBIT;
  const res = await call("finance", batchPath(batchId, "download"));
  assert.equal(res.status, 200);
  const expected = `H,${facts.serial},${today}\n1,${IBAN_2},0.300\n`;
  assert.equal(await res.text(), expected, "the bytes are the format's, from the frozen manifest, payees and facts");
  const rendered = await store.render("fin", batchId);
  assert.ok(rendered.kind === "rendered");
  assert.deepEqual([res.headers.get("content-type"), res.headers.get("content-disposition"), res.headers.get("x-content-sha256"), res.headers.get("cache-control")],
    ["text/plain; charset=utf-8", `attachment; filename="T${facts.serial}.txt"`, rendered.files[0]!.sha256, "no-store"]);
  for (const [name, value] of res.headers) assert.equal(value.includes(DEBIT), false, `header ${name} never carries the debit account`);
  assert.deepEqual(await answer(await call("financeCompany", batchPath(batchId, "download"))), [404, { error: "not_found" }], "a company's own finance can't download it");

  // The real gateway renders only in the formats it approves, and the test-only one is not among them: the same file holds there.
  const gatewayCall = await gateway(t);
  assert.deepEqual(await answer(await gatewayCall("finance", batchPath(batchId, "download"))), [409, { error: "format_not_approved", hold: true }]);
  // And without the deploy secret, the gateway holds it the same way: the format hold comes first.
  const unset = await gateway(t, "");
  assert.deepEqual(await answer(await unset("finance", batchPath(batchId, "download"))), [409, { error: "format_not_approved", hold: true }]);
});

/** The cells of the one sheet of a small XLSX, row by row, as text or number. */
function xlsxRows(bytes: Uint8Array): { sheet: string; rows: (string | number)[][] } {
  const data = Buffer.from(bytes), files = new Map<string, string>();
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let pos = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    const method = data.readUInt16LE(pos + 10), comp = data.readUInt32LE(pos + 20), nameLen = data.readUInt16LE(pos + 28);
    const local = data.readUInt32LE(pos + 42), name = data.toString("utf8", pos + 46, pos + 46 + nameLen);
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(start, start + comp);
    files.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString("utf8"));
    pos += 46 + nameLen + data.readUInt16LE(pos + 30) + data.readUInt16LE(pos + 32);
  }
  const unxml = (v: string) => v.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/&amp;/gu, "&");
  const strings = [...(files.get("xl/sharedStrings.xml") ?? "").matchAll(/<si><t(?:\s[^>]*)?>([\s\S]*?)<\/t><\/si>/gu)].map((m) => unxml(m[1]!));
  const rows = [...files.get("xl/worksheets/sheet1.xml")!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)].map((r) =>
    [...r[1]!.matchAll(/<c\b([^>]*)><v>([^<]*)<\/v><\/c>/gu)].map(([, attrs, v]) => /\bt="s"/u.test(attrs!) ? strings[Number(v)]! : Number(v)));
  return { sheet: /<sheet\b[^>]*\bname="([^"]+)"/u.exec(files.get("xl/workbook.xml")!)![1]!, rows };
}

test("BANK_FILE_WRITES_ACCEPT_ABK the real gateway makes the legacy ABK workbook from a locked transfer, cell for cell, with the deploy's debit account, and holds without it", async (t) => {
  // Synthetic, the same shape as an ABK account (13 digits); the deploy's real account is a secret and never in the repo.
  const ACCOUNT = "0999999999001";
  const february = await transfer("P", "2027-02", [["amal", "P", "1.250", "3.000"], ["badr", "C", "0.750", "1.500"]], "lock");
  const call = await gateway(t, ACCOUNT);
  const [, made] = await answer(await call("finance", prepare(february), { version: String(await version(february)), command: randomUUID() }));
  const batchId = made.batchId as string;
  assert.equal((await answer(await call("finance", batchPath(batchId, "payees"), { command: randomUUID() })))[0], 201);
  const today = await kuwaitToday();
  const abkFacts = () => ({ format: "abk-legacy-xlsx", formatVersion: "legacy-55119d36", effectiveDate: today, command: randomUUID() });
  // The facts are frozen with the deploy's account and bound to it, so they can't be frozen without one.
  // (An empty value is no account; an undefined one would take the helper's default.)
  for (const debit of ["", DEBIT])
    assert.deepEqual(await answer(await (await gateway(t, debit))("finance", batchPath(batchId, "facts"), abkFacts())), [409, { error: "debit_account_unset", hold: true }], String(debit));
  const [factsStatus, facts] = await answer(await call("finance", batchPath(batchId, "facts"), abkFacts()));
  assert.equal(factsStatus, 201, JSON.stringify(facts));
  // Only a fingerprint of the account is kept, never the account.
  const bound = (await pool.query<{ f: string }>("SELECT debit_account_fingerprint AS f FROM pay_bank_file_batch_facts WHERE batch_id=$1", [batchId])).rows[0]!.f;
  assert.match(bound, /^dav1:[0-9a-f]{64}$/u);
  for (const table of WATCHED) assert.equal(Number((await pool.query(`SELECT count(*) FROM ${table} t WHERE t::text LIKE $1`, [`%${ACCOUNT}%`])).rows[0].count), 0, `${table} never holds the account`);
  // Without the secret, or with a value the format would not take (not an account at all), the file holds as unset.
  for (const [debit, reason] of [["", "debit_account_unset"], [DEBIT, "debit_account_unset"]] as const) {
    const g = await gateway(t, debit);
    const held = await g("finance", batchPath(batchId, "download"));
    assert.deepEqual([held.status, held.headers.get("content-type")], [409, "application/json"], `no file without an ABK account (${String(debit)})`);
    assert.deepEqual(await held.json(), { error: "format_hold", hold: true, reason });
  }
  assert.deepEqual(await answer(await (await gateway(t, ACCOUNT))("financeCompany", batchPath(batchId, "download"))), [404, { error: "not_found" }], "a company's own finance can't download it");
  const res = await call("finance", batchPath(batchId, "download"));
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([res.headers.get("content-type"), res.headers.get("content-disposition"), res.headers.get("x-content-sha256")],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `attachment; filename="T${facts.serial}V1.xlsx"`, createHash("sha256").update(bytes).digest("hex")]);
  for (const [name, value] of res.headers) assert.equal(value.includes(ACCOUNT), false, `header ${name} never carries the debit account`);
  // The legacy layout: one sheet "Worksheet", its 17 headers, then a row per line in the manifest's order.
  const order = (await pool.query<{ line_id: string; person_id: string }>("SELECT l.line_id, t.person_id FROM pay_bank_file_batch_lines l JOIN pay_transfer_lines t ON t.id = l.line_id WHERE l.batch_id=$1 ORDER BY l.position", [batchId])).rows;
  const row: Record<string, (line: string) => (string | number)[]> = {
    amal: (line) => [ACCOUNT, "Synthetic Payee One", IBAN_1, "KW", "007", "KW", "KW", "Kuwait", "KW", "KW", "KWD", 1.25, "Local Transfers", "SYNTKWKWXXX", "Bill Settlement", `S ${line}`, "OUR"],
    badr: (line) => [ACCOUNT, "Synthetic Payee Two", IBAN_2, "KW", "007", "KW", "KW", "Kuwait", "KW", "KW", "KWD", 0.75, "Local Transfers", "SYNTKWKWXXX", "Bill Settlement", `S ${line}`, "OUR"],
  };
  assert.deepEqual(xlsxRows(bytes), { sheet: "Worksheet", rows: [
    ["Debit Account", "Name", "IBAN", "Beneficiary Bank Address", "Beneficiary Bank Name", "Beneficiary Bank Branch Id", "Beneficiary City", "Beneficiary Country",
      "Beneficiary Address 1", "Beneficiary Address 2", "Txn Currency", "Amount", "Type", "Beneficiary Bank Identifier", "Purpose Of Transfer", "Payment Details", "Charge"],
    ...order.map((o) => row[o.person_id]!(o.line_id))] });
  // The same file every time: the bytes depend on the frozen manifest, payees, facts and account only.
  assert.deepEqual(new Uint8Array(await (await call("finance", batchPath(batchId, "download"))).arrayBuffer()), bytes);
  // The deploy's account changes: the frozen file is never made with it. It holds, and the same serial never names
  // other bytes; with the account it was frozen with, the same bytes come back.
  const changed = await (await gateway(t, "0888888888002"))("finance", batchPath(batchId, "download"));
  assert.deepEqual([changed.status, changed.headers.get("content-type")], [409, "application/json"]);
  assert.deepEqual(await changed.json(), { error: "format_hold", hold: true, reason: "debit_account_changed" });
  const restored = await (await gateway(t, ACCOUNT))("finance", batchPath(batchId, "download"));
  assert.deepEqual([restored.status, createHash("sha256").update(new Uint8Array(await restored.arrayBuffer())).digest("hex")], [200, res.headers.get("x-content-sha256")]);
  // Finance's recovery when the account really changed: void the file, which is not at the bank yet, and prepare a new
  // one for the same version of the transfer, frozen with the new account.
  const NEW = "0888888888002";
  const after = await gateway(t, NEW);
  const voidCommand = randomUUID();
  const [voidStatus, voided] = await answer(await after("finance", batchPath(batchId, "void"), { command: voidCommand }));
  assert.equal(voidStatus, 200, JSON.stringify(voided));
  assert.equal((voided as { voided: { reason: string } }).voided.reason, "prepared_in_error");
  assert.deepEqual(await answer(await after("financeCompany", batchPath(batchId, "void"), { command: randomUUID() })), [404, { error: "not_found" }], "a company's own finance can't void it");
  assert.deepEqual(await answer(await after("finance", batchPath(batchId, "void"), { command: randomUUID() })), [409, { error: "already_voided" }]);
  assert.deepEqual(await answer(await after("finance", batchPath(batchId, "download"))), [409, { error: "voided" }]);
  const [again, remade] = await answer(await after("finance", prepare(february), { version: String(await version(february)), command: randomUUID() }));
  assert.equal(again, 201, JSON.stringify(remade));
  const second = remade.batchId as string;
  assert.notEqual(second, batchId);
  assert.equal((await answer(await after("finance", batchPath(second, "payees"), { command: randomUUID() })))[0], 201);
  assert.equal((await answer(await after("finance", batchPath(second, "facts"), abkFacts())))[0], 201);
  const fresh = await after("finance", batchPath(second, "download"));
  assert.equal(fresh.status, 200);
  assert.equal(xlsxRows(new Uint8Array(await fresh.arrayBuffer())).rows[1]![0], NEW, "the new file carries the new account");
});
