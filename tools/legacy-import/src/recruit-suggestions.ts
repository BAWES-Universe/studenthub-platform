// Recruit import, R2: legacy suggestions planned as read-only pipeline cards (`recruit_pipeline_cards`, migration
// 0451; legacy keys 0460; imported history read-only 0462; digest and legacy status 0463).
//
// This module is the read, the person lookup and the plan. It writes nothing: the write goes through
// `PostgresRecruitImportStore.importSuggestions`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - The read: `suggestion`, counted before and after one fixed-column read (`recruit.inputIncomplete`). Equal counts
//   prove the read has the table's row count, not that the table was unchanged: a run is activated only on an
//   immutable source or with snapshot proof.
// - A card records what legacy recorded, never an operational act (GPT design AMEND, #393 7390971541): legacy 1 is
//   shown as suggested, 2 as withdrawn labelled "Rejected by company", 3 in the offered column labelled "Accepted by
//   company" (a company's acceptance, not an offer or a hire). Legacy 0 was never sent to the company and is held
//   (`pending_not_sent`); any other value is reported. Legacy's own status and time are kept on the card.
// - A suggestion names exactly one subject: a candidate (`candidate_id`, through its sign-in link in `legacy_account_links`) or a full-timer
//   (`fulltimer_uuid`). Both, neither or a malformed one is reported (`bad_subject`), never guessed.
// - The parent request and full-timer must be ones this run accepted: the plan takes the R1 request plan and the R9
//   full-timer plan, and carries each parent's digest so the store binds the card to that exact parent, never to a
//   same-key row an earlier run wrote with other data.
// - Every member of a group that would be one card (the same request and the same person, or the same full-timer)
//   is held (`duplicate_card`): legacy checked duplicates in one status only, and no member wins by date.
// - No story, offer, notice, invitation, event or placement is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { legacySuggestionStage, type LegacySuggestionStage } from "../../../packages/recruit/src/pipeline.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_SUGGESTION_REVISION = "recruit-suggestions-v1";

