// Recruit import S1: legacy stories (a recruiter's work record on a suggestion) as read-only history on the exact imported
// card (`recruit_legacy_stories`, migration 0711; GPT design agreement on #393 7608575872, answering 7539626674).
//
// This module is the read and the plan. It writes nothing: the writes go through
// `PostgresRecruitImportStore.importStories`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - The read: `story`, counted before and after one fixed-column read (`recruit.inputIncomplete`). Equal counts prove
//   cardinality, not an unchanged table: a run is activated only on an immutable source or with snapshot proof.
// - A story hangs off the exact imported card this run accepted (the R2 suggestion plan's digest), and its request must be
//   that card's request (the R1 request plan's digest). A malformed reference (`bad_card_ref`, `bad_request_ref`), an
//   absent one (`no_card_ref`, `no_request_ref`), a well-formed one the run did not accept (`unresolved_card`,
//   `unresolved_request`) and a request that is not the card's (`request_mismatch`) are held apart, never guessed.
// - Legacy's `story_status` and `is_old` are kept as opaque raw values. Legacy `Story.php` (55119d36) defines status 0 to 7
//   and its validation admits 0 to 5; it types `is_old` as an integer and defines no constants for it. No export lineage
//   or display mapping is verified, so no value changes a card's stage or a request's status, and no meaning is inferred
//   for `is_old`. A value that is not an integer is malformed (`bad_status`, `bad_is_old`). A status outside Story.php's
//   constants (0 to 7) is unknown (`unknown_status`). For `is_old`, only 0 and 1 are admitted, as a conservative rule
//   pending export provenance (it is a `tinyInteger(1)` flag), not as constants legacy defines: any other integer is
//   held as `unknown_is_old`. Both kinds are held.
// - An integer is accepted as a JSON number or as its decimal digits, alike: a safe integer, optionally signed, with no
//   other characters. Each field then checks its own range, so a value the column holds is accepted in either form.
// - Every source row is accounted for once: planned, held under one blocking code, or unaccounted (no usable uuid).
//   `storyAccounting` checks the sum, and `storyReceipt` combines it with the store's reconciliation.
// - Time spent and the number of employees are kept as legacy's integers (not negative); anything else is held
//   (`bad_time_spent`, `bad_number`). Both times are Asia/Kuwait instants or null; a zero or malformed time is held
//   (`bad_timestamp`).
// - The recruiter (`staff_id`) resolves through the M-5 one-to-one staff rule. One that does not resolve leaves the story
//   with no recruiter and a non-blocking code (`recruiter_unresolved`): the story is still imported.
// - No stage, status, card, request, event, outbox row or notice is made or changed.
//
// Reports and receipts carry legacy references, rule codes and counts only.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import type { StaffResolution } from "./m5-staff.js";
import { legacyStaffId } from "../../../packages/work/src/legacy-staff.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_STORY_REVISION = "recruit-stories-v1";

