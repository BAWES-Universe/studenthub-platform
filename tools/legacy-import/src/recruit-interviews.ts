// Recruit import, R6: legacy interviews planned as read-only interview history (`recruit_interviews`, migration 0455;
// legacy keys 0460; imported history read-only 0462; bound to its imported application, digest and legacy status 0466).
//
// This module is the read, the plan and the evaluation count. It writes nothing: the write goes through
// `PostgresRecruitImportStore.importInterviews`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - The read: `request_interview`, counted before and after one fixed-column read (`recruit.inputIncomplete`). Equal
//   counts prove the read has the table's row count, not that the table was unchanged: a run is activated only on an
//   immutable source or with snapshot proof. Who scheduled it (`staff_id`, `created_by`) and both notes
//   (`internal_note`, `interview_note`) are not read: no free text is copied.
// - Every legacy interview names its application. It binds to the application the R7b plan of the same run accepted,
//   by that application's digest, and only when the application is on the same request and for the same person
//   (`no_application`, `application_mismatch`). No pipeline card, duration, mode or place is invented.
// - Status keeps legacy's own value: 0 requested by the company and 1 scheduled are history at `scheduled`, 2 rejected
//   by staff and 3 cancelled are `cancelled`. Completion is never inferred: legacy evaluations name no interview.
//   Any other value is reported, never guessed.
// - Times are legacy's own, as Asia/Kuwait instants: created (`created_at`) and the interview time (`interview_at`)
//   are required; a closed interview (2, 3) keeps `updated_at`, legacy's last update and never a proven close time.
//   A required time that is missing or malformed holds the row (`bad_timestamp`).
// - Legacy `interview_evaluation` has no interview key and no outcome: its rows are counted and held, never imported.
// - No outbox row, event, notice, card or evaluation is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { legacyInterviewStatus } from "../../../packages/recruit/src/legacy-maps.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_INTERVIEW_REVISION = "recruit-interviews-v1";

export const RECRUIT_INTERVIEW_COLUMNS = ["request_interview_uuid", "request_uuid", "application_uuid", "candidate_id", "fulltimer_uuid", "status",
  "interview_at", "created_at", "updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitInterviewSourceSql(): string {
  if (!RECRUIT_INTERVIEW_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_INTERVIEW_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request_interview\``;
}
const COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `request_interview`";
/** Evaluations are counted only: no column of theirs is read. */
export const RECRUIT_EVALUATION_COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `interview_evaluation`";

export type RecruitInterviewInputCode = "recruit.read.request_interview" | "recruit.read.interview_evaluation" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitInterviewInputError extends Error {
  constructor(readonly code: RecruitInterviewInputCode) { super(code); this.name = "RecruitInterviewInputError"; }
}

async function count(reader: LegacyReader, sql: string, code: RecruitInterviewInputCode): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(sql, []); } catch { throw new RecruitInterviewInputError(code); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitInterviewInputError(code);
  return n;
}

