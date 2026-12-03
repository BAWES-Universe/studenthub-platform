import assert from "node:assert/strict";
import test from "node:test";

import {
  HISTORY_CURRENCY, M5_PAY_REVISION, M5_PAY_SOURCES, M5PayInputError, hourlyArithmetic, m5PaySourceSql, payHistoryCounts, payLookupIds,
  legacyStatisticsLine, planPayHistory, readM5PaySources, reconcilePayHistory, type M5PaySources, type PayHistoryPlan,
} from "../src/m5-pay.js";
import type { LegacyReader } from "../src/twin/journey.js";
import { candidateStatistics } from "../../../packages/reports/src/candidate-statistics.js";

// Synthetic rows only.
const transfer = (id: number, extra: Record<string, unknown> = {}) => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m 0 s at 2.000 an hour, bonus 5.000 less 0.500 commission: 17.000 + 4.500 = 21.500.
const line = (id: number, transferId: number, extra: Record<string, unknown> = {}) => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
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
/** The store's view of a plan, as persisted: children per transfer and each line's parent ref. */
const storedTransfer = (t: PayHistoryPlan["transfers"][number]) => ({ legacyRef: t.legacyRef, digest: t.digest, children: t.children.map((c) => ({ ...c })) });
const storedLines = (t: PayHistoryPlan["transfers"][number]) => t.lines.map((l) => ({ legacyRef: l.legacyRef, digest: l.digest, transferRef: t.legacyRef,
  candidateTotal: l.candidateTotal, companyTotal: l.companyTotal, settled: l.settled }));
const held = (p: PayHistoryPlan) => [...p.held.transfers, ...p.held.lines].map((i) => `${i.legacyRef}:${i.code}`);
const tracked = (p: PayHistoryPlan) => p.tracked.map((i) => `${i.legacyRef}:${i.code}`);
// A parent of company 7 with a child for sub-company 8: lines of both companies sit on the parent.
const withChild = (child: Record<string, unknown> = {}, childLine: Record<string, unknown> = {}) => sources({
  transfer: [transfer(100, { total: "43.000", company_total: "60.000" }),
    transfer(101, { parent_transfer_id: 100, company_id: 8, start_date: null, end_date: null, ...child })],
  transfer_candidate: [line(1000, 100), line(1001, 100, { candidate_id: 2, store_id: 20, company_id: 8, ...childLine })],
});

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
  assert.deepEqual(payLookupIds(withChild()), { candidates: ["1", "2"], stores: ["10", "20"], companies: ["7", "8"] });
});

test("a complete transfer becomes a tagged history entry with stored amounts and no derived time or bonus", () => {
  const p = plan(sources());
  assert.equal(p.revision, M5_PAY_REVISION);
  assert.deepEqual([held(p), tracked(p)], [[], []]);
  const t = p.transfers[0]!;
  assert.deepEqual({ ...t, lines: undefined, digest: undefined }, {
    source: "legacy", legacyRef: "lht:100", legacyTransferId: "100", orgId: "org-7", periodStart: "2026-10-01", periodEnd: "2026-10-31",
    currencyCode: HISTORY_CURRENCY, legacyStatus: "complete", candidateTotal: "21.500", companyTotal: "30.000", children: [], lines: undefined, digest: undefined,
  });
  const l = t.lines[0]!;
  assert.deepEqual({ ...l, digest: undefined }, {
    legacyRef: "lhl:1000", legacyLineId: "1000", personId: "person-1", storeId: "store-10", orgId: "org-7", currencyCode: "KWD",
    candidateTotal: "21.500", companyTotal: "30.000", contractType: "none", paid: true, settled: true, arithmetic: "formula", digest: undefined,
  });
  for (const banned of ["calculation", "hours", "minutes", "seconds", "bonus", "worked", "input"]) assert.ok(!(banned in l), banned);
  assert.match(l.digest, /^[0-9a-f]{64}$/);
  assert.match(t.digest, /^[0-9a-f]{64}$/);
});