export const RECRUIT_SUGGESTION_COLUMNS = ["suggestion_uuid", "request_uuid", "candidate_id", "fulltimer_uuid", "suggestion_status", "suggestion_datetime"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitSuggestionSourceSql(): string {
  if (!RECRUIT_SUGGESTION_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_SUGGESTION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`suggestion\``;
}
const COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `suggestion`";

export type RecruitSuggestionInputCode = "recruit.read.suggestion" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitSuggestionInputError extends Error {
  constructor(readonly code: RecruitSuggestionInputCode) { super(code); this.name = "RecruitSuggestionInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(COUNT_SQL, []); } catch { throw new RecruitSuggestionInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitSuggestionInputError("recruit.inputIncomplete");
  return n;
}

/** Reads `suggestion` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitSuggestionSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitSuggestionSourceSql(), []); } catch { throw new RecruitSuggestionInputError("recruit.read.suggestion"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitSuggestionInputError("recruit.inputIncomplete");
  return rows;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the platform person (principal). */
export type SuggestionPersonMap = ReadonlyMap<string, string>;
/** A legacy candidate maps to a principal only through `legacy_account_links`, the link the person made by signing in (or staff made),
 * one per candidate and one per principal (0215), as M-5 does. M-1's `person_snapshot` map names the legacy id, not a person. */
export const SUGGESTION_PERSON_MAP_SQL = `SELECT legacy_candidate_id AS legacy_id, principal_id FROM legacy_account_links
  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id`;
/** The parents this run accepted: legacy uuid to the digest its plan wrote. */
export interface SuggestionParents {
  readonly requests: ReadonlyMap<string, string>;
  readonly fulltimers: ReadonlyMap<string, string>;
}

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Every candidate id the plan will look up. */
export function suggestionCandidateIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.candidate_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type SuggestionIssueCode = "duplicate_ref"
  /** Not exactly one valid subject: both a candidate and a full-timer, neither, or a malformed one. */
  | "bad_subject"
  /** A request this run did not accept (absent, refused or held in the R1 plan). */
  | "no_request"
  /** A candidate with no sign-in link (`legacy_account_links`). */
  | "no_person"
  /** A full-timer this run did not accept (absent, refused or held in the R9 plan). */
  | "no_fulltimer"
  /**
   * One of several suggestions that would be one card (same request and person or full-timer): all are held. A row
   * whose own ref is unusable or shared still counts toward the group, so no peer is imported alone.
   */
  | "duplicate_card"
  /** Legacy 0: never sent to the company. */
  | "pending_not_sent"
  /** A status outside legacy's own constants. */
  | "unmapped_status"
  /** A suggestion time that is present but zero, ambiguous or malformed. */
  | "bad_timestamp";
export interface SuggestionIssue { readonly legacyRef: string; readonly code: SuggestionIssueCode }

export type SuggestionSubject =
  | { readonly kind: "person"; readonly principalId: string }
  | { readonly kind: "fulltimer"; readonly fulltimerUuid: string; readonly fulltimerDigest: string };
export interface SuggestionImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly requestUuid: string;
  /** The digest the R1 plan wrote for the request: the card binds to that exact request. */
  readonly requestDigest: string;
  readonly subject: SuggestionSubject;
  readonly stage: LegacySuggestionStage;
  readonly legacyStatus: 1 | 2 | 3;
  /** Legacy's suggestion time as an Asia/Kuwait instant; null where legacy has none. */
  readonly suggestedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface SuggestionPlan {
  readonly revision: typeof RECRUIT_SUGGESTION_REVISION;
  readonly suggestions: readonly SuggestionImportRow[];
  readonly issues: readonly SuggestionIssue[];
  /** Suggestion rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const suggestionRef = (uuid: string) => `sg:${uuid}`;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
const legacyInt = (v: unknown): number | undefined =>
  typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined) : typeof v === "string" && /^-?\d{1,4}$/.test(v.trim()) ? Number(v.trim()) : undefined;

/** Maps every suggestion to a read-only history card on a parent this run accepted. */
export function planSuggestions(rows: readonly Row[], people: SuggestionPersonMap, parents: SuggestionParents): SuggestionPlan {
  const issues: SuggestionIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.suggestion_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);

  // First pass: every row's parent and subject, or the first reason it has none. This runs for rows whose own ref is
  // unusable or shared too, so that such a row still holds any card it would share: no peer wins in its place.
  type Resolved = { requestUuid: string; requestDigest: string; subject: SuggestionSubject; card: string };
  const resolve = (row: Row): Resolved | SuggestionIssueCode => {
    const candidate = absent(row.candidate_id) ? null : legacyId(row.candidate_id);
    const fulltimer = absent(row.fulltimer_uuid) ? null : rawRef(row.fulltimer_uuid);
    if (candidate === undefined || fulltimer === undefined || (candidate === null) === (fulltimer === null)) return "bad_subject";
    const requestUuid = rawRef(row.request_uuid), requestDigest = requestUuid ? parents.requests.get(requestUuid) : undefined;
    if (!requestUuid || !requestDigest) return "no_request";
    let subject: SuggestionSubject;
    if (candidate !== null) {
      const principalId = people.get(candidate);
      if (!principalId) return "no_person";
      subject = { kind: "person", principalId };
    } else {
      const fulltimerDigest = parents.fulltimers.get(fulltimer!);
      if (!fulltimerDigest) return "no_fulltimer";
      subject = { kind: "fulltimer", fulltimerUuid: fulltimer!, fulltimerDigest };
    }
    return { requestUuid, requestDigest, subject, card: JSON.stringify([requestUuid, subject.kind, subject.kind === "person" ? subject.principalId : subject.fulltimerUuid]) };
  };
  const resolutions = rows.map(resolve);
  const perCard = new Map<string, number>();
  for (const r of resolutions) if (typeof r !== "string") perCard.set(r.card, (perCard.get(r.card) ?? 0) + 1);

  // Second pass: each row with a usable ref keeps its own first reason; a card two rows would share holds every one
  // of them, whatever their status; only then are status and time read.
  const refs: string[] = [];
  const planned: SuggestionImportRow[] = [];
  const report = (legacyRef: string, code: SuggestionIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = suggestionRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const r = resolutions[i]!;
    if (typeof r === "string") return report(ref, r);
    if (perCard.get(r.card)! > 1) return report(ref, "duplicate_card");
    const raw = legacyInt(row.suggestion_status);
    const status = raw === undefined ? undefined : legacySuggestionStage(raw);
    if (!status || status.kind === "unmapped") return report(ref, "unmapped_status");
    if (status.kind === "held") return report(ref, status.code);
    const suggestedAt = legacyTime(row.suggestion_datetime);
    if (suggestedAt === undefined) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, requestUuid: r.requestUuid, requestDigest: r.requestDigest, subject: r.subject,
      stage: status.stage, legacyStatus: status.legacyStatus, suggestedAt };
    planned.push({ ...body, digest: digestOf(body) });
  });

  return {
    revision: RECRUIT_SUGGESTION_REVISION,
    suggestions: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** Counts per code for the receipt: no refs, no text. */
export function suggestionCounts(plan: SuggestionPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.suggestions.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted };
}

/** The parents a suggestion plan binds to, from the R1 request plan and the R9 full-timer plan of the same run. */
export function suggestionParents(requests: readonly { readonly legacyUuid: string; readonly digest: string }[], fulltimers: readonly { readonly legacyUuid: string; readonly digest: string }[]): SuggestionParents {
  return { requests: new Map(requests.map((r) => [r.legacyUuid, r.digest])), fulltimers: new Map(fulltimers.map((f) => [f.legacyUuid, f.digest])) };
}
