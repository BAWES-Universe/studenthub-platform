// M-5 finance history: legacy transfers and their candidate lines, planned as pay history.
//
// This module is the read, the identity lookups and the plan, with the refusal rules. It writes
// nothing: the write goes through a pay-lane import function that does not exist yet (design note on
// the desk, #393 comments 7363794564 and 7363814921). Until then the plan is tested on synthetic rows
// only, and no run reads a legacy copy.
//
// - The read: each table is counted before and after one fixed-column read, and the three numbers
//   must agree (`m5pay.inputIncomplete`). No beneficiary name, IBAN, email, confirmation id or note
//   text is ever selected.
// - Identity: a candidate through `legacy_account_links` only (`no_person`); a store through the M-4
//   store map (`no_store`); a company through the M-4 organization map (`no_company`).
// - Only parent transfers are history; legacy keeps the lines on the parent, so a child transfer is
//   counted (`child_transfer`) and never planned.
// - A line is planned only when its parts give its stored total the way legacy computed it, so every
//   imported line carries hours and bonus in the pay lane's `f2-preview.v1` shape. A line whose parts
//   cannot be supplied or do not add up is reported, never imported as a bare paid amount.
//
// Reports carry legacy ids and rule codes only. Nothing here sends a notice or moves money.

import type { LegacyReader } from "./twin/journey.js";
import { canonicalDecimal } from "../../../packages/pay-contracts/src/decimal.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const M5_PAY_REVISION = "m5-pay-v1";