test("statuses stay legacy's own, and only paid lines under complete transfers are settled", () => {
  const s = sources({
    transfer: [transfer(1, { transfer_status: 5 }), transfer(2, { transfer_status: 1 }), transfer(3, { transfer_status: 3 }), transfer(4, { transfer_status: "4" }),
      transfer(5, { transfer_status: 0 }), transfer(6, { transfer_status: 10 }), transfer(7, { transfer_status: 2 }), transfer(8, { transfer_status: null })],
    transfer_candidate: [1, 2, 3, 4, 5, 6, 7, 8].map((t) => line(t * 10, t)),
  });
  const p = plan(s);
  assert.deepEqual(p.transfers.map((t) => [t.legacyRef, t.legacyStatus, t.lines[0]!.settled]),
    [["lht:1", "locked", false], ["lht:2", "payment_sent", false], ["lht:3", "distributing", false], ["lht:4", "complete", true]]);
  assert.deepEqual(p.held.transfers.map((i) => `${i.legacyRef}:${i.code}`), ["lht:5:cancelled", "lht:6:draft", "lht:7:bad_status", "lht:8:bad_status"]);
  const unpaid = plan(sources({ transfer_candidate: [line(1000, 100, { paid: 0 })] })).transfers[0]!.lines[0]!;
  assert.deepEqual([unpaid.paid, unpaid.settled], [false, false]);
});

test("a child attaches to its parent, and a sub-company line is settled only when its child is complete too", () => {
  const p = plan(withChild());
  assert.deepEqual([held(p), tracked(p)], [[], []]);
  const t = p.transfers[0]!;
  assert.deepEqual(t.children, [{ legacyTransferId: "101", orgId: "org-8", legacyStatus: "complete" }]);
  assert.deepEqual(t.lines.map((l) => [l.legacyRef, l.orgId, l.settled]), [["lhl:1000", "org-7", true], ["lhl:1001", "org-8", true]]);
  const locked = plan(withChild({ transfer_status: 5 })).transfers[0]!;
  assert.deepEqual(locked.lines.map((l) => l.settled), [true, false]);
  assert.deepEqual(plan(withChild()).legacyRefs.transfers, ["lht:100", "lht:101"]);
});

test("children that cannot attach hold their parent whole", () => {
  assert.deepEqual(held(plan(withChild({ company_id: 9 }))), ["lht:100:child_held", "lht:101:no_company", "lhl:1001:company_not_in_transfer"]);
  assert.deepEqual(held(plan(withChild({ transfer_status: 10 }))).filter((x) => x.startsWith("lht")), ["lht:100:child_held", "lht:101:draft"]);
  assert.deepEqual(held(plan(withChild({ parent_transfer_id: 999 }))).filter((x) => x.startsWith("lht")), ["lht:100:lines_held", "lht:101:orphan_child"]);
  const twice = withChild();
  const two = { ...twice, transfer: [...twice.transfer, transfer(102, { parent_transfer_id: 100, company_id: 8 })] };
  assert.deepEqual(held(plan(two)).filter((x) => x.startsWith("lht")), ["lht:100:child_held", "lht:101:parent_held", "lht:102:duplicate_child_company"]);
  const parentGone = withChild();
  const gone = { ...parentGone, transfer: [transfer(100, { transfer_status: 0 }), parentGone.transfer[1]!] };
  assert.deepEqual(held(plan(gone)).filter((x) => x.startsWith("lht")), ["lht:100:cancelled", "lht:101:parent_held"]);
  const linesOnChild = { ...withChild(), transfer_candidate: [...withChild().transfer_candidate, line(1002, 101)] };
  assert.deepEqual(held(plan(linesOnChild)), ["lht:100:child_held", "lht:101:child_has_lines", "lhl:1002:transfer_not_planned"]);
  // A deleted child is reported; its company's lines then hold the parent.
  assert.deepEqual(held(plan(withChild({ deleted: 1 }))), ["lht:100:lines_held", "lht:101:deleted", "lhl:1001:company_not_in_transfer"]);
});

test("a parent's stored totals must be its lines' sum; a child's difference is tracked", () => {
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { total: "21.000" })] }))), ["lht:100:totals_differ"]);
  // Legacy's second child path left child totals at zero.
  const p = plan(withChild({ total: 0, company_total: 0 }));
  assert.deepEqual([held(p), tracked(p)], [[], ["lht:101:child_totals_differ"]]);
});

