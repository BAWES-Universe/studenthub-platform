import assert from "node:assert/strict";
import test from "node:test";

import {
  IMPORTED_LINE_NOTE, M5_PAY_SOURCES, M5PayInputError, PAY_CALCULATION_VERSION, hourlyPartsAddUp, m5PaySourceSql, payLookupIds,
  planPayHistory, readM5PaySources, type M5PaySources,
} from "../src/m5-pay.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only.
const transfer = (id: number, extra: Record<string, unknown> = {}) => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m 0 s at 2.000 an hour, bonus 5.000 less 0.500 commission: 17.000 + 4.500 = 21.500.
const line = (id: number, transferId: number, extra: Record<string, unknown> = {}) => ({
  tc_id: id, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
const sources = (over: Partial<Record<keyof M5PaySources, Record<string, unknown>[]>> = {}): M5PaySources => ({
  transfer: [transfer(100)],
  transfer_candidate: [line(1000, 100)],
  contract: [{ contract_uuid: "c-month", type: "MONTHLY_SALARY" }, { contract_uuid: "c-fixed", type: "FIXED_PRICE" }, { contract_uuid: "c-hour", type: "HOURLY" }],
  ...over,
});
const LINKS = new Map([["1", "person-1"], ["2", "person-2"]]);
const STORES = new Map([["10", { storeId: "store-10", orgId: "org-7" }], ["20", { storeId: "store-20", orgId: "org-8" }]]);
const COMPANIES = new Map([["7", "org-7"], ["8", "org-8"]]);
const plan = (s: M5PaySources) => planPayHistory(s, LINKS, STORES, COMPANIES);
const lineCodes = (s: M5PaySources) => plan(s).issues.lines.map((i) => `${i.legacyRef}:${i.code}`);
const transferCodes = (s: M5PaySources) => plan(s).issues.transfers.map((i) => `${i.legacyRef}:${i.code}`);

test("each table is read with a fixed column list, and nothing private is ever selected", () => {
  const all = Object.values(M5_PAY_SOURCES).flat();
  for (const banned of ["store_name", "company_name", "company_email", "transfer_benef_name", "transfer_benef_iban", "transfer_confirmation_id", "note", "email", "name", "iban"]) {
    assert.ok(!all.includes(banned as never), banned);
  }
  assert.equal(m5PaySourceSql("contract"), "SELECT JSON_OBJECT('contract_uuid', `contract_uuid`, 'type', `type`) FROM `contract`");
});

test("the read refuses when a table changes during the read or a reader fails, with a fixed code", async () => {
  const s = sources();
  const reader = (grow: boolean, fail?: string): LegacyReader => {
    const seen = new Map<string, number>();
    return {
      async rows(sql: string) {
        const table = /FROM `([a-z_]+)`/.exec(sql)![1]! as keyof M5PaySources;
        if (sql.includes("COUNT(*)")) {
          const k = (seen.get(table) ?? 0) + 1; seen.set(table, k);
          return [{ n: s[table].length + (grow && table === "transfer_candidate" && k === 2 ? 1 : 0) }];
        }
        if (fail === table) throw new Error("secret detail");
        return s[table];
      },
    } as unknown as LegacyReader;
  };
  assert.deepEqual(await readM5PaySources(reader(false)), s);
  await assert.rejects(readM5PaySources(reader(true)), (e: unknown) => e instanceof M5PayInputError && e.code === "m5pay.inputIncomplete");
  await assert.rejects(readM5PaySources(reader(false, "transfer")), (e: unknown) => e instanceof M5PayInputError && e.message === "m5pay.read.transfer");
});

test("lookup ids cover transfer and line companies, candidates and stores", () => {
  const ids = payLookupIds(sources({ transfer_candidate: [line(1000, 100), line(1001, 100, { candidate_id: 2, store_id: 20, company_id: 8 })] }));
  assert.deepEqual(ids, { candidates: ["1", "2"], stores: ["10", "20"], companies: ["7", "8"] });
});

test("a complete hourly transfer is planned with the F2 calculation both readers accept", () => {
  const p = plan(sources());
  assert.deepEqual(p.issues, { transfers: [], lines: [] });
  assert.equal(p.transfers.length, 1);
  const t = p.transfers[0]!;
  assert.deepEqual({ ...t, lines: undefined }, { legacyRef: "ptr:100", orgId: "org-7", periodStart: "2026-10-01", periodEnd: "2026-10-31", currencyCode: "KWD", status: "complete", lines: undefined });
  const l = t.lines[0]!;
  assert.equal(l.note, IMPORTED_LINE_NOTE);
  assert.deepEqual({ ...l, calculation: undefined }, { legacyRef: "ptl:1000", personId: "person-1", storeId: "store-10", currencyCode: "KWD",
    candidateTotal: "21.500", companyTotal: "30.000", paid: true, note: IMPORTED_LINE_NOTE, calculation: undefined });
  assert.deepEqual(l.calculation, {
    version: PAY_CALCULATION_VERSION, resultKind: "calculated", payModel: "hourly", hours: "8", minutes: 30, seconds: 0,
    bonus: "5.000", bonusCommission: "0.500", resultCandidateTotal: "21.500",
    input: { hours: "8", minutes: 30, rate: { payModel: "hourly", candidateHourlyRate: "2.000" } },
    provenance: { source: "legacy", legacyTransferId: "100", legacyLineId: "1000" },
  });
  assert.deepEqual(p.legacyRefs, { transfers: ["ptr:100"], lines: ["ptl:1000"] });
});

test("legacy statuses map to pay statuses; cancelled and initiated transfers are reported", () => {
  const s = sources({
    transfer: [transfer(1, { transfer_status: 5 }), transfer(2, { transfer_status: 1 }), transfer(3, { transfer_status: 3 }), transfer(4, { transfer_status: "4" }),
      transfer(5, { transfer_status: 0 }), transfer(6, { transfer_status: 10 }), transfer(7, { transfer_status: 2 }), transfer(8, { transfer_status: null })],
    transfer_candidate: [1, 2, 3, 4, 5, 6, 7, 8].map((t) => line(t * 10, t)),
  });
  const p = plan(s);
  assert.deepEqual(p.transfers.map((t) => [t.legacyRef, t.status]), [["ptr:1", "locked"], ["ptr:2", "payment_sent"], ["ptr:3", "distributing"], ["ptr:4", "complete"]]);
  assert.deepEqual(p.issues.transfers.map((i) => `${i.legacyRef}:${i.code}`), ["ptr:5:cancelled", "ptr:6:status_not_final", "ptr:7:bad_status", "ptr:8:bad_status"]);
  assert.deepEqual(p.issues.lines.map((i) => i.code), ["transfer_not_planned", "transfer_not_planned", "transfer_not_planned", "transfer_not_planned"]);
});

test("only parent transfers are history; child, deleted, shared and unusable ids are reported or counted", () => {
  const s = sources({
    transfer: [transfer(100), transfer(101, { parent_transfer_id: 100 }), transfer(102, { deleted: 1 }), transfer(103, { deleted: null }),
      transfer(104), transfer(104), { ...transfer(0), transfer_id: "x" }],
    transfer_candidate: [line(1000, 100), line(1010, 101)],
  });
  const p = plan(s);
  assert.deepEqual(p.transfers.map((t) => t.legacyRef), ["ptr:100"]);
  assert.deepEqual(p.issues.transfers.map((i) => `${i.legacyRef}:${i.code}`),
    ["ptr:101:child_transfer", "ptr:102:deleted", "ptr:103:deleted", "ptr:104:duplicate_ref", "ptr:104:duplicate_ref"]);
  assert.deepEqual(p.issues.lines.map((i) => `${i.legacyRef}:${i.code}`), ["ptl:1010:transfer_not_planned"]);
  assert.equal(p.unaccounted.transfers, 1);
});

test("a transfer needs a real period, a currency and a mapped company, and at least one line", () => {
  assert.deepEqual(transferCodes(sources({ transfer: [transfer(100, { start_date: "2026-02-31" })] })), ["ptr:100:bad_period"]);
  assert.deepEqual(transferCodes(sources({ transfer: [transfer(100, { start_date: "2026-11-01" })] })), ["ptr:100:bad_period"]);
  assert.deepEqual(transferCodes(sources({ transfer: [transfer(100, { currency_code: "kwd" })] })), ["ptr:100:bad_currency"]);
  assert.deepEqual(transferCodes(sources({ transfer: [transfer(100, { company_id: 9 })] })), ["ptr:100:no_company"]);
  assert.deepEqual(transferCodes(sources({ transfer_candidate: [] })), ["ptr:100:no_lines"]);
});

test("a line needs a linked person, a mapped store of the transfer's company and the transfer's currency", () => {
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { candidate_id: 3 })] })), ["ptl:1000:no_person"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { store_id: 30 })] })), ["ptl:1000:no_store"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { company_id: 8 })] })), ["ptl:1000:company_mismatch"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { store_id: 20 })] })), ["ptl:1000:store_company_mismatch"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { currency_code: "USD" })] })), ["ptl:1000:currency_mismatch"]);
});

