import assert from "node:assert/strict";
import test from "node:test";

import {
  HELD_CODES, M5ContractInputError, M5_CONTRACT_SOURCES, contractLookupIds, heldCounts, m5ContractSourceSql, planPayContracts,
  readM5ContractSources, reconcileContracts, type M5ContractSources,
} from "../src/m5-paycontracts.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only.
const contract = (ref: string, type: string, extra: Record<string, unknown> = {}) => ({
  contract_uuid: ref, candidate_id: 1, company_id: 7, parent_company_id: null, store_id: 10, type, start_date: "2026-01-01 00:00:00",
  end_date: null, transfer_cost: "0.250", currency_code: "KWD", status: 1, deleted: 0, auto_generate: 0,
  created_at: "2025-12-20 10:00:00", updated_at: "2025-12-21 11:00:00", ...extra,
});
const hourly = (ref: string, extra: Record<string, unknown> = {}) => ({ contract_uuid: ref, candidate_hourly_rate: "2.000", company_hourly_rate: "3.000", ...extra });
const fixed = (ref: string, extra: Record<string, unknown> = {}) => ({ contract_uuid: ref, candidate_total: "100.000", company_total: "120.000", completion_percentage: 0, ...extra });
const salary = (ref: string, extra: Record<string, unknown> = {}) => ({ contract_uuid: ref, candidate_total: "400.000", company_total: "480.000", salary_day: 25, ...extra });

const sources = (s: Partial<Record<keyof typeof M5_CONTRACT_SOURCES, readonly Record<string, unknown>[]>>): M5ContractSources =>
  ({ contract: [], hourly_contract: [], fixed_price_contract: [], monthly_salary_contract: [], ...s });
const people = new Map([["1", "person-1"], ["2", "legacy-candidate-2"]]);
const companies = new Map([["7", "org-7"], ["8", "org-8"]]);
const stores = new Map([["10", "store-10"]]);
const currencies = new Map([["KWD", "11111111-1111-4111-8111-111111111111"]]);
const plan = (s: M5ContractSources, runDate = "2026-12-31") => planPayContracts(s, people, companies, stores, currencies, runDate);

test("PAYCONTRACT_SOURCES reads fixed columns and never the free-text detail", () => {
  for (const table of Object.keys(M5_CONTRACT_SOURCES) as (keyof typeof M5_CONTRACT_SOURCES)[]) {
    assert.doesNotMatch(m5ContractSourceSql(table), /detail/);
  }
  assert.equal(m5ContractSourceSql("hourly_contract"),
    "SELECT JSON_OBJECT('contract_uuid', `contract_uuid`, 'candidate_hourly_rate', `candidate_hourly_rate`, 'company_hourly_rate', `company_hourly_rate`) FROM `hourly_contract`");
});

test("PAYCONTRACT_READ refuses a table that changes during its read", async () => {
  let calls = 0;
  const reader: LegacyReader = { rows: async (sql) => {
    if (sql.includes("COUNT(*)")) return [{ n: calls++ === 0 ? 1 : 2 }];
    return [contract("a", "HOURLY")];
  } } as LegacyReader;
  await assert.rejects(readM5ContractSources(reader), (e: unknown) => e instanceof M5ContractInputError && e.code === "m5contract.inputIncomplete");
});

test("PAYCONTRACT_PLAN maps each type exactly and keeps values as legacy recorded them", () => {
  const p = plan(sources({
    contract: [contract("h1", "HOURLY"), contract("f1", "FIXED_PRICE", { candidate_id: 2, end_date: "2027-03-31 00:00:00" }),
      contract("s1", "MONTHLY_SALARY", { auto_generate: 1, parent_company_id: 8 })],
    hourly_contract: [hourly("h1")], fixed_price_contract: [fixed("f1", { completion_percentage: 40 })], monthly_salary_contract: [salary("s1")],
  }));
  assert.equal(p.unexplained, 0);
  assert.deepEqual(p.held, []);
  const [h, f, s] = p.contracts;
  assert.deepEqual({ ...h, digest: undefined }, {
    legacyRef: "h1", legacyCandidateId: "1", candidatePrincipalId: "person-1", companyOrgId: "org-7", storeId: "store-10", payModel: "hourly",
    startDate: "2026-01-01", endDate: null, currencyId: "11111111-1111-4111-8111-111111111111", transferCost: "0.250", autoGenerate: false,
    status: "active", candidateHourlyRate: "2.000", companyHourlyRate: "3.000", candidateTotal: null, companyTotal: null,
    completionPercentage: null, salaryDay: null, createdAt: "2025-12-20 10:00:00", updatedAt: "2025-12-21 11:00:00",
    billingCompanyLegacyId: "7", digest: undefined,
  });
  assert.equal(f!.candidatePrincipalId, "legacy-candidate-2");
  assert.equal(f!.endDate, "2027-03-31");
  assert.equal(f!.completionPercentage, 40);
  assert.equal(s!.autoGenerate, true);
  assert.equal(s!.salaryDay, 25);
  assert.equal(s!.billingCompanyLegacyId, "8");
  assert.match(h!.digest, /^[0-9a-f]{64}$/);
});