test("a transfer needs a real period, KWD, a mapped company, exact totals and at least one line", () => {
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { start_date: "2026-02-31" })] }))), ["lht:100:bad_period", "lhl:1000:transfer_not_planned"]);
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { start_date: "2026-11-01" })] }))), ["lht:100:bad_period", "lhl:1000:transfer_not_planned"]);
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { currency_code: "USD" })] })))[0], "lht:100:currency_not_kwd");
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { company_id: 9 })] })))[0], "lht:100:no_company");
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { total: "1.0001" })] })))[0], "lht:100:bad_amount");
  assert.deepEqual(held(plan(sources({ transfer_candidate: [] }))), ["lht:100:no_lines"]);
});

test("a line needs a linked person, a mapped store of its company, KWD, exact amounts and a paid flag", () => {
  const one = (extra: Record<string, unknown>) => held(plan(sources({ transfer_candidate: [line(1000, 100, extra)] })));
  assert.deepEqual(one({ candidate_id: 3 }), ["lht:100:lines_held", "lhl:1000:no_person"]);
  assert.deepEqual(one({ store_id: 30 }), ["lht:100:lines_held", "lhl:1000:no_store"]);
  assert.deepEqual(one({ company_id: 8 }), ["lht:100:lines_held", "lhl:1000:company_not_in_transfer"]);
  assert.deepEqual(one({ store_id: 20 }), ["lht:100:lines_held", "lhl:1000:store_company_mismatch"]);
  assert.deepEqual(one({ currency_code: "USD" }), ["lht:100:lines_held", "lhl:1000:currency_mismatch"]);
  assert.deepEqual(one({ candidate_total: "-1.000" }), ["lht:100:lines_held", "lhl:1000:bad_amount"]);
  assert.deepEqual(one({ paid: null }), ["lht:100:lines_held", "lhl:1000:bad_paid"]);
  const unusable = plan(sources({ transfer_candidate: [line(1000, 100), { ...line(0, 100), tc_id: null }] }));
  assert.deepEqual([held(unusable), unusable.unaccounted.lines], [["lht:100:lines_held"], 1]);
  assert.deepEqual(held(plan(sources({ transfer_candidate: [line(1000, 100), line(1000, 100)] }))),
    ["lht:100:lines_held", "lhl:1000:duplicate_ref", "lhl:1000:duplicate_ref"]);
});

test("amounts are never altered: a formula difference is tracked and the stored total kept", () => {
  const p = plan(sources({ transfer: [transfer(100, { total: "21.600" })], transfer_candidate: [line(1000, 100, { candidate_total: "21.600" })] }));
  assert.deepEqual([held(p), tracked(p)], [[], ["lhl:1000:formula_differs"]]);
  assert.deepEqual([p.transfers[0]!.lines[0]!.candidateTotal, p.transfers[0]!.lines[0]!.arithmetic], ["21.600", "differs"]);
  // Parts legacy kept as doubles that are not whole are not checked, not guessed.
  assert.equal(plan(sources({ transfer_candidate: [line(1000, 100, { hours: 8.5 })] })).transfers[0]!.lines[0]!.arithmetic, "not_checked");
});

test("monthly, fixed and unknown-contract lines stay in history unchecked", () => {
  const monthly = line(1000, 100, { contract_uuid: "c-month", hours: 0, minutes: 0, seconds: 0, bonus: 0, bonus_commission: 0 });
  const s = sources({ transfer: [transfer(100, { total: "64.500", company_total: "90.000" })],
    transfer_candidate: [monthly, { ...monthly, tc_id: 1001, contract_uuid: "c-fixed" }, { ...monthly, tc_id: 1002, contract_uuid: "c-missing" }] });
  const p = plan(s);
  assert.deepEqual(held(p), []);
  assert.deepEqual(p.transfers[0]!.lines.map((l) => [l.contractType, l.arithmetic]), [["MONTHLY_SALARY", "not_checked"], ["FIXED_PRICE", "not_checked"], ["unknown", "not_checked"]]);
  assert.deepEqual(tracked(p), ["lhl:1002:no_contract"]);
});

