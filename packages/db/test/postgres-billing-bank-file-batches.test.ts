import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { BANK_FILE_SUMMARY_PAGE_SIZE, PostgresBankFileBatchStore, PostgresTransferInvoiceEffects, bankFileManifestDigest, bankFilePayeesDigest, operatorFinanceGate } from "@studenthub/db/billing";
import { APPROVED_BANK_FILE_FORMATS, renderBankFile, type BankFileFormat, type BankFileRenderInput } from "@studenthub/pay-contracts";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";

// A-19 bank file manifests (the prepare half of the bank file contract, section 6) against PostgreSQL, with
// A-18's production gate and per-company rule, then the frozen payees and the render boundary. Synthetic data only:
// IBANs are published test numbers, names and banks are made up, and the one format below exists in this test alone.
const url = process.env.DATABASE_URL;
let admin: pg.Pool, pool: pg.Pool, schema: string, stores: Record<string, string>;
const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
const batches = () => new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
/** A store that also knows the given formats: tests only, to prove the boundary with a format of their own. */
const batchesWith = (formats: readonly BankFileFormat[]) => new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision, formats);
// A format that exists in this test only, to prove the boundary; not a bank format.
const fixture = (over: Partial<{ total: string; count: number; files: { name: string; mediaType: string; bytes: Uint8Array }[]; hold: string; fail: boolean }> = {}): BankFileFormat => ({
  id: "test-only", version: "1",
  render: (i: BankFileRenderInput) => {
    if (over.fail) throw new Error("boom");
    if (over.hold !== undefined) return { kind: "hold", reason: over.hold };
    const text = `H,${i.facts.serial},${i.facts.effectiveDate}\n` + i.lines.map((l, n) => `${l.position},${i.payees[n]!.iban},${l.candidateTotal}\n`).join("");
    return { kind: "rendered", lineCount: over.count ?? i.lines.length, candidateTotal: over.total ?? i.candidateTotal,
      files: over.files ?? [{ name: `T${i.facts.serial}.txt`, mediaType: "text/plain; charset=utf-8", bytes: new TextEncoder().encode(text) }] };
  },
});
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
const testFacts = async () => ({ formatId: "test-only", formatVersion: "1", effectiveDate: await kuwaitToday() });
const allow: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, allow, new PostgresTransferInvoiceEffects()), () => new Date());
const C1 = "00000000-0000-4000-8000-000000000001", C2 = "00000000-0000-4000-8000-000000000002", C3 = "00000000-0000-4000-8000-000000000003";

before(async () => {
  assert.ok(url, "DATABASE_URL must point to a disposable scratch PostgreSQL database");
  admin = new pg.Pool({ connectionString: url });
});
beforeEach(async () => {
  schema = `bank_file_batches_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema} -c statement_timeout=8000` });
  await runMigrations(pool);
  // root is StudentHub; P sits under it; X is a company outside it.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('X','X legal',NULL)");
  for (const id of ["fin", "cfin", "staff", "w1", "w2"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('cfin','P','finance','subtree'),('staff','root','staff','subtree')");
  stores = { P: randomUUID(), X: randomUUID() };
  for (const [org, id] of Object.entries(stores)) {
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Avenues',$3,$3)", [id, org, "a".repeat(64)]);
  }
});
afterEach(async () => { await pool?.end(); if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); });
after(async () => { await admin?.end(); });