test("PAYCONTRACT_STATUS: deleted wins, then legacy's status flag", () => {
  const p = plan(sources({
    contract: [contract("a", "HOURLY", { status: 0 }), contract("b", "HOURLY", { deleted: 1, status: 1 })],
    hourly_contract: [hourly("a"), hourly("b")],
  }));
  assert.deepEqual(p.contracts.map((c) => c.status), ["inactive", "deleted"]);
});

test("PAYCONTRACT_HELD every rule holds the row with its code, and nothing is altered or made up", () => {
  const cases: [Record<string, unknown>, string, Record<string, unknown>[]?][] = [
    [contract("bad ref!", "HOURLY"), "bad_ref"],
    [contract("x", "OTHER"), "unknown_type"],
    // Names every object inherits are not legacy types either.
    [contract("x", "constructor"), "unknown_type"],
    [contract("x", "toString"), "unknown_type"],
    [contract("x", "__proto__"), "unknown_type"],
    [contract("x", "HOURLY", { start_date: "2026-01-01 00:00:00.0000000" }), "bad_dates"],
    [contract("x", "HOURLY", { candidate_id: 99 }), "no_person"],
    [contract("x", "HOURLY", { company_id: 99 }), "no_company"],
    [contract("x", "HOURLY", { store_id: null }), "no_store"],
    [contract("x", "HOURLY", { start_date: null }), "no_start"],
    [contract("x", "HOURLY", { end_date: "2025-01-01 00:00:00" }), "bad_dates"],
    [contract("x", "HOURLY", { start_date: "2026-02-30 00:00:00" }), "bad_dates"],
    [contract("x", "HOURLY", { currency_code: "USD" }), "unknown_currency"],
    [contract("x", "HOURLY", { status: 5 }), "unknown_status"],
    [contract("x", "HOURLY"), "no_detail", []],
    [contract("x", "HOURLY"), "two_details", [hourly("x"), hourly("x")]],
    [contract("x", "HOURLY"), "shape", [hourly("x", { company_hourly_rate: "1.000" })]],
    [contract("x", "HOURLY"), "shape", [hourly("x", { candidate_hourly_rate: "0.000", company_hourly_rate: "0.000" })]],
    [contract("x", "HOURLY", { transfer_cost: "-1" }), "shape"],
    [contract("x", "HOURLY", { deleted: 1, updated_at: null }), "shape"],
  ];
  for (const [row, code, detail] of cases) {
    const p = plan(sources({ contract: [row], hourly_contract: detail ?? [hourly(String(row.contract_uuid))] }));
    assert.deepEqual(p.held.map((h) => h.code), [code], `${code} for ${JSON.stringify(row)}`);
    assert.equal(p.contracts.length, 0);
    assert.equal(p.unexplained, 0);
  }
  const wrongTable = plan(sources({ contract: [contract("x", "MONTHLY_SALARY")], hourly_contract: [hourly("x")] }));
  assert.deepEqual(wrongTable.held.map((h) => h.code), ["no_detail"]);
  const fp = plan(sources({ contract: [contract("x", "FIXED_PRICE")], fixed_price_contract: [fixed("x", { completion_percentage: null })] }));
  assert.deepEqual(fp.held.map((h) => h.code), ["shape"]);
  const sal = plan(sources({ contract: [contract("x", "MONTHLY_SALARY")], monthly_salary_contract: [salary("x", { salary_day: 0 })] }));
  assert.deepEqual(sal.held.map((h) => h.code), ["shape"]);
  const dup = plan(sources({ contract: [contract("d", "HOURLY"), contract("d", "HOURLY")], hourly_contract: [hourly("d")] }));
  assert.deepEqual(dup.held.map((h) => h.code), ["duplicate_ref", "duplicate_ref"]);
  assert.ok(HELD_CODES.length === 13);
});