export const RECRUIT_STORY_COLUMNS = ["story_uuid", "request_uuid", "suggestion_uuid", "staff_id", "story_status", "story_time_spent",
  "number_of_employees", "is_old", "story_created_at", "story_last_updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TABLE = "story";
export function recruitStorySourceSql(): string {
  if (!NAME.test(TABLE) || !RECRUIT_STORY_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_STORY_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${TABLE}\``;
}
const COUNT_SQL = `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${TABLE}\``;

export type RecruitStoryInputCode = "recruit.read.story" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitStoryInputError extends Error {
  constructor(readonly code: RecruitStoryInputCode) { super(code); this.name = "RecruitStoryInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(COUNT_SQL, []); } catch { throw new RecruitStoryInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitStoryInputError("recruit.inputIncomplete");
  return n;
}

/** Reads `story` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitStorySources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitStorySourceSql(), []); } catch { throw new RecruitStoryInputError("recruit.read.story"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitStoryInputError("recruit.inputIncomplete");
  return rows;
}

/** Every legacy staff id named on a story, for the M-5 staff resolution. */
export function storyStaffIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyStaffId(r.staff_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type StoryIssueCode = "duplicate_ref"
  /** No suggestion named, a malformed one, or one this run did not accept. */
  | "no_card_ref" | "bad_card_ref" | "unresolved_card"
  /** No request named, a malformed one, or one this run did not accept. */
  | "no_request_ref" | "bad_request_ref" | "unresolved_request"
  /** The request named is not the accepted card's request. */
  | "request_mismatch"
  /** Not an integer: malformed. */
  | "bad_status" | "bad_is_old"
  /** A status outside Story.php's constants (0 to 7), or an is_old other than 0 or 1 (a conservative admission rule pending export provenance): unknown. */
  | "unknown_status" | "unknown_is_old"
  | "bad_time_spent" | "bad_number" | "bad_timestamp"
  /** Imported anyway, with no recruiter: a staff id the M-5 rule does not resolve one to one. */
  | "recruiter_unresolved";
export const STORY_NONBLOCKING: ReadonlySet<StoryIssueCode> = new Set(["recruiter_unresolved"]);
export interface StoryIssue { readonly legacyRef: string; readonly code: StoryIssueCode }

export interface StoryImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  /** The legacy suggestion uuid: the imported card, bound by the digest the R2 plan wrote. */
  readonly cardUuid: string;
  readonly cardDigest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  /** Legacy's raw values, opaque: never mapped to a stage, a status or a meaning. */
  readonly legacyStatus: number;
  readonly legacyIsOld: 0 | 1 | null;
  readonly timeSpent: number | null;
  readonly numberOfEmployees: number | null;
  /** The recruiter through the M-5 staff rule; null where legacy named none or it did not resolve. */
  readonly recruiterPrincipalId: string | null;
  /** Asia/Kuwait instants; null where legacy has none. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface StoryPlan {
  readonly revision: typeof RECRUIT_STORY_REVISION;
  readonly stories: readonly StoryImportRow[];
  readonly issues: readonly StoryIssue[];
  /** Story rows whose own uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
  /** Every row the read returned: planned, held or unaccounted, each once. */
  readonly sourceRows: number;
}
/** The imported card a story may hang off: legacy suggestion uuid to its digest and its request, as the R2 plan wrote them. */
export interface StoryCardParent { readonly digest: string; readonly requestUuid: string; readonly requestDigest: string }
export type StoryCardParents = ReadonlyMap<string, StoryCardParent>;

/** The cards a story plan binds to, from the R2 suggestion plan of the same run. */
export function storyParents(suggestions: readonly { readonly legacyUuid: string; readonly digest: string; readonly requestUuid: string; readonly requestDigest: string }[]): StoryCardParents {
  return new Map(suggestions.map((s) => [s.legacyUuid, { digest: s.digest, requestUuid: s.requestUuid, requestDigest: s.requestDigest }]));
}

export const storyRef = (uuid: string) => `st:${uuid}`;
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
/** Absent, usable, or malformed (`false`). */
const ref = (v: unknown): string | null | false => absent(v) ? null : typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : false;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** An integer as legacy stores it, a JSON number or its decimal digits alike (optionally signed), within the safe range; or undefined. */
const integer = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d{1,16}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isSafeInteger(n) ? n : undefined;
};
const time = (v: unknown): string | null | undefined => absent(v) ? null : kuwaitInstant(v) ?? undefined;
/** Not negative and within a Postgres integer; null where absent. */
const count0 = (v: unknown): number | null | undefined => {
  if (absent(v)) return null;
  const n = integer(v);
  return n === undefined || n < 0 || n > 2_147_483_647 ? undefined : n;
};

const NO_STAFF: Pick<StaffResolution, "principals"> = { principals: new Map() };

/** Maps every story to read-only history on the exact imported card and request this run accepted. */
export function planStories(rows: readonly Row[], cards: StoryCardParents, requests: ReadonlyMap<string, string>, staff: Pick<StaffResolution, "principals"> = NO_STAFF): StoryPlan {
  const issues: StoryIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => ref(r.story_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  const refs: string[] = [];
  const planned: StoryImportRow[] = [];
  const report = (legacyRef: string, code: StoryIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const legacyRef = storyRef(uuid);
    refs.push(legacyRef);
    if (seen.get(uuid)! > 1) return report(legacyRef, "duplicate_ref");
    const cardUuid = ref(row.suggestion_uuid);
    if (cardUuid === null) return report(legacyRef, "no_card_ref");
    if (cardUuid === false) return report(legacyRef, "bad_card_ref");
    const card = cards.get(cardUuid);
    if (!card) return report(legacyRef, "unresolved_card");
    const requestUuid = ref(row.request_uuid);
    if (requestUuid === null) return report(legacyRef, "no_request_ref");
    if (requestUuid === false) return report(legacyRef, "bad_request_ref");
    const requestDigest = requests.get(requestUuid);
    if (requestDigest === undefined) return report(legacyRef, "unresolved_request");
    if (requestUuid !== card.requestUuid || requestDigest !== card.requestDigest) return report(legacyRef, "request_mismatch");
    const status = integer(row.story_status);
    if (status === undefined) return report(legacyRef, "bad_status");
    if (status < 0 || status > 7) return report(legacyRef, "unknown_status");
    let isOld: 0 | 1 | null = null;
    if (!absent(row.is_old)) {
      const n = integer(row.is_old);
      if (n === undefined) return report(legacyRef, "bad_is_old");
      if (n !== 0 && n !== 1) return report(legacyRef, "unknown_is_old");
      isOld = n;
    }
    const timeSpent = count0(row.story_time_spent);
    if (timeSpent === undefined) return report(legacyRef, "bad_time_spent");
    const numberOfEmployees = count0(row.number_of_employees);
    if (numberOfEmployees === undefined) return report(legacyRef, "bad_number");
    const createdAt = time(row.story_created_at), updatedAt = time(row.story_last_updated_at);
    if (createdAt === undefined || updatedAt === undefined) return report(legacyRef, "bad_timestamp");
    let recruiterPrincipalId: string | null = null;
    const rawStaff = typeof row.staff_id === "string" ? row.staff_id.trim() : row.staff_id;
    if (!(rawStaff === null || rawStaff === undefined || rawStaff === "" || rawStaff === 0 || rawStaff === "0")) {
      recruiterPrincipalId = staff.principals.get(legacyStaffId(row.staff_id) ?? "") ?? null;
      if (recruiterPrincipalId === null) report(legacyRef, "recruiter_unresolved");
    }
    const base = { legacyRef, legacyUuid: uuid, cardUuid, cardDigest: card.digest, requestUuid, requestDigest,
      legacyStatus: status, legacyIsOld: isOld, timeSpent, numberOfEmployees, recruiterPrincipalId, createdAt, updatedAt };
    planned.push({ ...base, digest: digestOf({ revision: RECRUIT_STORY_REVISION, ...base }) });
  });
  return Object.freeze({
    revision: RECRUIT_STORY_REVISION,
    stories: Object.freeze(planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef))),
    issues: Object.freeze(issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code))),
    unaccounted, legacyRefs: Object.freeze(refs.sort()), sourceRows: rows.length,
  });
}

