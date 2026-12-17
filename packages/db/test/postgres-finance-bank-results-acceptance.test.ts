import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { PostgresTransferInvoiceEffects } from "@studenthub/db/billing";
import { AUB_RESULT_COLUMNS } from "../../billing/src/bank-results.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for StudentHub Finance's bank result files (F5: /finance/bank-results, legacy
// TransferController::actionImportExcel and actionMarkPaidAll), on the real gateway. It is not release verification, and it
// does not switch Apply on anywhere: the APPLY journey runs a gateway of its own with BILLING_BANK_RESULTS_APPLY=on, as a
// deployment would once native AUB/KFH files are checked. The workbooks are generated here from the AUB result columns.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database), dropped afterwards even if setup or a close fails. Transfers move
// through the pay lane's own lifecycle with a fixture-only policy. Who reaches the pages, and who may settle each transfer,
// is decided only by the real wiring: operatorFinanceGate over DEFAULT_OPERATOR_ORG_IDS and the per-transfer rule
// (bankResultLifecyclePolicy over transferInvoiceVoidDecision), with `complete` run through the pay lifecycle on apply.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/bank-results";
// What the pages read and what an upload or an apply writes: the files and their recorded rows and confirmations, the
// transfers, their lines and lifecycle history, the invoices a completion touches, companies, people, grants, sessions and
// the payees' bank details.
const WATCHED = ["bank_result_files", "bank_result_rows", "bank_result_confirmations", "pay_transfers", "pay_transfer_lines", "pay_transfer_lifecycle_history",
  "transfer_invoice", "organizations", "principals", "grants", "login_sessions", "candidate_bank_details"] as const;
type Table = typeof WATCHED[number];
/** Never on a page: the lines' note and the payees' bank details (seeded below for Amal and Badr), which these pages have no reason to read. */
const IBAN_1 = "KW81CBKU0000000000001234560101", IBAN_2 = "GB82WEST12345698765432";
const NEVER = ["synthetic-note", IBAN_1, IBAN_2, "Synthetic Payee One", "Synthetic Payee Two"];
const BANK = "00000000-0000-4000-8000-0000000000a1";

type Persona = "finance" | "financeSelf" | "admin" | "companyFinance" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
/** October, Sultan Co: Amal 12.500 and Badr 20.000. November, Outside Co (outside StudentHub): Omar 7.000. */
const ids = { october: "", outside: "" };
const LINE = { amal: "L-amal", badr: "L-badr", omar: "L-omar" } as const;

