// M-5 finance history, reconciled to legacy totals: a second, independent reading of legacy's pay history.
//
// The importer plans legacy transfers into the legacy-history read model (migration 0664). This module does not use
// that planner. It reads the raw legacy `transfer` and `transfer_candidate` rows by legacy's own reader rules and
// totals them per (legacy company, period, legacy status), so the read model can be checked against legacy itself:
//
// - a deleted transfer and a deleted line are not history (legacy's readers skip `deleted = 1`);
// - every line counts once, on the transfer it names; a line that names a sub-company's child transfer counts on
//   that child's parent, because legacy bills the parent;
// - a line is settled when legacy marked it paid and every transfer that governs it is complete (status 4): the
//   parent, and for a sub-company's line, that company's child as well;
// - amounts are legacy's stored decimals, summed exactly in thousandths, never recomputed.
//
// A transfer the read model cannot hold as clean history is a named gap, never a silent difference. This module
// names what it can see in legacy's own rows (draft, cancelled, an unknown status, another currency, stored totals
// that are not the sum of the lines, an amount or row it cannot read). Anything else the importer held, such as an
// unlinked person, is named by the importer's own code, passed to the comparison. What is left unequal after the
// gaps is an unexplained difference, and the comparison is not clean.
//
// Results carry legacy ids, codes and totals only: no name, IBAN or note.

type Row = Readonly<Record<string, unknown>>;

export type LegacyPayStatusName = "cancelled" | "payment_sent" | "distributing" | "complete" | "locked" | "draft" | "unknown";
const STATUS_NAMES: Readonly<Record<string, LegacyPayStatusName>> = {
  "0": "cancelled", "1": "payment_sent", "3": "distributing", "4": "complete", "5": "locked", "10": "draft",
};
/** The statuses the read model holds; the others are never history. */
const HISTORY_STATUSES: ReadonlySet<LegacyPayStatusName> = new Set(["payment_sent", "distributing", "complete", "locked"]);

export interface LegacyPayTotalsKey {
  /** The legacy company of the transfer (the parent's, for a sub-company's line). `?` when the row has none usable. */
  readonly legacyCompanyId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly status: LegacyPayStatusName;
}
export interface LegacyPayTotals {
  readonly transfers: number;
  readonly lines: number;
  /** Exact KWD, three places. */
  readonly candidate: string;
  readonly company: string;
  /** The candidate side of settled lines. */
  readonly settledCandidate: string;
}
/** A gap this module sees in legacy's own rows. */
export type LegacyPayGapCode = "draft" | "cancelled" | "unknown_status" | "currency_not_kwd" | "totals_differ" | "bad_amount" | "bad_row";
export interface LegacyPayTransferTotals {
  readonly legacyTransferId: string;
  readonly key: LegacyPayTotalsKey;
  readonly totals: LegacyPayTotals;
  /** Set when legacy's own rows show the read model cannot hold this transfer as history. */
  readonly gap?: LegacyPayGapCode;
}
export interface LegacyPayTotalsReading {
  /** Parent transfers that are not deleted, each with its lines' totals. */
  readonly transfers: readonly LegacyPayTransferTotals[];
  /** Not history: deleted transfers (with their lines) and deleted lines of live transfers. */
  readonly excluded: { readonly transfers: number; readonly lines: number };
  /** Live lines whose transfer is not a live parent or a live parent's child: counted, never totalled. */
  readonly orphanLines: number;
  /** Rows without a usable id: counted, never totalled. */
  readonly unusable: { readonly transfers: number; readonly lines: number };
}

const ID = /^[1-9][0-9]{0,18}$/;
const idOf = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return ID.test(s) ? s : undefined;
};
const isNoParent = (v: unknown) => v === null || v === undefined || v === "" || v === 0 || v === "0";
/** Legacy's flags: 1 or 0, as a number, string or boolean. */
const flagOf = (v: unknown): boolean | undefined => (v === 1 || v === "1" || v === true ? true : v === 0 || v === "0" || v === false ? false : undefined);
const statusOf = (v: unknown): LegacyPayStatusName => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return Object.hasOwn(STATUS_NAMES, s) ? STATUS_NAMES[s]! : "unknown";
};
const DECIMAL = /^([0-9]{1,15})(?:\.([0-9]{1,3}))?$/;
/** A non-negative decimal of at most three places, as exact thousandths; anything else is unreadable. */
export function thousandths(v: unknown): bigint | undefined {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  const m = DECIMAL.exec(s);
  return m ? BigInt(m[1]!) * 1000n + BigInt((m[2] ?? "").padEnd(3, "0")) : undefined;
}
export const kwd = (n: bigint): string => `${n < 0n ? "-" : ""}${(n < 0n ? -n : n) / 1000n}.${String((n < 0n ? -n : n) % 1000n).padStart(3, "0")}`;
const dayOf = (v: unknown): string => {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[ T].*)?$/.exec(v.trim()) : null;
  if (!m) return "?";
  // A month or day that is out of range ("2026-00-01") parses to no time at all: an unreadable date, never a crash.
  const t = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === m[1] ? m[1]! : "?";
};
const currencyOf = (v: unknown) => (typeof v === "string" ? v.trim() : "");

