// Recruit import, R7b: legacy request applications planned as read-only application history
// (`recruit_request_applications`, migration 0458; imported history read-only 0462; digest and legacy status 0465).
//
// This module is the read, the person lookup and the plan. It writes nothing: the write goes through
// `PostgresRecruitImportStore.importApplications`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - The read: `request_application`, counted before and after one fixed-column read (`recruit.inputIncomplete`). Equal
//   counts prove the read has the table's row count, not that the table was unchanged: a run is activated only on an
//   immutable source or with snapshot proof.
// - Status goes through the recruit lane's `legacyRequestApplicationStatus`: 0 applied; 1 (interview scheduled) and 2
//   accepted; 3 rejected. Legacy's own value is kept beside it, so history shows 1 as "Interview scheduled" apart from
//   2 and the interviews slice can tell them apart. Any other value is reported, never guessed.
// - Times are legacy's own, as Asia/Kuwait instants: created from `created_at` (required), and a decided application
//   (accepted or rejected) from `updated_at`, the only later time legacy has. That is a recorded update time, not a
//   proven decision time: activation proves it from the legacy writers or labels it as such. A required time that is
//   missing or malformed holds the row (`bad_timestamp`).
// - The person comes through the sign-in link (`legacy_account_links`). A row for a full-timer (no candidate) has no verified person to apply as
//   and is held under its own code (`fulltimer_subject`); no placeholder person is made. The request must be one this run accepted (the R1 plan), and its digest goes with the row.
// - Every member of a group that would be one application (the same request and person) is held
//   (`duplicate_application`), and no member wins by date; a row whose own ref is unusable or shared counts too.
// - No outbox row, event, notice or pipeline card is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { legacyRequestApplicationStatus } from "../../../packages/recruit/src/legacy-maps.js";
import type { RequestApplicationStatus } from "../../../packages/recruit/src/request-applications.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_APPLICATION_REVISION = "recruit-applications-v1";

