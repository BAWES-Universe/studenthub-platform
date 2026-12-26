import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { compareLegacyPayTotals, readLegacyPayTotals, type LegacyPayTotalsReport, type StoredPayTotals } from "@studenthub/billing";
import { PostgresLegacyPayTotalsReads } from "@studenthub/db/billing";
import { PostgresLegacyPayHistoryStore } from "../src/import/legacy-pay-history.js";
import { planPayHistory, type M5PaySources, type PayHistoryPlan } from "../../../tools/legacy-import/src/m5-pay.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 finance history, reconciled to legacy totals. Synthetic legacy transfer and transfer_candidate rows are planned
// and imported by the importer's own planner and store (unchanged), then two independent readings are compared per
// (legacy company, period, legacy status): legacy's raw rows totalled by legacy's reader rules (@studenthub/billing
// readLegacyPayTotals), and the read model totalled back from PostgreSQL (PostgresLegacyPayTotalsReads). Every transfer
// the read model does not hold must be a named gap; anything else unequal is an unexplained difference. The suite runs
// in a database of its own (helpers/isolated-import-database), dropped afterwards. Nothing reads a legacy copy.

const BASE_URL = process.env.DATABASE_URL ?? "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, pool: pg.Pool;
let history: PostgresLegacyPayHistoryStore, reads: PostgresLegacyPayTotalsReads;
const org7 = `pt-org7-${randomUUID()}`, org8 = `pt-org8-${randomUUID()}`, org9 = `pt-org9-${randomUUID()}`;
const person1 = `pt-person1-${randomUUID()}`, person2 = `pt-person2-${randomUUID()}`;
const store7 = randomUUID(), store8 = randomUUID(), store9 = randomUUID();

const OCT = { start_date: "2026-10-01", end_date: "2026-10-31 23:59:59" }, NOV = { start_date: "2026-11-01", end_date: "2026-11-30 23:59:59" };
const transfer = (id: number, company: number, status: number, total: string, companyTotal: string, extra: Record<string, unknown> = {}) => ({
  transfer_id: id, parent_transfer_id: null, company_id: company, total, company_total: companyTotal, currency_code: "KWD", transfer_status: status, deleted: 0, ...OCT, ...extra,
});
const child = (id: number, parent: number, company: number, status: number) => ({
  transfer_id: id, parent_transfer_id: parent, company_id: company, total: "0.000", company_total: "0.000", currency_code: "KWD", transfer_status: status, deleted: 0,
  start_date: null, end_date: null,
});
const line = (id: number, tid: number, company: number, candidate: unknown, companyTotal: unknown, extra: Record<string, unknown> = {}) => ({
  tc_id: id, deleted: 0, transfer_id: tid, candidate_id: 1, store_id: company, company_id: company, contract_uuid: null, candidate_hourly_rate: "1.000",
  hours: 0, minutes: 0, seconds: 0, bonus: "0.000", bonus_commission: "0.000", candidate_total: candidate, company_total: companyTotal, currency_code: "KWD", paid: 1, ...extra,
});