async function transfer(id: string, company: string, lines: readonly [string, string, string][], ...actions: TransferAction[]) {
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,'2026-11-01','2026-11-30','KWD')", [id, company]);
  for (const [line, person, candidate] of lines) {
    await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,'KWD',$5,$5::numeric + 0.5,'synthetic','{}')",
      [line, id, person, stores[company], candidate]);
  }
  await act(id, ...actions);
}
async function act(id: string, ...actions: TransferAction[]) {
  for (const action of actions) assert.equal((await lifecycle().transition({ principalId: "fin", actingAs: false }, id, action)).kind, "changed", action);
}
const version = async (id: string) => (await pool.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id=$1", [id])).rows[0]!.version;

test("BANK_FILE_BATCH_PREPARE Finance prepares a locked transfer's manifest once: every line in a fixed order, its count, total and digest; the same command returns it again", async () => {
  await transfer("T-nov", "P", [["L-b", "w2", "15.250"], ["L-a", "w1", "10.000"], ["L-B", "w1", "0.500"]], "lock");
  const v = await version("T-nov");
  const prepared = await batches().prepare("fin", "T-nov", v, C1);
  assert.equal(prepared.kind, "prepared");
  const m = prepared.kind === "prepared" ? prepared.manifest : assert.fail();
  assert.deepEqual([m.transferId, m.transferVersion, m.currencyCode, m.lineCount, m.candidateTotal, m.preparedBy, m.voided],
    ["T-nov", v, "KWD", 3, "25.750", "fin", null]);
  assert.deepEqual(m.lines.map((l) => [l.position, l.lineId, l.personId, l.candidateTotal]),
    [[1, "L-B", "w1", "0.500"], [2, "L-a", "w1", "10.000"], [3, "L-b", "w2", "15.250"]], "byte order of line ids, whatever the collation");
  // Version 1 of the digest, written out by hand so a change to its shape is caught here.
  const canonical = `{"v":1,"transferId":"T-nov","transferVersion":${v},"currencyCode":"KWD","lines":[["L-B","w1","0.500"],["L-a","w1","10.000"],["L-b","w2","15.250"]]}`;
  assert.equal(m.manifestSha256, createHash("sha256").update(canonical).digest("hex"));
  assert.notEqual(bankFileManifestDigest({ transferId: "T-nov", transferVersion: v + 1, currencyCode: "KWD", lines: m.lines }), m.manifestSha256, "the version is part of the digest");
  assert.deepEqual(await batches().prepare("fin", "T-nov", v, C1), prepared, "a repeated command returns the same manifest");
  assert.deepEqual(await batches().manifest("fin", m.batchId), m);
  assert.deepEqual(await batches().manifests("fin", "T-nov"), [m]);
  assert.equal((await pool.query("SELECT status FROM pay_transfers WHERE id='T-nov'")).rows[0].status, "locked", "preparing does not mark the transfer sent");
});

test("BANK_FILE_BATCH_REFUSE only a live locked transfer at the expected version, once; a reused command id is a conflict", async () => {
  await transfer("T-draft", "P", [["L-1", "w1", "1.000"]]);
  await transfer("T-nov", "P", [["L-2", "w1", "2.000"]], "lock");
  const v = await version("T-nov");
  assert.deepEqual(await batches().prepare("fin", "T-draft", await version("T-draft"), C1), { kind: "refused", code: "not_locked" });
  assert.deepEqual(await batches().prepare("fin", "T-nov", v + 1, C1), { kind: "refused", code: "version_changed" });
  const first = await batches().prepare("fin", "T-nov", v, C1);
  const id = first.kind === "prepared" ? first.manifest.batchId : assert.fail();
  assert.deepEqual(await batches().prepare("fin", "T-nov", v, C2), { kind: "refused", code: "already_prepared", batchId: id });
  assert.deepEqual(await batches().prepare("fin", "T-nov", v + 1, C1), { kind: "refused", code: "command_conflict" });
  for (const [who, id, at, command] of [["fin", "bad id", v, C3], ["fin", "T-nov", -1, C3], ["fin", "T-nov", v, "not-a-uuid"], [" ", "T-nov", v, C3]] as const) {
    const bad = [who, id, at, command];
    assert.deepEqual(await batches().prepare(who, id, at, command), { kind: "refused", code: "invalid_input" }, String(bad));
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pay_bank_file_batches")).rows[0].n, 1);
});

test("BANK_FILE_BATCH_GATE a company's own finance user, staff, a worker and a company outside StudentHub read as not found", async () => {
  await transfer("T-nov", "P", [["L-1", "w1", "1.000"]], "lock");
  await transfer("T-x", "X", [["L-9", "w2", "1.000"]], "lock");
  const prepared = await batches().prepare("fin", "T-nov", await version("T-nov"), C1);
  const id = prepared.kind === "prepared" ? prepared.manifest.batchId : assert.fail();
  for (const who of ["cfin", "staff", "w1"]) {
    assert.deepEqual(await batches().prepare(who, "T-nov", await version("T-nov"), C2), { kind: "refused", code: "not_found" }, who);
    assert.equal(await batches().manifest(who, id), null, who);
    assert.equal(await batches().manifests(who, "T-nov"), null, who);
    assert.deepEqual(await batches().void(who, id, C3), { kind: "refused", code: "not_found" }, who);
  }
  assert.deepEqual(await batches().prepare("fin", "T-x", await version("T-x"), C2), { kind: "refused", code: "not_found" });
  assert.deepEqual(await batches().prepare("fin", "T-none", 0, C2), { kind: "refused", code: "not_found" });
  assert.equal(await batches().manifest("fin", C3), null);
});

test("BANK_FILE_BATCH_VOID in error while still locked; changed once unlocked; in use once sent; voided once; a fresh manifest after", async () => {
  await transfer("T-nov", "P", [["L-1", "w1", "1.000"]], "lock");
  const v1 = await version("T-nov");
  const a = await batches().prepare("fin", "T-nov", v1, C1);
  const first = a.kind === "prepared" ? a.manifest.batchId : assert.fail();
  await act("T-nov", "payment_sent");
  assert.deepEqual(await batches().void("fin", first, C2), { kind: "refused", code: "in_use" }, "sent to the bank without an unlock: the manifest stays");
  await act("T-nov", "admin_unlock");
  await pool.query("UPDATE pay_transfer_lines SET candidate_total='3.000' WHERE id='L-1'");
  await act("T-nov", "lock");
  const voided = await batches().void("fin", first, C2);
  assert.deepEqual(voided.kind === "voided" && [voided.manifest.voided?.reason, voided.manifest.voided?.by], ["transfer_changed", "fin"]);
  assert.deepEqual(await batches().void("fin", first, C2), voided, "the same void command returns the same result");
  assert.deepEqual(await batches().void("fin", first, C3), { kind: "refused", code: "already_voided" });
  const replayed = await batches().prepare("fin", "T-nov", v1, C1);
  const receipt = a.kind === "prepared" ? a.manifest : assert.fail();
  assert.deepEqual(replayed.kind === "prepared" && { ...replayed.manifest, voided: null }, receipt, "a replay returns the same receipt");
  assert.equal(replayed.kind === "prepared" && replayed.manifest.voided?.reason, "transfer_changed", "and the present status beside it");
  const v2 = await version("T-nov");
  const b = await batches().prepare("fin", "T-nov", v2, C3);
  const second = b.kind === "prepared" ? b.manifest : assert.fail();
  assert.deepEqual([second.candidateTotal, second.lines[0]?.candidateTotal, second.transferVersion], ["3.000", "3.000", v2]);
  const C4 = "00000000-0000-4000-8000-000000000004";
  const err = await batches().void("fin", second.batchId, C4);
  assert.deepEqual(err.kind === "voided" && err.manifest.voided?.reason, "prepared_in_error");
  assert.deepEqual(await batches().prepare("fin", "T-nov", v2, C4), { kind: "refused", code: "command_conflict" }, "a void's id is not a prepare's, even for the same transfer");
  assert.deepEqual((await batches().manifests("fin", "T-nov"))?.map((m) => [m.batchId, m.voided?.reason]), [[second.batchId, "prepared_in_error"], [first, "transfer_changed"]]);
  assert.deepEqual(await batches().void("fin", C3, "00000000-0000-4000-8000-000000000005"), { kind: "refused", code: "not_found" });
  await transfer("T-del", "P", [["L-9", "w2", "4.000"]], "lock");
  const d = await batches().prepare("fin", "T-del", await version("T-del"), "00000000-0000-4000-8000-000000000006");
  const deleted = d.kind === "prepared" ? d.manifest.batchId : assert.fail();
  await act("T-del", "delete");
  assert.deepEqual((await batches().manifests("fin", "T-del"))?.map((m) => [m.batchId, m.voided]), [[deleted, null]], "a deleted transfer's live manifest is still listed");
  assert.deepEqual(await batches().prepare("fin", "T-del", d.kind === "prepared" ? d.manifest.transferVersion : -1, "00000000-0000-4000-8000-000000000006"), d,
    "a prepare replays after its transfer is deleted");
  assert.deepEqual(await batches().void("fin", deleted, "00000000-0000-4000-8000-000000000006"), { kind: "refused", code: "command_conflict" }, "a prepare's id is not a void's");
  const gone = await batches().void("fin", deleted, "00000000-0000-4000-8000-000000000007");
  assert.equal(gone.kind === "voided" && gone.manifest.voided?.reason, "transfer_changed");
  await transfer("T-dec", "P", [["L-8", "w1", "1.000"]], "lock");
  assert.deepEqual(await batches().prepare("fin", "T-dec", await version("T-dec"), "00000000-0000-4000-8000-000000000007"), { kind: "refused", code: "command_conflict" },
    "a void's id is not a prepare's");
});

test("BANK_FILE_BATCH_DB the tables refuse a partial, edited, deleted or stale manifest whoever writes", async () => {
  await transfer("T-nov", "P", [["L-1", "w1", "1.000"], ["L-2", "w2", "2.000"]], "lock");
  await transfer("T-other", "P", [["L-9", "w1", "9.000"]], "lock");
  const v = await version("T-nov");
  const insert = (lines: readonly [number, string, string, string][], over: { version?: number; count?: number; total?: string } = {}) => (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const id = randomUUID();
      await client.query(`INSERT INTO pay_bank_file_batches(id,command_id,transfer_id,transfer_version,currency_code,line_count,candidate_total,manifest_sha256,prepared_by)
        VALUES($1,$2,'T-nov',$3,'KWD',$4,$5,$6,'fin')`, [id, randomUUID(), over.version ?? v, over.count ?? 2, over.total ?? "3.000", "0".repeat(64)]);
      for (const [pos, line, person, amount] of lines) {
        await client.query("INSERT INTO pay_bank_file_batch_lines(batch_id,position,line_id,person_id,candidate_total) VALUES($1,$2,$3,$4,$5)", [id, pos, line, person, amount]);
      }
      await client.query("COMMIT");
      return id;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  })();
  const refused = { code: "55000" };
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"]], { count: 1, total: "1.000" }), refused, "a line of the transfer is missing");
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [3, "L-2", "w2", "2.000"]]), refused, "a gap in the positions");
  await assert.rejects(insert([[1, "L-2", "w2", "2.000"], [2, "L-1", "w1", "1.000"]]), refused, "lines out of byte order");
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [2, "L-9", "w1", "9.000"]], { total: "10.000" }), refused, "a line of another transfer");
  await assert.rejects(insert([[1, "L-1", "w1", "1.500"], [2, "L-2", "w2", "2.000"]], { total: "3.500" }), refused, "an amount that is not the line's");
  await assert.rejects(insert([[1, "L-1", "w2", "1.000"], [2, "L-2", "w2", "2.000"]]), refused, "a person who is not the line's");
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"]], { total: "4.000" }), refused, "a total that is not the lines'");
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"]], { version: v - 1 }), refused, "a version that is not the transfer's");
  const id = await insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"]]);
  await assert.rejects(batches().manifest("fin", id), /digest does not match/, "a manifest written with a digest that is not its content is never read back");
  await assert.rejects(pool.query("UPDATE pay_bank_file_batches SET candidate_total='9.000' WHERE id=$1", [id]), refused);
  await assert.rejects(pool.query("UPDATE pay_bank_file_batches SET candidate_total='9.000', void_command_id=$2, void_reason='prepared_in_error', voided_by='fin', voided_at=now() WHERE id=$1",
    [id, randomUUID()]), refused, "a void changes nothing else");
  await assert.rejects(pool.query("UPDATE pay_bank_file_batch_lines SET candidate_total='9.000' WHERE batch_id=$1", [id]), refused);
  await assert.rejects(pool.query("DELETE FROM pay_bank_file_batch_lines WHERE batch_id=$1", [id]), refused);
  await assert.rejects(pool.query("DELETE FROM pay_bank_file_batches WHERE id=$1", [id]), refused);
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_batches CASCADE"), refused);
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_batch_lines CASCADE"), refused);
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"]]), { code: "23505" }, "one live manifest per transfer");
  const voidAs = (batch: string, reason: string) => pool.query("UPDATE pay_bank_file_batches SET void_command_id=$2, void_reason=$3, voided_by='fin', voided_at=now() WHERE id=$1", [batch, randomUUID(), reason]);
  await assert.rejects(voidAs(id, "transfer_changed"), refused, "not changed while still locked at its version");
  await voidAs(id, "prepared_in_error");
  await assert.rejects(pool.query("UPDATE pay_bank_file_batches SET void_command_id=$2 WHERE id=$1", [id, randomUUID()]), refused, "voided at most once");
  const live = await insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"]]);
  await act("T-nov", "payment_sent");
  await assert.rejects(voidAs(live, "prepared_in_error"), refused, "in use once sent");
  await assert.rejects(voidAs(live, "transfer_changed"), refused, "in use once sent");
  await act("T-nov", "admin_unlock");
  await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES('L-3','T-nov','w1',$1,'KWD','5.000','5.000','synthetic','{}')", [stores.P]);
  await assert.rejects(pool.query("INSERT INTO pay_bank_file_batch_lines(batch_id,position,line_id,person_id,candidate_total) VALUES($1,3,'L-3','w1','5.000')", [live]), refused,
    "a line cannot join a manifest after it was prepared");
  await assert.rejects(voidAs(live, "prepared_in_error"), refused, "changed, not in error, once unlocked");
  await voidAs(live, "transfer_changed");
  await assert.rejects(insert([[1, "L-1", "w1", "1.000"], [2, "L-2", "w2", "2.000"], [3, "L-3", "w1", "5.000"]], { version: await version("T-nov"), count: 3, total: "8.000" }), refused,
    "not locked, though every line is listed");
});

