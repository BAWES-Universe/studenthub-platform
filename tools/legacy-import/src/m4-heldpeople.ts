// Held people (access lane design /mnt/project-files/access-lane/held-legacy-people/DESIGN.md, store migration 0422):
// which legacy candidates are payable, so each one without a link gets a held person before the move, and which
// candidates legacy still has waiting for profile approval (PD-04 review queue).
//
// Payable (agreed with the access lane, 31 Dec): the candidate is not deleted AND at least one of
// - a contract not deleted whose date window includes the run date, by legacy's weekly salary job rule (a NULL start
//   counts as started, a NULL end as open; `status` is not read, as the job does not read it);
// - a current store (`candidate.store_id` set);
// - a line (`transfer_candidate`, not deleted) on a transfer (not deleted) that ends within the 12 months before the
//   run date.
// The review queue is synced with every candidate's legacy approved flag, payable or not: `approved = 0` queues,
// `approved = 1` resolves an open item as approved in legacy (access lane, PD-04 syncLegacyApproval).
//
// No name, contact or free text is read: a held person starts with no display name, and the profile snapshot (M-1)
// stays the place a name is read from. It writes nothing. Results carry legacy ids and counts only.

import type { LegacyReader } from "./twin/journey.js";

type Row = Readonly<Record<string, unknown>>;

export const M4_HELD_REVISION = "m4-held-people-v1";

