// M-5 candidate working hours: legacy candidates' placements, work sessions and employer
// decisions, read from the refreshed legacy copy and written through the work lane's import store.
//
// The work lane owns the mapping (packages/work/src/legacy.ts: mapLegacyWorkingHour,
// mapLegacyFeedback, derivePlacements, reconcileDays) and the store (PostgresWorkImportStore,
// migrations 0500 to 0504). This module adds what the work lane left to the importer:
//
// - the whole-table read: each table is counted before and after one fixed-column read, and the
//   three numbers must agree (`m5.inputIncomplete`); the caller holds the refresh lock;
// - the person rule: a legacy candidate maps to a principal only through `legacy_account_links`,
//   the link the person made by signing in (or staff made), the key My profile already uses. An
//   unlinked candidate's rows are reported `no_person`; the importer creates no identities, and the
//   next run picks the person up once they link;
// - the store rule: a legacy store maps through the M-4 id map (`legacy_id_maps`, legacy table
//   `store`) to the platform store and its organization; a missing map is `no_store`;
// - placements: `derivePlacements` per person over every mapped session; the current store stays
//   open-ended only when it is where the person's hours end. Legacy keeps no assignment date, so a
//   current store with no hours as the latest stretch is reported (`current_store_unplaced`) and no
//   start date is made up;
// - the run: placements, then sessions, then decisions, in batches, then the store's
//   reconciliation per table with the refs the run reported and held.
//
// Reports and receipts carry legacy references, rule codes and counts only: no name, time or
// text. Nothing here sends a notice.

import type { LegacyReader } from "./twin/journey.js";
import {
  derivePlacements, legacyStartDay, reconcileDays, type DayDrift, type DayTotalsHere, type LegacyDayRow, mapLegacyFeedback, mapLegacyWorkingHour, type ImportIssueCode, type IsoDate,
} from "../../../packages/work/src/index.js";
import type {
  CandidateImportReconciliation, CandidateImportTable, PostgresWorkImportStore, WorkImportDecision, WorkImportPlacement,
  WorkImportRefusal, WorkImportResult, WorkImportSession,
} from "@studenthub/db/work";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or writes changes. */
export const M5_CANDIDATE_REVISION = "m5-candidate-v2";