// Synthetic banks and payees. Bank A has catalogue payment details; bank B has none.
const BANK_A = "00000000-0000-4000-8000-0000000000a1", BANK_B = "00000000-0000-4000-8000-0000000000b2";
const IBAN_1 = "KW81CBKU0000000000001234560101", IBAN_2 = "GB82WEST12345698765432", IBAN_3 = "GB33BUKB20201555555555";
async function banks() {
  for (const [id, name] of [[BANK_A, "Synthetic Bank A"], [BANK_B, "Synthetic Bank B"]]) {
    await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
      VALUES($1,'bank',$2,lower($2),'active',$3,$3,now(),now())`, [id, name, "a".repeat(64)]);
  }
  await pool.query(`INSERT INTO catalogue_bank_payment_details(bank_id,swift_code,iban_bank_code,abk_code,transfer_type,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'SYNTKWKW','CBKU','7','local',$2,$2,now(),now())`, [BANK_A, "a".repeat(64)]);
}
const details = (person: string, bank: string, iban: string, name: string) => pool.query(
  `INSERT INTO candidate_bank_details(principal_id,bank_id,iban,beneficiary_name) VALUES($1,$2,$3,$4)
   ON CONFLICT (principal_id) DO UPDATE SET bank_id=EXCLUDED.bank_id, iban=EXCLUDED.iban, beneficiary_name=EXCLUDED.beneficiary_name`, [person, bank, iban, name]);
const payeeA1 = { bankId: BANK_A, bankName: "Synthetic Bank A", swiftCode: "SYNTKWKW", ibanBankCode: "CBKU", abkCode: "7", transferType: "local", iban: IBAN_1, beneficiaryName: "Synthetic One" };
const payeeB2 = { bankId: BANK_B, bankName: "Synthetic Bank B", swiftCode: null, ibanBankCode: null, abkCode: null, transferType: null, iban: IBAN_2, beneficiaryName: "Synthetic Two" };
async function prepared(id: string, lines: readonly [string, string, string][], command: string) {
  await transfer(id, "P", lines, "lock");
  const p = await batches().prepare("fin", id, await version(id), command);
  return p.kind === "prepared" ? p.manifest : assert.fail(JSON.stringify(p));
}
const C5 = "00000000-0000-4000-8000-000000000005", C6 = "00000000-0000-4000-8000-000000000006", C7 = "00000000-0000-4000-8000-000000000007";

test("BANK_FILE_PAYEES_FREEZE every line's payee is frozen once, all or none, from the person's own bank details; later edits to them change nothing", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const m = await prepared("T-nov", [["L-a", "w1", "10.000"], ["L-b", "w2", "5.250"]], C1);
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C2), { kind: "held", code: "payee_missing", positions: [2] });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pay_bank_file_payee_freezes")).rows[0].n, 0, "nothing is frozen while a payee is missing");
  assert.equal(await batches().payees("fin", m.batchId), null);
  await details("w2", BANK_B, IBAN_2, "Synthetic Two");
  const frozen = await batches().freezePayees("fin", m.batchId, C2);
  const p = frozen.kind === "frozen" ? frozen.payees : assert.fail(JSON.stringify(frozen));
  assert.deepEqual([p.batchId, p.payeeCount, p.frozenBy], [m.batchId, 2, "fin"]);
  assert.deepEqual(p.payees, [{ position: 1, ...payeeA1 }, { position: 2, ...payeeB2 }]);
  // Version 1 of the payee digest, written out by hand so a change to its shape is caught here.
  const canonical = JSON.stringify({ v: 1, batchId: m.batchId, manifestSha256: m.manifestSha256, payees: [
    [1, BANK_A, "Synthetic Bank A", "SYNTKWKW", "CBKU", "7", "local", IBAN_1, "Synthetic One"], [2, BANK_B, "Synthetic Bank B", null, null, null, null, IBAN_2, "Synthetic Two"]] });
  assert.equal(p.payeesSha256, createHash("sha256").update(canonical).digest("hex"));
  assert.notEqual(bankFilePayeesDigest({ batchId: m.batchId, manifestSha256: "f".repeat(64), payees: p.payees }), p.payeesSha256, "bound to the manifest's digest");
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C2), frozen, "the same command returns the same snapshot");
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C3), { kind: "refused", code: "already_frozen" });
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C1), { kind: "refused", code: "command_conflict" }, "a prepare's id is not a freeze's");
  assert.deepEqual(await batches().void("fin", m.batchId, C2), { kind: "refused", code: "command_conflict" }, "a freeze's id is not a void's");
  await transfer("T-dec", "P", [["L-z", "w1", "1.000"]], "lock");
  assert.deepEqual(await batches().prepare("fin", "T-dec", await version("T-dec"), C2), { kind: "refused", code: "command_conflict" }, "a freeze's id is not a prepare's");
  const dec = await batches().prepare("fin", "T-dec", await version("T-dec"), C5);
  const decId = dec.kind === "prepared" ? dec.manifest.batchId : assert.fail();
  assert.deepEqual(await batches().freezePayees("fin", decId, C2), { kind: "refused", code: "command_conflict" }, "a freeze's id is one manifest's");
  await details("w1", BANK_B, IBAN_3, "Someone Else");
  assert.deepEqual(await batches().payees("fin", m.batchId), p, "a frozen payee is not the profile as it is now");
  assert.deepEqual(await batches().renderInput("fin", m.batchId), { kind: "refused", code: "facts_missing" });
  assert.equal((await batchesWith([fixture()]).freezeFacts("fin", m.batchId, await testFacts(), C6)).kind, "frozen");
  const ready = await batches().renderInput("fin", m.batchId);
  assert.deepEqual(ready.kind === "ready" && [ready.input.payees, ready.input.payeesSha256, ready.input.lines, ready.input.candidateTotal],
    [p.payees, p.payeesSha256, m.lines, "15.250"], "a render reads the snapshot and the manifest, the candidate's amounts, never the company's");
  for (const who of ["cfin", "staff", "w1"]) {
    assert.equal(await batches().payees(who, m.batchId), null, who);
    assert.deepEqual(await batches().freezePayees(who, m.batchId, C4()), { kind: "refused", code: "not_found" }, who);
    assert.deepEqual(await batches().renderInput(who, m.batchId), { kind: "refused", code: "not_found" }, who);
  }
});
const C4 = () => randomUUID();

test("BANK_FILE_PAYEES_RACE an admin's edit to a payee's bank name or payment details, open when the freeze starts, is waited for and frozen as written", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  // An edit a bank's reference-data page writes, still open when the freeze starts. It commits only once the freeze is
  // seen waiting for a lock, or after two seconds, so a failing run never leaves a transaction open.
  const frozenDuring = async (batchId: string, command: string, sql: string) => {
    const edit = await pool.connect();
    try {
      await edit.query("BEGIN");
      await edit.query(sql, [BANK_A]);
      const freeze = batches().freezePayees("fin", batchId, command);
      freeze.catch(() => undefined);
      let waited = false;
      for (let i = 0; i < 100 && !waited; i++) {
        waited = (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n > 0;
        if (!waited) await new Promise((r) => setTimeout(r, 20));
      }
      await edit.query("COMMIT");
      assert.equal(waited, true, `the freeze waits for the open edit: ${sql}`);
      const frozen = await freeze;
      return frozen.kind === "frozen" ? frozen.payees.payees : assert.fail(JSON.stringify(frozen));
    } finally { await edit.query("ROLLBACK").catch(() => undefined); edit.release(); }
  };
  const nov = await prepared("T-nov", [["L-a", "w1", "10.000"]], C1);
  assert.deepEqual(await frozenDuring(nov.batchId, C2, "UPDATE catalogue_items SET name='Synthetic Bank A2', normalized_name='synthetic bank a2' WHERE id=$1"),
    [{ position: 1, ...payeeA1, bankName: "Synthetic Bank A2" }], "the freeze copies the bank's name as the edit committed it");
  const dec = await prepared("T-dec", [["L-z", "w1", "1.000"]], C3);
  assert.deepEqual(await frozenDuring(dec.batchId, C5, "UPDATE catalogue_bank_payment_details SET swift_code='SYNTKWK2', abk_code='8' WHERE bank_id=$1"),
    [{ position: 1, ...payeeA1, bankName: "Synthetic Bank A2", swiftCode: "SYNTKWK2", abkCode: "8" }], "the freeze copies the payment details as the edit committed them");
});

test("BANK_FILE_PAYEES_REFUSE only a live manifest of a transfer still locked at its version is frozen or rendered", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const n = await prepared("T-dec", [["L-d", "w1", "2.000"]], C5);
  assert.equal((await batches().freezePayees("fin", n.batchId, C6)).kind, "frozen");
  await act("T-dec", "payment_sent");
  assert.deepEqual(await batches().renderInput("fin", n.batchId), { kind: "refused", code: "transfer_changed" }, "sent: no longer rendered");
  const m = await prepared("T-nov", [["L-a", "w1", "1.000"]], C1);
  assert.deepEqual(await batches().renderInput("fin", m.batchId), { kind: "refused", code: "not_frozen" });
  await act("T-nov", "admin_unlock", "lock");
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C2), { kind: "refused", code: "transfer_changed" }, "relocked at a new version");
  assert.deepEqual(await batches().renderInput("fin", m.batchId), { kind: "refused", code: "transfer_changed" });
  const voided = await batches().void("fin", m.batchId, C3);
  assert.equal(voided.kind, "voided");
  assert.deepEqual(await batches().freezePayees("fin", m.batchId, C2), { kind: "refused", code: "voided" });
  assert.deepEqual(await batches().renderInput("fin", m.batchId), { kind: "refused", code: "voided" });
  const o = await prepared("T-jan", [["L-j", "w1", "3.000"]], C7);
  await act("T-jan", "delete");
  assert.deepEqual(await batches().freezePayees("fin", o.batchId, C4()), { kind: "refused", code: "transfer_changed" }, "deleted");
  for (const [who, id, command] of [[" ", n.batchId, C4()], ["fin", "bad", C4()], ["fin", n.batchId, "bad"]] as const) {
    assert.deepEqual(await batches().freezePayees(who, id, command), { kind: "refused", code: "invalid_input" }, `${who} ${id} ${command}`);
  }
});

test("BANK_FILE_PAYEES_DB the payee tables refuse a partial, foreign, edited or late snapshot whoever writes", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  await details("w2", BANK_B, IBAN_2, "Synthetic Two");
  const m = await prepared("T-nov", [["L-a", "w1", "1.000"], ["L-b", "w2", "2.000"]], C1);
  const row = (pos: number, p: typeof payeeA1 | typeof payeeB2) => [pos, p.bankId, p.bankName, p.swiftCode, p.ibanBankCode, p.abkCode, p.transferType, p.iban, p.beneficiaryName];
  const freeze = (rows: readonly (readonly unknown[])[], over: { count?: number; batch?: string } = {}) => (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO pay_bank_file_payee_freezes(batch_id,command_id,payee_count,payees_sha256,frozen_by) VALUES($1,$2,$3,$4,'fin')",
        [over.batch ?? m.batchId, randomUUID(), over.count ?? 2, "0".repeat(64)]);
      for (const r of rows) {
        await client.query(`INSERT INTO pay_bank_file_payees(batch_id,position,bank_id,bank_name,swift_code,iban_bank_code,abk_code,transfer_type,iban,beneficiary_name)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [over.batch ?? m.batchId, ...r]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  })();
  const refused = { code: "55000" };
  await assert.rejects(freeze([row(1, payeeA1)]), refused, "a line has no payee");
  await assert.rejects(freeze([row(1, payeeA1)], { count: 1 }), refused, "a count that is not the manifest's");
  await assert.rejects(freeze([row(1, payeeA1), row(2, { ...payeeB2, iban: IBAN_3 })]), refused, "an account that is not the person's");
  await assert.rejects(freeze([row(1, payeeA1), row(2, { ...payeeB2, beneficiaryName: "Someone Else" })]), refused, "a name that is not the person's");
  await assert.rejects(freeze([row(1, payeeA1), row(2, { ...payeeB2, bankName: "Another Bank" })]), refused, "a bank name that is not the catalogue's");
  await assert.rejects(freeze([row(1, { ...payeeA1, swiftCode: "OTHRKWKW" }), row(2, payeeB2)]), refused, "routing that is not the bank's");
  await assert.rejects(freeze([row(1, payeeB2), row(2, payeeA1)]), refused, "payees swapped between lines");
  await freeze([row(1, payeeA1), row(2, payeeB2)]);
  await assert.rejects(batches().payees("fin", m.batchId), /payee digest does not match/, "a snapshot written with a digest that is not its content is never read back");
  await assert.rejects(pool.query("INSERT INTO pay_bank_file_payees(batch_id,position,bank_id,bank_name,iban,beneficiary_name) VALUES($1,3,$2,'Synthetic Bank B',$3,'Synthetic Two')",
    [m.batchId, BANK_B, IBAN_2]), refused, "no position beyond the manifest's lines");
  await assert.rejects(pool.query(`INSERT INTO pay_bank_file_payees(batch_id,position,bank_id,bank_name,swift_code,iban_bank_code,abk_code,transfer_type,iban,beneficiary_name)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [m.batchId, ...row(1, payeeA1)]), { code: "23505" }, "no second payee for a line");
  await assert.rejects(pool.query("UPDATE pay_bank_file_payees SET beneficiary_name='Someone Else' WHERE batch_id=$1", [m.batchId]), refused);
  await assert.rejects(pool.query("DELETE FROM pay_bank_file_payees WHERE batch_id=$1", [m.batchId]), refused);
  await assert.rejects(pool.query("UPDATE pay_bank_file_payee_freezes SET payee_count=3 WHERE batch_id=$1", [m.batchId]), refused);
  await assert.rejects(pool.query("DELETE FROM pay_bank_file_payee_freezes WHERE batch_id=$1", [m.batchId]), refused);
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_payees"), refused);
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_payee_freezes CASCADE"), refused);
  await assert.rejects(freeze([row(1, payeeA1), row(2, payeeB2)]), { code: "23505" }, "frozen once");
  const n = await prepared("T-dec", [["L-d", "w1", "1.000"]], C2);
  await act("T-dec", "payment_sent");
  await assert.rejects(freeze([row(1, payeeA1)], { batch: n.batchId, count: 1 }), refused, "not once the transfer has gone to the bank");
  await act("T-dec", "admin_unlock", "lock");
  await assert.rejects(freeze([row(1, payeeA1)], { batch: n.batchId, count: 1 }), refused, "not after an unlock, though locked again");
  const o = await prepared("T-jan", [["L-j", "w1", "1.000"]], C3);
  await pool.query("UPDATE pay_bank_file_batches SET void_command_id=$2, void_reason='prepared_in_error', voided_by='fin', voided_at=now() WHERE id=$1", [o.batchId, randomUUID()]);
  await assert.rejects(freeze([row(1, payeeA1)], { batch: o.batchId, count: 1 }), refused, "not for a voided manifest");
});

test("BANK_FILE_RENDER no format is approved, so every render holds; a format's bytes are digested and its count and total checked", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  await details("w2", BANK_B, IBAN_2, "Synthetic Two");
  const m = await prepared("T-nov", [["L-a", "w1", "10.125"], ["L-b", "w2", "20.005"]], C1);
  assert.equal((await batches().freezePayees("fin", m.batchId, C2)).kind, "frozen");
  assert.equal((await batchesWith([fixture()]).freezeFacts("fin", m.batchId, await testFacts(), C3)).kind, "frozen");
  const ready = await batches().renderInput("fin", m.batchId);
  const input = ready.kind === "ready" ? ready.input : assert.fail(JSON.stringify(ready));
  assert.equal(APPROVED_BANK_FILE_FORMATS.length, 0, "section 7 holds every bank format");
  assert.deepEqual(await batches().render("fin", m.batchId), { kind: "hold", code: "format_not_approved" }, "the store renders with the canonical approved formats only");
  assert.deepEqual(await renderBankFile(APPROVED_BANK_FILE_FORMATS, input), { kind: "hold", code: "format_not_approved" });
  const rendered = await batchesWith([fixture()]).render("fin", m.batchId);
  const text = `H,1,${input.facts.effectiveDate}\n1,${IBAN_1},10.125\n2,${IBAN_2},20.005\n`;
  assert.deepEqual(rendered.kind === "rendered" && [rendered.formatId, rendered.formatVersion, rendered.lineCount, rendered.candidateTotal,
    rendered.files.map((f) => [f.name, f.mediaType, new TextDecoder().decode(f.bytes), f.sha256])],
  ["test-only", "1", 2, "30.130", [["T1.txt", "text/plain; charset=utf-8", text, createHash("sha256").update(text).digest("hex")]]],
  "the serial and effective date come from the frozen facts");
  assert.deepEqual(await renderBankFile([fixture()], { ...input, facts: { ...input.facts, formatVersion: "2" } }), { kind: "hold", code: "format_not_approved" }, "the approved version only");
  assert.deepEqual(await renderBankFile([fixture({ total: "30.13" })], input), { kind: "hold", code: "format_mismatch" }, "a total that is not the manifest's, to the digit");
  assert.deepEqual(await renderBankFile([fixture({ count: 1 })], input), { kind: "hold", code: "format_mismatch" }, "a count that is not the manifest's");
  const bytes = new Uint8Array([1]);
  for (const files of [[], [{ name: "../x", mediaType: "text/plain", bytes }], [{ name: "a.txt", mediaType: "text/plain", bytes }, { name: "a.txt", mediaType: "text/plain", bytes }],
    [{ name: "a.txt", mediaType: "text/plain", bytes: new Uint8Array() }], [{ name: "a.txt", mediaType: "Text/Plain", bytes }]]) {
    assert.deepEqual(await renderBankFile([fixture({ files })], input), { kind: "hold", code: "format_mismatch" }, JSON.stringify(files));
  }
  assert.deepEqual(await renderBankFile([fixture({ hold: "no_debit_account" })], input), { kind: "hold", code: "format_hold", reason: "no_debit_account" });
  assert.deepEqual(await renderBankFile([fixture({ hold: "IBAN KW81..." })], input), { kind: "hold", code: "format_failed" }, "a hold reason is a code, never data");
  assert.deepEqual(await renderBankFile([fixture({ fail: true })], input), { kind: "hold", code: "format_failed" });
  assert.deepEqual(await renderBankFile([fixture()], { ...input, payees: input.payees.slice(1) }), { kind: "hold", code: "input_mismatch" });
  assert.deepEqual(await renderBankFile([fixture()], { ...input, payees: [...input.payees].reverse() }), { kind: "hold", code: "input_mismatch" });
  assert.equal((await pool.query("SELECT status FROM pay_transfers WHERE id='T-nov'")).rows[0].status, "locked", "rendering does not mark the transfer sent");
  await batches().void("fin", m.batchId, C4());
  assert.deepEqual(await batchesWith([fixture()]).render("fin", m.batchId), { kind: "refused", code: "voided" });
});

test("BANK_FILE_FACTS a file's format, serial and effective date are frozen once after its payees, in an approved format only; serials never repeat", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const store = batchesWith([fixture()]);
  const today = await kuwaitToday();
  const m = await prepared("T-nov", [["L-a", "w1", "1.000"]], C1);
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, await testFacts(), C3), { kind: "refused", code: "not_frozen" }, "payees first");
  assert.equal((await store.freezePayees("fin", m.batchId, C2)).kind, "frozen");
  assert.deepEqual(await batches().freezeFacts("fin", m.batchId, await testFacts(), C3), { kind: "refused", code: "format_not_approved" }, "no format is approved");
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, { ...await testFacts(), formatVersion: "2" }, C3), { kind: "refused", code: "format_not_approved" });
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, { ...await testFacts(), effectiveDate: yesterday }, C3), { kind: "refused", code: "date_passed" }, "no earlier than today in Kuwait");
  for (const effectiveDate of ["2026-02-30", "26-01-01", ""]) {
    assert.deepEqual(await store.freezeFacts("fin", m.batchId, { ...await testFacts(), effectiveDate }, C3), { kind: "refused", code: "invalid_input" }, effectiveDate);
  }
  const frozen = await store.freezeFacts("fin", m.batchId, await testFacts(), C3);
  const f = frozen.kind === "frozen" ? frozen.facts : assert.fail(JSON.stringify(frozen));
  assert.deepEqual([f.batchId, f.formatId, f.formatVersion, f.serial, f.effectiveDate, f.frozenBy], [m.batchId, "test-only", "1", 1, today, "fin"]);
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, await testFacts(), C3), frozen, "the same command returns the same facts");
  const later = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, { ...await testFacts(), effectiveDate: later }, C3), { kind: "refused", code: "command_conflict" }, "the same id for other facts");
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, await testFacts(), C5), { kind: "refused", code: "already_frozen" });
  assert.deepEqual(await store.facts("fin", m.batchId), f);
  assert.deepEqual(await batches().void("fin", m.batchId, C3), { kind: "refused", code: "command_conflict" }, "a facts id is not a void's");
  assert.deepEqual(await store.freezeFacts("fin", m.batchId, await testFacts(), C1), { kind: "refused", code: "command_conflict" }, "a prepare's id is not a facts'");
  const n = await prepared("T-dec", [["L-d", "w1", "2.000"]], C5);
  assert.deepEqual(await store.freezePayees("fin", n.batchId, C3), { kind: "refused", code: "command_conflict" }, "a facts id is not a freeze's");
  assert.equal((await store.freezePayees("fin", n.batchId, C6)).kind, "frozen");
  assert.deepEqual(await store.freezeFacts("fin", n.batchId, await testFacts(), C6), { kind: "refused", code: "command_conflict" }, "a freeze's id is not a facts'");
  assert.deepEqual(await store.freezeFacts("fin", n.batchId, await testFacts(), C3), { kind: "refused", code: "command_conflict" }, "a facts id is one manifest's");
  const second = await store.freezeFacts("fin", n.batchId, { ...await testFacts(), effectiveDate: later }, C7);
  assert.deepEqual(second.kind === "frozen" && [second.facts.serial, second.facts.effectiveDate], [2, later], "the next serial");
  await batches().void("fin", n.batchId, C4());
  const o = await prepared("T-jan", [["L-j", "w1", "3.000"]], C4());
  assert.equal((await store.freezePayees("fin", o.batchId, C4())).kind, "frozen");
  await act("T-jan", "payment_sent");
  assert.deepEqual(await store.freezeFacts("fin", o.batchId, await testFacts(), C4()), { kind: "refused", code: "transfer_changed" }, "not once gone to the bank");
  const q = await prepared("T-feb", [["L-q", "w1", "4.000"]], C4());
  assert.equal((await store.freezePayees("fin", q.batchId, C4())).kind, "frozen");
  await batches().void("fin", q.batchId, C4());
  assert.deepEqual(await store.freezeFacts("fin", q.batchId, await testFacts(), C4()), { kind: "refused", code: "voided" });
  for (const who of ["cfin", "staff", "w1"]) {
    assert.equal(await store.facts(who, m.batchId), null, who);
    assert.deepEqual(await store.freezeFacts(who, q.batchId, await testFacts(), C4()), { kind: "refused", code: "not_found" }, who);
    assert.deepEqual(await store.render(who, m.batchId), { kind: "refused", code: "not_found" }, who);
  }
});

test("BANK_FILE_FACTS_DB the facts table refuses a stale, skipped, early or edited fact whoever writes", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const store = batchesWith([fixture()]);
  const today = await kuwaitToday();
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const ready = async (id: string, command: string) => {
    const b = await prepared(id, [[`L-${id}`, "w1", "1.000"]], command);
    assert.equal((await store.freezePayees("fin", b.batchId, randomUUID())).kind, "frozen");
    return b.batchId;
  };
  const put = (batch: string, serial: number, date = today) => pool.query(
    "INSERT INTO pay_bank_file_batch_facts(batch_id,command_id,format_id,format_version,serial,effective_date,frozen_by) VALUES($1,$2,'test-only','1',$3,$4,'fin')",
    [batch, randomUUID(), serial, date]);
  const refused = { code: "55000" };
  const a = await ready("T-a", C1);
  await assert.rejects(put(a, 2), refused, "a serial that skips");
  await assert.rejects(put(a, 0), refused, "no serial below one");
  await assert.rejects(put(a, 1, yesterday), refused, "an effective date already past");
  await put(a, 1);
  await assert.rejects(put(a, 2), { code: "23505" }, "frozen once");
  const b = await ready("T-b", C2);
  await assert.rejects(put(b, 1), refused, "a serial used before");
  const unfrozen = await prepared("T-c", [["L-T-c", "w1", "1.000"]], C3);
  await assert.rejects(put(unfrozen.batchId, 2), { code: "23503" }, "not before the payees are frozen");
  await act("T-b", "payment_sent");
  await assert.rejects(put(b, 2), refused, "not once the transfer has gone to the bank");
  const d = await ready("T-d", C5);
  await pool.query("UPDATE pay_bank_file_batches SET void_command_id=$2, void_reason='prepared_in_error', voided_by='fin', voided_at=now() WHERE id=$1", [d, randomUUID()]);
  await assert.rejects(put(d, 2), refused, "not for a voided manifest");
  await assert.rejects(pool.query("UPDATE pay_bank_file_batch_facts SET effective_date=effective_date + 1 WHERE batch_id=$1", [a]), refused);
  await assert.rejects(pool.query("DELETE FROM pay_bank_file_batch_facts WHERE batch_id=$1", [a]), refused);
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_batch_facts"), refused);
});

test("BANK_FILE_FACTS_RACE a void racing a freeze or facts: void first leaves nothing frozen, freeze first stays history and renders nothing; serials stay unique", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const store = batchesWith([fixture()]);
  const today = await kuwaitToday();
  const waiting = async () => {
    for (let i = 0; i < 100; i++) {
      if ((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("the second writer never waited");
  };
  // Opens a transaction that does `first` and holds it while `second` starts, then commits it whether or not `second`
  // waited, so a failing run never leaves a transaction open.
  const race = async <T>(first: string, args: unknown[], second: () => Promise<T>) => {
    const c = await pool.connect();
    await c.query("BEGIN");
    await c.query(first, args);
    const contender = second();
    contender.catch(() => undefined);
    try { await waiting(); } finally { await c.query("COMMIT"); c.release(); }
    return contender;
  };
  const VOID = "UPDATE pay_bank_file_batches SET void_command_id=$2, void_reason='prepared_in_error', voided_by='fin', voided_at=now() WHERE id=$1";
  const put = (batch: string, serial: number) => pool.query(
    "INSERT INTO pay_bank_file_batch_facts(batch_id,command_id,format_id,format_version,serial,effective_date,frozen_by) VALUES($1,$2,'test-only','1',$3,$4,'fin')",
    [batch, randomUUID(), serial, today]);
  // A whole, valid freeze written straight to the tables: only a void can make the database refuse it.
  const freezeRow = async (batch: string) => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO pay_bank_file_payee_freezes(batch_id,command_id,payee_count,payees_sha256,frozen_by) VALUES($1,$2,1,$3,'fin')", [batch, randomUUID(), "0".repeat(64)]);
      await c.query(`INSERT INTO pay_bank_file_payees(batch_id,position,bank_id,bank_name,swift_code,iban_bank_code,abk_code,transfer_type,iban,beneficiary_name)
        SELECT $1, s.* FROM pay_bank_file_payee_source($1) s`, [batch]);
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  };

  // Void first, straight to the table and not yet committed: a facts insert waits for it, then refuses.
  const a = await prepared("T-a", [["L-a", "w1", "1.000"]], C1);
  assert.equal((await store.freezePayees("fin", a.batchId, randomUUID())).kind, "frozen");
  await assert.rejects(race(VOID, [a.batchId, randomUUID()], () => put(a.batchId, 1)), { code: "55000" }, "facts never land on a manifest voided first");
  // The same for a payee freeze.
  const b = await prepared("T-b", [["L-b", "w1", "1.000"]], C2);
  await assert.rejects(race(VOID, [b.batchId, randomUUID()], () => freezeRow(b.batchId)), { code: "55000" }, "payees never freeze on a manifest voided first");
  // And through the store: a void first means the facts command is refused, with nothing written.
  const c = await prepared("T-c", [["L-c", "w1", "1.000"]], C3);
  assert.equal((await store.freezePayees("fin", c.batchId, randomUUID())).kind, "frozen");
  const chosen = await testFacts();
  assert.deepEqual(await race(VOID, [c.batchId, randomUUID()], () => store.freezeFacts("fin", c.batchId, chosen, C5)), { kind: "refused", code: "voided" });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pay_bank_file_batch_facts")).rows[0].n, 0);

  // Facts first, not yet committed: the void waits, then voids; the facts stay as history and render nothing.
  const d = await prepared("T-d", [["L-d", "w1", "1.000"]], C6);
  assert.equal((await store.freezePayees("fin", d.batchId, randomUUID())).kind, "frozen");
  await race("INSERT INTO pay_bank_file_batch_facts(batch_id,command_id,format_id,format_version,serial,effective_date,frozen_by) VALUES($1,$2,'test-only','1',1,$3,'fin')",
    [d.batchId, randomUUID(), today], () => pool.query(VOID, [d.batchId, randomUUID()]));
  assert.equal((await store.facts("fin", d.batchId))?.serial, 1, "the facts stay as history");
  assert.deepEqual(await store.render("fin", d.batchId), { kind: "refused", code: "voided" }, "and nothing renders from them");

  // Simultaneous allocations through the store: no deadlock, and the serials are the next two, once each.
  const e = await prepared("T-e", [["L-e", "w1", "1.000"]], C7);
  const g = await prepared("T-g", [["L-g", "w1", "1.000"]], randomUUID());
  for (const x of [e, g]) assert.equal((await store.freezePayees("fin", x.batchId, randomUUID())).kind, "frozen");
  const both = await Promise.allSettled([e, g].map(async (x) => store.freezeFacts("fin", x.batchId, await testFacts(), randomUUID())));
  assert.deepEqual(both.map((r) => r.status === "fulfilled" && r.value.kind === "frozen" ? r.value.facts.serial : "failed").sort(), [2, 3]);

  // Two direct writers: the second waits for the first's serial mutex, then takes the next serial. No deadlock.
  const ready = async (name: string) => {
    const x = await prepared(name, [[`L-${name}`, "w1", "1.000"]], randomUUID());
    assert.equal((await store.freezePayees("fin", x.batchId, randomUUID())).kind, "frozen");
    return x.batchId;
  };
  const FACT = "INSERT INTO pay_bank_file_batch_facts(batch_id,command_id,format_id,format_version,serial,effective_date,frozen_by) VALUES($1,$2,'test-only','1',$3,$4,'fin')";
  const [h, i] = [await ready("T-h"), await ready("T-i")];
  await race(FACT, [h, randomUUID(), 4, today], () => put(i, 5));
  // A direct writer first, then the store: the store waits and takes the serial after it.
  const [j, k] = [await ready("T-j"), await ready("T-k")];
  // A store that does not wait can lose to the direct writer's serial; the next-serial guard then refuses it (55000).
  // Only that refusal becomes a result checked below, so a broken wait fails this assertion; any other error still throws.
  const NEXT_SERIAL_GUARD = "batch facts are frozen only for a live manifest of a locked transfer, with the next serial";
  const after = await race(FACT, [j, randomUUID(), 6, today], () => store.freezeFacts("fin", k, chosen, randomUUID())
    .catch((error: { code?: string; message?: string }) => {
      if (error.code === "55000" && error.message === NEXT_SERIAL_GUARD) return { kind: "refused by the next-serial guard" } as const;
      throw error;
    }));
  assert.equal("facts" in after ? after.facts.serial : after.kind, 7, "the store waits for the direct writer and takes the next serial");
  // The store and a direct writer at once, in either order: never a deadlock; a direct writer that guessed a serial
  // already taken is refused, and the serials stay 1..n with none twice.
  const [m, n] = [await ready("T-m"), await ready("T-n")];
  const mixed = await Promise.allSettled([store.freezeFacts("fin", m, chosen, randomUUID()), put(n, 9)]);
  for (const r of mixed) if (r.status === "rejected") assert.equal((r.reason as { code?: string }).code, "55000", "a mixed pair never deadlocks");
  const serials = (await pool.query("SELECT serial FROM pay_bank_file_batch_facts ORDER BY serial")).rows.map((r) => r.serial);
  assert.deepEqual(serials, serials.map((_, x) => x + 1), "serials run 1..n with no gap and none twice");
  assert.ok(serials.length >= 8);
});

test("BANK_FILE_SUMMARIES Finance's page reads each manifest's receipt, void, payee freeze and facts, newest first, a page at a time, with no line, person or payee", async () => {
  await banks();
  await details("w1", BANK_A, IBAN_1, "Synthetic One");
  const store = batchesWith([fixture()]);
  const old = await prepared("T-nov", [["L-a", "w1", "1.500"]], C1);
  assert.equal((await store.void("fin", old.batchId, C2)).kind, "voided");
  const live = (await store.prepare("fin", "T-nov", await version("T-nov"), C3));
  const m = live.kind === "prepared" ? live.manifest : assert.fail(JSON.stringify(live));
  const frozen = await store.freezePayees("fin", m.batchId, C5);
  const p = frozen.kind === "frozen" ? frozen.payees : assert.fail(JSON.stringify(frozen));
  const set = await store.freezeFacts("fin", m.batchId, await testFacts(), C6);
  const f = set.kind === "frozen" ? set.facts : assert.fail(JSON.stringify(set));
  const voided = await store.manifest("fin", old.batchId);
  const seen = await store.summaries("fin", "T-nov");
  assert.deepEqual(seen, { transferDeleted: false, next: null, manifests: [
    { batchId: m.batchId, transferVersion: m.transferVersion, currencyCode: "KWD", lineCount: 1, candidateTotal: "1.500", manifestSha256: m.manifestSha256,
      preparedAt: m.preparedAt, voided: null, payees: { payeeCount: 1, frozenAt: p.frozenAt },
      facts: { formatId: "test-only", formatVersion: "1", serial: f.serial, effectiveDate: f.effectiveDate } },
    { batchId: old.batchId, transferVersion: old.transferVersion, currencyCode: "KWD", lineCount: 1, candidateTotal: "1.500", manifestSha256: old.manifestSha256,
      preparedAt: old.preparedAt, voided: { reason: "prepared_in_error", at: voided!.voided!.at }, payees: null, facts: null },
  ] });
  assert.doesNotMatch(JSON.stringify(seen), /KW81|Synthetic|w1|L-a|"fin"/, "no account, name, person, line or actor");
  await transfer("T-x", "X", [["L-9", "w2", "1.000"]], "lock");
  for (const who of ["cfin", "staff", "w1"]) assert.equal(await store.summaries(who, "T-nov"), null, who);
  assert.equal(await store.summaries("fin", "T-x"), null, "a company outside StudentHub's finance");
  assert.equal(await store.summaries("fin", "T-none"), null);
  assert.equal(await store.summaries("fin", "bad id!"), null);
  assert.equal(await store.summaries("fin", "T-nov", "not-a-uuid"), null, "a malformed cursor");
  await transfer("T-dec", "P", [["L-d", "w1", "2.000"]], "lock");
  assert.deepEqual(await store.summaries("fin", "T-dec"), { transferDeleted: false, manifests: [], next: null }, "a transfer with nothing prepared");
  assert.equal(await store.summaries("fin", "T-dec", m.batchId), null, "another transfer's manifest is no cursor here");
  assert.equal(await store.summaries("fin", "T-dec", C1), null, "nor is a missing one");

  // Pages of 20, newest first, continued from the last one shown: no manifest on two pages and none left out.
  let last = (await store.prepare("fin", "T-dec", await version("T-dec"), randomUUID()));
  const all = [last.kind === "prepared" ? last.manifest.batchId : assert.fail()];
  for (let i = 0; i < BANK_FILE_SUMMARY_PAGE_SIZE; i++) {
    assert.equal((await store.void("fin", all[0]!, randomUUID())).kind, "voided");
    last = await store.prepare("fin", "T-dec", await version("T-dec"), randomUUID());
    all.unshift(last.kind === "prepared" ? last.manifest.batchId : assert.fail());
  }
  const one = (await store.summaries("fin", "T-dec"))!;
  assert.deepEqual([one.manifests.length, one.next], [BANK_FILE_SUMMARY_PAGE_SIZE, all[BANK_FILE_SUMMARY_PAGE_SIZE - 1]]);
  // A newer manifest prepared between the two pages is newer than the cursor: the second page neither repeats nor skips.
  assert.equal((await store.void("fin", all[0]!, randomUUID())).kind, "voided");
  const newer = await store.prepare("fin", "T-dec", await version("T-dec"), randomUUID());
  assert.equal(newer.kind, "prepared");
  const two = (await store.summaries("fin", "T-dec", one.next!))!;
  assert.deepEqual([two.manifests.length, two.next], [1, null]);
  assert.deepEqual([...one.manifests, ...two.manifests].map((x) => x.batchId), all, "every manifest once, newest first");
  assert.deepEqual((await store.summaries("fin", "T-dec", two.manifests[0]!.batchId))?.manifests, [], "nothing older than the oldest");
  // A deleted transfer's manifests stay readable by its id, as history, and say the transfer was deleted.
  await act("T-dec", "delete");
  const gone = (await store.summaries("fin", "T-dec"))!;
  assert.deepEqual([gone.transferDeleted, gone.manifests[0]?.batchId, gone.manifests[0]?.voided], [true, newer.kind === "prepared" && newer.manifest.batchId, null]);
});

test("BANK_FILE_SUMMARIES_PLAN a continuation page is one index range scan from its cursor, under a generic plan, however deep", async () => {
  await transfer("T-deep", "P", [["L-z", "w1", "1.000"]], "lock");
  let made = await batches().prepare("fin", "T-deep", await version("T-deep"), randomUUID());
  const ids = [made.kind === "prepared" ? made.manifest.batchId : assert.fail()];
  for (let i = 0; i < 60; i++) {
    assert.equal((await batches().void("fin", ids[0]!, randomUUID())).kind, "voided");
    made = await batches().prepare("fin", "T-deep", await version("T-deep"), randomUUID());
    ids.unshift(made.kind === "prepared" ? made.manifest.batchId : assert.fail());
  }
  // Walked a page at a time, the 61 come back once each, newest first, in pages of 20, 20, 20 and 1.
  const walked: string[] = [];
  const sizes: number[] = [];
  let after: string | undefined;
  do {
    const page = (await batches().summaries("fin", "T-deep", after))!;
    walked.push(...page.manifests.map((x) => x.batchId));
    sizes.push(page.manifests.length);
    after = page.next ?? undefined;
  } while (after && sizes.length < 10);
  assert.deepEqual([sizes, walked], [[20, 20, 20, 1], ids], "every page in order, newest first");
  // The plans below are of the statements the store itself sends for a first page and a deep continuation.
  const sent: string[] = [];
  const watched = { connect: async () => {
    const client = await pool.connect();
    const query = client.query;
    client.query = ((text: unknown, ...rest: unknown[]) => {
      if (typeof text === "string" && text.includes("LEFT JOIN pay_bank_file_payee_freezes f")) sent.push(text);
      return (query as (...a: unknown[]) => unknown).call(client, text, ...rest);
    }) as typeof client.query;
    const release = client.release;
    client.release = ((...a: Parameters<typeof release>) => { client.query = query; client.release = release; return release.apply(client, a); }) as typeof release;
    return client;
  } } as unknown as pg.Pool;
  const store = new PostgresBankFileBatchStore(watched, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
  assert.equal((await store.summaries("fin", "T-deep"))?.manifests.length, 20);
  assert.equal((await store.summaries("fin", "T-deep", ids[50]))?.manifests.length, 10);
  assert.equal(sent.length, 2, "one statement a page");
  const [SUMMARY_FIRST, SUMMARY_AFTER] = sent as [string, string];
  await pool.query("ANALYZE pay_bank_file_batches");
  const c = await pool.connect();
  try {
    await c.query("SET plan_cache_mode = force_generic_plan");
    await c.query("SET enable_seqscan = off");
    for (const [name, sql, args] of [["first", SUMMARY_FIRST, ["T-deep", 21]], ["after", SUMMARY_AFTER, ["T-deep", 21, ids[50]]]] as const) {
      await c.query(`PREPARE plan_${name} AS ${sql}`);
      const plan = (await c.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) EXECUTE plan_${name}(${args.map((a) => typeof a === "number" ? a : c.escapeLiteral(a)).join(", ")})`))
        .rows.map((r) => r["QUERY PLAN"]).join("\n");
      const scan = plan.split("\n").find((l) => /Index Scan.* b\b|Index Scan.*pay_bank_file_batches_by_transfer/.test(l));
      assert.ok(scan && /pay_bank_file_batches_by_transfer/.test(scan), `${name}: a range scan on the summary index\n${plan}`);
      const cond = plan.slice(plan.indexOf(scan!)).split("\n").slice(1, 3).join(" ");
      assert.match(cond, name === "after" ? /Index Cond: .*transfer_id.*prepared_at.*id/ : /Index Cond: .*transfer_id/, `${name}: the bound is an index condition\n${plan}`);
      assert.doesNotMatch(cond, /Filter: .*prepared_at/, `${name}: never a filter over the history\n${plan}`);
      const rows = Number(/actual rows=(\d+)/.exec(scan!)![1]);
      assert.ok(rows <= 21, `${name}: visits at most one page (${rows})\n${plan}`);
    }
  } finally { await c.query("DEALLOCATE ALL"); await c.query("RESET ALL"); c.release(); }
});