export const M4_HELD_SOURCES = {
  candidate: ["candidate_id", "deleted", "store_id", "approved"],
  contract: ["contract_uuid", "candidate_id", "deleted", "start_date", "end_date"],
  transfer: ["transfer_id", "deleted", "end_date"],
  transfer_candidate: ["tc_id", "transfer_id", "candidate_id", "deleted"],
} as const satisfies Record<string, readonly string[]>;
export type M4HeldTable = keyof typeof M4_HELD_SOURCES;
export type M4HeldSources = Readonly<Record<M4HeldTable, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function m4HeldSourceSql(table: M4HeldTable): string {
  const columns = M4_HELD_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("m4held.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}
const countSql = (table: M4HeldTable) => `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``;

export type M4HeldInputCode = `m4held.read.${M4HeldTable}` | "m4held.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class M4HeldInputError extends Error {
  constructor(readonly code: M4HeldInputCode) { super(code); this.name = "M4HeldInputError"; }
}

async function count(reader: LegacyReader, table: M4HeldTable): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(countSql(table), []); } catch { throw new M4HeldInputError("m4held.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new M4HeldInputError("m4held.inputIncomplete");
  return n;
}

/** Reads the four tables whole; refuses unless each read is its whole table, unchanged during the read. */
export async function readM4HeldSources(reader: LegacyReader): Promise<M4HeldSources> {
  const out = {} as Record<M4HeldTable, readonly Row[]>;
  for (const table of Object.keys(M4_HELD_SOURCES) as M4HeldTable[]) {
    const before = await count(reader, table);
    try { out[table] = await reader.rows(m4HeldSourceSql(table), []); } catch { throw new M4HeldInputError(`m4held.read.${table}`); }
    const after = await count(reader, table);
    if (out[table].length !== before || after !== before) throw new M4HeldInputError("m4held.inputIncomplete");
  }
  return out;
}

const LEGACY_ID = /^[1-9][0-9]{0,17}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : undefined;
  return s !== undefined && LEGACY_ID.test(s) ? s : undefined;
};
const flag = (v: unknown): boolean | undefined => v === 1 || v === true || v === "1" ? true : v === 0 || v === false || v === "0" ? false : undefined;
const DATE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[ T][0-9]{2}:[0-9]{2}:[0-9]{2})?$/;
const dateOf = (v: unknown): string | undefined => typeof v === "string" ? DATE.exec(v)?.[1] : undefined;

/** The date twelve months before `day` (same day of month, clamped to the month's end). */
export function twelveMonthsBefore(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

export interface HeldPlan {
  /** Payable legacy candidate ids, sorted. */
  readonly payable: readonly string[];
  /** Why, per rule (a candidate can meet several). */
  readonly reasons: { readonly contract: number; readonly store: number; readonly pay: number };
  /** Candidates waiting for legacy's profile approval (`approved = 0`), sorted. */
  readonly unapproved: readonly string[];
  /**
   * Every candidate read with its legacy approved flag, sorted, for the review queue's sync: approved = 0 queues,
   * approved = 1 resolves an open item as approved in legacy.
   */
  readonly approval: readonly { readonly legacyCandidateId: string; readonly approved: boolean }[];
  /** Every candidate row was read whole, approved flag included, so the sync may report open items it did not read. */
  readonly approvalComplete: boolean;
  /** Rows whose id or flags could not be read; they make no one payable and are counted. `approval`: readable id, unreadable approved flag. */
  readonly unreadable: { readonly candidate: number; readonly approval: number; readonly contract: number; readonly transfer: number; readonly transfer_candidate: number };
}

export function planHeldPeople(sources: M4HeldSources, runDate: string): HeldPlan {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(runDate)) throw new Error("m4held.badRunDate");
  const since = twelveMonthsBefore(runDate);
  const unreadable = { candidate: 0, approval: 0, contract: 0, transfer: 0, transfer_candidate: 0 };
  const live = new Set<string>();
  const unapproved = new Set<string>();
  const approval = new Map<string, boolean>();
  const byStore = new Set<string>();
  for (const row of sources.candidate) {
    const id = legacyId(row.candidate_id), deleted = flag(row.deleted), approved = flag(row.approved);
    if (!id || deleted === undefined) { unreadable.candidate++; continue; }
    if (approved === undefined) unreadable.approval++;
    else approval.set(id, approved);
    if (approved === false) unapproved.add(id);
    if (deleted) continue;
    live.add(id);
    if (row.store_id !== null && row.store_id !== undefined && legacyId(row.store_id)) byStore.add(id);
  }
  const byContract = new Set<string>();
  for (const row of sources.contract) {
    const id = legacyId(row.candidate_id), deleted = flag(row.deleted);
    const start = row.start_date === null || row.start_date === undefined ? null : dateOf(row.start_date);
    const end = row.end_date === null || row.end_date === undefined ? null : dateOf(row.end_date);
    if (!id || deleted === undefined || start === undefined || end === undefined) { unreadable.contract++; continue; }
    if (!deleted && (start === null || start <= runDate) && (end === null || end >= runDate)) byContract.add(id);
  }
  const recent = new Set<string>();
  for (const row of sources.transfer) {
    const id = legacyId(row.transfer_id), deleted = flag(row.deleted), end = dateOf(row.end_date);
    if (!id || deleted === undefined) { unreadable.transfer++; continue; }
    if (!deleted && end !== undefined && end >= since && end <= runDate) recent.add(id);
  }
  const byPay = new Set<string>();
  for (const row of sources.transfer_candidate) {
    const t = legacyId(row.transfer_id), c = legacyId(row.candidate_id), deleted = flag(row.deleted);
    if (!t || !c || deleted === undefined) { unreadable.transfer_candidate++; continue; }
    if (!deleted && recent.has(t)) byPay.add(c);
  }
  const payable = [...live].filter((id) => byContract.has(id) || byStore.has(id) || byPay.has(id)).sort(numeric);
  const reasons = { contract: payable.filter((id) => byContract.has(id)).length, store: payable.filter((id) => byStore.has(id)).length,
    pay: payable.filter((id) => byPay.has(id)).length };
  const approvalRows = [...approval.keys()].sort(numeric).map((legacyCandidateId) => ({ legacyCandidateId, approved: approval.get(legacyCandidateId)! }));
  return { payable, reasons, unapproved: [...unapproved].sort(numeric), approval: approvalRows,
    approvalComplete: unreadable.candidate === 0 && unreadable.approval === 0, unreadable };
}

const numeric = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
