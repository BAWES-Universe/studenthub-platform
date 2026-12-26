// M-5 finance history: legacy transfers and their candidate lines, planned as a separate, tagged,
// immutable legacy-history read model.
//
// Scope (GPT desk verdict, #393 comment 7364941808): legacy history never becomes canonical pay. It is
// not written to `pay_transfers` or `pay_transfer_lines`, it carries no F2 calculation, and nothing here
// can feed operational pay, export, settlement or invoice actions. This module is the read, the identity
// lookups, the plan, the digests and the reconciliation. It writes nothing; the read-model table and the
// reader binding come in a later change, and no run reads a legacy copy until then.
//
// - The read: each table is counted before and after one fixed-column read, and the three numbers
//   must agree (`m5pay.inputIncomplete`). No beneficiary name, IBAN, email, confirmation id or note
//   text is ever selected.
// - Identity: a candidate through `legacy_account_links` only (`no_person`); a store through the M-4
//   store map (`no_store`); a company through the M-4 organization map (`no_company`).
// - Parents and children: legacy keeps every line on the parent transfer. A child transfer is one
//   sub-company's share of its parent, with that company's lines (by `company_id`) and its own status.
//   A child is attached to its parent, never planned on its own.
// - Amounts are the stored totals, exact in thousandths, never recomputed or altered. Where legacy's
//   hourly formula can be checked, the result is recorded per line; a difference is tracked for
//   disposition, never repaired. No worked time or bonus is derived.
// - Statuses are legacy's own. A line counts as settled only when legacy marked it paid and every
//   transfer that governs it (the parent, and the child for a sub-company's line) is complete.
//
// Reports carry legacy ids and rule codes only. Nothing here sends a notice or moves money.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { canonicalDecimal } from "../../../packages/pay-contracts/src/decimal.js";
import type { CandidatePayLine } from "../../../packages/reports/src/candidate-statistics.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const M5_PAY_REVISION = "m5-pay-history-v1";