const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-22T10:00:00Z"));
async function move(id: string, ...actions: TransferAction[]): Promise<void> {
  for (const action of actions) assert.equal((await lifecycle().transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
}

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<Table, string>> {
  const out = {} as Record<Table, string>;
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** The watched tables whose hash differs between two snapshots. */
const changed = (a: Record<Table, string>, b: Record<Table, string>) => WATCHED.filter((t) => a[t] !== b[t]);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  db = await isolatedImportDatabase(BASE_URL, "f5", (drop) => { dropDb = drop; }, "bank_results_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM bank_result_files) AS f")).rows, [{ g: 0, f: 0 }],
    "the suite's own database starts with no grant and no bank result file");
  // root is StudentHub. Sultan Co sits under it. Outside Co is not under StudentHub, so StudentHub Finance may not settle it.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('X','Outside Co',NULL)");
  const avenues = randomUUID(), elsewhere = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P','Avenues',$3,$3),($2,'X','Elsewhere',$3,$3)", [avenues, elsewhere, "a".repeat(64)]);
  const people = { finance: "fin", financeSelf: "fself", admin: "adm", companyFinance: "pfin", person: "nobody" } as const;
  for (const id of [...Object.values(people), "amal", "badr", "omar"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('fself','root','finance','self'),
    ('adm','root','admin','subtree'),('pfin','P','finance','subtree')`);
  // The payees' own bank details (synthetic, published test IBANs). The pages must never show them.
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'bank','Synthetic Bank','synthetic bank','active',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  await pool.query(`INSERT INTO catalogue_bank_payment_details(bank_id,swift_code,iban_bank_code,abk_code,transfer_type,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'SYNTKWKW','CBKU','7','local',$2,$2,now(),now())`, [BANK, "a".repeat(64)]);
  for (const [person, iban, name] of [["amal", IBAN_1, "Synthetic Payee One"], ["badr", IBAN_2, "Synthetic Payee Two"]])
    await pool.query("INSERT INTO candidate_bank_details(principal_id,bank_id,iban,beneficiary_name) VALUES($1,$2,$3,$4)", [person, BANK, iban, name]);
  assert.deepEqual((await pool.query("SELECT principal_id, iban, beneficiary_name FROM candidate_bank_details ORDER BY principal_id")).rows,
    [{ principal_id: "amal", iban: IBAN_1, beneficiary_name: "Synthetic Payee One" }, { principal_id: "badr", iban: IBAN_2, beneficiary_name: "Synthetic Payee Two" }],
    "every NEVER bank detail is in the fixture, so its absence from the pages means something");
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  for (const [key, company, store, month, lines] of [["october", "P", avenues, "2026-10", [[LINE.amal, "amal", "12.500"], [LINE.badr, "badr", "20.000"]]],
    ["outside", "X", elsewhere, "2026-11", [[LINE.omar, "omar", "7.000"]]]] as const) {
    const id = randomUUID();
    ids[key] = id;
    await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,'KWD')",
      [id, company, `${month}-01`]);
    for (const [line, person, amount] of lines) await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$5,'synthetic-note','{}')`, [line, id, person, store, amount]);
    await move(id, "lock", "payment_received");
  }
});
after(async () => {
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** An AUB result workbook: a title row, the header, then one SUCCESS row per [reference, line]. */
const AUB_FIRST = ["Status", "Status Description", "Debit Narrative", "Credit Narrative"];
const AUB_HEAD = [...AUB_FIRST, ...AUB_RESULT_COLUMNS.filter((c) => !AUB_FIRST.includes(c))];
async function workbook(rows: string[][]): Promise<Buffer> {
  const { default: writeExcelFile } = await import("write-excel-file/node");
  return Buffer.from(await writeExcelFile(rows.map((r) => r.map((value) => ({ value, type: String }))) as never, { sheet: "R" }).toBuffer());
}
const aub = (...rows: [reference: string, line: string][]) => workbook([[""], AUB_HEAD, ...rows.map(([reference, line]) => ["SUCCESS", reference, "x", line])]);

async function gateway(t: TestContext, applyOn = false) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(applyOn ? { BILLING_BANK_RESULTS_APPLY: "on" } : {}),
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
  const call = (persona: Persona | null, path: string, options: { accept?: string; method?: string; origin?: string; body?: BodyInit; type?: string } = {}) => {
    const { accept = "application/json", method = "GET", origin = ORIGIN } = options;
    return fetch(base + path, { method, redirect: "manual", body: options.body ?? null,
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(options.type ? { "content-type": options.type } : {}) } });
  };
  /** A multipart upload of `bytes` as `format`. */
  const upload = (persona: Persona | null, format: string, bytes: Buffer, options: { accept?: string; origin?: string } = {}) => {
    const form = new FormData();
    form.set("format", format); form.set("file", new Blob([new Uint8Array(bytes)]), "result.xlsx");
    return call(persona, PATH, { method: "POST", body: form, ...options });
  };
  return { call, upload };
}
type Rig = Awaited<ReturnType<typeof gateway>>;

