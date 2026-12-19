// M-5 candidate hours, reconciled to legacy totals: a second, independent reading of legacy's working hours.
//
// The importer plans legacy `candidate_working_hour` rows into the work store through the work lane's mapper
// (`mapLegacyWorkingHour`, `planCandidateWork`). This module uses neither. It reads the raw rows the way legacy's own
// readers total them (`SUM(total_time)` per candidate and store) and groups them per (legacy candidate, legacy store,
// month, status), so what the importer wrote can be checked against legacy itself:
//
// - legacy writes times in Asia/Kuwait (UTC+3, no DST); a row belongs to the Kuwait month its start falls in;
// - status 0 is pending, 1 approved, 2 rejected;
// - legacy's worked time is the stored `total_time` in seconds, summed as SQL sums it (a null adds nothing).
//   The work store keeps the time between start and end. Where the two differ for a row the store holds, the
//   difference is a named adjustment (`total_time_differs`), never a silent mismatch.
//
// A row the work store cannot hold is a named gap, never a silent difference. This module names what it can see
// itself: an unlinked candidate (`no_person`, resolved only through the account links given), an unmapped store
// (`no_store`, only through the M-4 store map given), an open session, a row it cannot read and an id two rows share.
// Anything else the importer held is named by the importer's own code. What is left unequal is unexplained.
//
// Results carry legacy ids, codes, counts and seconds only: no name, time of day, location or note.

type Row = Readonly<Record<string, unknown>>;

export type LegacyHourStatus = "pending" | "approved" | "rejected";
const STATUSES: readonly LegacyHourStatus[] = ["pending", "approved", "rejected"];

export interface LegacyHoursKey {
  readonly legacyCandidateId: string;
  readonly legacyStoreId: string;
  /** `YYYY-MM`, the Kuwait month of the start. */
  readonly month: string;
  readonly status: LegacyHourStatus;
}
export interface LegacyHoursTotals {
  readonly sessions: number;
  readonly seconds: number;
  /** Whole minutes of `seconds`, as legacy shows worked time (floored). */
  readonly minutes: number;
}
/** A gap this module sees in legacy's own rows; the row is not expected in the work store. */
export type LegacyHoursGapCode = "no_person" | "no_store" | "open_session" | "bad_row" | "duplicate_ref";
export interface LegacyHoursRowReading {
  /** `cwh:<uuid>`, as the importer refers to the row. */
  readonly legacyRef: string;
  readonly key: LegacyHoursKey;
  /** What legacy's reader adds for the row: its `total_time`, 0 when null. */
  readonly legacySeconds: number;
  /** The whole seconds from start to end; null when the row has no readable start and end. */
  readonly timeSeconds: number | null;
  readonly gap?: LegacyHoursGapCode;
}
export interface LegacyHoursReading {
  readonly rows: readonly LegacyHoursRowReading[];
  /** Rows whose key cannot be read (no usable candidate, store, start or status): counted, never totalled. */
  readonly unusable: number;
}

const ID = /^[1-9][0-9]{0,18}$/;
const idOf = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return ID.test(s) ? s : undefined;
};
const REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
/** Legacy `Y-m-d H:i:s` in Kuwait time, as epoch milliseconds. */
function kuwaitMillis(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(v.trim()) : null;
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  // Year 0000 is no date (the work mapper refuses it too).
  if (y === 0 || mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return undefined;
  // setUTCFullYear keeps the year as written (Date.UTC would read 0050 as 1950).
  const day = new Date(0);
  day.setUTCFullYear(y, mo - 1, d);
  // Reject a day the month does not have (it would roll over).
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return undefined;
  return day.getTime() + ((h - 3) * 3600 + mi * 60 + s) * 1000;
}
const monthOf = (ms: number) => new Date(ms + 3 * 3_600_000).toISOString().slice(0, 7);
function statusOf(v: unknown): LegacyHourStatus | undefined {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) ? STATUSES[n] : undefined;
}
/**
 * `total_time` as SQL's SUM reads it: a whole number of seconds within legacy's signed 32-bit column, or null (adds
 * nothing); anything else is unreadable, so the adjustment arithmetic always stays exact.
 */