// Company 7 bills; company 8 is its sub-company (a child transfer per parent); company 9 bills alone.
const SOURCES: Pick<M5PaySources, "transfer" | "transfer_candidate"> = {
  transfer: [
    transfer(101, 7, 4, "31.750", "44.000"), child(1011, 101, 8, 4),             // complete, child complete
    transfer(102, 7, 4, "20.125", "24.000"), child(1021, 102, 8, 3),             // complete, child still distributing
    transfer(110, 7, 4, "5.000", "7.000", NOV), child(1101, 110, 8, 4),         // a line names the child
    transfer(103, 9, 3, "11.500", "15.000"),                                    // distributing
    transfer(104, 9, 10, "1.000", "1.000"),                                     // draft
    transfer(105, 9, 0, "2.000", "2.000"),                                      // cancelled
    transfer(106, 9, 4, "3.000", "3.000", { currency_code: "USD" }),            // another currency
    transfer(107, 9, 4, "99.000", "5.000"),                                     // stored totals not the sum of its lines
    transfer(108, 9, 4, "6.000", "7.000"),                                      // a line whose candidate never linked
    transfer(109, 9, 4, "8.000", "8.000", { deleted: 1 }),                      // deleted: not history
    transfer(111, 9, 4, "2.250", "3.000"),                                      // complete, clean
  ],
  transfer_candidate: [
    line(201, 101, 7, "21.500", "30.000"),
    line(202, 101, 8, 10.25, 14, { candidate_id: 2 }),                     // legacy amounts can arrive as numbers
    line(203, 101, 7, "5.000", "6.000", { deleted: 1 }),
    line(204, 102, 7, 12, 15),
    line(205, 102, 8, "8.125", "9.000", { candidate_id: 2 }),
    line(210, 110, 7, "3.000", "4.000"),
    line(211, 1101, 8, "2.000", "3.000", { candidate_id: 2 }),
    line(206, 103, 9, "7.000", "9.000"),
    line(207, 103, 9, "4.500", "6.000", { paid: 0 }),
    line(208, 104, 9, "1.000", "1.000"),
    line(209, 105, 9, "2.000", "2.000"),
    line(212, 106, 9, "3.000", "3.000", { currency_code: "USD" }),
    line(213, 107, 9, "4.000", "5.000"),
    line(214, 108, 9, "6.000", "7.000", { candidate_id: 3 }),
    line(215, 109, 9, "8.000", "8.000"),
    line(216, 111, 9, "2.250", "3.000"),
    line(217, 999, 9, "1.000", "1.000"),                                       // names no transfer
  ],
};
let plan: PayHistoryPlan;

before(async () => {
  // A mutation harness names the database before it spawns this run (ACCEPTANCE_RUN_DATABASE), so it can drop it if this run never ends.
  db = await isolatedImportDatabase(BASE_URL, "paytotals", (drop) => { dropDb = drop; }, "pay_totals_acceptance_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM legacy_pay_history_transfers) AS t, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows,
    [{ t: 0, m: 0 }], "the suite's own database starts with no legacy pay history and no legacy id map");
  for (const id of [person1, person2]) await pool.query("INSERT INTO principals(id) VALUES ($1)", [id]);
  for (const id of [org7, org8, org9]) await pool.query("INSERT INTO organizations(id,name) VALUES ($1,$1)", [id]);
  for (const [id, org] of [[store7, org7], [store8, org8], [store9, org9]] as const) {
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES ($1,$2,'Synthetic shop',$3,$3)", [id, org, "a".repeat(64)]);
  }
  // The M-4 organization map: one platform organization per legacy company.
  for (const [legacy, org] of [["7", org7], ["8", org8], ["9", org9]] as const) {
    await pool.query("INSERT INTO legacy_id_maps(legacy_table,legacy_id,entity,platform_id,outcome,digest) VALUES ('company',$1,'organization',$2,'imported',$3)", [legacy, org, "b".repeat(64)]);
  }
  plan = planPayHistory({ ...SOURCES, contract: [] }, new Map([["1", person1], ["2", person2]]),
    new Map([["7", { storeId: store7, orgId: org7 }], ["8", { storeId: store8, orgId: org8 }], ["9", { storeId: store9, orgId: org9 }]]),
    new Map([["7", org7], ["8", org8], ["9", org9]]));
  history = new PostgresLegacyPayHistoryStore(pool);
  reads = new PostgresLegacyPayTotalsReads({ pool });
  for (const [person, candidate] of [[person1, "1"], [person2, "2"]] as const) {
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person, candidate, "a".repeat(64)]);
  }
  const imported = await history.importTransfers(plan.transfers, plan.lineCandidates);
  assert.deepEqual([imported.inserted, imported.conflicts, imported.refused], [4, [], []], "the importer writes the four transfers it planned");
});
after(async () => { await dropDb?.(); });