export const M5_CANDIDATE_SOURCES = {
  candidate: ["candidate_id", "store_id", "deleted"],
  candidate_working_hour: ["candidate_working_hour_uuid", "candidate_id", "store_id", "date", "start_time", "end_time", "total_time",
    "start_location_lat", "start_location_long", "end_location_lat", "end_location_long", "note", "status", "via"],
  candidate_work_log_feedback: ["cwlf_uuid", "candidate_id", "store_id", "date", "candidate_working_hour_uuid", "status", "note", "reason",
    "is_public", "rating", "created_by", "created_at"],
  candidate_working_date: ["cwd_uuid", "candidate_id", "store_id", "date", "total_time", "total_approved", "total_pending", "total_rejected"],
} as const satisfies Record<string, readonly string[]>;
export type M5CandidateTable = keyof typeof M5_CANDIDATE_SOURCES;
export type M5CandidateSources = Readonly<Record<M5CandidateTable, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function m5CandidateSourceSql(table: M5CandidateTable): string {
  const columns = M5_CANDIDATE_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("m5.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}
const countSql = (table: M5CandidateTable) => `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``;

export type M5CandidateInputCode = `m5.read.${M5CandidateTable}` | "m5.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class M5CandidateInputError extends Error {
  constructor(readonly code: M5CandidateInputCode) { super(code); this.name = "M5CandidateInputError"; }
}

async function count(reader: LegacyReader, table: M5CandidateTable): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(countSql(table), []); } catch { throw new M5CandidateInputError("m5.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new M5CandidateInputError("m5.inputIncomplete");
  return n;
}

/** Reads the four tables whole; refuses unless each read is its whole table, unchanged during the read. */
export async function readM5CandidateSources(reader: LegacyReader): Promise<M5CandidateSources> {
  const out = {} as Record<M5CandidateTable, readonly Row[]>;
  for (const table of Object.keys(M5_CANDIDATE_SOURCES) as M5CandidateTable[]) {
    const before = await count(reader, table);
    try { out[table] = await reader.rows(m5CandidateSourceSql(table), []); } catch { throw new M5CandidateInputError(`m5.read.${table}`); }
    const after = await count(reader, table);
    if (out[table].length !== before || after !== before) throw new M5CandidateInputError("m5.inputIncomplete");
  }
  return out;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the principal that linked it. Ids in, ids out. */
export type CandidateLinkLookup = (legacyCandidateIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
/** Legacy store id to the platform store and the organization that owns it. */
export interface MappedStore { readonly storeId: string; readonly orgId: string }
export type StoreLookup = (legacyStoreIds: readonly string[]) => Promise<ReadonlyMap<string, MappedStore>>;

/**
 * One person per legacy candidate: the link (unique per candidate and per principal in 0215), else the held person no
 * link names (0422, `legacy-candidate-<id>`, one per candidate). The same text as `LEGACY_PERSON_MAP_SQL` in
 * packages/db/src/import/legacy-person.ts.
 */
export const CANDIDATE_LINK_SQL = `SELECT l.legacy_candidate_id, l.principal_id FROM legacy_account_links l WHERE l.legacy_candidate_id = ANY($1::text[])
  UNION ALL
  SELECT h.legacy_candidate_id, h.principal_id FROM legacy_held_people h WHERE h.legacy_candidate_id = ANY($1::text[])
    AND NOT EXISTS (SELECT 1 FROM legacy_account_links l WHERE l.legacy_candidate_id = h.legacy_candidate_id)
  ORDER BY 1`;
/** The M-4 store map, joined to the store it names so the organization is the store's own. */
export const STORE_MAP_SQL = `SELECT m.legacy_id, s.id::text AS store_id, s.org_id FROM legacy_id_maps m
  JOIN organization_stores s ON s.id::text = m.platform_id
  WHERE m.legacy_table = 'store' AND m.legacy_id = ANY($1::text[]) ORDER BY m.legacy_id`;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
/** A real calendar date in `YYYY-MM-DD` form: 2026-02-31 is not one. */
const realDay = (v: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
};
/** Legacy soft delete: anything other than an explicit 0 (or false) counts as deleted, failing closed. */
const isDeleted = (v: unknown): boolean => !(v === 0 || v === "0" || v === false);

/** Every legacy candidate and store id the plan will need to look up. */
export function candidateLookupIds(sources: M5CandidateSources): { readonly candidates: readonly string[]; readonly stores: readonly string[] } {
  const c = new Set<string>(), s = new Set<string>();
  // The day totals table too: a linked candidate's day at a store that appears only there is still compared.
  for (const table of ["candidate", "candidate_working_hour", "candidate_work_log_feedback", "candidate_working_date"] as const) {
    for (const row of sources[table]) {
      const cid = legacyId(row.candidate_id), sid = legacyId(row.store_id);
      if (cid) c.add(cid);
      if (sid) s.add(sid);
    }
  }
  return { candidates: [...c].sort(), stores: [...s].sort() };
}

// --- Plan --------------------------------------------------------------------------------------

/** What the importer reports instead of importing, on top of the mapper's own codes. */
export type CandidateWorkIssueCode = ImportIssueCode
  | "no_person" | "no_store" | "two_stores_one_day" | "pending_feedback" | "duplicate_ref"
  /** Session feedback whose session this run did not accept (not sent, refused or held): never attached to an older stored row. */
  | "session_not_accepted"
  /** A session whose placement this run did not accept (held or refused): never written under an older stored placement. */
  | "placement_not_accepted"
  /** Day feedback whose day this run did not accept whole (a session not sent, refused or held, or an unusable row). */
  | "day_not_accepted";
export interface CandidateWorkIssue { readonly legacyRef: string; readonly code: CandidateWorkIssueCode }

export interface CandidateWorkPlan {
  readonly placements: readonly WorkImportPlacement[];
  readonly sessions: readonly WorkImportSession[];
  readonly decisions: readonly WorkImportDecision[];
  /** Every legacy reference per platform table, for reconciliation; placements are the derived set. */
  readonly legacyRefs: Readonly<Record<CandidateImportTable, readonly string[]>>;
  /** Per table, references the plan reported, with the rule; some mapper codes are imported too. */
  readonly issues: Readonly<Record<CandidateImportTable, readonly CandidateWorkIssue[]>>;
  /** Linked candidates whose current store could not be placed, by `candidate:<id>`. */
  readonly unplaced: readonly string[];
  /** Unlinked candidates legacy has at a store now, by `candidate:<id>`: also for operator disposition before cutover. */
  readonly unplacedUnlinked: readonly string[];
  /** Per table, legacy rows whose id is not a usable reference: counted only, they can never reconcile. */
  readonly unaccounted: Readonly<Record<CandidateImportTable, number>>;
  /**
   * Per day decision (by its legacy ref), every legacy hour row of that candidate, store and day: its session
   * ref, or null for a row whose id is not usable. The run writes the decision only when this run accepted
   * every one, and the store then checks the day holds exactly these imported sessions.
   */
  readonly dayGroups: ReadonlyMap<string, readonly (string | null)[]>;
  /** Linked candidates (by legacy id) the plan imported anything for. */
  readonly people: number;
  /** Per planned session ref, its legacy candidate and store: the key the day totals are compared by. */
  readonly sessionOwners: ReadonlyMap<string, { readonly legacyCandidateId: string; readonly legacyStoreId: string }>;
  /** `candidate_working_date` rows of a linked candidate at a mapped store: the days the run compares. */
  readonly days: readonly LegacyDayRow[];
  /** `candidate_working_date` rows not compared: an unlinked candidate, an unmapped store or an unusable id. */
  readonly daysNotCompared: number;
  /**
   * `candidate|store|date` of linked, mapped day rows held out of the comparison for their id (blank, unusable or
   * shared): legacy has the day, so a day here at that key is not reported `missing_in_legacy`.
   */
  readonly daysHeldOut: ReadonlySet<string>;
}
/** The tables in the order the run writes them. */
export const M5_CANDIDATE_TABLES: readonly CandidateImportTable[] = ["work_assignments", "work_sessions", "work_decisions"];
const TABLES = M5_CANDIDATE_TABLES;
/** The id of a derived placement: stable while the stretch starts on the same day. */
export const placementRef = (legacyCandidateId: string, legacyStoreId: string, startDate: IsoDate) => `place:${legacyCandidateId}:${legacyStoreId}:${startDate}`;
/** A legacy id usable inside a reference: anything else (null, blank, malformed) is counted, never prefixed. */
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
/** Stands for a day held because hours at two stores leave the store open: it splits stretches and is never written. */
const HELD_DAY = "held";

/** Maps every row through the work lane's mapper, then puts the linked person and mapped store on it. */
export function planCandidateWork(sources: M5CandidateSources, links: ReadonlyMap<string, string>, stores: ReadonlyMap<string, MappedStore>): CandidateWorkPlan {
  const issues = Object.fromEntries(TABLES.map((t) => [t, [] as CandidateWorkIssue[]])) as Record<CandidateImportTable, CandidateWorkIssue[]>;
  const refs = Object.fromEntries(TABLES.map((t) => [t, [] as string[]])) as Record<CandidateImportTable, string[]>;
  const sessionOwners = new Map<string, { legacyCandidateId: string; legacyStoreId: string }>();
  const unaccounted = Object.fromEntries(TABLES.map((t) => [t, 0])) as Record<CandidateImportTable, number>;
  // Ids are checked before any is used: a bad one is counted, and one two rows share is reported for both.
  const idsOf = (rows: readonly Row[], key: string, prefix: string) => {
    const ids = rows.map((r) => typeof r[key] === "string" && RAW_REF.test(r[key] as string) ? `${prefix}${r[key] as string}` : undefined);
    const n = new Map<string, number>();
    for (const id of ids) if (id) n.set(id, (n.get(id) ?? 0) + 1);
    return { ids, shared: new Set([...n].filter(([, k]) => k > 1).map(([id]) => id)) };
  };

  // Sessions first: they decide the placements.
  type Mapped = NonNullable<ReturnType<typeof mapLegacyWorkingHour>["session"]>;
  const byPerson = new Map<string, Mapped[]>();
  const hourIds = idsOf(sources.candidate_working_hour, "candidate_working_hour_uuid", "cwh:");
  for (const [k, row] of sources.candidate_working_hour.entries()) {
    const ref = hourIds.ids[k];
    if (!ref) { unaccounted.work_sessions++; continue; }
    refs.work_sessions.push(ref);
    if (hourIds.shared.has(ref)) { issues.work_sessions.push({ legacyRef: ref, code: "duplicate_ref" }); continue; }
    const m = mapLegacyWorkingHour({ ...row, appeal_uuid: null } as never);
    for (const i of m.issues) issues.work_sessions.push({ legacyRef: ref, code: i.code });
    if (!m.session) continue;
    const cid = legacyId(m.session.legacyCandidateId), sid = legacyId(m.session.legacyStoreId);
    if (!cid || !links.has(cid)) { issues.work_sessions.push({ legacyRef: ref, code: "no_person" }); continue; }
    if (!sid) { issues.work_sessions.push({ legacyRef: ref, code: "no_store" }); continue; }
    // A session at an unmapped store still shapes the placements (it ends the stretch before it),
    // so mapping that store later never moves another placement; the session itself is reported.
    byPerson.set(cid, [...(byPerson.get(cid) ?? []), m.session]);
  }

  const current = new Map<string, string>();
  for (const row of sources.candidate) {
    const cid = legacyId(row.candidate_id), sid = legacyId(row.store_id);
    if (cid && sid && !isDeleted(row.deleted)) current.set(cid, sid);
  }
  const unplacedUnlinked = [...current.keys()].filter((c) => !links.has(c)).sort().map((c) => `candidate:${c}`);

  const placements: WorkImportPlacement[] = [], sessions: WorkImportSession[] = [], unplaced: string[] = [];
  const people = new Set<string>();
  for (const cid of [...new Set([...byPerson.keys(), ...[...current.keys()].filter((c) => links.has(c))])].sort()) {
    const mine = (byPerson.get(cid) ?? []).slice().sort((a, b) => a.workDate.localeCompare(b.workDate) || a.legacyRef.localeCompare(b.legacyRef));
    const personId = links.get(cid)!;
    // One store per day. A day with hours at two stores keeps the store that continues the day
    // before; with no such store the day is held: its sessions are reported and it still ends the
    // stretch before it, so no store is credited with it. Read order and store ids never decide.
    const storesOn = new Map<IsoDate, Set<string>>();
    for (const s of mine) storesOn.set(s.workDate, (storesOn.get(s.workDate) ?? new Set()).add(s.legacyStoreId));
    const keptOn = new Map<IsoDate, string>();
    let prev: string | undefined;
    for (const [day, set] of [...storesOn].sort(([a], [b]) => a.localeCompare(b))) {
      const kept = set.size === 1 ? [...set][0]! : prev !== undefined && set.has(prev) ? prev : HELD_DAY;
      keptOn.set(day, kept);
      prev = kept;
    }
    const days = [...keptOn].map(([workDate, legacyStoreId]) => ({ legacyStoreId, workDate }));
    const base = derivePlacements(cid, days, null);
    // The current store stays open only where the person's hours end; legacy has no start date otherwise.
    const cur = current.get(cid);
    const tail = base[base.length - 1];
    let derived = base;
    if (cur !== undefined) {
      if (tail && tail.legacyStoreId === cur && stores.has(cur)) derived = derivePlacements(cid, days, { legacyStoreId: cur, since: tail.startDate });
      else unplaced.push(`candidate:${cid}`);
    }
    let placed = false;
    for (const p of derived) {
      const store = stores.get(p.legacyStoreId);
      if (!store) continue;
      placed = true;
      const ref = placementRef(cid, p.legacyStoreId, p.startDate);
      refs.work_assignments.push(ref);
      placements.push({ legacyRef: ref, personId, orgId: store.orgId, storeId: store.storeId, startDate: p.startDate, endDate: p.endDate, payContractId: null });
    }
    for (const s of mine) {
      if (keptOn.get(s.workDate) !== s.legacyStoreId) { issues.work_sessions.push({ legacyRef: s.legacyRef, code: "two_stores_one_day" }); continue; }
      const p = derived.find((x) => x.legacyStoreId === s.legacyStoreId && x.startDate <= s.workDate && (x.endDate === null || s.workDate <= x.endDate));
      if (!p) { issues.work_sessions.push({ legacyRef: s.legacyRef, code: "two_stores_one_day" }); continue; }
      if (!stores.has(p.legacyStoreId)) { issues.work_sessions.push({ legacyRef: s.legacyRef, code: "no_store" }); continue; }
      sessionOwners.set(s.legacyRef, { legacyCandidateId: cid, legacyStoreId: p.legacyStoreId });
      sessions.push({
        legacyRef: s.legacyRef, placementLegacyRef: placementRef(cid, p.legacyStoreId, p.startDate), workDate: s.workDate,
        startedAt: s.startedAt.toISOString(), endedAt: s.endedAt.toISOString(), startLocation: s.startLocation, endLocation: s.endLocation,
        status: s.status, flags: [...s.flags], note: s.note,
      });
    }
    if (placed) people.add(cid);
  }

  // Every legacy hour row by candidate, store and day: under its start's Kuwait day (read whether or not the mapper
  // accepts the row) and its raw date column, so a row the mapper refuses (or whose id is unusable) still makes its day partial.
  const dayKey = (cid: string, sid: string, day: string) => `${cid}|${sid}|${day}`;
  const dayRows = new Map<string, Set<string | null>>();
  for (const [k, row] of sources.candidate_working_hour.entries()) {
    const cid = legacyId(row.candidate_id), sid = legacyId(row.store_id);
    if (!cid || !sid) continue;
    const ref = hourIds.ids[k] && !hourIds.shared.has(hourIds.ids[k]!) ? hourIds.ids[k]! : null;
    for (const day of new Set([legacyStartDay(row as never), typeof row.date === "string" ? row.date.slice(0, 10) : undefined])) {
      if (day) dayRows.set(dayKey(cid, sid, day), (dayRows.get(dayKey(cid, sid, day)) ?? new Set()).add(ref));
    }
  }
  const dayGroups = new Map<string, readonly (string | null)[]>();

  const decisions: WorkImportDecision[] = [];
  const feedbackIds = idsOf(sources.candidate_work_log_feedback, "cwlf_uuid", "cwlf:");
  for (const [k, row] of sources.candidate_work_log_feedback.entries()) {
    const ref = feedbackIds.ids[k];
    if (!ref) { unaccounted.work_decisions++; continue; }
    refs.work_decisions.push(ref);
    if (feedbackIds.shared.has(ref)) { issues.work_decisions.push({ legacyRef: ref, code: "duplicate_ref" }); continue; }
    const m = mapLegacyFeedback(row as never);
    for (const i of m.issues) issues.work_decisions.push({ legacyRef: ref, code: i.code });
    if (!m.decision) {
      // A pending feedback row is not a decision: explained, not imported.
      if (!m.issues.length) issues.work_decisions.push({ legacyRef: ref, code: "pending_feedback" });
      continue;
    }
    const d = m.decision;
    const cid = legacyId(d.legacyCandidateId), sid = legacyId(d.legacyStoreId);
    if (!cid || !links.has(cid)) { issues.work_decisions.push({ legacyRef: ref, code: "no_person" }); continue; }
    const store = sid ? stores.get(sid) : undefined;
    if (!store) { issues.work_decisions.push({ legacyRef: ref, code: "no_store" }); continue; }
    if (d.scope === "day") dayGroups.set(d.legacyRef, [...(dayRows.get(dayKey(cid, sid!, d.workDate)) ?? [])].sort((a, b) => (a ?? "") < (b ?? "") ? -1 : 1));
    decisions.push({
      legacyRef: d.legacyRef, personId: links.get(cid)!, orgId: store.orgId, storeId: store.storeId, workDate: d.workDate, scope: d.scope,
      sessionLegacyRef: d.legacySessionRef, outcome: d.outcome, reason: d.reason, note: d.note, rating: d.rating, notePublic: d.notePublic,
      decidedBy: null, legacyDecidedBy: d.legacyDecidedBy, decidedAt: d.decidedAt ? d.decidedAt.toISOString() : null,
    });
  }
  for (const t of TABLES) {
    refs[t].sort();
    issues[t].sort((a, b) => a.legacyRef < b.legacyRef ? -1 : a.legacyRef > b.legacyRef ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
  }
  // Legacy day totals of a linked candidate at a mapped store are compared with the imported sessions; the
  // rest cannot be (their sessions are reported per row) and are counted. A day is compared only with a usable
  // id no other day row shares, and a real calendar date: anything else is counted as not compared.
  const days: LegacyDayRow[] = [];
  let daysNotCompared = 0;
  const daysHeldOut = new Set<string>();
  const dayIds = idsOf(sources.candidate_working_date, "cwd_uuid", "cwd:");
  for (const [k, row] of sources.candidate_working_date.entries()) {
    const cid = legacyId(row.candidate_id), sid = legacyId(row.store_id), date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
    const id = dayIds.ids[k];
    if (!id || dayIds.shared.has(id) || !cid || !sid || !links.has(cid) || !stores.has(sid) || !realDay(date)) {
      daysNotCompared++;
      if (cid && sid && links.has(cid) && stores.has(sid) && realDay(date)) daysHeldOut.add(`${cid}|${sid}|${date}`);
      continue;
    }
    days.push({ ...(row as unknown as LegacyDayRow), candidate_id: cid, store_id: sid, date });
  }
  return { placements, sessions, decisions, legacyRefs: refs, issues, unplaced: unplaced.sort(), unplacedUnlinked, unaccounted, people: people.size, dayGroups,
    sessionOwners, days, daysNotCompared, daysHeldOut };
}

// --- Run ---------------------------------------------------------------------------------------

/** How many rows go to the store in one transaction. */
export const M5_CANDIDATE_BATCH = 500;

export interface CandidateTableCounts {
  readonly legacy: number;
  readonly inserted: number; readonly unchanged: number; readonly updated: number;
  readonly conflicts: number;
  readonly refused: Readonly<Partial<Record<WorkImportRefusal, number>>>;
  readonly issues: Readonly<Partial<Record<CandidateWorkIssueCode, number>>>;
  readonly imported: number; readonly covered: number; readonly verified: number;
  readonly missing: number; readonly skipped: number; readonly extra: number; readonly held: number;
  /** Legacy rows whose id could not be a reference: they can never reconcile, so the table is neither clean nor complete. */
  readonly unaccounted: number;
  readonly clean: boolean;
}
export interface CandidateWorkOutcome {
  readonly tables: Readonly<Record<CandidateImportTable, CandidateTableCounts>>;
  /** People with at least one placement this run accepted (written, ended or unchanged). */
  readonly people: number;
  /** Session refs this run accepted (written, updated or unchanged): the only sessions the day totals check reads back. */
  readonly acceptedSessions: readonly string[];
  /** Legacy refs per table and rule, for the private report only. */
  readonly refs: Readonly<Record<CandidateImportTable, {
    readonly issues: Readonly<Partial<Record<CandidateWorkIssueCode, readonly string[]>>>;
    readonly refused: Readonly<Partial<Record<WorkImportRefusal, readonly string[]>>>;
    readonly conflicts: readonly string[];
    readonly missing: readonly string[]; readonly skipped: readonly string[]; readonly extra: readonly string[]; readonly held: readonly string[];
  }>>;
  /** Every table strictly clean: nothing skipped, missing, extra or held. */
  readonly clean: boolean;
  /**
   * Nothing unexplained: no table has a missing, extra or held row, and the store refused no row `linkChanged` (a link
   * that moved during the run makes the run's plan stale, so it never completes).
   */
  readonly complete: boolean;
}

type ImportStore = Pick<PostgresWorkImportStore, "importPlacements" | "importSessions" | "importDecisions" | "reconcileCandidateImport">;

/** Day totals check counts: what the receipt carries. */
export interface CandidateDayCounts {
  /** Legacy day rows compared, and not compared (unlinked candidate, unmapped store, unusable id). */
  readonly compared: number; readonly notCompared: number;
  /** Differences per field; none means every compared day matches. */
  readonly drift: Readonly<Partial<Record<DayDrift["field"], number>>>;
  readonly clean: boolean;
}

/**
 * Compares legacy `candidate_working_date` with the imported sessions in force, per legacy candidate, store and
 * day (`reconcileDays`). Reads only the sessions this run accepted (written, updated or unchanged); every difference is
 * listed, nothing is repaired (legacy's repair crons are retired). A session this run reported, held or refused is not
 * read back, even where an earlier run stored it, so its day shows as drift.
 */
export async function checkCandidateDays(store: Pick<PostgresWorkImportStore, "candidateSessionTotals">, plan: CandidateWorkPlan,
  acceptedSessions: readonly string[]): Promise<{ readonly counts: CandidateDayCounts; readonly drift: readonly DayDrift[] }> {
  // Only the sessions this run accepted: an older stored row the run held or did not send never counts, so its day shows as drift.
  const totals = await store.candidateSessionTotals([...new Set(acceptedSessions)].filter((r) => plan.sessionOwners.has(r)).sort());
  const days = new Map<string, { -readonly [K in keyof DayTotalsHere]: DayTotalsHere[K] }>();
  for (const t of totals) {
    const owner = plan.sessionOwners.get(t.legacyRef);
    if (!owner) continue;
    const k = `${owner.legacyCandidateId}|${owner.legacyStoreId}|${t.workDate}`;
    const d = days.get(k) ?? { legacyCandidateId: owner.legacyCandidateId, legacyStoreId: owner.legacyStoreId, workDate: t.workDate,
      approvedSeconds: 0, pendingSeconds: 0, rejectedSeconds: 0, approvedCount: 0, pendingCount: 0, rejectedCount: 0 };
    d[`${t.status}Seconds`] += t.seconds; d[`${t.status}Count`] += 1;
    days.set(k, d);
  }
  // A day legacy has but the comparison held out (its id is unusable or shared) is not absent from legacy.
  const drift = reconcileDays(plan.days, [...days.values()])
    .filter((d) => !(d.field === "missing_in_legacy" && plan.daysHeldOut.has(`${d.legacyCandidateId}|${d.legacyStoreId}|${d.workDate}`)));
  return { counts: { compared: plan.days.length, notCompared: plan.daysNotCompared, drift: tally(drift.map((x) => ({ code: x.field }))), clean: drift.length === 0 }, drift };
}

async function batched<R>(rows: readonly R[], write: (rows: readonly R[]) => Promise<WorkImportResult>): Promise<WorkImportResult> {
  let inserted = 0, unchanged = 0, updated = 0;
  const conflicts: WorkImportResult["conflicts"][number][] = [], refused: WorkImportResult["refused"][number][] = [];
  for (let i = 0; i < rows.length; i += M5_CANDIDATE_BATCH) {
    const r = await write(rows.slice(i, i + M5_CANDIDATE_BATCH));
    inserted += r.inserted; unchanged += r.unchanged; updated += r.updated; conflicts.push(...r.conflicts); refused.push(...r.refused);
  }
  return { inserted, unchanged, updated, conflicts, refused };
}
const tally = <K extends string>(items: readonly { readonly code: K }[]) => {
  const n: Partial<Record<K, number>> = {};
  for (const { code } of items) n[code] = (n[code] ?? 0) + 1;
  return n;
};
const group = <K extends string>(items: readonly { readonly code: K; readonly legacyRef: string }[]) => {
  const g: Partial<Record<K, string[]>> = {};
  for (const { code, legacyRef } of items) (g[code] ??= []).push(legacyRef);
  for (const k of Object.keys(g) as K[]) g[k] = [...new Set(g[k]!)].sort();
  return g;
};

/** Writes the plan in dependency order, then reconciles every table. */
export async function runCandidateWork(store: ImportStore, plan: CandidateWorkPlan): Promise<CandidateWorkOutcome> {
  const work_assignments = await batched(plan.placements, (r) => store.importPlacements(r));
  // A session goes only under a placement this run accepted (written, ended or unchanged). The store writes a session
  // with its stored placement's person, company and store, so a session under a held placement (one an unlink and
  // relink moved to another person) would land on the older person; it is reported instead.
  const placementHeld = new Set([...work_assignments.conflicts, ...work_assignments.refused].map((x) => x.legacyRef));
  const placementsSent = new Set(plan.placements.map((x) => x.legacyRef));
  const sessionsToSend = plan.sessions.filter((x) => placementsSent.has(x.placementLegacyRef) && !placementHeld.has(x.placementLegacyRef));
  const work_sessions = await batched(sessionsToSend, (r) => store.importSessions(r));
  // Session feedback goes only with a session this run accepted (written or unchanged). The store checks
  // only that a session with the ref is stored, so feedback on a session this run held (or did not send)
  // would attach to the older stored row; it is reported instead, and an earlier decision row stays held.
  const notAccepted = new Set([...work_sessions.conflicts, ...work_sessions.refused].map((x) => x.legacyRef));
  const sentSessions = new Set(sessionsToSend.map((x) => x.legacyRef));
  const accepted = (ref: string | null) => ref !== null && sentSessions.has(ref) && !notAccepted.has(ref);
  // Day feedback goes only when this run accepted every legacy session of that day; the store then names
  // exactly those sessions and refuses the decision if the day holds any other imported session.
  const dayOf = (d: WorkImportDecision) => plan.dayGroups.get(d.legacyRef) ?? [];
  const dayAccepted = (d: WorkImportDecision) => dayOf(d).every((r) => r !== null && accepted(r));
  const decisions = plan.decisions
    .filter((d) => d.scope === "session" ? accepted(d.sessionLegacyRef) : dayAccepted(d))
    .map((d) => d.scope === "day" ? { ...d, daySessionLegacyRefs: dayOf(d) as readonly string[] } : d);
  const sentDecisions = new Set(decisions.map((d) => d.legacyRef));
  const byRef = (a: CandidateWorkIssue, b: CandidateWorkIssue) => a.legacyRef < b.legacyRef ? -1 : a.legacyRef > b.legacyRef ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  const issues: Record<CandidateImportTable, readonly CandidateWorkIssue[]> = {
    ...plan.issues,
    work_sessions: [...plan.issues.work_sessions, ...plan.sessions.filter((x) => !sentSessions.has(x.legacyRef))
      .map((x) => ({ legacyRef: x.legacyRef, code: "placement_not_accepted" as const }))].sort(byRef),
    work_decisions: [...plan.issues.work_decisions, ...plan.decisions.filter((d) => !sentDecisions.has(d.legacyRef))
      .map((d) => ({ legacyRef: d.legacyRef, code: d.scope === "session" ? "session_not_accepted" as const : "day_not_accepted" as const }))]
      .sort((a, b) => a.legacyRef < b.legacyRef ? -1 : a.legacyRef > b.legacyRef ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  };
  const results: Record<CandidateImportTable, WorkImportResult> = {
    work_assignments, work_sessions,
    work_decisions: await batched(decisions, (r) => store.importDecisions(r)),
  };
  const tables = {} as Record<CandidateImportTable, CandidateTableCounts>;
  const refs = {} as Record<CandidateImportTable, CandidateWorkOutcome["refs"][CandidateImportTable]>;
  for (const table of TABLES) {
    const r = results[table];
    const reported = [...issues[table].map((i) => i.legacyRef), ...r.refused.map((x) => x.legacyRef)];
    // Every legacy ref this run did not write (reported or refused) whose target exists from an
    // earlier run is held: the old row stays untouched and never verifies.
    const sent = new Set((table === "work_assignments" ? plan.placements : table === "work_sessions" ? sessionsToSend : decisions).map((x) => x.legacyRef));
    const refused = new Set(r.refused.map((x) => x.legacyRef));
    const held = [...new Set([...r.conflicts.map((c) => c.legacyRef), ...plan.legacyRefs[table].filter((ref) => !sent.has(ref) || refused.has(ref))])];
    const rec: CandidateImportReconciliation = await store.reconcileCandidateImport(table, plan.legacyRefs[table], reported, held);
    tables[table] = {
      legacy: rec.legacy, inserted: r.inserted, unchanged: r.unchanged, updated: r.updated, conflicts: r.conflicts.length,
      refused: tally(r.refused), issues: tally(issues[table]),
      imported: rec.imported, covered: rec.covered, verified: rec.verified,
      missing: rec.missing.length, skipped: rec.skipped.length, extra: rec.extra.length, held: rec.held.length,
      unaccounted: plan.unaccounted[table], clean: rec.clean && plan.unaccounted[table] === 0,
    };
    refs[table] = { issues: group(issues[table]), refused: group(r.refused), conflicts: r.conflicts.map((c) => c.legacyRef).sort(),
      missing: rec.missing, skipped: rec.skipped, extra: rec.extra, held: rec.held };
  }
  // People this run placed: a person with at least one placement written, ended or unchanged; one whose every
  // placement was refused or held is not counted.
  const people = new Set(plan.placements.filter((x) => !placementHeld.has(x.legacyRef)).map((x) => x.personId)).size;
  const acceptedSessions = sessionsToSend.map((x) => x.legacyRef).filter((r) => !notAccepted.has(r)).sort();
  return { tables, refs, people, acceptedSessions, clean: TABLES.every((t) => tables[t].clean),
    complete: TABLES.every((t) => tables[t].missing === 0 && tables[t].extra === 0 && tables[t].held === 0 && tables[t].unaccounted === 0
      && !results[t].refused.some((x) => x.code === "linkChanged")) };
}