test("one refused line holds its whole transfer, and a line with no usable id holds it too", () => {
  const refused = plan(sources({ transfer_candidate: [line(1000, 100), line(1001, 100, { candidate_id: 3 })] }));
  assert.deepEqual(refused.transfers, []);
  assert.deepEqual(refused.issues.transfers.map((i) => i.code), ["lines_refused"]);
  const unusable = plan(sources({ transfer_candidate: [line(1000, 100), { ...line(0, 100), tc_id: null }] }));
  assert.deepEqual(unusable.transfers, []);
  assert.equal(unusable.unaccounted.lines, 1);
  assert.deepEqual(unusable.issues.transfers.map((i) => i.code), ["lines_refused"]);
  const shared = plan(sources({ transfer_candidate: [line(1000, 100), line(1000, 100)] }));
  assert.deepEqual(shared.issues.lines.map((i) => i.code), ["duplicate_ref", "duplicate_ref"]);
});

test("hours, minutes and seconds must be whole and in range", () => {
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { hours: 8.5 })] })), ["ptl:1000:fractional_hours"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { minutes: 60 })] })), ["ptl:1000:minutes_out_of_range"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { seconds: -1 })] })), ["ptl:1000:seconds_out_of_range"]);
  assert.deepEqual(plan(sources({ transfer_candidate: [line(1000, 100, { hours: "8.0", minutes: "30" })] })).issues.lines, []);
});