const key = (company: string | null, period: typeof OCT, status: StoredPayTotals["key"]["status"]) =>
  ({ legacyCompanyId: company, periodStart: period.start_date, periodEnd: period.end_date.slice(0, 10), status });
const totals = (transfers: number, lines: number, candidate: string, company: string, settledCandidate: string) => ({ transfers, lines, candidate, company, settledCandidate });
const report = async (held = plan.held.transfers): Promise<LegacyPayTotalsReport> => compareLegacyPayTotals(readLegacyPayTotals(SOURCES), await reads.totals(), held);
const row = (r: LegacyPayTotalsReport, k: ReturnType<typeof key>) => r.keys.find((x) => JSON.stringify(x.key) === JSON.stringify(k));

test("PAY_TOTALS_MATCH legacy's totals and the read model's agree per company, period and status once the named gaps are out", async () => {
  // The importer's own view of the fixture: what it planned, and what it held.
  assert.deepEqual(plan.transfers.map((t) => t.legacyRef), ["lht:101", "lht:102", "lht:103", "lht:111"], "the importer plans the four clean transfers");
  const heldParents = plan.held.transfers.filter((h) => /^lht:1\d\d$/.test(h.legacyRef));
  assert.deepEqual(heldParents, [{ legacyRef: "lht:104", code: "draft" }, { legacyRef: "lht:105", code: "cancelled" }, { legacyRef: "lht:106", code: "currency_not_kwd" },
    { legacyRef: "lht:107", code: "totals_differ" }, { legacyRef: "lht:108", code: "lines_held" }, { legacyRef: "lht:109", code: "deleted" },
    { legacyRef: "lht:110", code: "child_held" }], "the importer holds the other parents");

  // The read model, totalled back from PostgreSQL, by itself.
  assert.deepEqual(await reads.totals(), [
    { key: key("7", OCT, "complete"), totals: totals(2, 4, "51.875", "68.000", "43.750") },
    { key: key("9", OCT, "complete"), totals: totals(1, 1, "2.250", "3.000", "2.250") },
    { key: key("9", OCT, "distributing"), totals: totals(1, 2, "11.500", "15.000", "0.000") },
  ], "the read model's totals: a sub-company's line on its parent, settled only when every governing transfer is complete");

  // Legacy's raw rows, by legacy's reader rules.
  const legacy = readLegacyPayTotals(SOURCES);
  assert.deepEqual([legacy.excluded, legacy.orphanLines, legacy.unusable], [{ transfers: 1, lines: 1 }, 1, { transfers: 0, lines: 0 }],
    "one deleted transfer and one deleted line are not history; one line names no transfer");
  const t101 = legacy.transfers.find((t) => t.legacyTransferId === "101");
  assert.deepEqual(t101?.totals, totals(1, 2, "31.750", "44.000", "31.750"), "a deleted line is out and a complete sub-company's line is settled");
  const t102 = legacy.transfers.find((t) => t.legacyTransferId === "102");
  assert.deepEqual(t102?.totals, totals(1, 2, "20.125", "24.000", "12.000"), "a sub-company's line is not settled while its child transfer is still distributing");
  const t103 = legacy.transfers.find((t) => t.legacyTransferId === "103");
  assert.deepEqual(t103?.totals, totals(1, 2, "11.500", "15.000", "0.000"), "nothing on a distributing transfer is settled");

  const r = await report();
  assert.deepEqual(r.unexplained, [], "no unexplained difference");
  assert.deepEqual(r.unreadable, [], "every stored total reads");
  assert.equal(r.clean, true, "the comparison is clean");
  assert.deepEqual(row(r, key("7", OCT, "complete")), { key: key("7", OCT, "complete"), legacy: totals(2, 4, "51.875", "68.000", "43.750"),
    gaps: totals(0, 0, "0.000", "0.000", "0.000"), expected: totals(2, 4, "51.875", "68.000", "43.750"), stored: totals(2, 4, "51.875", "68.000", "43.750"), matches: true },
    "company 7's October: legacy, expected and stored all agree");
  assert.deepEqual(row(r, key("9", OCT, "complete")), { key: key("9", OCT, "complete"), legacy: totals(4, 4, "15.250", "18.000", "15.250"),
    gaps: totals(3, 3, "13.000", "15.000", "13.000"), expected: totals(1, 1, "2.250", "3.000", "2.250"), stored: totals(1, 1, "2.250", "3.000", "2.250"), matches: true },
    "company 9's complete October: three named gaps out, one clean transfer stored");
});