function totalTimeOf(v: unknown): number | null | undefined {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= -2_147_483_648 && n <= 2_147_483_647 ? n : undefined;
}

/** Legacy's working hours per row, straight from the raw rows, with the account links and store map the importer uses. */
export function readLegacyHours(rows: readonly Row[], links: ReadonlyMap<string, string>, stores: ReadonlyMap<string, unknown>): LegacyHoursReading {
  const seen = new Map<string, number>();
  for (const r of rows) { const u = r.candidate_working_hour_uuid; if (typeof u === "string" && REF.test(u)) seen.set(u, (seen.get(u) ?? 0) + 1); }
  const out: LegacyHoursRowReading[] = [];
  let unusable = 0;
  for (const r of rows) {
    const uuid = typeof r.candidate_working_hour_uuid === "string" && REF.test(r.candidate_working_hour_uuid) ? r.candidate_working_hour_uuid : undefined;
    const candidate = idOf(r.candidate_id), store = idOf(r.store_id), start = kuwaitMillis(r.start_time), status = statusOf(r.status);
    if (!uuid || !candidate || !store || start === undefined || !status) { unusable++; continue; }
    const openEnd = r.end_time === null || r.end_time === undefined || r.end_time === "";
    const end = openEnd ? undefined : kuwaitMillis(r.end_time);
    const total = totalTimeOf(r.total_time);
    const timeSeconds = end !== undefined && end >= start ? Math.floor((end - start) / 1000) : null;
    const gap: LegacyHoursGapCode | undefined =
      (seen.get(uuid) ?? 0) > 1 ? "duplicate_ref"
      : openEnd ? "open_session"
      : timeSeconds === null || total === undefined ? "bad_row"
      : !links.has(candidate) ? "no_person"
      : !stores.has(store) ? "no_store"
      : undefined;
    out.push({ legacyRef: `cwh:${uuid}`, key: { legacyCandidateId: candidate, legacyStoreId: store, month: monthOf(start), status },
      legacySeconds: total ?? 0, timeSeconds, ...(gap ? { gap } : {}) });
  }
  return { rows: out, unusable };
}

// --- Comparison ---------------------------------------------------------------------------------

/** The work store's imported hours for one key. A null id: the person or store maps to no single legacy id. */
export interface StoredHoursTotals {
  readonly key: { readonly legacyCandidateId: string | null; readonly legacyStoreId: string | null; readonly month: string; readonly status: LegacyHourStatus };
  readonly totals: { readonly sessions: number; readonly seconds: number };
}
export interface LegacyHoursKeyReport {
  readonly key: StoredHoursTotals["key"];
  /** Everything legacy's reader shows under the key. */
  readonly legacy: LegacyHoursTotals;
  /** Rows that are named gaps. */
  readonly gaps: LegacyHoursTotals;
  /** For rows the store holds: legacy's `total_time` minus the time between start and end, summed. */
  readonly totalTimeAdjustment: number;
  /** legacy minus gaps minus the adjustment: what the work store should hold. */
  readonly expected: LegacyHoursTotals;
  readonly stored: LegacyHoursTotals;
  readonly matches: boolean;
}
export interface LegacyHoursReport {
  readonly keys: readonly LegacyHoursKeyReport[];
  /** Per reason: this module's codes, `held:<code>` for the importer's, and `total_time_differs` (rows, and seconds legacy adds over the times). */
  readonly gaps: Readonly<Record<string, { readonly sessions: number; readonly seconds: number }>>;
  readonly unexplained: readonly StoredHoursTotals["key"][];
  readonly unreadable: readonly StoredHoursTotals["key"][];
  readonly unusable: number;
  /**
   * Every key matches once gaps and adjustments are named, nothing stored was unreadable, and every legacy row had a
   * readable key. This compares grouped totals per key: two rows with equal seconds could stand in for each other, so it
   * does not replace the importer's per-reference reconciliation.
   */
  readonly clean: boolean;
}