interface Sum { transfers: number; lines: number; candidate: bigint; company: bigint; settledCandidate: bigint }
const zero = (): Sum => ({ transfers: 0, lines: 0, candidate: 0n, company: 0n, settledCandidate: 0n });
const show = (s: Sum): LegacyPayTotals => ({ transfers: s.transfers, lines: s.lines, candidate: kwd(s.candidate), company: kwd(s.company), settledCandidate: kwd(s.settledCandidate) });
const TOTAL = /^([0-9]+)(?:\.([0-9]{1,3}))?$/;
/** A total's exact thousandths, with no limit on its size (a sum can be far larger than any one row's amount). */
const totalOf = (v: unknown): bigint | undefined => {
  const m = typeof v === "string" ? TOTAL.exec(v.trim()) : null;
  return m ? BigInt(m[1]!) * 1000n + BigInt((m[2] ?? "").padEnd(3, "0")) : undefined;
};
const readSum = (t: LegacyPayTotals): Sum | undefined => {
  const c = totalOf(t.candidate), co = totalOf(t.company), sc = totalOf(t.settledCandidate);
  return c === undefined || co === undefined || sc === undefined || !Number.isSafeInteger(t.transfers) || !Number.isSafeInteger(t.lines)
    ? undefined : { transfers: t.transfers, lines: t.lines, candidate: c, company: co, settledCandidate: sc };
};
const add = (a: Sum, b: Sum): Sum => ({ transfers: a.transfers + b.transfers, lines: a.lines + b.lines, candidate: a.candidate + b.candidate,
  company: a.company + b.company, settledCandidate: a.settledCandidate + b.settledCandidate });