test("PAYCONTRACT_COUNTS reconcile per type, with activeToday by the weekly job's rule (status not read)", () => {
  const p = plan(sources({
    contract: [
      contract("a", "MONTHLY_SALARY", { status: 0 }),
      contract("b", "MONTHLY_SALARY", { start_date: null }),
      contract("c", "MONTHLY_SALARY", { end_date: "2026-12-30 00:00:00" }),
      contract("d", "MONTHLY_SALARY", { deleted: 1 }),
      contract("e", "HOURLY", { auto_generate: 1 }),
      contract("f", "OTHER"),
    ],
    monthly_salary_contract: [salary("a"), salary("b"), salary("c"), salary("d")], hourly_contract: [hourly("e")],
  }));
  assert.deepEqual(p.byType.monthly_salary, { legacy: 4, notDeleted: 3, activeToday: 2, planned: 3, held: 1 });
  assert.deepEqual(p.byType.hourly, { legacy: 1, notDeleted: 1, activeToday: 1, planned: 1, held: 0 });
  assert.deepEqual(p.byType.unknown, { legacy: 1, notDeleted: 1, activeToday: 1, planned: 0, held: 1 });
  assert.equal(p.autoGenerateIgnored, 1);
  assert.equal(p.contracts.find((c) => c.legacyRef === "e")!.autoGenerate, false);
  assert.deepEqual(heldCounts(p), { no_start: 1, unknown_type: 1 });
  assert.equal(p.unexplained, 0);
});

test("PAYCONTRACT_DIGEST changes with any planned value and is stable otherwise", () => {
  const s = (rate: string) => sources({ contract: [contract("a", "HOURLY")], hourly_contract: [hourly("a", { candidate_hourly_rate: rate })] });
  assert.equal(plan(s("2.000")).contracts[0]!.digest, plan(s("2")).contracts[0]!.digest);
  assert.notEqual(plan(s("2.000")).contracts[0]!.digest, plan(s("2.001")).contracts[0]!.digest);
});

test("PAYCONTRACT_LOOKUPS lists each id once, sorted, and refuses a bad run date", () => {
  const s = sources({ contract: [contract("a", "HOURLY", { candidate_id: 3, store_id: 11 }), contract("b", "HOURLY"), contract("c", "HOURLY", { currency_code: "kwd" })] });
  assert.deepEqual(contractLookupIds(s), { candidates: ["1", "3"], companies: ["7"], stores: ["10", "11"], currencies: ["KWD"] });
  assert.throws(() => plan(s, "2026-13-01"), /m5contract.badRunDate/);
});

test("PAYCONTRACT_RECONCILE names missing, changed, vanished and held-but-stored rows", () => {
  const p = plan(sources({
    contract: [contract("a", "HOURLY"), contract("b", "HOURLY"), contract("c", "HOURLY"), contract("h", "HOURLY", { start_date: null })],
    hourly_contract: [hourly("a"), hourly("b"), hourly("c"), hourly("h")],
  }));
  const asStored = (c: (typeof p.contracts)[number]) => ({ ...c, digest: c.digest });
  const [a, b] = p.contracts;
  const stored = [asStored(a!), { ...asStored(b!), transferCost: "9.000" }, { ...asStored(a!), legacyRef: "gone" }, { ...asStored(a!), legacyRef: "h" }];
  const r = reconcileContracts(p, stored, new Set(["a", "b", "c", "h"]));
  assert.deepEqual(r, { missing: ["c"], changed: ["b"], vanished: ["gone"], heldButStored: ["h"], storeMatchesPlan: false });
  assert.equal(reconcileContracts(p, p.contracts.map(asStored), new Set(["a", "b", "c", "h"])).storeMatchesPlan, true);
});

test("PAYCONTRACT_FRACTIONS a MySQL datetime with up to 6 fractional digits plans: calendar dates for the window, stamps kept whole", () => {
  const p = plan(sources({
    contract: [contract("m", "HOURLY", { start_date: "2026-01-01 00:00:00.000000", end_date: "2027-03-31 23:59:59.5",
      created_at: "2025-12-20 10:00:00.123456", updated_at: "2025-12-21T11:00:00.000000" })],
    hourly_contract: [hourly("m")],
  }));
  assert.deepEqual(p.held, []);
  const [c] = p.contracts;
  assert.deepEqual([c!.startDate, c!.endDate, c!.createdAt, c!.updatedAt],
    ["2026-01-01", "2027-03-31", "2025-12-20 10:00:00.123456", "2025-12-21 11:00:00.000000"]);
  assert.equal(p.byType.hourly.activeToday, 1);
});