test("the formula check rounds half up once, and allows only the commission's own rounding", () => {
  const base = { hours: 0, minutes: 0, rate: "1.000", bonus: "0.000", commission: "0.000" };
  assert.equal(hourlyArithmetic({ ...base, seconds: 1, total: "0.000" }), "formula");
  assert.equal(hourlyArithmetic({ ...base, seconds: 2, total: "0.001" }), "formula");
  assert.equal(hourlyArithmetic({ ...base, seconds: 2, total: "0.000" }), "differs");
  assert.equal(hourlyArithmetic({ ...base, rate: "0.100", seconds: 18, total: "0.001" }), "formula");
  // Bonus 1.003 at 50% is 0.5015, stored 0.502; legacy's total used 0.5015 and stored 0.502.
  assert.equal(hourlyArithmetic({ ...base, seconds: 0, bonus: "1.003", commission: "0.502", total: "0.502" }), "commission_rounding");
  assert.equal(hourlyArithmetic({ ...base, seconds: 0, bonus: "1.003", commission: "0.502", total: "0.503" }), "differs");
  assert.equal(hourlyArithmetic({ ...base, seconds: 0, bonus: "0.501", commission: "0.000", total: "0.502" }), "differs");
});

test("the same rows plan the same digests, and any change to a line moves its digest and its transfer's", () => {
  const a = plan(withChild()), b = plan(withChild());
  assert.deepEqual(a, b);
  const c = plan(withChild({}, { paid: 0 }));
  assert.notEqual(c.transfers[0]!.lines[1]!.digest, a.transfers[0]!.lines[1]!.digest);
  assert.equal(c.transfers[0]!.lines[0]!.digest, a.transfers[0]!.lines[0]!.digest);
  assert.notEqual(c.transfers[0]!.digest, a.transfers[0]!.digest);
  const relinked = planPayHistory(withChild(), new Map([["1", "person-1"], ["2", "person-9"]]), STORES, COMPANIES);
  assert.notEqual(relinked.transfers[0]!.lines[1]!.digest, a.transfers[0]!.lines[1]!.digest);
});

test("reconciliation compares per line and in aggregate, and a replay of the same plan is clean", () => {
  const p = plan(withChild());
  const stored = {
    transfers: p.transfers.map(storedTransfer),
    lines: p.transfers.flatMap(storedLines),
  };
  const ok = reconcilePayHistory(p, stored);
  assert.deepEqual([ok.storeMatchesPlan, ok.sourceComplete], [true, true]);
  assert.deepEqual(ok.totals.planned, { candidate: "43.000", company: "60.000", settledCandidate: "43.000" });
  const drift = reconcilePayHistory(p, {
    transfers: stored.transfers,
    lines: [{ ...stored.lines[0]!, digest: "x" }, { legacyRef: "lhl:9", digest: "y", transferRef: "lht:9", candidateTotal: "1.000", companyTotal: "1.000", settled: false }],
  });
  assert.equal(drift.storeMatchesPlan, false);
  assert.deepEqual(drift.lines, { missing: ["lhl:1001"], extra: ["lhl:9"], changed: ["lhl:1000"], duplicated: [], badAmount: [], amountDiffers: [], settlementDiffers: [], groupingDiffers: [] });
  assert.deepEqual(drift.totals.stored, { candidate: "22.500", company: "31.000", settledCandidate: "21.500" });
  // An empty read model against an empty plan is clean; against a plan it lists everything missing.
  assert.equal(reconcilePayHistory(plan(sources({ transfer: [], transfer_candidate: [] })), { transfers: [], lines: [] }).storeMatchesPlan, true);
  assert.deepEqual(reconcilePayHistory(p, { transfers: [], lines: [] }).transfers.missing, ["lht:100"]);
});