/** Legacy's pay history totalled per parent transfer, straight from the raw rows. */
export function readLegacyPayTotals(rows: { readonly transfer: readonly Row[]; readonly transfer_candidate: readonly Row[] }): LegacyPayTotalsReading {
  const unusable = { transfers: 0, lines: 0 }, excluded = { transfers: 0, lines: 0 };
  let orphanLines = 0;
  interface Parent { id: string; companyId: string; start: string; end: string; status: LegacyPayStatusName; currency: string; total?: bigint; companyTotal?: bigint; bad: boolean }
  const parents = new Map<string, Parent>();
  /** Live children by id: their parent and company, and whether they are complete. */
  const children = new Map<string, { parent: string; companyId: string; complete: boolean }>();
  const seen = new Map<string, number>();
  for (const r of rows.transfer) { const id = idOf(r.transfer_id); if (id) seen.set(id, (seen.get(id) ?? 0) + 1); }
  const deletedIds = new Set<string>();
  for (const r of rows.transfer) {
    const id = idOf(r.transfer_id);
    if (!id) { unusable.transfers++; continue; }
    const deleted = flagOf(r.deleted);
    if (deleted === true) { deletedIds.add(id); excluded.transfers++; continue; }
    const shared = (seen.get(id) ?? 0) > 1;
    const companyId = idOf(r.company_id) ?? "?";
    if (!isNoParent(r.parent_transfer_id)) {
      const parent = idOf(r.parent_transfer_id);
      if (parent && !shared && deleted === false) children.set(id, { parent, companyId, complete: statusOf(r.transfer_status) === "complete" });
      continue;
    }
    if (shared && parents.has(id)) { parents.get(id)!.bad = true; continue; }
    parents.set(id, { id, companyId, start: dayOf(r.start_date), end: dayOf(r.end_date), status: statusOf(r.transfer_status),
      currency: currencyOf(r.currency_code), total: thousandths(r.total), companyTotal: thousandths(r.company_total),
      bad: shared || deleted === undefined || companyId === "?" });
  }
  // A child of a deleted or unknown transfer governs nothing. Per parent and sub-company: complete only when every
  // live child for that company is complete.
  const governs = new Map<string, boolean>();
  for (const c of children.values()) {
    if (!parents.has(c.parent)) continue;
    const k = `${c.parent}:${c.companyId}`;
    governs.set(k, (governs.get(k) ?? true) && c.complete);
  }

  interface Acc { sum: Sum; lineCurrencyOk: boolean; lineAmountsOk: boolean; badLine: boolean }
  const acc = new Map<string, Acc>();
  const lineIds = new Map<string, number>();
  for (const r of rows.transfer_candidate) { const id = idOf(r.tc_id); if (id) lineIds.set(id, (lineIds.get(id) ?? 0) + 1); }
  for (const r of rows.transfer_candidate) {
    const id = idOf(r.tc_id);
    const deleted = flagOf(r.deleted);
    const named = idOf(r.transfer_id);
    if (named && deletedIds.has(named)) continue; // counted with its deleted transfer
    // A confirmed deletion comes first: a deleted line is not history whatever its id, so it is never counted unusable.
    if (deleted === true) { excluded.lines++; continue; }
    if (!id) { unusable.lines++; continue; }
    const viaChild = named === undefined ? undefined : children.get(named)?.parent;
    const owner = named === undefined ? undefined : parents.has(named) ? named : viaChild !== undefined && parents.has(viaChild) ? viaChild : undefined;
    if (!owner) { orphanLines++; continue; }
    const p = parents.get(owner)!;
    const a = acc.get(owner) ?? { sum: zero(), lineCurrencyOk: true, lineAmountsOk: true, badLine: false };
    acc.set(owner, a);
    if (deleted === undefined || (lineIds.get(id) ?? 0) > 1) a.badLine = true;
    if (currencyOf(r.currency_code) !== "KWD") a.lineCurrencyOk = false;
    const candidate = thousandths(r.candidate_total), company = thousandths(r.company_total);
    const paid = flagOf(r.paid);
    if (candidate === undefined || company === undefined || paid === undefined) { a.lineAmountsOk = false; a.sum.lines++; continue; }
    const companyId = idOf(r.company_id) ?? "?";
    const settled = paid && p.status === "complete" && (companyId === p.companyId || governs.get(`${owner}:${companyId}`) === true);
    a.sum.lines++;
    a.sum.candidate += candidate;
    a.sum.company += company;
    if (settled) a.sum.settledCandidate += candidate;
  }

  const transfers: LegacyPayTransferTotals[] = [];
  for (const p of [...parents.values()].sort((x, y) => (x.id.length - y.id.length) || x.id.localeCompare(y.id))) {
    const a = acc.get(p.id) ?? { sum: zero(), lineCurrencyOk: true, lineAmountsOk: true, badLine: false };
    const sum = { ...a.sum, transfers: 1 };
    const gap: LegacyPayGapCode | undefined =
      p.status === "draft" ? "draft"
      : p.status === "cancelled" ? "cancelled"
      : !HISTORY_STATUSES.has(p.status) ? "unknown_status"
      : p.bad || a.badLine || p.start === "?" || p.end === "?" || p.end < p.start ? "bad_row"
      : p.currency !== "KWD" || !a.lineCurrencyOk ? "currency_not_kwd"
      : p.total === undefined || p.companyTotal === undefined || !a.lineAmountsOk ? "bad_amount"
      : p.total !== sum.candidate || p.companyTotal !== sum.company ? "totals_differ"
      : undefined;
    transfers.push({ legacyTransferId: p.id, key: { legacyCompanyId: p.companyId, periodStart: p.start, periodEnd: p.end, status: p.status },
      totals: show(sum), ...(gap ? { gap } : {}) });
  }
  return { transfers, excluded, orphanLines, unusable };
}

// --- Comparison ---------------------------------------------------------------------------------

/** The read model's totals for one key, as its store reads them back. A null company: the organization maps to no single legacy company. */
export interface StoredPayTotals {
  readonly key: Omit<LegacyPayTotalsKey, "legacyCompanyId"> & { readonly legacyCompanyId: string | null };
  readonly totals: LegacyPayTotals;
}
export interface LegacyPayTotalsKeyReport {
  readonly key: StoredPayTotals["key"];
  /** Everything legacy shows under the key. */
  readonly legacy: LegacyPayTotals;
  /** The part of it that is a named gap. */
  readonly gaps: LegacyPayTotals;
  /** legacy minus gaps: what the read model should hold. */
  readonly expected: LegacyPayTotals;
  readonly stored: LegacyPayTotals;
  readonly matches: boolean;
}
export interface LegacyPayTotalsReport {
  readonly keys: readonly LegacyPayTotalsKeyReport[];
  /** Per reason: this module's own codes, and `held:<code>` for a transfer the importer held for another reason. */
  readonly gaps: Readonly<Record<string, LegacyPayTotals>>;
  /** Keys whose stored totals are not exactly the expected ones, including keys only one side has. */
  readonly unexplained: readonly StoredPayTotals["key"][];
  /** Stored rows the comparison could not read (a malformed amount or count): never read as zero. */
  readonly unreadable: readonly StoredPayTotals["key"][];
  readonly excluded: LegacyPayTotalsReading["excluded"];
  readonly orphanLines: number;
  readonly unusable: LegacyPayTotalsReading["unusable"];
  /**
   * Every key matches once the named gaps are taken out, nothing stored was unreadable, and every legacy row had a
   * usable id. This compares grouped totals per key: two transfers with equal totals could stand in for each other, so
   * it does not replace the importer's per-reference reconciliation, which checks each transfer and line by its ref.
   */
  readonly clean: boolean;
}