test("PAY_TOTALS_GAPS_NAMED every transfer the read model does not hold is a named gap by reason, never a silent mismatch", async () => {
  const r = await report();
  assert.deepEqual(r.gaps, {
    cancelled: totals(1, 1, "2.000", "2.000", "0.000"),
    currency_not_kwd: totals(1, 1, "3.000", "3.000", "3.000"),
    draft: totals(1, 1, "1.000", "1.000", "0.000"),
    "held:child_held": totals(1, 2, "5.000", "7.000", "5.000"),
    "held:lines_held": totals(1, 1, "6.000", "7.000", "6.000"),
    totals_differ: totals(1, 1, "4.000", "5.000", "4.000"),
  }, "each gap by reason, with its transfers, lines and amounts");
  assert.deepEqual(row(r, key("9", OCT, "draft"))?.matches, true, "a draft is legacy's, named, and expected nowhere in the read model");
  assert.deepEqual(row(r, key("7", NOV, "complete")), { key: key("7", NOV, "complete"), legacy: totals(1, 2, "5.000", "7.000", "5.000"),
    gaps: totals(1, 2, "5.000", "7.000", "5.000"), expected: totals(0, 0, "0.000", "0.000", "0.000"), stored: totals(0, 0, "0.000", "0.000", "0.000"), matches: true },
    "a line that names a sub-company's child counts once, on its parent");
  // Without the importer's held list, the transfers only the importer can explain are unexplained, not hidden.
  const bare = await report([]);
  assert.equal(bare.clean, false, "without the importer's reasons the comparison is not clean");
  assert.deepEqual(bare.unexplained, [key("7", NOV, "complete"), key("9", OCT, "complete")], "the importer's holds surface as unexplained keys");
});