export const M5_PAY_SOURCES = {
  transfer: ["transfer_id", "parent_transfer_id", "company_id", "total", "company_total", "currency_code", "transfer_status",
    "start_date", "end_date", "deleted"],
  transfer_candidate: ["tc_id", "deleted", "transfer_id", "candidate_id", "store_id", "company_id", "contract_uuid", "candidate_hourly_rate",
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
/** No parent: null, blank or zero. */
const noParent = (v: unknown): boolean => v === null || v === undefined || v === 0 || v === "0" || v === "";
/** Legacy flag: explicit 1 or 0 only; anything else is unknown. */
const flag = (v: unknown): boolean | undefined => v === 1 || v === "1" || v === true ? true : v === 0 || v === "0" || v === false ? false : undefined;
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
const UUID_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** History is KWD only until another currency's places are evidenced: KWD has exactly three. */
export const HISTORY_CURRENCY = "KWD";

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

/** Legacy's own transfer statuses, named as legacy names them. Draft (10) and cancelled (0) are not history. */
export type LegacyTransferStatus = "locked" | "payment_sent" | "distributing" | "complete";
const STATUS: Readonly<Record<string, LegacyTransferStatus>> = { "5": "locked", "1": "payment_sent", "3": "distributing", "4": "complete" };
const statusCode = (v: unknown): string | undefined => v === 0 || v === "0" ? "0" : legacyId(v);

/** The contract type as legacy recorded it; `none` when the line names no contract. */
export type LegacyContractType = "HOURLY" | "MONTHLY_SALARY" | "FIXED_PRICE" | "none" | "unknown";
const CONTRACT_TYPES = new Set(["HOURLY", "MONTHLY_SALARY", "FIXED_PRICE"]);

/**
 * What the line's stored total was checked against. `formula`: legacy's hourly formula gives it exactly.
 * `commission_rounding`: it gives it within the one thousandth that legacy's rounded stored commission can
 * explain. `differs`: the formula gives another amount. `not_checked`: not an hourly line, or a part is
 * not usable. Only the stored total is ever shown; this records evidence.
 */
export type LineArithmetic = "formula" | "commission_rounding" | "differs" | "not_checked";

/** Held: not in the plan; each needs an operator disposition before cutover. */
export type TransferHeldCode = "duplicate_ref" | "deleted" | "bad_deleted" | "cancelled" | "draft" | "bad_status" | "bad_period" | "currency_not_kwd"
  | "no_company" | "bad_amount" | "no_lines"
  /** A line of this transfer was held or has no usable id: history is all or nothing per transfer. */
  | "lines_held"
  /** The parent's stored totals are not the sum of its lines. */
  | "totals_differ"
  /** A child of this transfer could not be attached (its own code is on the child). */
  | "child_held"
  /** A child whose parent is missing or itself a child (`orphan_child`), or not planned (`parent_held`); a child with lines; two children for one company. */
  | "orphan_child" | "parent_held" | "child_has_lines" | "duplicate_child_company";
export type LineHeldCode = "duplicate_ref" | "transfer_not_planned" | "no_person" | "no_store" | "company_not_in_transfer"
  | "store_company_mismatch" | "currency_mismatch" | "bad_amount" | "bad_paid" | "bad_deleted";
/** Tracked: in the plan as stored, listed for disposition. */
export type TrackedCode = "formula_differs" | "commission_rounding" | "no_contract" | "zero_company_total"
  /** A child's stored totals are not the sum of its company's lines (legacy left some at zero). */
  | "child_totals_differ";
export interface PayIssue<C extends string> { readonly legacyRef: string; readonly code: C }

export interface LegacyHistoryChild {
  readonly legacyTransferId: string;
  readonly orgId: string;
  readonly legacyStatus: LegacyTransferStatus;
}
export interface LegacyHistoryLine {
  readonly legacyRef: string;
  readonly legacyLineId: string;
  readonly personId: string;
  readonly storeId: string;
  /** The organization the line was billed to: the parent's, or a child's for a sub-company line. */
  readonly orgId: string;
  readonly currencyCode: typeof HISTORY_CURRENCY;
  readonly candidateTotal: string;
  readonly companyTotal: string;
  readonly contractType: LegacyContractType;
  readonly paid: boolean;
  /** Paid, and every governing transfer complete. */
  readonly settled: boolean;
  readonly arithmetic: LineArithmetic;
  readonly digest: string;
}
export interface LegacyHistoryTransfer {
  /** Tags every row of the read model: never canonical pay. */
  readonly source: "legacy";
  readonly legacyRef: string;
  readonly legacyTransferId: string;
  readonly orgId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currencyCode: typeof HISTORY_CURRENCY;
  readonly legacyStatus: LegacyTransferStatus;
  readonly candidateTotal: string;
  readonly companyTotal: string;
  readonly children: readonly LegacyHistoryChild[];
  readonly lines: readonly LegacyHistoryLine[];
  /** Over the transfer, its children and its lines' digests: a replay with the same digest changes nothing. */
  readonly digest: string;
}
export interface PayHistoryPlan {
  readonly revision: typeof M5_PAY_REVISION;
  readonly transfers: readonly LegacyHistoryTransfer[];
  readonly held: { readonly transfers: readonly PayIssue<TransferHeldCode>[]; readonly lines: readonly PayIssue<LineHeldCode>[] };
  readonly tracked: readonly PayIssue<TrackedCode>[];
  /**
   * Lines legacy soft-deleted (`transfer_candidate.deleted` not 0): not history, as legacy's own readers skip
   * them, and kept apart from held live lines. They do not hold their transfer and are not in its sums.
   */
  readonly excluded: readonly PayIssue<"deleted">[];
  /** Confirmed soft-deleted lines whose id is not usable: counted apart from live unusable rows. */
  readonly excludedUnaccounted: number;
  /** Rows whose id is not a usable legacy id: counted only, they can never reconcile. */
  readonly unaccounted: { readonly transfers: number; readonly lines: number };
  /** Every usable legacy reference per table, for reconciliation. */
  readonly legacyRefs: { readonly transfers: readonly string[]; readonly lines: readonly string[] };
  /** Each planned line's legacy candidate (line ref to legacy candidate id): the store rechecks these links at write time. */
  readonly lineCandidates: ReadonlyMap<string, string>;
}

export const transferRef = (id: string) => `lht:${id}`;
export const lineRef = (id: string) => `lhl:${id}`;

const thousandthsOf = (canonical: string): bigint => BigInt(canonical.replace(".", ""));
const format = (n: bigint) => `${n / 1000n}.${String(n % 1000n).padStart(3, "0")}`;
/** Half away from zero, as PHP's round(): numerator over a positive denominator. */
const roundHalfUp = (n: bigint, d: bigint): bigint => (n >= 0n ? (2n * n + d) / (2n * d) : -((2n * -n + d) / (2n * d)));
const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Legacy's hourly formula, `round(bonus − commission + h·rate + m·rate/60 + s·rate/3600, 3)`, in exact
 * thousandths with one final round. Legacy computed in floats with the unrounded commission and stored the
 * commission rounded, so a line with a commission can sit one thousandth off: that is `commission_rounding`.
 */
export function hourlyArithmetic(p: { hours: number; minutes: number; seconds: number; rate: string; bonus: string; commission: string; total: string }): Exclude<LineArithmetic, "not_checked"> {
  const r = thousandthsOf(p.rate), b = thousandthsOf(p.bonus), c = thousandthsOf(p.commission), t = thousandthsOf(p.total);
  const scaled = 3600n * BigInt(p.hours) * r + 60n * BigInt(p.minutes) * r + BigInt(p.seconds) * r + 3600n * (b - c);
  if (roundHalfUp(scaled, 3600n) === t) return "formula";
  if (c === 0n) return "differs";
  const gap = scaled - 3600n * t;
  return (gap < 0n ? -gap : gap) <= 3600n ? "commission_rounding" : "differs";
}

function lineArithmetic(row: Row, contractType: LegacyContractType, total: string): LineArithmetic {
  if (contractType !== "none" && contractType !== "HOURLY") return "not_checked";
  const hours = whole(row.hours, 999_999), minutes = whole(row.minutes, 59), seconds = whole(row.seconds, 59);
  const rate = canonicalDecimal(row.candidate_hourly_rate), bonus = canonicalDecimal(row.bonus ?? 0), commission = canonicalDecimal(row.bonus_commission ?? 0);
  if (hours === undefined || minutes === undefined || seconds === undefined || !rate || !bonus || !commission) return "not_checked";
  return hourlyArithmetic({ hours, minutes, seconds, rate, bonus, commission, total });
}

interface ParentDraft {
  legacyId: string; companyId: string; orgId: string; periodStart: string; periodEnd: string; status: LegacyTransferStatus;
  candidateTotal: bigint; companyTotal: bigint;
}
interface ChildDraft { legacyId: string; companyId: string; orgId: string; status: LegacyTransferStatus; candidateTotal: bigint; companyTotal: bigint }

/** Plans every parent transfer that is whole: its children attached, every line planned, its totals the sum of its lines. */
export function planPayHistory(sources: M5PaySources, links: PayCandidateLinks, stores: PayStoreMap, companies: PayCompanyMap): PayHistoryPlan {
  const heldTransfers: PayIssue<TransferHeldCode>[] = [], heldLines: PayIssue<LineHeldCode>[] = [], tracked: PayIssue<TrackedCode>[] = [];
  const excluded: PayIssue<"deleted">[] = [];
  let excludedUnaccounted = 0;
  const unaccounted = { transfers: 0, lines: 0 };
  /** Planned parents held by a child or a line, with the reason: once held, a parent is never planned. */
  const parentHeld = new Map<string, "child_held" | "lines_held">();
  const holdParent = (id: string, why: "child_held" | "lines_held") => { if (!parentHeld.has(id)) parentHeld.set(id, why); };

  const contracts = new Map<string, LegacyContractType>();
  const contractSeen = new Map<string, number>();
  for (const row of sources.contract) {
    const id = typeof row.contract_uuid === "string" && UUID_REF.test(row.contract_uuid) ? row.contract_uuid : undefined;
    if (!id) continue;
    contractSeen.set(id, (contractSeen.get(id) ?? 0) + 1);
    contracts.set(id, typeof row.type === "string" && CONTRACT_TYPES.has(row.type) ? row.type as LegacyContractType : "unknown");
  }
  for (const [id, n] of contractSeen) if (n > 1) contracts.set(id, "unknown");

  const sharedIds = (rows: readonly Row[], key: string) => {
    const n = new Map<string, number>();
    for (const r of rows) { const id = legacyId(r[key]); if (id) n.set(id, (n.get(id) ?? 0) + 1); }
    return new Set([...n].filter(([, k]) => k > 1).map(([id]) => id));
  };
  const amount = (v: unknown) => { const c = canonicalDecimal(v); return c === undefined ? undefined : thousandthsOf(c); };

  // Transfer rows: shape checks shared by parents and children.
  type Shaped = { id: string; ref: string; parent: string | null; companyId: string; orgId: string; status: LegacyTransferStatus; start?: string; end?: string;
    candidateTotal: bigint; companyTotal: bigint };
  const sharedTransfers = sharedIds(sources.transfer, "transfer_id");
  const transferRefs: string[] = [];
  const parents = new Map<string, ParentDraft>();
  const childRows: Shaped[] = [];
  const allIds = new Map<string, Row>();
  for (const row of sources.transfer) { const id = legacyId(row.transfer_id); if (id && !sharedTransfers.has(id)) allIds.set(id, row); }
  /** Every parent a transfer id names as a child, so a refusal anywhere under a child reaches its parent. */
  const parentsOfChild = new Map<string, Set<string>>();
  for (const row of sources.transfer) {
    const id = legacyId(row.transfer_id), parent = noParent(row.parent_transfer_id) ? undefined : legacyId(row.parent_transfer_id);
    if (id && parent) parentsOfChild.set(id, (parentsOfChild.get(id) ?? new Set()).add(parent));
  }
  /** The parents a line's transfer id answers to: itself when it is no known child, else every parent it is a child of. */
  const ownersOf = (tid: string | undefined): readonly string[] => !tid ? [] : [...(parentsOfChild.get(tid) ?? [tid])];
  for (const row of sources.transfer) {
    const id = legacyId(row.transfer_id);
    const parent = noParent(row.parent_transfer_id) ? null : legacyId(row.parent_transfer_id) ?? "?";
    // A child's problems hold its parent too, before anything else is checked: the parent's history would be
    // incomplete without it, even when the child's own id is unusable or shared.
    const toParent = () => { if (parent && parent !== "?") holdParent(parent, "child_held"); };
    if (!id) { unaccounted.transfers++; toParent(); continue; }
    const ref = transferRef(id);
    transferRefs.push(ref);
    const hold = (code: TransferHeldCode) => heldTransfers.push({ legacyRef: ref, code });
    const fail = (code: TransferHeldCode) => { hold(code); toParent(); };
    if (sharedTransfers.has(id)) { fail("duplicate_ref"); continue; }
    // A confirmed deleted or cancelled child is reported, not attached; its company's lines then hold the parent.
    const deleted = flag(row.deleted);
    if (deleted === undefined) { fail("bad_deleted"); continue; }
    if (deleted) { hold("deleted"); continue; }
    const code = statusCode(row.transfer_status);
    if (code === "0") { hold("cancelled"); continue; }
    if (code === "10") { fail("draft"); continue; }
    const status = code === undefined ? undefined : STATUS[code];
    if (!status) { fail("bad_status"); continue; }
    if ((typeof row.currency_code === "string" ? row.currency_code.trim() : "") !== HISTORY_CURRENCY) { fail("currency_not_kwd"); continue; }
    const companyId = legacyId(row.company_id), orgId = companyId ? companies.get(companyId) : undefined;
    if (!companyId || !orgId) { fail("no_company"); continue; }
    const candidateTotal = amount(row.total), companyTotal = amount(row.company_total);
    if (candidateTotal === undefined || companyTotal === undefined) { fail("bad_amount"); continue; }
    if (parent) { childRows.push({ id, ref, parent, companyId, orgId, status, candidateTotal, companyTotal }); continue; }
    const start = day(row.start_date), end = day(row.end_date);
    if (!start || !end || end < start) { fail("bad_period"); continue; }
    parents.set(id, { legacyId: id, companyId, orgId, periodStart: start, periodEnd: end, status, candidateTotal, companyTotal });
  }

  // Children attach to a planned parent, one per sub-company.
  const childrenOf = new Map<string, ChildDraft[]>();
  for (const c of childRows) {
    const hold = (code: TransferHeldCode) => { heldTransfers.push({ legacyRef: c.ref, code }); holdParent(c.parent!, "child_held"); };
    const parentRow = c.parent === "?" ? undefined : allIds.get(c.parent!);
    if (!parentRow || !noParent(parentRow.parent_transfer_id)) { heldTransfers.push({ legacyRef: c.ref, code: "orphan_child" }); continue; }
    if (!parents.has(c.parent!)) { heldTransfers.push({ legacyRef: c.ref, code: "parent_held" }); continue; }
    const list = childrenOf.get(c.parent!) ?? [];
    if (list.some((o) => o.companyId === c.companyId)) { hold("duplicate_child_company"); continue; }
    list.push({ legacyId: c.id, companyId: c.companyId, orgId: c.orgId, status: c.status, candidateTotal: c.candidateTotal, companyTotal: c.companyTotal });
    childrenOf.set(c.parent!, list);
  }

  // Lines, on parents only.
  const sharedLines = sharedIds(sources.transfer_candidate, "tc_id");
  const lineRefs: string[] = [];
  const candidateOfLine = new Map<string, string>();
  const linesOf = new Map<string, { line: Omit<LegacyHistoryLine, "settled" | "digest">; companyId: string; candidate: bigint; company: bigint }[]>();
  for (const row of sources.transfer_candidate) {
    const id = legacyId(row.tc_id);
    const tid = legacyId(row.transfer_id);
    // Soft-deleted first: a confirmed deleted line is out of history whatever else is wrong with it, its id included.
    const deleted = flag(row.deleted);
    if (deleted && !id) { excludedUnaccounted++; continue; }
    // Any other refusal holds every parent the line answers to, on a child's id too.
    const toOwners = () => { for (const owner of ownersOf(tid)) holdParent(owner, "lines_held"); };
    if (!id) { unaccounted.lines++; toOwners(); continue; }
    const ref = lineRef(id);
    lineRefs.push(ref);
    if (deleted) { excluded.push({ legacyRef: ref, code: "deleted" }); continue; }
    const parent = tid ? parents.get(tid) : undefined;
    const hold = (code: LineHeldCode) => { heldLines.push({ legacyRef: ref, code }); toOwners(); };
    // Neither 0 nor 1: not known to be live, so it holds its transfer rather than being dropped or shown.
    if (deleted === undefined) { hold("bad_deleted"); continue; }
    if (sharedLines.has(id)) { hold("duplicate_ref"); continue; }
    if (!parent) {
      const child = childRows.find((c) => c.id === tid);
      if (child && child.parent !== "?" && !heldTransfers.some((t) => t.legacyRef === child.ref && t.code === "child_has_lines")) {
        heldTransfers.push({ legacyRef: child.ref, code: "child_has_lines" }); holdParent(child.parent!, "child_held");
      }
      hold("transfer_not_planned"); continue;
    }
    const candidateId = legacyId(row.candidate_id), personId = candidateId ? links.get(candidateId) : undefined;
    if (!personId || !candidateId) { hold("no_person"); continue; }
    const storeLegacyId = legacyId(row.store_id), store = storeLegacyId ? stores.get(storeLegacyId) : undefined;
    if (!store) { hold("no_store"); continue; }
    const companyId = legacyId(row.company_id);
    const owner = companyId === parent.companyId ? parent : (childrenOf.get(parent.legacyId) ?? []).find((c) => c.companyId === companyId);
    if (!companyId || !owner) { hold("company_not_in_transfer"); continue; }
    if (store.orgId !== owner.orgId) { hold("store_company_mismatch"); continue; }
    if ((typeof row.currency_code === "string" ? row.currency_code.trim() : "") !== HISTORY_CURRENCY) { hold("currency_mismatch"); continue; }
    const candidateTotal = canonicalDecimal(row.candidate_total), companyTotal = canonicalDecimal(row.company_total);
    if (!candidateTotal || !companyTotal) { hold("bad_amount"); continue; }
    const paid = flag(row.paid);
    if (paid === undefined) { hold("bad_paid"); continue; }

    let contractType: LegacyContractType = "none";
    if (!(row.contract_uuid === null || row.contract_uuid === undefined || row.contract_uuid === "")) {
      contractType = typeof row.contract_uuid === "string" ? contracts.get(row.contract_uuid) ?? "unknown" : "unknown";
      if (contractType === "unknown") tracked.push({ legacyRef: ref, code: "no_contract" });
    }
    const arithmetic = lineArithmetic(row, contractType, candidateTotal);
    if (arithmetic === "differs") tracked.push({ legacyRef: ref, code: "formula_differs" });
    if (arithmetic === "commission_rounding") tracked.push({ legacyRef: ref, code: "commission_rounding" });
    if (thousandthsOf(companyTotal) === 0n) tracked.push({ legacyRef: ref, code: "zero_company_total" });

    candidateOfLine.set(ref, candidateId);
    const list = linesOf.get(parent.legacyId) ?? [];
    list.push({
      line: { legacyRef: ref, legacyLineId: id, personId, storeId: store.storeId, orgId: owner.orgId, currencyCode: HISTORY_CURRENCY,
        candidateTotal, companyTotal, contractType, paid, arithmetic },
      companyId, candidate: thousandthsOf(candidateTotal), company: thousandthsOf(companyTotal),
    });
    linesOf.set(parent.legacyId, list);
  }

  const transfers: LegacyHistoryTransfer[] = [];
  /** Attached children of a held parent: `parent_held`, unless the child already carries its own code. */
  const holdChildren = (children: readonly ChildDraft[]) => {
    for (const c of children) {
      const ref = transferRef(c.legacyId);
      if (!heldTransfers.some((t) => t.legacyRef === ref)) heldTransfers.push({ legacyRef: ref, code: "parent_held" });
    }
  };
  for (const p of [...parents.values()].sort((a, b) => a.legacyId.localeCompare(b.legacyId))) {
    const ref = transferRef(p.legacyId);
    const children = childrenOf.get(p.legacyId) ?? [];
    const why = parentHeld.get(p.legacyId);
    if (why) {
      heldTransfers.push({ legacyRef: ref, code: why });
      holdChildren(children);
      continue;
    }
    const lines = linesOf.get(p.legacyId) ?? [];
    if (!lines.length) { heldTransfers.push({ legacyRef: ref, code: "no_lines" }); holdChildren(children); continue; }
    const sum = (pick: (l: (typeof lines)[number]) => bigint, only?: string) => lines.filter((l) => only === undefined || l.companyId === only).reduce((s, l) => s + pick(l), 0n);
    if (sum((l) => l.candidate) !== p.candidateTotal || sum((l) => l.company) !== p.companyTotal) {
      heldTransfers.push({ legacyRef: ref, code: "totals_differ" });
      holdChildren(children);
      continue;
    }
    for (const c of children) {
      if (sum((l) => l.candidate, c.companyId) !== c.candidateTotal || sum((l) => l.company, c.companyId) !== c.companyTotal) {
        tracked.push({ legacyRef: transferRef(c.legacyId), code: "child_totals_differ" });
      }
    }
    const governing = (companyId: string) => {
      const child = children.find((c) => c.companyId === companyId);
      return p.status === "complete" && (companyId === p.companyId || child?.status === "complete");
    };
    const planned: LegacyHistoryLine[] = lines.map((l) => {
      const settled = l.line.paid && governing(l.companyId);
      return { ...l.line, settled, digest: digestOf({ ...l.line, settled }) };
    }).sort((a, b) => a.legacyRef.localeCompare(b.legacyRef));
    const kids: LegacyHistoryChild[] = children.map((c) => ({ legacyTransferId: c.legacyId, orgId: c.orgId, legacyStatus: c.status }))
      .sort((a, b) => a.legacyTransferId.localeCompare(b.legacyTransferId));
    const body = { source: "legacy" as const, legacyRef: ref, legacyTransferId: p.legacyId, orgId: p.orgId, periodStart: p.periodStart, periodEnd: p.periodEnd,
      currencyCode: HISTORY_CURRENCY as typeof HISTORY_CURRENCY, legacyStatus: p.status, candidateTotal: format(p.candidateTotal), companyTotal: format(p.companyTotal), children: kids };
    transfers.push({ ...body, lines: planned, digest: digestOf({ ...body, lines: planned.map((l) => [l.legacyRef, l.digest]) }) });
  }

  const byRef = <T extends { legacyRef: string; code: string }>(a: T, b: T) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code);
  return {
    revision: M5_PAY_REVISION,
    transfers,
    held: { transfers: heldTransfers.sort(byRef), lines: heldLines.sort(byRef) },
    tracked: tracked.sort(byRef),
    excluded: excluded.sort(byRef),
    excludedUnaccounted,
    unaccounted,
    legacyRefs: { transfers: transferRefs.sort(), lines: lineRefs.sort() },
    lineCandidates: new Map(transfers.flatMap((t) => t.lines.map((l) => [l.legacyRef, candidateOfLine.get(l.legacyRef)!] as const))),
  };
}

// --- Reconciliation ----------------------------------------------------------------------------

/** What the read model holds, as its store reads it back: refs, digests and amounts only. */
/**
 * The stored read model as persisted: refs and digests, each transfer's persisted children, and each line's persisted
 * parent, amounts and settlement. Grouping is checked from these persisted values, never from a copied digest.
 */
export interface StoredHistory {
  readonly transfers: readonly {
    readonly legacyRef: string; readonly digest: string;
    readonly children: readonly { readonly legacyTransferId: string; readonly orgId: string; readonly legacyStatus: string }[];
  }[];
  readonly lines: readonly {
    readonly legacyRef: string; readonly digest: string; readonly transferRef: string;
    readonly candidateTotal: string; readonly companyTotal: string; readonly settled: boolean;
  }[];
}
interface TableDiff {
  /** Planned and absent; present and not planned; present with another digest. */
  readonly missing: readonly string[]; readonly extra: readonly string[]; readonly changed: readonly string[];
  /** Refs the store returned more than once: never collapsed, never clean. */
  readonly duplicated: readonly string[];
}
export interface HistoryReconciliation {
  readonly transfers: TableDiff & {
    /** Planned transfers stored once whose persisted children (id, organization, status) are not exactly the planned set. */
    readonly childrenDiffer: readonly string[];
  };
  readonly lines: TableDiff & {
    /** Stored lines whose amount is not an exact decimal: never read as zero, never clean. */
    readonly badAmount: readonly string[];
    /**
     * Planned lines stored once whose persisted candidate or company amount is not the planned amount, compared
     * exactly per ref, so differences that offset each other in the totals are still named.
     */
    readonly amountDiffers: readonly string[];
    /** Planned lines stored once whose persisted settlement is not strictly the planned boolean. */
    readonly settlementDiffers: readonly string[];
    /** Planned lines stored once under another transfer than the planned one (persisted parent ref). */
    readonly groupingDiffers: readonly string[];
  };
  /** Planned against stored sums over lines with exact amounts, in KWD thousandths written as decimals. */
  readonly totals: {
    readonly planned: { readonly candidate: string; readonly company: string; readonly settledCandidate: string };
    readonly stored: { readonly candidate: string; readonly company: string; readonly settledCandidate: string };
  };
  /** The store holds exactly the plan: nothing missing, extra, changed, duplicated or unreadable, and the sums agree. */
  readonly storeMatchesPlan: boolean;
  /**
   * The plan covers the whole source: no held transfer or line and no unusable id. Confirmed soft deletions
   * and tracked findings do not count against it; they are listed for disposition. Reconciled cutover proof
   * needs both this and `storeMatchesPlan`, or an operator disposition for each held and unaccounted row.
   */
  readonly sourceComplete: boolean;
}

/** Per line and in aggregate: what the read model holds against what this plan says it should. */
export function reconcilePayHistory(plan: PayHistoryPlan, stored: StoredHistory): HistoryReconciliation {
  const diff = (want: readonly { legacyRef: string; digest: string }[], have: readonly { legacyRef: string; digest: string }[]): TableDiff => {
    const seen = new Map<string, number>();
    for (const x of have) seen.set(x.legacyRef, (seen.get(x.legacyRef) ?? 0) + 1);
    const duplicated = [...seen].filter(([, n]) => n > 1).map(([r]) => r).sort();
    const h = new Map(have.filter((x) => seen.get(x.legacyRef) === 1).map((x) => [x.legacyRef, x.digest])), w = new Map(want.map((x) => [x.legacyRef, x.digest]));
    return {
      missing: [...w.keys()].filter((r) => !seen.has(r)).sort(),
      extra: [...seen.keys()].filter((r) => !w.has(r)).sort(),
      changed: [...w].filter(([r, d]) => h.has(r) && h.get(r) !== d).map(([r]) => r).sort(),
      duplicated,
    };
  };
  const lines = plan.transfers.flatMap((t) => t.lines);
  const badAmount: string[] = [];
  const sums = (xs: readonly { legacyRef: string; candidateTotal: string; companyTotal: string; settled: boolean }[], record: boolean) => {
    let candidate = 0n, company = 0n, settledCandidate = 0n;
    for (const x of xs) {
      const c = canonicalDecimal(x.candidateTotal), co = canonicalDecimal(x.companyTotal);
      if (c === undefined || co === undefined) { if (record) badAmount.push(x.legacyRef); continue; }
      candidate += thousandthsOf(c); company += thousandthsOf(co);
      if (x.settled === true) settledCandidate += thousandthsOf(c);
    }
    return { candidate: format(candidate), company: format(company), settledCandidate: format(settledCandidate) };
  };
  const t = diff(plan.transfers, stored.transfers), l = diff(lines, stored.lines);
  // Per ref, from the persisted fields themselves: the digest is the receipt, the amounts and settlement are the record.
  const once = new Map<string, StoredHistory["lines"][number]>();
  const count = new Map<string, number>();
  for (const x of stored.lines) count.set(x.legacyRef, (count.get(x.legacyRef) ?? 0) + 1);
  for (const x of stored.lines) if (count.get(x.legacyRef) === 1) once.set(x.legacyRef, x);
  const exact = (v: unknown, want: string) => { const c = typeof v === "string" ? canonicalDecimal(v) : undefined; return c !== undefined && thousandthsOf(c) === thousandthsOf(canonicalDecimal(want)!); };
  const amountDiffers: string[] = [], settlementDiffers: string[] = [], groupingDiffers: string[] = [];
  const parentOf = new Map(plan.transfers.flatMap((t) => t.lines.map((l) => [l.legacyRef, t.legacyRef] as const)));
  for (const want of lines) {
    const have = once.get(want.legacyRef);
    if (!have) continue;
    if (have.transferRef !== parentOf.get(want.legacyRef)) groupingDiffers.push(want.legacyRef);
    if (!exact(have.candidateTotal, want.candidateTotal) || !exact(have.companyTotal, want.companyTotal)) amountDiffers.push(want.legacyRef);
    if (typeof have.settled !== "boolean" || have.settled !== want.settled) settlementDiffers.push(want.legacyRef);
  }
  // Children per transfer, from the persisted rows: the exact set of (id, organization, status), nothing missing or added.
  const tCount = new Map<string, number>();
  for (const x of stored.transfers) tCount.set(x.legacyRef, (tCount.get(x.legacyRef) ?? 0) + 1);
  const tOnce = new Map(stored.transfers.filter((x) => tCount.get(x.legacyRef) === 1).map((x) => [x.legacyRef, x]));
  const childKeys = (cs: unknown): string | undefined => Array.isArray(cs)
    ? JSON.stringify(cs.map((c: { legacyTransferId?: unknown; orgId?: unknown; legacyStatus?: unknown }) => [c?.legacyTransferId, c?.orgId, c?.legacyStatus]).map((k) => JSON.stringify(k)).sort())
    : undefined;
  const childrenDiffer: string[] = [];
  for (const want of plan.transfers) {
    const have = tOnce.get(want.legacyRef);
    if (!have) continue;
    const h = childKeys(have.children);
    if (h === undefined || h !== childKeys(want.children)) childrenDiffer.push(want.legacyRef);
  }
  const planned = sums(lines, false), have = sums(stored.lines, true);
  const empty = (d: TableDiff) => !d.missing.length && !d.extra.length && !d.changed.length && !d.duplicated.length;
  const storeMatchesPlan = empty(t) && empty(l) && !badAmount.length && !amountDiffers.length && !settlementDiffers.length
    && !groupingDiffers.length && !childrenDiffer.length
    && planned.candidate === have.candidate && planned.company === have.company && planned.settledCandidate === have.settledCandidate;
  const sourceComplete = !plan.held.transfers.length && !plan.held.lines.length && !plan.unaccounted.transfers && !plan.unaccounted.lines;
  return { transfers: { ...t, childrenDiffer: childrenDiffer.sort() },
    lines: { ...l, badAmount: badAmount.sort(), amountDiffers: amountDiffers.sort(), settlementDiffers: settlementDiffers.sort(), groupingDiffers: groupingDiffers.sort() }, totals: { planned, stored: have }, storeMatchesPlan, sourceComplete };
}

/** Counts per code for the receipt: no refs, no amounts. */
export function payHistoryCounts(plan: PayHistoryPlan): {
  readonly transfers: number; readonly lines: number; readonly settledLines: number;
  readonly held: { readonly transfers: Readonly<Record<string, number>>; readonly lines: Readonly<Record<string, number>> };
  readonly tracked: Readonly<Record<string, number>>; readonly excluded: number; readonly excludedUnaccounted: number; readonly unaccounted: { readonly transfers: number; readonly lines: number };
} {
  const tally = (xs: readonly { code: string }[]) => {
    const out: Record<string, number> = {};
    for (const x of xs) out[x.code] = (out[x.code] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  const lines = plan.transfers.flatMap((t) => t.lines);
  return { transfers: plan.transfers.length, lines: lines.length, settledLines: lines.filter((l) => l.settled).length,
    held: { transfers: tally(plan.held.transfers), lines: tally(plan.held.lines) }, tracked: tally(plan.tracked), excluded: plan.excluded.length,
    excludedUnaccounted: plan.excludedUnaccounted,
    unaccounted: plan.unaccounted };
}

// --- Reader projection -------------------------------------------------------------------------

/**
 * A legacy history line as the statistics reader's line (`CandidatePayLine`). It carries no calculation, so
 * the reader derives no worked time or bonus from it; it is paid out only when settled (paid, every governing
 * transfer complete), stricter than the reader's own rule for pay-lane lines. The read model's store uses this
 * projection; the reader never reads the pay lane's calculation shape from legacy rows.
 */
export function legacyStatisticsLine(line: LegacyHistoryLine): CandidatePayLine {
  return { currency: line.currencyCode, candidateTotal: line.candidateTotal, paidOut: line.settled, calculation: null };
}