/** Reads `request_interview` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitInterviewSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader, COUNT_SQL, "recruit.inputIncomplete");
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitInterviewSourceSql(), []); } catch { throw new RecruitInterviewInputError("recruit.read.request_interview"); }
  const after = await count(reader, COUNT_SQL, "recruit.inputIncomplete");
  if (rows.length !== before || after !== before) throw new RecruitInterviewInputError("recruit.inputIncomplete");
  return rows;
}

/** How many legacy evaluations exist: each is held (`evaluation_no_outcome`), none imported. */
export async function countRecruitEvaluations(reader: LegacyReader): Promise<number> {
  return count(reader, RECRUIT_EVALUATION_COUNT_SQL, "recruit.read.interview_evaluation");
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the platform person (principal): the sign-in link (`legacy_account_links`), as for applications. */
export type InterviewPersonMap = ReadonlyMap<string, string>;
/** The applications this run accepted (the R7b plan): legacy uuid to its digest, request and person. */
export type InterviewParents = ReadonlyMap<string, { readonly digest: string; readonly requestUuid: string; readonly principalId: string }>;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Every candidate id the plan will look up. */
export function interviewCandidateIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.candidate_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type InterviewIssueCode = "duplicate_ref"
  /** No candidate, or a malformed one. */
  | "bad_subject"
  /** A full-timer with no candidate: no verified person, and none is made up. */
  | "fulltimer_subject"
  /** A candidate with no sign-in link (`legacy_account_links`). */
  | "no_person"
  /** An application this run did not accept (absent, refused or held in the R7b plan). */
  | "no_application"
  /** The application is on another request or for another person. */
  | "application_mismatch"
  /** A status outside legacy's own constants. */
  | "unmapped_status"
  /** A required time (creation, the interview time; the last update of a closed interview) missing, or any time malformed. */
  | "bad_timestamp";
export interface InterviewIssue { readonly legacyRef: string; readonly code: InterviewIssueCode }

export interface InterviewImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly applicationUuid: string;
  /** The digest the R7b plan wrote for the application: the interview binds to that exact application. */
  readonly applicationDigest: string;
  readonly requestUuid: string;
  readonly principalId: string;
  readonly status: "scheduled" | "cancelled";
  /** Legacy's own status: 0 requested by the company, 1 scheduled, 2 rejected by staff, 3 cancelled. */
  readonly legacyStatus: 0 | 1 | 2 | 3;
  /** Legacy's times as Asia/Kuwait instants. */
  readonly createdAt: string;
  readonly interviewAt: string;
  /** Legacy's last update, set exactly when the interview is closed (2, 3): never a proven close time. */
  readonly legacyUpdatedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface InterviewPlan {
  readonly revision: typeof RECRUIT_INTERVIEW_REVISION;
  readonly interviews: readonly InterviewImportRow[];
  readonly issues: readonly InterviewIssue[];
  /** Interview rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const interviewRef = (uuid: string) => `in:${uuid}`;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
const legacyInt = (v: unknown): number | undefined =>
  typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined) : typeof v === "string" && /^-?\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : undefined;

/** Maps every interview to read-only history on an application this run accepted. */
export function planInterviews(rows: readonly Row[], people: InterviewPersonMap, applications: InterviewParents): InterviewPlan {
  const issues: InterviewIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.request_interview_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);

  const refs: string[] = [];
  const planned: InterviewImportRow[] = [];
  const report = (legacyRef: string, code: InterviewIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = interviewRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const candidate = absent(row.candidate_id) ? undefined : legacyId(row.candidate_id);
    if (!candidate) return report(ref, absent(row.candidate_id) && rawRef(row.fulltimer_uuid) ? "fulltimer_subject" : "bad_subject");
    const principalId = people.get(candidate);
    if (!principalId) return report(ref, "no_person");
    const applicationUuid = rawRef(row.application_uuid), application = applicationUuid ? applications.get(applicationUuid) : undefined;
    if (!applicationUuid || !application) return report(ref, "no_application");
    const requestUuid = rawRef(row.request_uuid);
    if (requestUuid !== application.requestUuid || principalId !== application.principalId) return report(ref, "application_mismatch");
    const raw = legacyInt(row.status);
    const mapped = raw === undefined ? undefined : legacyInterviewStatus(raw, false);
    if (!mapped || mapped.kind === "unmapped" || mapped.value === "completed") return report(ref, "unmapped_status");
    const status = mapped.value as "scheduled" | "cancelled";
    const createdAt = legacyTime(row.created_at), interviewAt = legacyTime(row.interview_at), updatedAt = legacyTime(row.updated_at);
    const closed = status === "cancelled";
    if (!createdAt || !interviewAt || updatedAt === undefined || (closed && !updatedAt)) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, applicationUuid, applicationDigest: application.digest, requestUuid, principalId,
      status, legacyStatus: raw as 0 | 1 | 2 | 3, createdAt, interviewAt, legacyUpdatedAt: closed ? updatedAt : null };
    planned.push({ ...body, digest: digestOf(body) });
  });

  return {
    revision: RECRUIT_INTERVIEW_REVISION,
    interviews: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** Counts per code for the receipt: no refs, no text. Legacy evaluations are all held, never imported. */
export function interviewCounts(plan: InterviewPlan, evaluations = 0): {
  readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number; readonly evaluations: { readonly held: number; readonly code: "evaluation_no_outcome" };
} {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.interviews.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted,
    evaluations: { held: evaluations, code: "evaluation_no_outcome" } };
}

/** The applications an interview plan binds to, from the R7b application plan of the same run. */
export function interviewParents(applications: readonly { readonly legacyUuid: string; readonly digest: string; readonly requestUuid: string; readonly principalId: string }[]): InterviewParents {
  return new Map(applications.map((a) => [a.legacyUuid, { digest: a.digest, requestUuid: a.requestUuid, principalId: a.principalId }]));
}