test("PAY_TOTALS_DRIFT a stored row legacy does not show, or an organization that maps to several companies, is unexplained", async () => {
  // Rows the comparison cannot read: an impossible date is a bad row, never a crash; a status named like an object
  // property is unknown; a transfer without a usable id keeps the comparison from being clean.
  const odd = {
    transfer: [transfer(130, 9, 4, "1.000", "1.000", { start_date: "2026-00-01" }), transfer(132, 9, "constructor" as unknown as number, "1.000", "1.000"),
      { ...transfer(131, 9, 4, "1.000", "1.000"), transfer_id: "not-an-id" }],
    transfer_candidate: [line(230, 130, 9, "1.000", "1.000"), line(232, 132, 9, "1.000", "1.000")],
  };
  let oddReading: ReturnType<typeof readLegacyPayTotals> | undefined;
  assert.doesNotThrow(() => { oddReading = readLegacyPayTotals(odd); }, "an impossible date is an unreadable row, never a crash");
  assert.deepEqual(oddReading!.transfers.map((t) => `${t.legacyTransferId} ${String(t.key.status)} ${t.gap}`), ["130 complete bad_row", "132 unknown unknown_status"],
    "an impossible date is a bad row and a status named like an object property is unknown");
  assert.equal(compareLegacyPayTotals(oddReading!, [], []).clean, false, "a transfer without a usable id is never clean");
  // A confirmed-deleted line is out of history whatever its id: it is excluded, never counted unusable.
  const deletedNoId = readLegacyPayTotals({ transfer: [transfer(140, 9, 4, "1.000", "1.000")],
    transfer_candidate: [line(240, 140, 9, "1.000", "1.000"), { ...line(241, 140, 9, "5.000", "5.000", { deleted: 1 }), tc_id: null }] });
  assert.deepEqual([deletedNoId.unusable, deletedNoId.excluded], [{ transfers: 0, lines: 0 }, { transfers: 0, lines: 1 }],
    "a deleted line without a usable id is excluded, not unusable");
  // A key whose only stored row cannot be read never matches; a stored total of 10^15 or more still reads.
  const nothing = readLegacyPayTotals({ transfer: [], transfer_candidate: [] });
  const unreadable = compareLegacyPayTotals(nothing, [{ key: key("9", NOV, "complete"), totals: totals(0, 0, "x", "0.000", "0.000") }], []);
  assert.deepEqual(unreadable.keys.map((k) => k.matches), [false], "a key whose only stored row is unreadable never matches");
  const huge = compareLegacyPayTotals(nothing, [{ key: key("9", NOV, "complete"), totals: totals(1, 1, "1000000000000000.000", "1000000000000000.000", "0.000") }], []);
  assert.deepEqual([huge.unreadable, huge.unexplained.length], [[], 1], "a stored total of 10^15 or more still reads");
  // A stored settled sum that alone differs from legacy's is unexplained too.
  const settledOnly = compareLegacyPayTotals(readLegacyPayTotals(SOURCES), (await reads.totals()).map((s) =>
    JSON.stringify(s.key) === JSON.stringify(key("9", OCT, "complete")) ? { ...s, totals: { ...s.totals, settledCandidate: "0.000" } } : s), plan.held.transfers);
  assert.deepEqual(settledOnly.unexplained, [key("9", OCT, "complete")], "a stored settled sum that alone differs is unexplained");
  // A transfer written past the importer: legacy has no such row.
  await pool.query(`INSERT INTO legacy_pay_history_transfers(legacy_ref,legacy_transfer_id,org_id,period_start,period_end,currency_code,legacy_status,candidate_total,company_total,digest)
    VALUES ('lht:120','120',$1,'2026-10-01','2026-10-31','KWD','complete',1.000,1.000,$2)`, [org9, "c".repeat(64)]);
  await pool.query(`INSERT INTO legacy_pay_history_lines(legacy_ref,legacy_line_id,transfer_ref,person_id,store_id,org_id,currency_code,candidate_total,company_total,contract_type,paid,settled,arithmetic,digest)
    VALUES ('lhl:220','220','lht:120',$1,$2,$3,'KWD',1.000,1.000,'none',true,true,'not_checked',$4)`, [person1, store9, org9, "c".repeat(64)]);
  const drift = await report();
  assert.equal(drift.clean, false, "an extra stored transfer is never clean");
  assert.deepEqual(drift.unexplained, [key("9", OCT, "complete")], "the extra transfer's key is unexplained");
  assert.deepEqual(row(drift, key("9", OCT, "complete"))?.stored, totals(2, 2, "3.250", "4.000", "3.250"), "the stored side shows the extra transfer");
  // A second legacy company mapped to organization 9: its keys can no longer be read back to one legacy company.
  await pool.query("INSERT INTO legacy_id_maps(legacy_table,legacy_id,entity,platform_id,outcome,digest) VALUES ('company','19','organization',$1,'merged',$2)", [org9, "b".repeat(64)]);
  const ambiguous = await report();
  assert.deepEqual(ambiguous.unexplained.filter((k) => k.legacyCompanyId === null).map((k) => k.status), ["complete", "distributing"],
    "an organization mapped to two legacy companies reads as no company, and never matches by chance");
});