export const M5_PAY_SOURCES = {
  transfer: ["transfer_id", "parent_transfer_id", "company_id", "currency_code", "transfer_status", "start_date", "end_date", "deleted"],
  transfer_candidate: ["tc_id", "transfer_id", "candidate_id", "store_id", "company_id", "contract_uuid", "candidate_hourly_rate",
    "hours", "minutes", "seconds", "bonus", "bonus_commission", "candidate_total", "company_total", "currency_code", "paid"],
  contract: ["contract_uuid", "type"],
} as const satisfies Record<string, readonly string[]>;
export type M5PayTable = keyof typeof M5_PAY_SOURCES;
export type M5PaySources = Readonly<Record<M5PayTable, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function m5PaySourceSql(table: M5PayTable): string {
  const columns = M5_PAY_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("m5pay.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}
const countSql = (table: M5PayTable) => `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``;

export type M5PayInputCode = `m5pay.read.${M5PayTable}` | "m5pay.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class M5PayInputError extends Error {
  constructor(readonly code: M5PayInputCode) { super(code); this.name = "M5PayInputError"; }
}

async function count(reader: LegacyReader, table: M5PayTable): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(countSql(table), []); } catch { throw new M5PayInputError("m5pay.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new M5PayInputError("m5pay.inputIncomplete");
  return n;
}

/** Reads the three tables whole; refuses unless each read is its whole table, unchanged during the read. */
export async function readM5PaySources(reader: LegacyReader): Promise<M5PaySources> {
  const out = {} as Record<M5PayTable, readonly Row[]>;
  for (const table of Object.keys(M5_PAY_SOURCES) as M5PayTable[]) {
    const before = await count(reader, table);
    try { out[table] = await reader.rows(m5PaySourceSql(table), []); } catch { throw new M5PayInputError(`m5pay.read.${table}`); }
    const after = await count(reader, table);
    if (out[table].length !== before || after !== before) throw new M5PayInputError("m5pay.inputIncomplete");
  }
  return out;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the principal that linked it. */
export type PayCandidateLinks = ReadonlyMap<string, string>;
/** Legacy store id to the platform store and the organization that owns it. */
export type PayStoreMap = ReadonlyMap<string, { readonly storeId: string; readonly orgId: string }>;
/** Legacy company id to the platform organization. */
export type PayCompanyMap = ReadonlyMap<string, string>;

/** The M-4 organization map: one platform organization per legacy company. */
export const COMPANY_MAP_SQL = `SELECT legacy_id, platform_id AS org_id FROM legacy_id_maps
  WHERE legacy_table = 'company' AND entity = 'organization' AND legacy_id = ANY($1::text[]) ORDER BY legacy_id`;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
/** No parent: null, blank or zero. Anything else, usable or not, is a child (failing closed). */
const noParent = (v: unknown): boolean => v === null || v === undefined || v === 0 || v === "0" || v === "";
/** Legacy soft delete: anything other than an explicit 0 (or false) counts as deleted, failing closed. */
const isDeleted = (v: unknown): boolean => !(v === 0 || v === "0" || v === false);
/** A real calendar date from a legacy date or datetime: 2026-02-31 is not one. */
const day = (v: unknown): string | undefined => {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[ T].*)?$/.exec(v) : null;
  if (!m) return undefined;
  const t = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === m[1] ? m[1] : undefined;
};
/** A whole number from 0 to `max` (legacy keeps hours, minutes and seconds as doubles). */
const whole = (v: unknown, max: number): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+(?:\.0+)?$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : undefined;
};
/** Legacy flag: explicit 1 or 0 only; anything else is unknown. */
const flag = (v: unknown): boolean | undefined => v === 1 || v === "1" || v === true ? true : v === 0 || v === "0" || v === false ? false : undefined;
const CURRENCY = /^[A-Z]{3}$/;
const UUID_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Every legacy id the plan will look up. */
export function payLookupIds(sources: M5PaySources): { readonly candidates: readonly string[]; readonly stores: readonly string[]; readonly companies: readonly string[] } {
  const c = new Set<string>(), s = new Set<string>(), o = new Set<string>();
  for (const row of sources.transfer) { const id = legacyId(row.company_id); if (id) o.add(id); }
  for (const row of sources.transfer_candidate) {
    const cid = legacyId(row.candidate_id), sid = legacyId(row.store_id), oid = legacyId(row.company_id);
    if (cid) c.add(cid);
    if (sid) s.add(sid);
    if (oid) o.add(oid);
  }
  return { candidates: [...c].sort(), stores: [...s].sort(), companies: [...o].sort() };
}

// --- Plan --------------------------------------------------------------------------------------

export type PayStatus = "locked" | "payment_sent" | "distributing" | "complete";
/** Legacy `transfer_status` codes this import carries over. 0 (cancelled) and 10 (initiated) are reported. */
const STATUS: Readonly<Record<string, PayStatus>> = { "5": "locked", "1": "payment_sent", "3": "distributing", "4": "complete" };

export type PayModel = "hourly" | "monthly" | "fixed";
const CONTRACT_MODEL: Readonly<Record<string, PayModel>> = { HOURLY: "hourly", MONTHLY_SALARY: "monthly", FIXED_PRICE: "fixed" };

export type TransferIssueCode = "duplicate_ref" | "child_transfer" | "deleted" | "cancelled" | "status_not_final" | "bad_status"
  | "bad_period" | "bad_currency" | "no_company" | "no_lines"
  /** A planned transfer held whole because one of its lines was refused or has no usable id. */
  | "lines_refused";
export type LineIssueCode = "duplicate_ref" | "transfer_not_planned" | "no_person" | "no_store" | "company_mismatch" | "store_company_mismatch"
  | "currency_mismatch" | "no_contract" | "fractional_hours" | "minutes_out_of_range" | "seconds_out_of_range" | "bad_amount"
  | "zero_total" | "bad_paid" | "no_rate" | "parts_do_not_add_up";
export interface PayIssue<C extends string> { readonly legacyRef: string; readonly code: C }

export const PAY_CALCULATION_VERSION = "studenthub.payroll.f2-preview.v1";
export const IMPORTED_LINE_NOTE = "Imported from legacy";

/** The line's calculation in the pay lane's F2 shape, read by pay history and the statistics page. */
export interface PayImportCalculation {
  readonly version: typeof PAY_CALCULATION_VERSION;
  readonly resultKind: "calculated";
  readonly payModel: PayModel;
  readonly hours: string;
  readonly minutes: number;
  readonly seconds: number;
  readonly bonus: string;
  readonly bonusCommission: string;
  readonly resultCandidateTotal: string;
  /** Hourly lines only: what pay history shows as worked time and rate. */
  readonly input?: { readonly hours: string; readonly minutes: number; readonly rate: { readonly payModel: "hourly"; readonly candidateHourlyRate: string } };
  readonly provenance: { readonly source: "legacy"; readonly legacyTransferId: string; readonly legacyLineId: string };
}
export interface PayImportLine {
  readonly legacyRef: string;
  readonly personId: string;
  readonly storeId: string;
  readonly currencyCode: string;
  readonly candidateTotal: string;
  readonly companyTotal: string;
  readonly paid: boolean;
  readonly note: typeof IMPORTED_LINE_NOTE;
  readonly calculation: PayImportCalculation;
}
export interface PayImportTransfer {
  readonly legacyRef: string;
  readonly orgId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currencyCode: string;
  readonly status: PayStatus;
  readonly lines: readonly PayImportLine[];
}
export interface PayHistoryPlan {
  readonly transfers: readonly PayImportTransfer[];
  readonly issues: { readonly transfers: readonly PayIssue<TransferIssueCode>[]; readonly lines: readonly PayIssue<LineIssueCode>[] };
  /** Rows whose id is not a usable legacy id: counted only, they can never reconcile. */
  readonly unaccounted: { readonly transfers: number; readonly lines: number };
  /** Every usable legacy reference per table, for reconciliation. */
  readonly legacyRefs: { readonly transfers: readonly string[]; readonly lines: readonly string[] };
}

export const transferRef = (id: string) => `ptr:${id}`;
export const lineRef = (id: string) => `ptl:${id}`;

/** Half away from zero, as PHP's round(): numerator over a positive denominator. */
const roundHalfUp = (n: bigint, d: bigint): bigint => (n >= 0n ? (2n * n + d) / (2n * d) : -((2n * -n + d) / (2n * d)));
const thousandthsOf = (canonical: string): bigint => BigInt(canonical.replace(".", ""));

/**
 * Does an hourly line's parts give its stored total? Legacy computed
 * `round(bonus − commission + h·rate + m·rate/60 + s·rate/3600, 3)` in floats; this recomputes it exactly in
 * thousandths and allows one rounding step. Legacy rounded the commission when storing it, after it had
 * used the unrounded value, so a line with a commission may differ by up to one more half thousandth.
 */
export function hourlyPartsAddUp(p: { hours: number; minutes: number; seconds: number; rate: string; bonus: string; commission: string; total: string }): boolean {
  const r = thousandthsOf(p.rate), b = thousandthsOf(p.bonus), c = thousandthsOf(p.commission), t = thousandthsOf(p.total);
  const scaled = 3600n * BigInt(p.hours) * r + 60n * BigInt(p.minutes) * r + BigInt(p.seconds) * r + 3600n * (b - c);
  if (roundHalfUp(scaled, 3600n) === t) return true;
  if (c === 0n) return false;
  const gap = scaled - 3600n * t;
  return (gap < 0n ? -gap : gap) <= 3600n;
}

/** Plans every parent transfer whose lines all pass; a transfer with any refused line is held whole. */
export function planPayHistory(sources: M5PaySources, links: PayCandidateLinks, stores: PayStoreMap, companies: PayCompanyMap): PayHistoryPlan {
  const transferIssues: PayIssue<TransferIssueCode>[] = [], lineIssues: PayIssue<LineIssueCode>[] = [];
  const unaccounted = { transfers: 0, lines: 0 };

  const contracts = new Map<string, PayModel | null>();
  const contractSeen = new Map<string, number>();
  for (const row of sources.contract) {
    const id = typeof row.contract_uuid === "string" && UUID_REF.test(row.contract_uuid) ? row.contract_uuid : undefined;
    if (!id) continue;
    contractSeen.set(id, (contractSeen.get(id) ?? 0) + 1);
    contracts.set(id, typeof row.type === "string" ? CONTRACT_MODEL[row.type] ?? null : null);
  }
  // A contract id two rows share names no single model.
  for (const [id, n] of contractSeen) if (n > 1) contracts.set(id, null);

  const sharedIds = (rows: readonly Row[], key: string) => {
    const n = new Map<string, number>();
    for (const r of rows) { const id = legacyId(r[key]); if (id) n.set(id, (n.get(id) ?? 0) + 1); }
    return new Set([...n].filter(([, k]) => k > 1).map(([id]) => id));
  };

  // Transfers first: a line can only be planned under a planned transfer.
  const sharedTransfers = sharedIds(sources.transfer, "transfer_id");
  const transferRefs: string[] = [];
  const planned = new Map<string, { legacyId: string; companyId: string; orgId: string; periodStart: string; periodEnd: string; currencyCode: string; status: PayStatus }>();
  for (const row of sources.transfer) {
    const id = legacyId(row.transfer_id);
    if (!id) { unaccounted.transfers++; continue; }
    const ref = transferRef(id);
    transferRefs.push(ref);
    const report = (code: TransferIssueCode) => transferIssues.push({ legacyRef: ref, code });
    if (sharedTransfers.has(id)) { report("duplicate_ref"); continue; }
    if (!noParent(row.parent_transfer_id)) { report("child_transfer"); continue; }
    if (isDeleted(row.deleted)) { report("deleted"); continue; }
    const code = legacyId(row.transfer_status) ?? (row.transfer_status === 0 || row.transfer_status === "0" ? "0" : undefined);
    if (code === "0") { report("cancelled"); continue; }
    if (code === "10") { report("status_not_final"); continue; }
    const status = code === undefined ? undefined : STATUS[code];
    if (!status) { report("bad_status"); continue; }
    const start = day(row.start_date), end = day(row.end_date);
    if (!start || !end || end < start) { report("bad_period"); continue; }
    const currency = typeof row.currency_code === "string" ? row.currency_code.trim() : "";
    if (!CURRENCY.test(currency)) { report("bad_currency"); continue; }
    const companyId = legacyId(row.company_id);
    const orgId = companyId ? companies.get(companyId) : undefined;
    if (!companyId || !orgId) { report("no_company"); continue; }
    planned.set(id, { legacyId: id, companyId, orgId, periodStart: start, periodEnd: end, currencyCode: currency, status });
  }

  // Lines, then each transfer whole.
  const sharedLines = sharedIds(sources.transfer_candidate, "tc_id");
  const lineRefs: string[] = [];
  const linesByTransfer = new Map<string, PayImportLine[]>();
  const heldTransfers = new Set<string>();
  for (const row of sources.transfer_candidate) {
    const id = legacyId(row.tc_id);
    if (!id) { unaccounted.lines++; const tid = legacyId(row.transfer_id); if (tid) heldTransfers.add(tid); continue; }
    const ref = lineRef(id);
    lineRefs.push(ref);
    const tid = legacyId(row.transfer_id);
    const transfer = tid ? planned.get(tid) : undefined;
    const report = (code: LineIssueCode) => { lineIssues.push({ legacyRef: ref, code }); if (transfer) heldTransfers.add(transfer.legacyId); };
    if (sharedLines.has(id)) { report("duplicate_ref"); continue; }
    if (!transfer) { report("transfer_not_planned"); continue; }
    const candidateId = legacyId(row.candidate_id), personId = candidateId ? links.get(candidateId) : undefined;
    if (!personId) { report("no_person"); continue; }
    const storeLegacyId = legacyId(row.store_id), store = storeLegacyId ? stores.get(storeLegacyId) : undefined;
    if (!store) { report("no_store"); continue; }
    if (legacyId(row.company_id) !== transfer.companyId) { report("company_mismatch"); continue; }
    if (store.orgId !== transfer.orgId) { report("store_company_mismatch"); continue; }
    if ((typeof row.currency_code === "string" ? row.currency_code.trim() : "") !== transfer.currencyCode) { report("currency_mismatch"); continue; }

    // Legacy: no contract means hourly; a contract's own type decides otherwise.
    let model: PayModel;
    if (row.contract_uuid === null || row.contract_uuid === undefined || row.contract_uuid === "") model = "hourly";
    else {
      const m = typeof row.contract_uuid === "string" ? contracts.get(row.contract_uuid) : undefined;
      if (!m) { report("no_contract"); continue; }
      model = m;
    }

    // Whole hours up to what pay history shows (six digits); anything else is not legacy's arithmetic either.
    const hours = whole(row.hours, 999_999);
    if (hours === undefined) { report("fractional_hours"); continue; }
    const minutes = whole(row.minutes, 59);
    if (minutes === undefined) { report("minutes_out_of_range"); continue; }
    const seconds = whole(row.seconds, 59);
    if (seconds === undefined) { report("seconds_out_of_range"); continue; }
    const candidateTotal = canonicalDecimal(row.candidate_total), companyTotal = canonicalDecimal(row.company_total);
    const bonus = canonicalDecimal(row.bonus ?? 0), commission = canonicalDecimal(row.bonus_commission ?? 0);
    if (!candidateTotal || !companyTotal || !bonus || !commission) { report("bad_amount"); continue; }
    // Legacy refused a line with a zero company total, and so does the pay lane (`zero_company_total`).
    if (thousandthsOf(companyTotal) === 0n) { report("zero_total"); continue; }
    const paid = flag(row.paid);
    if (paid === undefined) { report("bad_paid"); continue; }

    let input: PayImportCalculation["input"];
    if (model === "hourly") {
      const rate = canonicalDecimal(row.candidate_hourly_rate);
      const worked = hours + minutes + seconds > 0;
      if (!rate || (worked && thousandthsOf(rate) === 0n)) { report("no_rate"); continue; }
      if (!hourlyPartsAddUp({ hours, minutes, seconds, rate, bonus, commission, total: candidateTotal })) { report("parts_do_not_add_up"); continue; }
      input = { hours: String(hours), minutes, rate: { payModel: "hourly", candidateHourlyRate: rate } };
    } else if (hours + minutes + seconds > 0 || thousandthsOf(bonus) !== 0n || thousandthsOf(commission) !== 0n) {
      // Monthly and fixed totals come from the contract; parts on such a line are not legacy's arithmetic.
      report("parts_do_not_add_up"); continue;
    }

    const calculation: PayImportCalculation = {
      version: PAY_CALCULATION_VERSION, resultKind: "calculated", payModel: model,
      hours: String(hours), minutes, seconds, bonus, bonusCommission: commission, resultCandidateTotal: candidateTotal,
      ...(input ? { input } : {}),
      provenance: { source: "legacy", legacyTransferId: transfer.legacyId, legacyLineId: id },
    };
    const list = linesByTransfer.get(transfer.legacyId) ?? [];
    list.push({ legacyRef: ref, personId, storeId: store.storeId, currencyCode: transfer.currencyCode, candidateTotal, companyTotal,
      paid, note: IMPORTED_LINE_NOTE, calculation });
    linesByTransfer.set(transfer.legacyId, list);
  }

  const transfers: PayImportTransfer[] = [];
  for (const t of planned.values()) {
    const ref = transferRef(t.legacyId);
    // History is all or nothing per transfer: a partial transfer would show wrong totals.
    if (heldTransfers.has(t.legacyId)) { transferIssues.push({ legacyRef: ref, code: "lines_refused" }); continue; }
    const lines = linesByTransfer.get(t.legacyId);
    if (!lines?.length) { transferIssues.push({ legacyRef: ref, code: "no_lines" }); continue; }
    transfers.push({ legacyRef: ref, orgId: t.orgId, periodStart: t.periodStart, periodEnd: t.periodEnd, currencyCode: t.currencyCode, status: t.status,
      lines: [...lines].sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)) });
  }
  transfers.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef));
  const byRef = <T extends { legacyRef: string; code: string }>(a: T, b: T) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code);
  return {
    transfers,
    issues: { transfers: transferIssues.sort(byRef), lines: lineIssues.sort(byRef) },
    unaccounted,
    legacyRefs: { transfers: transferRefs.sort(), lines: lineRefs.sort() },
  };
}