test("reconciliation checks each line's persisted amounts and settlement exactly, so offsetting differences never pass", () => {
  const p = plan(withChild());
  const transfers = p.transfers.map(storedTransfer);
  const lines = storedLines(p.transfers[0]!);
  const th = (v: string) => Math.round(Number(v) * 1000);
  const shift = (v: string, by: number) => ((th(v) + by) / 1000).toFixed(3);
  // One line up by 1.000, the other down by 1.000, digests untouched: every total is unchanged, and it must not pass.
  const offset = reconcilePayHistory(p, { transfers, lines: [
    { ...lines[0]!, candidateTotal: shift(lines[0]!.candidateTotal, 1000), companyTotal: shift(lines[0]!.companyTotal, -1000) },
    { ...lines[1]!, candidateTotal: shift(lines[1]!.candidateTotal, -1000), companyTotal: shift(lines[1]!.companyTotal, 1000) },
  ] });
  assert.deepEqual(offset.totals.stored, offset.totals.planned);
  assert.deepEqual([offset.storeMatchesPlan, offset.lines.amountDiffers, offset.lines.changed], [false, ["lhl:1000", "lhl:1001"], []]);
  // Settlement must be strictly the planned boolean; a truthy stand-in is not settled.
  const notStrict = reconcilePayHistory(p, { transfers, lines: [lines[0]!, { ...lines[1]!, settled: 1 as unknown as boolean }] });
  assert.deepEqual([notStrict.storeMatchesPlan, notStrict.lines.settlementDiffers], [false, ["lhl:1001"]]);
  // Settlement moved between two lines with equal amounts would keep the settled total; it is still named per line.
  const swapped = reconcilePayHistory(p, { transfers, lines: [{ ...lines[0]!, settled: !lines[0]!.settled }, lines[1]!] });
  assert.deepEqual([swapped.storeMatchesPlan, swapped.lines.settlementDiffers], [false, ["lhl:1000"]]);
  // The same amount written another way (fewer places) is the same amount.
  const same = reconcilePayHistory(p, { transfers, lines: lines.map((l) => ({ ...l, candidateTotal: String(Number(l.candidateTotal)) })) });
  assert.deepEqual([same.lines.amountDiffers, same.storeMatchesPlan], [[], true]);
});

test("receipt counts carry codes and numbers only; issues carry refs and codes only", () => {
  const p = plan(sources({ transfer: [transfer(100), transfer(200, { transfer_status: 0 })], transfer_candidate: [line(1000, 100), line(2000, 200)] }));
  assert.deepEqual(payHistoryCounts(p), {
    transfers: 1, lines: 1, settledLines: 1, held: { transfers: { cancelled: 1 }, lines: { transfer_not_planned: 1 } }, tracked: {}, excluded: 0, excludedUnaccounted: 0,
    unaccounted: { transfers: 0, lines: 0 },
  });
  for (const issue of [...p.held.transfers, ...p.held.lines, ...p.tracked]) assert.deepEqual(Object.keys(issue).sort(), ["code", "legacyRef"]);
});

test("a mixed parent: soft-deleted lines are excluded apart from held lines, and out of the parent's sums", () => {
  // The parent's stored totals are its live line's; the deleted line would break them if it counted.
  const s = sources({ transfer_candidate: [line(1000, 100), line(1001, 100, { deleted: 1, candidate_id: 3, store_id: 30 })] });
  const p = plan(s);
  assert.deepEqual([held(p), tracked(p)], [[], []]);
  assert.deepEqual(p.excluded, [{ legacyRef: "lhl:1001", code: "deleted" }]);
  assert.deepEqual(p.transfers[0]!.lines.map((l) => l.legacyRef), ["lhl:1000"]);
  assert.equal(payHistoryCounts(p).excluded, 1);
  // A deleted flag that is neither 0 nor 1 is not known to be live: it holds the transfer, not drops the line.
  assert.deepEqual(held(plan(sources({ transfer_candidate: [line(1000, 100, { deleted: null })] }))), ["lht:100:lines_held", "lhl:1000:bad_deleted"]);
  // A transfer with only deleted lines has no history.
  assert.deepEqual(held(plan(sources({ transfer_candidate: [line(1000, 100, { deleted: 1 })] }))), ["lht:100:no_lines"]);
});

test("a grouped parent counts each sub-company line once, owned by its child's company, never again on the child", () => {
  const p = plan(withChild());
  const t = p.transfers[0]!;
  // The parent holds both companies' lines; the child carries status and ownership only, no lines or totals of its own.
  assert.deepEqual(t.lines.map((l) => [l.legacyRef, l.orgId]), [["lhl:1000", "org-7"], ["lhl:1001", "org-8"]]);
  assert.deepEqual(Object.keys(t.children[0]!).sort(), ["legacyStatus", "legacyTransferId", "orgId"]);
  assert.deepEqual([t.candidateTotal, t.companyTotal], ["43.000", "60.000"]);
  const stored = { transfers: p.transfers.map(storedTransfer),
    lines: storedLines(t) };
  assert.deepEqual(reconcilePayHistory(p, stored).totals.planned, { candidate: "43.000", company: "60.000", settledCandidate: "43.000" });
  // A sub-company line with no child for its company is held, not counted under the parent's company.
  const noChild = sources({ transfer: [transfer(100, { total: "43.000", company_total: "60.000" })],
    transfer_candidate: [line(1000, 100), line(1001, 100, { candidate_id: 2, store_id: 20, company_id: 8 })] });
  assert.deepEqual(held(plan(noChild)), ["lht:100:lines_held", "lhl:1001:company_not_in_transfer"]);
});

