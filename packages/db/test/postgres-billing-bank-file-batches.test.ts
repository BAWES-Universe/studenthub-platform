import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { PostgresBankFileBatchStore, PostgresTransferInvoiceEffects, bankFileManifestDigest, operatorFinanceGate } from "@studenthub/db/billing";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "../../organizations/src/organizations.js";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";

// A-19 bank file manifests (the prepare half of the bank file contract, section 6) against PostgreSQL, with
// A-18's production gate and per-company rule. Synthetic data only; no format, bytes or bank details exist here.
const url = process.env.DATABASE_URL;
let admin: pg.Pool, pool: pg.Pool, schema: string, stores: Record<string, string>;
const decision = (g: Parameters<typeof transferInvoiceVoidDecision>[0], org: string, up: readonly string[]) => transferInvoiceVoidDecision(g, org, up, DEFAULT_OPERATOR_ORG_IDS);
const batches = () => new PostgresBankFileBatchStore(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), decision);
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
    await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,'KWD',$5,$5,'synthetic','{}')",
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
  await assert.rejects(pool.query("TRUNCATE pay_bank_file_batch_lines"), refused);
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