export const RECRUIT_APPLICATION_COLUMNS = ["application_uuid", "request_uuid", "candidate_id", "fulltimer_uuid", "status", "created_at", "updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitApplicationSourceSql(): string {
  if (!RECRUIT_APPLICATION_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_APPLICATION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request_application\``;
}
const COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `request_application`";

export type RecruitApplicationInputCode = "recruit.read.request_application" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitApplicationInputError extends Error {
  constructor(readonly code: RecruitApplicationInputCode) { super(code); this.name = "RecruitApplicationInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(COUNT_SQL, []); } catch { throw new RecruitApplicationInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitApplicationInputError("recruit.inputIncomplete");
  return n;
}

/** Reads `request_application` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitApplicationSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitApplicationSourceSql(), []); } catch { throw new RecruitApplicationInputError("recruit.read.request_application"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitApplicationInputError("recruit.inputIncomplete");
  return rows;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the platform person (principal). */
export type ApplicationPersonMap = ReadonlyMap<string, string>;
/** A legacy candidate maps to a principal only through `legacy_account_links`, the link the person made by signing in (or staff made),
 * one per candidate and one per principal (0215), as M-5 does. M-1's `person_snapshot` map names the legacy id, not a person. */
export const APPLICATION_PERSON_MAP_SQL = `SELECT legacy_candidate_id AS legacy_id, principal_id FROM legacy_account_links
  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id`;
/** The requests this run accepted: legacy uuid to the digest the R1 plan wrote. */
export type ApplicationParents = ReadonlyMap<string, string>;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Every candidate id the plan will look up. */
export function applicationCandidateIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.candidate_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type ApplicationIssueCode = "duplicate_ref"
  /** No candidate, or a malformed one. */
  | "bad_subject"
  /** A request this run did not accept (absent, refused or held in the R1 plan). */
  | "no_request"
  /** A candidate with no sign-in link (`legacy_account_links`). */
  | "no_person"
  /** A full-timer with no candidate: no verified person to apply as, and none is made up. */
  | "fulltimer_subject"
  /** One of several applications of the same person to the same request: all are held. */
  | "duplicate_application"
  /** A status outside legacy's own constants. */
  | "unmapped_status"
  /** A required time (creation; the decision time of a decided application) missing, or any time malformed. */
  | "bad_timestamp";
export interface ApplicationIssue { readonly legacyRef: string; readonly code: ApplicationIssueCode }

export type ImportedApplicationStatus = RequestApplicationStatus;
export interface ApplicationImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly requestUuid: string;
  /** The digest the R1 plan wrote for the request: the application binds to that exact request. */
  readonly requestDigest: string;
  readonly principalId: string;
  readonly status: ImportedApplicationStatus;
  /** Legacy's own status: 0 applied, 1 interview scheduled, 2 accepted, 3 rejected. */
  readonly legacyStatus: 0 | 1 | 2 | 3;
  /** Legacy's times as Asia/Kuwait instants. */
  readonly createdAt: string;
  /** Legacy's update time, set exactly when the status is accepted or rejected. */
  readonly decidedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface ApplicationPlan {
  readonly revision: typeof RECRUIT_APPLICATION_REVISION;
  readonly applications: readonly ApplicationImportRow[];
  readonly issues: readonly ApplicationIssue[];
  /** Application rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const applicationRef = (uuid: string) => `ap:${uuid}`;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
const legacyInt = (v: unknown): number | undefined =>
  typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined) : typeof v === "string" && /^-?\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : undefined;

/** Maps every application to read-only history on a request this run accepted. */
export function planApplications(rows: readonly Row[], people: ApplicationPersonMap, requests: ApplicationParents): ApplicationPlan {
  const issues: ApplicationIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.application_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);

  // First pass: every row's request and person, or the first reason it has none. Rows whose own ref is unusable or
  // shared resolve too, so such a row still holds the application it would share: no peer wins in its place.
  type Resolved = { requestUuid: string; requestDigest: string; principalId: string; key: string };
  const resolve = (row: Row): Resolved | ApplicationIssueCode => {
    const candidate = absent(row.candidate_id) ? undefined : legacyId(row.candidate_id);
    if (!candidate) return absent(row.candidate_id) && rawRef(row.fulltimer_uuid) ? "fulltimer_subject" : "bad_subject";
    const requestUuid = rawRef(row.request_uuid), requestDigest = requestUuid ? requests.get(requestUuid) : undefined;
    if (!requestUuid || !requestDigest) return "no_request";
    const principalId = people.get(candidate);
    if (!principalId) return "no_person";
    return { requestUuid, requestDigest, principalId, key: JSON.stringify([requestUuid, principalId]) };
  };
  const resolutions = rows.map(resolve);
  const perKey = new Map<string, number>();
  for (const r of resolutions) if (typeof r !== "string") perKey.set(r.key, (perKey.get(r.key) ?? 0) + 1);

  const refs: string[] = [];
  const planned: ApplicationImportRow[] = [];
  const report = (legacyRef: string, code: ApplicationIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = applicationRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const r = resolutions[i]!;
    if (typeof r === "string") return report(ref, r);
    if (perKey.get(r.key)! > 1) return report(ref, "duplicate_application");
    const raw = legacyInt(row.status);
    if (raw === undefined) return report(ref, "unmapped_status");
    const mapped = legacyRequestApplicationStatus(raw);
    if (mapped.kind === "unmapped") return report(ref, "unmapped_status");
    const status = mapped.value;
    const createdAt = legacyTime(row.created_at);
    const updatedAt = legacyTime(row.updated_at);
    const decided = status !== "applied";
    if (!createdAt || updatedAt === undefined || (decided && !updatedAt)) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, requestUuid: r.requestUuid, requestDigest: r.requestDigest, principalId: r.principalId,
      status, legacyStatus: raw as 0 | 1 | 2 | 3, createdAt, decidedAt: decided ? updatedAt : null };
    planned.push({ ...body, digest: digestOf(body) });
  });

  return {
    revision: RECRUIT_APPLICATION_REVISION,
    applications: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** Counts per code for the receipt: no refs, no text. */
export function applicationCounts(plan: ApplicationPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.applications.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted };
}

/** The requests an application plan binds to, from the R1 request plan of the same run. */
export function applicationParents(requests: readonly { readonly legacyUuid: string; readonly digest: string }[]): ApplicationParents {
  return new Map(requests.map((r) => [r.legacyUuid, r.digest]));
}