test("the statistics reader, given legacy lines, derives no worked time or bonus and pays out settled lines only", () => {
  const p = plan(withChild({ transfer_status: 5 }));
  const lines = p.transfers[0]!.lines;
  assert.deepEqual(lines.map((l) => l.settled), [true, false]);
  const projected = lines.map(legacyStatisticsLine);
  assert.deepEqual(projected.map((l) => l.calculation), [null, null]);
  // The reader's own function: the formula line's 8 h 30 m and 4.500 net bonus are not inferred.
  assert.deepEqual(candidateStatistics(projected, 0), {
    worked: { hours: "0", minutes: 0, seconds: 0 },
    money: [{ currency: "KWD", paid: "21.500", bonus: "0.000", earnings: "21.500" }],
    upcomingInterviews: 0,
  });
});

test("a child whose own id is unusable or shared, or whose deleted flag is unknown, still holds its known parent", () => {
  const base = withChild();
  const child = base.transfer[1]!;
  const variant = (c: Record<string, unknown>, extra: Record<string, unknown>[] = []) => plan({ ...base, transfer: [base.transfer[0]!, { ...child, ...c }, ...extra] });
  // Unusable child id: counted, and the parent is held, not planned whole from its own lines.
  const unusable = variant({ transfer_id: "x" });
  assert.deepEqual([unusable.transfers, unusable.unaccounted.transfers], [[], 1]);
  assert.ok(held(unusable).includes("lht:100:child_held"));
  // Shared child id.
  const shared = variant({}, [{ ...child }]);
  assert.deepEqual(shared.transfers, []);
  assert.deepEqual(held(shared).filter((x) => x.startsWith("lht")), ["lht:100:child_held", "lht:101:duplicate_ref", "lht:101:duplicate_ref"]);
  // Unknown deleted flag on the child.
  assert.deepEqual(held(variant({ deleted: null })).filter((x) => x.startsWith("lht")), ["lht:100:child_held", "lht:101:bad_deleted"]);
  // The parent's own unknown deleted flag holds it too.
  assert.deepEqual(held(plan(sources({ transfer: [transfer(100, { deleted: "x" })] })))[0], "lht:100:bad_deleted");
});

test("a line under a child id holds the child's parent on every refusal, and confirmed deletions stay apart", () => {
  const base = withChild();
  // Parent lines still sum (the child line is extra): without binding, the parent would be planned whole.
  const onChild = (extra: Record<string, unknown>) => plan({ ...base, transfer_candidate: [...base.transfer_candidate, line(1002, 101, extra)] });
  const unknown = onChild({ deleted: null });
  assert.deepEqual(unknown.transfers, []);
  assert.deepEqual(held(unknown), ["lht:100:lines_held", "lht:101:parent_held", "lhl:1002:bad_deleted"]);
  const noId = plan({ ...base, transfer_candidate: [...base.transfer_candidate, { ...line(0, 101), tc_id: null }] });
  assert.deepEqual([noId.transfers, noId.unaccounted.lines, held(noId)], [[], 1, ["lht:100:lines_held", "lht:101:parent_held"]]);
  // A confirmed deleted line on the child, with or without a usable id, holds nothing and is counted apart.
  const gone = onChild({ deleted: 1 });
  assert.deepEqual([gone.transfers.length, gone.excluded, held(gone)], [1, [{ legacyRef: "lhl:1002", code: "deleted" }], []]);
  const goneNoId = plan({ ...base, transfer_candidate: [...base.transfer_candidate, { ...line(0, 101, { deleted: 1 }), tc_id: null }] });
  assert.deepEqual([goneNoId.transfers.length, goneNoId.excludedUnaccounted, goneNoId.unaccounted.lines], [1, 1, 0]);
  assert.equal(payHistoryCounts(goneNoId).excludedUnaccounted, 1);
});