/** How every source row was accounted for: planned, held under a blocking code (one per row) or unaccounted. */
export interface StoryAccounting {
  readonly sourceRows: number;
  readonly planned: number;
  readonly heldRows: number;
  readonly unaccounted: number;
  /** planned + heldRows + unaccounted equals the rows read. */
  readonly balanced: boolean;
  /** No row held and none unaccounted. */
  readonly sourceComplete: boolean;
}
const blocking = (plan: StoryPlan) => plan.issues.filter((i) => !STORY_NONBLOCKING.has(i.code));
export function storyAccounting(plan: StoryPlan): StoryAccounting {
  const heldRows = blocking(plan).length;
  return Object.freeze({ sourceRows: plan.sourceRows, planned: plan.stories.length, heldRows, unaccounted: plan.unaccounted,
    balanced: plan.stories.length + heldRows + plan.unaccounted === plan.sourceRows, sourceComplete: heldRows === 0 && plan.unaccounted === 0 });
}
/** The uuids of held rows, each once (a repeated uuid is one entry): what the store must not hold, for its reconciliation. */
export function storyHeldUuids(plan: StoryPlan): readonly string[] {
  return [...new Set(blocking(plan).map((i) => i.legacyRef.slice(3)))].sort();
}
/** The store's reconciliation, as `PostgresRecruitImportStore.reconcileStories` returns it. */
export interface StoryReconciliation {
  readonly present: number;
  readonly missing: readonly string[]; readonly changed: readonly string[]; readonly extra: readonly string[];
  readonly held: readonly string[]; readonly edited: readonly string[];
  readonly receiptMatchesPlan: boolean; readonly liveMatchesPlan: boolean;
}
/**
 * What a receipt may carry: the source accounting and the store's reconciliation, as counts. `complete` needs every row
 * accounted for and the store holding exactly the plan; `clean` needs that and no held or unaccounted row.
 */
export function storyReceipt(plan: StoryPlan, reconciliation: StoryReconciliation) {
  const accounting = storyAccounting(plan);
  const r = reconciliation;
  const complete = accounting.balanced && r.receiptMatchesPlan && r.liveMatchesPlan;
  return Object.freeze({
    counts: storyCounts(plan), accounting,
    store: Object.freeze({ present: r.present, missing: r.missing.length, changed: r.changed.length, extra: r.extra.length, held: r.held.length, edited: r.edited.length }),
    complete, clean: complete && accounting.sourceComplete,
  });
}

/**
 * Counts for the receipt: planned stories, issues by code, unaccounted rows and planned stories per raw legacy status. No
 * ref, person, time or other value.
 */
export function storyCounts(plan: StoryPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number; readonly byLegacyStatus: Readonly<Record<string, number>> } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  const byLegacyStatus: Record<string, number> = {};
  for (const s of plan.stories) byLegacyStatus[String(s.legacyStatus)] = (byLegacyStatus[String(s.legacyStatus)] ?? 0) + 1;
  const sorted = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })));
  return { planned: plan.stories.length, issues: sorted(issues), unaccounted: plan.unaccounted, byLegacyStatus: sorted(byLegacyStatus) };
}