/** Finance's 200 answer, read whole: never cached, and nothing on the NEVER list anywhere in it. */
async function shown(x: Rig, path: string, accept = "text/html"): Promise<string> {
  const res = await x.call("finance", path, { accept });
  assert.equal(res.status, 200, `finance ${path} ${accept}`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${path}: never cached`);
  const body = await res.text();
  for (const word of NEVER) assert.equal(body.includes(word), false, `${path} ${accept}: ${word} never appears`);
  return body;
}
const shownJson = async <T>(x: Rig, path: string) => JSON.parse(await shown(x, path, "application/json")) as T;
/** An upload as Finance in JSON: the new file's id. */
async function submitted(x: Rig, bytes: Buffer): Promise<string> {
  const res = await x.upload("finance", "aub", bytes);
  assert.equal(res.status, 201, "a new file is submitted");
  const body = await res.json() as { kind: string; fileId: string };
  assert.equal(body.kind, "submitted");
  return body.fileId;
}
/** The minutes of a stored instant as the pages print it: YYYY-MM-DD HH:MM, UTC. */
const minutes = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const lines = async () => (await pool.query<{ id: string; paid: boolean }>("SELECT id, paid FROM pay_transfer_lines ORDER BY id")).rows;
const transferStatus = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM pay_transfers WHERE id = $1", [id])).rows[0]!.status;
interface Review { kind: string; reviewId: string; completedTransferIds: string[]; decisions: Array<Record<string, unknown>> }
interface FileJson { fileId: string; format: string; status: string; rowCount: number; uploadedBy: string; appliedBy: string | null; decisions: unknown[]; preview?: Review }

test("BANK_RESULTS_ACCEPT_PREVIEW with Apply off, StudentHub Finance uploads an AUB result file, opens it once, and sees what applying it would do; nothing is marked paid and Apply is refused", async (t) => {
  const x = await gateway(t);
  const start = await snapshot();
  // The list, before any file: the upload form and nothing else.
  const empty = await shown(x, PATH);
  assert.ok(empty.includes("<p>No files uploaded yet.</p>"), "no file yet");
  assert.ok(empty.includes(`<form method="post" enctype="multipart/form-data" action="${PATH}"><label>Bank <select name="format"><option value="aub">AUB result file</option><option value="kfh">KFH transfer report</option></select></label> `),
    "the upload form, AUB and KFH");
  assert.deepEqual(await shownJson(x, PATH), { files: [] }, "no file in JSON");

  // Upload: the browser goes to the new file's page; the same bytes again open that same file.
  const bytes = await aub(["REF-N1", LINE.amal], ["REF-N2", "L-unknown"]);
  const first = await x.upload("finance", "aub", bytes, { accept: "text/html" });
  assert.equal(first.status, 303, "the upload goes to the file");
  const location = first.headers.get("location") ?? "";
  assert.match(location, /^\/finance\/bank-results\/[0-9a-f-]{36}$/, "to the file's page");
  const fileId = location.split("/").pop()!;
  const again = await x.upload("finance", "aub", bytes);
  assert.deepEqual([again.status, await again.json()], [200, { kind: "duplicate_file", fileId }], "the same bytes again open the first upload");
  const uploaded = await snapshot();
  assert.deepEqual(changed(start, uploaded), ["bank_result_files"], "an upload writes the file and nothing else");
  const { rows: [stored] } = await pool.query<{ uploaded_at: Date; uploaded_by: string; status: string }>("SELECT uploaded_at, uploaded_by, status FROM bank_result_files WHERE id = $1", [fileId]);
  assert.deepEqual([stored!.uploaded_by, stored!.status], ["fin", "pending"], "stored as Finance's, pending");

  // The file: what applying it would do, run in a transaction that is rolled back.
  const json = await shownJson<FileJson>(x, `${PATH}/${fileId}`);
  assert.deepEqual({ ...json, uploadedAt: undefined, preview: { ...json.preview, reviewId: undefined } }, { fileId, format: "aub", status: "pending", rowCount: 2, uploadedBy: "fin",
    uploadedAt: undefined, appliedBy: null, appliedAt: null, decisions: [], lineTransfers: {}, preview: { kind: "review", reviewId: undefined, completedTransferIds: [],
      decisions: [{ kind: "pay", rowNumber: 3, lineId: LINE.amal, transferId: ids.october, reference: "REF-N1" }, { kind: "hold", rowNumber: 4, reason: "unmatched", lineIds: [] }] } },
  "the preview: Amal's line would be paid, the unknown line is held, and no transfer would complete");
  assert.match(json.preview!.reviewId, /^[0-9a-f]{64}$/, "the preview names the exact outcome reviewed");
  const html = await shown(x, `${PATH}/${fileId}`);
  assert.ok(html.includes(`<p>AUB result file, uploaded ${minutes(stored!.uploaded_at)} UTC, 2 rows.</p>`), "the file's line, from its stored upload time");
  assert.ok(html.includes("<p>Applying this file marks 1 line paid and completes 0 transfers. Held rows change nothing.</p>"), "what applying would do");
  assert.ok(html.includes(`<tr><td>3</td><td>Marks the line paid</td><td>${LINE.amal}</td><td></td></tr><tr><td>4</td><td>Held for a person</td><td></td><td>No line waiting for payment matches this row.</td></tr>`),
    "each row's outcome, whole");
  assert.ok(html.includes("<p>Applying bank result files is not switched on yet. Nothing is marked paid from this page until it is.</p>"), "Apply is off");
  assert.equal(html.includes("/apply"), false, "no apply form while Apply is off");
  // The list now shows the file, pending.
  const list = await shown(x, PATH);
  assert.ok(list.includes(`<tr><td><a href="${PATH}/${fileId}">${minutes(stored!.uploaded_at)}</a></td><td>AUB result file</td><td>2</td><td>Not applied yet</td></tr>`), "the list row, whole");
  // Apply, even with the reviewed outcome, is refused while Apply is off.
  const apply = await x.call("finance", `${PATH}/${fileId}/apply`, { method: "POST", type: "application/json", body: JSON.stringify({ review: json.preview!.reviewId }) });
  assert.deepEqual([apply.status, apply.headers.get("cache-control"), await apply.text()], [409, "no-store", '{"error":"apply_disabled"}'], "Apply is refused while it is off");
  assert.deepEqual(await snapshot(), uploaded, "previews, pages and the refused apply wrote nothing to the twelve watched tables");
  assert.deepEqual(await lines(), [{ id: LINE.amal, paid: false }, { id: LINE.badr, paid: false }, { id: LINE.omar, paid: false }], "no line is paid");
});

test("BANK_RESULTS_ACCEPT_APPLY with Apply on, Finance applies exactly the reviewed outcome once, holds what it can't match, traces held and paid lines, and completes a transfer when its last line is paid; a company outside StudentHub is not settled", async (t) => {
  const x = await gateway(t, true);
  const apply = (fileId: string, review: string, form = true) => x.call("finance", `${PATH}/${fileId}/apply`, { method: "POST", accept: form ? "text/html" : "application/json",
    type: form ? "application/x-www-form-urlencoded" : "application/json", body: form ? `review=${review}` : JSON.stringify({ review }) });
  const review = async (fileId: string) => (await shownJson<FileJson>(x, `${PATH}/${fileId}`)).preview!;

  // File A pays Amal and holds a row for an unknown line. The page offers the apply form with the review it shows.
  const a = await submitted(x, await aub(["REF-A", LINE.amal], ["REF-Z", "L-unknown"]));
  const reviewA = await review(a);
  const page = await shown(x, `${PATH}/${a}`);
  assert.ok(page.includes(`<form method="post" action="${PATH}/${a}/apply"><input type="hidden" name="review" value="${reviewA.reviewId}"><button>Apply this file</button></form>`),
    "the apply form carries the review shown");
  // An apply that approves any other outcome writes nothing and answers the fresh review.
  const before = await snapshot();
  const stale = await apply(a, "0".repeat(64), false);
  assert.equal(stale.status, 409, "an apply of another outcome is refused");
  assert.deepEqual(await stale.json(), { error: "review_changed", review: { ...reviewA, kind: "changed" } }, "and answers the fresh review");
  assert.deepEqual(await snapshot(), before, "a refused apply wrote nothing to the twelve watched tables");
  // The reviewed apply: back to the file, Amal paid, the row recorded, the transfer not yet complete (Badr is unpaid).
  const applied = await apply(a, reviewA.reviewId);
  assert.deepEqual([applied.status, applied.headers.get("location")], [303, `${PATH}/${a}`], "the apply goes back to the file");
  assert.deepEqual(await lines(), [{ id: LINE.amal, paid: true }, { id: LINE.badr, paid: false }, { id: LINE.omar, paid: false }], "only Amal's line is paid");
  assert.equal(await transferStatus(ids.october), "distributing", "October is not complete while Badr is unpaid");
  assert.deepEqual(changed(before, await snapshot()), ["bank_result_files", "bank_result_rows", "bank_result_confirmations", "pay_transfer_lines"],
    "an apply that completes nothing writes the file's status, its rows, the confirmation and the paid flag");
  const { rows: [fileA] } = await pool.query<{ applied_at: Date; applied_by: string }>("SELECT applied_at, applied_by FROM bank_result_files WHERE id = $1", [a]);
  assert.equal(fileA!.applied_by, "fin");
  const appliedPage = await shown(x, `${PATH}/${a}`);
  assert.ok(appliedPage.includes(`<p>Applied ${minutes(fileA!.applied_at)} UTC.</p>`), "the file says when it was applied");
  assert.ok(appliedPage.includes(`<tr><td>3</td><td>Marks the line paid</td><td><a href="${PATH}/transfers/${ids.october}#line-${LINE.amal}">${LINE.amal}</a></td><td></td></tr>`),
    "the recorded row links the line to its transfer");
  assert.equal(appliedPage.includes("/apply"), false, "no apply form once applied");
  const beforeTwice = await snapshot();
  const twice = await apply(a, reviewA.reviewId, false);
  assert.deepEqual([twice.status, await twice.text()], [409, '{"error":"already_applied"}'], "a file is applied once");
  assert.deepEqual(await snapshot(), beforeTwice, "a repeated apply wrote nothing to the twelve watched tables, applied_at included");

  // File B reuses REF-A for Badr: held, nothing paid.
  const b = await submitted(x, await aub(["REF-A", LINE.badr]));
  const reviewB = await review(b);
  assert.deepEqual(reviewB.decisions, [{ kind: "hold", rowNumber: 3, reason: "reference_conflict", lineIds: [LINE.amal, LINE.badr] }],
    "a reference already used is held, naming the line it paid and the line this row asks for");
  const beforeB = await snapshot();
  assert.equal((await apply(b, reviewB.reviewId)).status, 303);
  assert.deepEqual(changed(beforeB, await snapshot()), ["bank_result_files", "bank_result_rows"], "a held-only apply writes the file's status and its row, nothing else");
  assert.deepEqual(await lines(), [{ id: LINE.amal, paid: true }, { id: LINE.badr, paid: false }, { id: LINE.omar, paid: false }], "a held row pays nothing");
  // Finance finds the held rows from the ordinary pages: newest first, each naming its line and whether it is paid now.
  const held = await shownJson<{ held: Array<{ fileId: string; rowNumber: number; reason: string; reference: string | null; lines: unknown[] }>; page: number; more: boolean }>(x, `${PATH}/held`);
  assert.deepEqual({ ...held, held: held.held.map(({ fileId, rowNumber, reason, reference, lines: l }) => ({ fileId, rowNumber, reason, reference, lines: l })) }, { page: 1, more: false, held: [
    { fileId: b, rowNumber: 3, reason: "reference_conflict", reference: "REF-A", lines: [{ lineId: LINE.amal, transferId: ids.october, paid: true }, { lineId: LINE.badr, transferId: ids.october, paid: false }] },
    { fileId: a, rowNumber: 4, reason: "unmatched", reference: "REF-Z", lines: [] }] }, "the held rows, newest first");
  const heldHtml = await shown(x, `${PATH}/held`);
  assert.ok(heldHtml.includes(`<td>3</td><td>This bank reference is already used for another line or another row.</td><td>REF-A</td><td><a href="${PATH}/transfers/${ids.october}#line-${LINE.amal}">${LINE.amal}</a> (paid)<br>`
    + `<a href="${PATH}/transfers/${ids.october}#line-${LINE.badr}">${LINE.badr}</a> (unpaid)</td></tr>`), "the held row, linked to both lines with whether each is paid now");
  assert.ok(heldHtml.includes("<td>4</td><td>No line waiting for payment matches this row.</td><td>REF-Z</td><td>No line found</td></tr>"), "the unmatched row");
  // The transfer's record: Amal paid with which reference, file and row; Badr unpaid, with the row that held him.
  const record = await shownJson<{ transferId: string; companyId: string; status: string; lines: Array<{ lineId: string; paid: boolean; payment: { reference: string; fileId: string; rowNumber: number } | null; rows: Array<{ fileId: string; rowNumber: number; kind: string; reason: string }> }> }>(x, `${PATH}/transfers/${ids.october}`);
  assert.deepEqual([record.transferId, record.companyId, record.status], [ids.october, "P", "distributing"]);
  const [amal, badr] = record.lines;
  assert.deepEqual([amal!.lineId, amal!.paid, amal!.payment && { reference: amal!.payment.reference, fileId: amal!.payment.fileId, rowNumber: amal!.payment.rowNumber },
    amal!.rows.map(({ fileId, rowNumber, kind, reason }) => ({ fileId, rowNumber, kind, reason }))],
    [LINE.amal, true, { reference: "REF-A", fileId: a, rowNumber: 3 }, [{ fileId: b, rowNumber: 3, kind: "hold", reason: "reference_conflict" }]], "Amal: paid by file A, row 3, and named by file B's held row");
  assert.deepEqual([badr!.lineId, badr!.paid, badr!.payment, badr!.rows.map(({ fileId, rowNumber, kind, reason }) => ({ fileId, rowNumber, kind, reason }))],
    [LINE.badr, false, null, [{ fileId: b, rowNumber: 3, kind: "hold", reason: "reference_conflict" }]], "Badr: unpaid, held by file B, row 3");
  const recordHtml = await shown(x, `${PATH}/transfers/${ids.october}`);
  assert.ok(recordHtml.includes(`<tr id="line-${LINE.badr}"><td>${LINE.badr}</td><td>badr</td><td>KWD 20.000</td><td>Unpaid</td>`), "Badr's line, unpaid");
  assert.ok(recordHtml.includes(`<tr id="line-${LINE.amal}"><td>${LINE.amal}</td><td>amal</td><td>KWD 12.500</td><td>Paid: bank reference REF-A, <a href="${PATH}/${a}">file</a> row 3, `), "Amal's line, paid");

  // File C pays Badr with a new reference: the last line of October is paid, so October completes.
  const c = await submitted(x, await aub(["REF-C", LINE.badr]));
  const reviewC = await review(c);
  assert.deepEqual(reviewC.completedTransferIds, [ids.october], "the preview says October completes");
  const beforeC = await snapshot();
  assert.equal((await apply(c, reviewC.reviewId)).status, 303);
  assert.deepEqual(await lines(), [{ id: LINE.amal, paid: true }, { id: LINE.badr, paid: true }, { id: LINE.omar, paid: false }], "Badr is paid");
  assert.equal(await transferStatus(ids.october), "complete", "October is complete");
  assert.deepEqual(changed(beforeC, await snapshot()), ["bank_result_files", "bank_result_rows", "bank_result_confirmations", "pay_transfers", "pay_transfer_lines", "pay_transfer_lifecycle_history"],
    "completing writes the transfer's status and its lifecycle history too, and touches no invoice, company, person, grant or session");

  // Outside Co is not under StudentHub: its file is uploaded, but Finance may not settle it, and nothing is written.
  const o = await submitted(x, await aub(["REF-O", LINE.omar]));
  const outsideJson = await shownJson<FileJson>(x, `${PATH}/${o}`);
  assert.deepEqual(outsideJson.preview, { kind: "refused", code: "forbidden" }, "the preview is refused for a company Finance may not settle");
  assert.ok((await shown(x, `${PATH}/${o}`)).includes("<p>You can't settle the transfers in this file.</p>"), "the page says so");
  const beforeO = await snapshot();
  const refused = await apply(o, "1".repeat(64), false);
  assert.deepEqual([refused.status, await refused.text()], [403, '{"error":"forbidden"}'], "applying it is forbidden");
  assert.deepEqual(await snapshot(), beforeO, "a forbidden apply wrote nothing to the twelve watched tables");
});

test("BANK_RESULTS_ACCEPT_DENIED only StudentHub Finance over every operator organization reaches the pages; others get the same not found, signed out and unknown sessions sign in, posts from elsewhere are forbidden, and a bad upload is refused with nothing written", async (t) => {
  const x = await gateway(t, true);
  const fileId = await submitted(x, await aub(["REF-D", LINE.amal]));
  const stored = await snapshot();
  // The not-found answer, pinned once per format from Finance asking for a file that does not exist.
  const missing: Record<string, string> = {};
  for (const [accept, type, text] of [["text/html", "text/html; charset=utf-8", "<main><h1>Not found</h1><p>The page could not be found.</p>"],
    ["application/json", "application/json", '{"error":"not_found"}']] as const) {
    const res = await x.call("finance", `${PATH}/${randomUUID()}`, { accept });
    assert.deepEqual([res.status, res.headers.get("content-type"), res.headers.get("cache-control")], [404, type, "no-store"], `the not-found ${accept}`);
    missing[accept] = await res.text();
    assert.ok(accept === "text/html" ? missing[accept]!.includes(text) : missing[accept] === text, `the not-found ${accept} body`);
  }
  // Anyone but central Finance: admin, finance on StudentHub itself only, a company's own finance, a person.
  for (const persona of ["admin", "financeSelf", "companyFinance", "person"] as const) for (const accept of ["text/html", "application/json"]) {
    for (const path of [PATH, `${PATH}/${fileId}`, `${PATH}/held`, `${PATH}/transfers/${ids.october}`]) {
      const res = await x.call(persona, path, { accept });
      assert.equal(res.status, 404, `${persona} GET ${path} ${accept}`);
      assert.equal(await res.text(), missing[accept], `${persona} GET ${path} ${accept}: the same bytes as a missing file`);
    }
    const up = await x.upload(persona, "aub", await aub(["REF-X", LINE.badr]), { accept });
    assert.deepEqual([up.status, await up.text()], [404, missing[accept]], `${persona} upload ${accept}`);
    const ap = await x.call(persona, `${PATH}/${fileId}/apply`, { method: "POST", accept, type: "application/json", body: JSON.stringify({ review: "a".repeat(64) }) });
    assert.deepEqual([ap.status, await ap.text()], [404, missing[accept]], `${persona} apply ${accept}`);
  }
  // Signed out and unknown sessions are asked to sign in, with the same status and body.
  for (const accept of ["text/html", "application/json"]) {
    const signedOut = await x.call(null, PATH, { accept });
    assert.equal(signedOut.status, 401, `signed out ${accept}`);
    const signIn = await signedOut.text();
    if (accept === "text/html") assert.ok(signIn.includes("<p>Sign in to see bank result files.</p>"), "the sign-in page");
    else assert.equal(signIn, '{"error":"unauthorized"}');
    const unknown = await x.call("unknown", PATH, { accept });
    assert.deepEqual([unknown.status, await unknown.text()], [401, signIn], `an unknown session ${accept}: the same status and body`);
  }
  // Posts from another site are forbidden before the session is read, for Finance too.
  const crossUpload = await x.upload("finance", "aub", await aub(["REF-Y", LINE.badr]), { origin: "https://elsewhere.test.invalid" });
  assert.deepEqual([crossUpload.status, await crossUpload.text()], [403, '{"error":"forbidden"}'], "a cross-site upload is forbidden");
  const crossApply = await x.call("finance", `${PATH}/${fileId}/apply`, { method: "POST", origin: "https://elsewhere.test.invalid", type: "application/json", body: JSON.stringify({ review: "a".repeat(64) }) });
  assert.deepEqual([crossApply.status, await crossApply.text()], [403, '{"error":"forbidden"}'], "a cross-site apply is forbidden");
  // Bad uploads and applies, as Finance.
  const notWorkbook = await x.upload("finance", "aub", Buffer.from("not a workbook"));
  assert.deepEqual([notWorkbook.status, await notWorkbook.text()], [422, '{"error":"unreadable"}'], "a file that is not a workbook");
  const wrongBank = await x.upload("finance", "kfh", await aub(["REF-K", LINE.badr]));
  assert.equal(wrongBank.status, 422, "an AUB file uploaded as KFH");
  assert.equal((await wrongBank.json() as { error: string }).error, "missing_headers", "is missing the KFH columns");
  const noRows = await x.upload("finance", "aub", await workbook([[""], AUB_HEAD]));
  assert.deepEqual([noRows.status, await noRows.text()], [422, '{"error":"no_rows"}'], "a file with no rows");
  const plain = await x.call("finance", PATH, { method: "POST", type: "application/json", body: "{}" });
  assert.deepEqual([plain.status, await plain.text()], [400, '{"error":"invalid_request"}'], "a post that is not a multipart upload");
  const noReview = await x.call("finance", `${PATH}/${fileId}/apply`, { method: "POST", type: "application/json", body: JSON.stringify({ review: "short" }) });
  assert.deepEqual([noReview.status, await noReview.text()], [400, '{"error":"invalid_request"}'], "an apply without a review identity");
  // Each path takes its own methods.
  for (const [path, method, allow] of [[PATH, "DELETE", "GET, POST"], [`${PATH}/${fileId}`, "POST", "GET"], [`${PATH}/held`, "POST", "GET"], [`${PATH}/${fileId}/apply`, "GET", "POST"]] as const) {
    const res = await x.call("finance", path, { method, type: "application/json", ...(method === "GET" ? {} : { body: "{}" }) });
    assert.deepEqual([res.status, res.headers.get("allow")], [405, allow], `${method} ${path}`);
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied or refused call wrote anything to the twelve watched tables");
});