test("reconciliation never certifies duplicated stored refs or unreadable stored money, and reports source coverage apart", () => {
  const p = plan(withChild());
  const lines = storedLines(p.transfers[0]!);
  const transfers = p.transfers.map(storedTransfer);
  const dup = reconcilePayHistory(p, { transfers: [...transfers, ...transfers], lines: [...lines, lines[1]!] });
  assert.equal(dup.storeMatchesPlan, false);
  assert.deepEqual([dup.transfers.duplicated, dup.lines.duplicated], [["lht:100"], ["lhl:1001"]]);
  const bad = reconcilePayHistory(p, { transfers, lines: [lines[0]!, { ...lines[1]!, candidateTotal: "abc" }] });
  assert.deepEqual([bad.storeMatchesPlan, bad.lines.badAmount, bad.totals.stored.candidate], [false, ["lhl:1001"], "21.500"]);
  // A store that matches a plan with held rows matches the plan, but the source is not complete.
  const partial = plan(sources({ transfer: [transfer(100), transfer(200, { transfer_status: 10 })], transfer_candidate: [line(1000, 100), line(2000, 200)] }));
  const r = reconcilePayHistory(partial, { transfers: partial.transfers.map(storedTransfer),
    lines: storedLines(partial.transfers[0]!) });
  assert.deepEqual([r.storeMatchesPlan, r.sourceComplete], [true, false]);
});

test("reconciliation checks grouping from persisted parents and children, so copied digests and equal totals never certify it", () => {
  const p = plan(sources({ transfer: [transfer(100, { total: "43.000", company_total: "60.000" }), transfer(101, { parent_transfer_id: 100, company_id: 8, start_date: null, end_date: null }), transfer(200)],
    transfer_candidate: [line(1000, 100), line(1001, 100, { candidate_id: 2, store_id: 20, company_id: 8 }), line(2000, 200)] }));
  assert.deepEqual(p.transfers.map((t) => t.legacyRef), ["lht:100", "lht:200"]);
  const transfers = p.transfers.map(storedTransfer), lines = p.transfers.flatMap(storedLines);
  assert.equal(reconcilePayHistory(p, { transfers, lines }).storeMatchesPlan, true);
  // A line persisted under the other transfer: digests, amounts, settlement and every total still agree.
  const moved = reconcilePayHistory(p, { transfers, lines: lines.map((l) => l.legacyRef === "lhl:1000" ? { ...l, transferRef: "lht:200" } : l) });
  assert.deepEqual(moved.totals.stored, moved.totals.planned);
  assert.deepEqual([moved.lines.changed, moved.lines.amountDiffers, moved.lines.groupingDiffers, moved.storeMatchesPlan], [[], [], ["lhl:1000"], false]);
  // A child missing, added, moved to another organization, or with another status; or no children read at all.
  const kids = (f: (t: (typeof transfers)[number]) => unknown) => reconcilePayHistory(p, { transfers: transfers.map((t) => ({ ...t, children: f(t) as never })), lines });
  const child = transfers[0]!.children[0]!;
  for (const [why, f] of [
    ["missing", (t: (typeof transfers)[number]) => t.legacyRef === "lht:100" ? [] : t.children],
    ["added", (t: (typeof transfers)[number]) => t.legacyRef === "lht:200" ? [child] : t.children],
    ["other organization", (t: (typeof transfers)[number]) => t.legacyRef === "lht:100" ? [{ ...child, orgId: "org-7" }] : t.children],
    ["other status", (t: (typeof transfers)[number]) => t.legacyRef === "lht:100" ? [{ ...child, legacyStatus: "locked" }] : t.children],
    ["not read", (t: (typeof transfers)[number]) => t.legacyRef === "lht:100" ? undefined : t.children],
  ] as const) {
    const r = kids(f);
    assert.equal(r.storeMatchesPlan, false, why);
    assert.deepEqual(r.transfers.childrenDiffer, [why === "added" ? "lht:200" : "lht:100"], why);
    assert.deepEqual(r.transfers.changed, [], why);
  }
});