const keyText = (k: StoredHoursTotals["key"]) => JSON.stringify([k.legacyCandidateId, k.legacyStoreId, k.month, k.status]);
const totals = (sessions: number, seconds: number): LegacyHoursTotals => ({ sessions, seconds, minutes: Math.floor(seconds / 60) });

/**
 * Legacy's hours against the work store's, per key. `importerHeld` lists the rows the importer did not write (legacy
 * refs `cwh:<uuid>` and codes): pass only refs the run did not accept, since the importer also reports codes on rows
 * it writes. A code this module sees in legacy's rows always wins.
 */
export function compareLegacyHours(legacy: LegacyHoursReading, stored: readonly StoredHoursTotals[],
  importerHeld: readonly { readonly legacyRef: string; readonly code: string }[]): LegacyHoursReport {
  const held = new Map<string, string>();
  for (const h of importerHeld) if (!held.has(h.legacyRef)) held.set(h.legacyRef, h.code);
  const slots = new Map<string, { key: StoredHoursTotals["key"]; legacy: [number, number]; gaps: [number, number]; adjust: number; stored: [number, number]; rows: number; bad: boolean }>();
  const slot = (key: StoredHoursTotals["key"]) => {
    const k = keyText(key);
    let s = slots.get(k);
    if (!s) { s = { key, legacy: [0, 0], gaps: [0, 0], adjust: 0, stored: [0, 0], rows: 0, bad: false }; slots.set(k, s); }
    return s;
  };
  const gaps = new Map<string, [number, number]>();
  const addGap = (code: string, sessions: number, seconds: number) => { const g = gaps.get(code) ?? [0, 0]; gaps.set(code, [g[0] + sessions, g[1] + seconds]); };
  for (const r of legacy.rows) {
    const s = slot(r.key);
    s.legacy = [s.legacy[0] + 1, s.legacy[1] + r.legacySeconds];
    const reason = r.gap ?? (held.has(r.legacyRef) ? `held:${held.get(r.legacyRef)}` : undefined);
    if (reason) { s.gaps = [s.gaps[0] + 1, s.gaps[1] + r.legacySeconds]; addGap(reason, 1, r.legacySeconds); continue; }
    if (r.timeSeconds !== null && r.timeSeconds !== r.legacySeconds) {
      s.adjust += r.legacySeconds - r.timeSeconds;
      addGap("total_time_differs", 1, r.legacySeconds - r.timeSeconds);
    }
  }
  const unreadable: StoredHoursTotals["key"][] = [];
  for (const r of stored) {
    const s = slot(r.key);
    s.rows++;
    if (!Number.isSafeInteger(r.totals.sessions) || !Number.isSafeInteger(r.totals.seconds)) { s.bad = true; unreadable.push(r.key); continue; }
    s.stored = [s.stored[0] + r.totals.sessions, s.stored[1] + r.totals.seconds];
  }
  const keys: LegacyHoursKeyReport[] = [], unexplained: StoredHoursTotals["key"][] = [];
  for (const [, s] of [...slots].sort(([a], [b]) => a.localeCompare(b))) {
    const expected = totals(s.legacy[0] - s.gaps[0], s.legacy[1] - s.gaps[1] - s.adjust);
    const matches = !s.bad && s.rows <= 1 && expected.sessions === s.stored[0] && expected.seconds === s.stored[1];
    if (!matches) unexplained.push(s.key);
    keys.push({ key: s.key, legacy: totals(...s.legacy), gaps: totals(...s.gaps), totalTimeAdjustment: s.adjust, expected, stored: totals(...s.stored), matches });
  }
  return {
    keys,
    gaps: Object.fromEntries([...gaps].sort(([a], [b]) => a.localeCompare(b)).map(([code, [sessions, seconds]]) => [code, { sessions, seconds }])),
    unexplained, unreadable, unusable: legacy.unusable,
    // A row whose key cannot be read can never be reconciled, so it keeps the comparison from being clean.
    clean: unexplained.length === 0 && unreadable.length === 0 && legacy.unusable === 0,
  };
}