const keyText = (k: StoredPayTotals["key"]) => JSON.stringify([k.legacyCompanyId, k.periodStart, k.periodEnd, k.status]);

/**
 * Legacy's totals against the read model's, per key. `importerHeld` is the importer's list of held transfers (legacy
 * refs `lht:<id>` and codes); it names gaps this module cannot see in legacy's rows, and never overrides a gap it can.
 */
export function compareLegacyPayTotals(legacy: LegacyPayTotalsReading, stored: readonly StoredPayTotals[],
  importerHeld: readonly { readonly legacyRef: string; readonly code: string }[]): LegacyPayTotalsReport {
  const held = new Map<string, string>();
  for (const h of importerHeld) if (!held.has(h.legacyRef)) held.set(h.legacyRef, h.code);
  const byKey = new Map<string, { key: StoredPayTotals["key"]; legacy: Sum; gaps: Sum; stored: Sum; storedRows: number; unreadable: boolean }>();
  const slot = (key: StoredPayTotals["key"]) => {
    const k = keyText(key);
    let s = byKey.get(k);
    if (!s) { s = { key, legacy: zero(), gaps: zero(), stored: zero(), storedRows: 0, unreadable: false }; byKey.set(k, s); }
    return s;
  };
  const gaps = new Map<string, Sum>();
  for (const t of legacy.transfers) {
    const sum = readSum(t.totals)!;
    const s = slot(t.key);
    s.legacy = add(s.legacy, sum);
    const reason = t.gap ?? (held.has(`lht:${t.legacyTransferId}`) ? `held:${held.get(`lht:${t.legacyTransferId}`)}` : undefined);
    if (reason) {
      s.gaps = add(s.gaps, sum);
      gaps.set(reason, add(gaps.get(reason) ?? zero(), sum));
    }
  }
  const unreadable: StoredPayTotals["key"][] = [];
  for (const r of stored) {
    const s = slot(r.key);
    s.storedRows++;
    const sum = readSum(r.totals);
    if (!sum) { s.unreadable = true; unreadable.push(r.key); continue; }
    s.stored = add(s.stored, sum);
  }
  const keys: LegacyPayTotalsKeyReport[] = [];
  const unexplained: StoredPayTotals["key"][] = [];
  for (const [, s] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
    const expected: Sum = { transfers: s.legacy.transfers - s.gaps.transfers, lines: s.legacy.lines - s.gaps.lines, candidate: s.legacy.candidate - s.gaps.candidate,
      company: s.legacy.company - s.gaps.company, settledCandidate: s.legacy.settledCandidate - s.gaps.settledCandidate };
    // A key whose stored row cannot be read never matches, even when what it should hold is nothing.
    const matches = !s.unreadable && s.storedRows <= 1 && expected.transfers === s.stored.transfers && expected.lines === s.stored.lines && expected.candidate === s.stored.candidate
      && expected.company === s.stored.company && expected.settledCandidate === s.stored.settledCandidate;
    if (!matches) unexplained.push(s.key);
    keys.push({ key: s.key, legacy: show(s.legacy), gaps: show(s.gaps), expected: show(expected), stored: show(s.stored), matches });
  }
  return {
    keys,
    gaps: Object.fromEntries([...gaps].sort(([a], [b]) => a.localeCompare(b)).map(([code, sum]) => [code, show(sum)])),
    unexplained, unreadable, excluded: legacy.excluded, orphanLines: legacy.orphanLines, unusable: legacy.unusable,
    // Rows without a usable id can never be reconciled, so they keep the comparison from being clean. Lines that name no
    // transfer are listed (orphanLines) but are not history, as legacy's readers never show them.
    clean: unexplained.length === 0 && unreadable.length === 0 && legacy.unusable.transfers === 0 && legacy.unusable.lines === 0,
  };
}