test("amounts must be exact, the company total nonzero and the paid flag explicit", () => {
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { company_total: "-1.000" })] })), ["ptl:1000:bad_amount"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { candidate_total: "21.5001" })] })), ["ptl:1000:bad_amount"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { company_total: 0 })] })), ["ptl:1000:zero_total"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { paid: null })] })), ["ptl:1000:bad_paid"]);
  assert.equal(plan(sources({ transfer_candidate: [line(1000, 100, { paid: 0 })] })).transfers[0]!.lines[0]!.paid, false);
});

test("an hourly line is planned only when its parts give the stored total", () => {
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { candidate_total: "21.600" })] })), ["ptl:1000:parts_do_not_add_up"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { candidate_hourly_rate: null })] })), ["ptl:1000:no_rate"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [line(1000, 100, { candidate_hourly_rate: 0 })] })), ["ptl:1000:no_rate"]);
  // A bonus-only line needs no rate.
  const bonusOnly = line(1000, 100, { candidate_hourly_rate: 0, hours: 0, minutes: 0, seconds: 0, candidate_total: "4.500" });
  assert.deepEqual(plan(sources({ transfer_candidate: [bonusOnly] })).issues.lines, []);
  // A line under an hourly contract is checked the same way.
  assert.deepEqual(plan(sources({ transfer_candidate: [line(1000, 100, { contract_uuid: "c-hour" })] })).issues.lines, []);
});

test("the parts check rounds half up to three places, and allows the commission's own rounding", () => {
  // 1 s at 1.000/h = 0.000277…, rounds to 0.000; 2 s = 0.000555…, rounds to 0.001.
  const base = { hours: 0, minutes: 0, rate: "1.000", bonus: "0.000", commission: "0.000" };
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 1, total: "0.000" }), true);
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 2, total: "0.001" }), true);
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 2, total: "0.000" }), false);
  // 18 s at 0.100/h = 0.0005 exactly: half up gives 0.001.
  assert.equal(hourlyPartsAddUp({ ...base, rate: "0.100", seconds: 18, total: "0.001" }), true);
  // Bonus 1.003 at 50% is 0.5015, stored 0.502; legacy's total used the unrounded value, 0.5015, and stored 0.502,
  // one thousandth above bonus less the stored commission. Allowed only on a line with a commission, and only by one.
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 0, bonus: "1.003", commission: "0.502", total: "0.502" }), true);
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 0, bonus: "1.003", commission: "0.502", total: "0.503" }), false);
  assert.equal(hourlyPartsAddUp({ ...base, seconds: 0, bonus: "0.501", commission: "0.000", total: "0.502" }), false);
});

test("monthly and fixed lines take their contract's total and carry no parts", () => {
  const monthly = line(1000, 100, { contract_uuid: "c-month", candidate_hourly_rate: 0, hours: 0, minutes: 0, seconds: 0, bonus: 0, bonus_commission: 0, candidate_total: "350.000" });
  const p = plan(sources({ transfer_candidate: [monthly, { ...monthly, tc_id: 1001, contract_uuid: "c-fixed" }] }));
  assert.deepEqual(p.issues.lines, []);
  assert.deepEqual(p.transfers[0]!.lines.map((l) => [l.calculation.payModel, l.calculation.input]), [["monthly", undefined], ["fixed", undefined]]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [{ ...monthly, hours: 8 }] })), ["ptl:1000:parts_do_not_add_up"]);
  assert.deepEqual(lineCodes(sources({ transfer_candidate: [{ ...monthly, contract_uuid: "c-missing" }] })), ["ptl:1000:no_contract"]);
  const shared = sources({ contract: [{ contract_uuid: "c-month", type: "MONTHLY_SALARY" }, { contract_uuid: "c-month", type: "FIXED_PRICE" }], transfer_candidate: [monthly] });
  assert.deepEqual(lineCodes(shared), ["ptl:1000:no_contract"]);
});

test("issues carry legacy references and rule codes only", () => {
  const p = plan(sources({ transfer_candidate: [line(1000, 100, { candidate_id: 3 })] }));
  for (const issue of [...p.issues.transfers, ...p.issues.lines]) assert.deepEqual(Object.keys(issue).sort(), ["code", "legacyRef"]);
});
