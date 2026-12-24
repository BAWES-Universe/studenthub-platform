// Recruit import, R7: the legacy job board planned as read-only history (`recruit_jobs` and `recruit_job_applications`,
// migration 0456; imported history read-only 0462; digest and legacy status 0467).
//
// This module is the read, the lookups and the plan. It writes nothing: the writes go through
// `PostgresRecruitImportStore.importJobs` and `importJobInterests`. It is tested on synthetic rows only, and no run reads
// a legacy copy.
//
// - The read: `job`, `job_skills` and `job_interest`, each counted before and after one fixed-column read
//   (`recruit.inputIncomplete`). Equal counts prove cardinality, not an unchanged table: a run is activated only on an
//   immutable source or with snapshot proof.
// - Free text is never read: `description`, `description_ar`, `compensation_description`, `compensation_description_ar`
//   and the interest's `notes` are SensitiveText in the data map, so they are not in the column lists and an imported job
//   has none. Nor are `created_by`, `updated_by` or `deleted_by`, and no `seen_at` (no native column, unproven meaning).
// - A job binds to the request this run accepted (the R1 plan) by `request_uuid`, which legacy copies from the job's
//   story on save; the story itself is not read. Its status goes through the recruit lane's `legacyJobStatus` (10 or 0
//   draft, 1 active, 2 closed) and is kept as legacy's own value, but an imported job is never live: a draft stays a
//   draft and an active or closed job is stored closed, so the native board never lists it and no one applies to it.
// - A job legacy soft-deleted (`deleted_at` set) is not imported: legacy no longer showed it. It is reported (`deleted`).
// - Gender (`legacyJobGender`), pay type (`legacyJobCompensationType`), numbers (the native form's ranges), the pay
//   amount (an exact decimal) and the area (through the M-4 catalogue map) are each checked; anything else holds the
//   job under its own code. Availability is legacy's Kuwait date. Skills come from `job_skills` (the English skill; the
//   native job has one skills list), sorted, de-duplicated and checked as the form does.
// - An interest binds to a job this plan accepted (its digest goes with the row) and to the person through the M-1 map;
//   a full-timer has no interest in legacy (`candidate_id` is NOT NULL). Every member of a group that would be one
//   application (the same job and person) is held (`duplicate_interest`). Status through `legacyJobInterestStatus`; a
//   shortlisted or rejected interest's later time is legacy's `updated_at`, a recorded update time and never a proven
//   decision time (`legacyUpdatedAt`); missing, it holds the row.
// - No outbox row, event or notice is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { legacyJobCompensationType, legacyJobGender, legacyJobInterestStatus, legacyJobStatus } from "../../../packages/recruit/src/legacy-maps.js";
import type { ApplicationStatus, JobGender } from "../../../packages/recruit/src/jobs.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_JOB_REVISION = "recruit-jobs-v1";

export const RECRUIT_JOB_COLUMNS = ["job_uuid", "request_uuid", "area_uuid", "position", "position_ar", "hours_per_day", "days_per_week", "compensation_type",
  "compensation_amount", "min_age", "max_age", "gender", "available_from", "available_to", "status", "created_at", "updated_at", "deleted_at"] as const;
export const RECRUIT_JOB_SKILL_COLUMNS = ["job_uuid", "skill"] as const;
export const RECRUIT_JOB_INTEREST_COLUMNS = ["job_interest_uuid", "job_uuid", "candidate_id", "status", "created_at", "updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
type Table = "job" | "job_skills" | "job_interest";
const COLUMNS: Readonly<Record<Table, readonly string[]>> = { job: RECRUIT_JOB_COLUMNS, job_skills: RECRUIT_JOB_SKILL_COLUMNS, job_interest: RECRUIT_JOB_INTEREST_COLUMNS };
export function recruitJobSourceSql(table: Table): string {
  const columns = COLUMNS[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}

export type RecruitJobInputCode = "recruit.read.job" | "recruit.read.job_skills" | "recruit.read.job_interest" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitJobInputError extends Error {
  constructor(readonly code: RecruitJobInputCode) { super(code); this.name = "RecruitJobInputError"; }
}

async function count(reader: LegacyReader, table: Table): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(`SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``, []); } catch { throw new RecruitJobInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitJobInputError("recruit.inputIncomplete");
  return n;
}
async function readTable(reader: LegacyReader, table: Table): Promise<readonly Row[]> {
  const before = await count(reader, table);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitJobSourceSql(table), []); } catch { throw new RecruitJobInputError(`recruit.read.${table}`); }
  const after = await count(reader, table);
  if (rows.length !== before || after !== before) throw new RecruitJobInputError("recruit.inputIncomplete");
  return rows;
}
export interface RecruitJobSources { readonly job: readonly Row[]; readonly jobSkills: readonly Row[]; readonly jobInterest: readonly Row[] }
/** Reads the three tables whole, in turn; refuses unless each read has as many rows as its table had before and after it. */
export async function readRecruitJobSources(reader: LegacyReader): Promise<RecruitJobSources> {
  const job = await readTable(reader, "job");
  const jobSkills = await readTable(reader, "job_skills");
  const jobInterest = await readTable(reader, "job_interest");
  return { job, jobSkills, jobInterest };
}

// --- Lookups -----------------------------------------------------------------------------------

/** The requests this run accepted: legacy uuid to the digest the R1 plan wrote. */
export type JobRequestParents = ReadonlyMap<string, string>;
/** `area:<legacy id>` to the platform catalogue item, from the M-4 catalogue map. */
export type JobAreaMap = ReadonlyMap<string, string>;
/** Legacy candidate id to the platform person (principal), from the sign-in link (`legacy_account_links`). */
export type JobPersonMap = ReadonlyMap<string, string>;
/** The jobs this plan accepted: legacy uuid to the job's digest. */
export type JobInterestParents = ReadonlyMap<string, string>;

const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
/** As the M-4 catalogue import reads ids, so keys match its map; legacy writes 0 or empty for "none". */
const CATALOGUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const noArea = (v: unknown) => v === null || v === undefined || v === "" || v === 0 || v === "0";
const areaId = (v: unknown): string | undefined => {
  const t = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return CATALOGUE_ID.test(t) ? t : undefined;
};
export const jobAreaKey = (legacyId: string) => `area:${legacyId}`;

/** Every area id the plan will look up in the M-4 catalogue map. */
export function jobAreaIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.filter((r) => !noArea(r.area_uuid)).map((r) => areaId(r.area_uuid)).filter((id): id is string => id !== undefined))].sort();
}
/** Every candidate id the interest plan will look up in the sign-in link (`legacy_account_links`). */
export function jobInterestCandidateIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.candidate_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan: jobs --------------------------------------------------------------------------------

export type JobIssueCode = "duplicate_ref"
  /** Legacy soft-deleted the job: not imported. */
  | "deleted"
  /** A request this run did not accept (absent, refused or held in the R1 plan). */
  | "no_request"
  /** An area the M-4 catalogue map does not hold, or a malformed one. */
  | "no_area"
  /** A position (or Arabic position) the native form refuses: missing, too long or with control characters. */
  | "bad_position"
  /** Hours, days or ages out of the form's ranges, or a minimum age above the maximum. */
  | "bad_number"
  /** A pay amount that is not an exact decimal. */
  | "bad_amount"
  /** A status, gender or pay type outside legacy's own constants. */
  | "unmapped_status" | "unmapped_gender" | "unmapped_compensation_type"
  /** A skill the form refuses, or more than 30. */
  | "bad_skill" | "too_many_skills"
  /** Creation missing, any time malformed, or availability ending before it starts. */
  | "bad_timestamp";
export interface JobIssue { readonly legacyRef: string; readonly code: JobIssueCode }

export interface JobImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly requestUuid: string;
  /** The digest the R1 plan wrote for the request: the job binds to that exact request. */
  readonly requestDigest: string;
  readonly areaId: string | null;
  readonly position: string;
  readonly positionAr: string | null;
  readonly hoursPerDay: number | null;
  readonly daysPerWeek: number | null;
  /** Legacy's pay type in words (`legacyJobCompensationType`). */
  readonly compensationType: string | null;
  readonly compensationAmount: string | null;
  readonly minAge: number | null;
  readonly maxAge: number | null;
  readonly gender: JobGender;
  /** Legacy's availability as Asia/Kuwait dates. */
  readonly availableFrom: string | null;
  readonly availableTo: string | null;
  /** Stored status: an imported job is never active. */
  readonly status: "draft" | "closed";
  /** Legacy's own status: 10 or 0 draft, 1 active, 2 closed. */
  readonly legacyStatus: 0 | 1 | 2 | 10;
  readonly skills: readonly string[];
  /** Legacy's times as Asia/Kuwait instants; no update recorded stays null. */
  readonly createdAt: string;
  readonly legacyUpdatedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface JobPlan {
  readonly revision: typeof RECRUIT_JOB_REVISION;
  readonly jobs: readonly JobImportRow[];
  readonly issues: readonly JobIssue[];
  /** Job rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  /** Skill rows whose job uuid is unusable or names no job row: counted only. */
  readonly orphanSkills: number;
  readonly legacyRefs: readonly string[];
}

export const jobRef = (uuid: string) => `jb:${uuid}`;
export const jobInterestRef = (uuid: string) => `ji:${uuid}`;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => absent(v) ? null : kuwaitInstant(v) ?? undefined;
/** The Kuwait calendar date of a legacy datetime (UTC+3, no daylight saving). */
const legacyDate = (v: unknown): string | null | undefined => {
  const t = legacyTime(v);
  return t ? new Date(Date.parse(t) + 3 * 3_600_000).toISOString().slice(0, 10) : t;
};
const legacyInt = (v: unknown): number | null | undefined =>
  absent(v) ? null : typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined) : typeof v === "string" && /^-?\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : undefined;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Trimmed text the native form takes: absent is null, refused is undefined. */
const formText = (v: unknown, max: number): string | null | undefined => {
  if (absent(v)) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length <= max && !CONTROL.test(t) ? t : undefined;
};
const ranged = (v: unknown, min: number, max: number): number | null | undefined => {
  const n = legacyInt(v);
  return n === null ? null : n !== undefined && n >= min && n <= max ? n : undefined;
};
const AMOUNT = /^\d{1,12}(?:\.\d{1,3})?$/;

/** Maps every live job to read-only history on a request this run accepted. */
export function planJobs(sources: Pick<RecruitJobSources, "job" | "jobSkills">, requests: JobRequestParents, areas: JobAreaMap): JobPlan {
  const issues: JobIssue[] = [];
  let unaccounted = 0;
  const uuids = sources.job.map((r) => rawRef(r.job_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  const skillsOf = new Map<string, unknown[]>();
  let orphanSkills = 0;
  for (const s of sources.jobSkills) {
    const u = rawRef(s.job_uuid);
    if (!u || !seen.has(u)) { orphanSkills++; continue; }
    skillsOf.set(u, [...(skillsOf.get(u) ?? []), s.skill]);
  }

  const refs: string[] = [];
  const planned: JobImportRow[] = [];
  const report = (legacyRef: string, code: JobIssueCode) => { issues.push({ legacyRef, code }); };
  sources.job.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = jobRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const deletedAt = legacyTime(row.deleted_at);
    if (deletedAt === undefined) return report(ref, "bad_timestamp");
    if (deletedAt !== null) return report(ref, "deleted");
    const requestUuid = rawRef(row.request_uuid), requestDigest = requestUuid ? requests.get(requestUuid) : undefined;
    if (!requestUuid || !requestDigest) return report(ref, "no_request");
    let area: string | null = null;
    if (!noArea(row.area_uuid)) {
      const id = areaId(row.area_uuid), mapped = id ? areas.get(jobAreaKey(id)) : undefined;
      if (!mapped) return report(ref, "no_area");
      area = mapped;
    }
    const position = formText(row.position, 255), positionAr = formText(row.position_ar, 255);
    if (!position || positionAr === undefined) return report(ref, "bad_position");
    const hoursPerDay = ranged(row.hours_per_day, 1, 24), daysPerWeek = ranged(row.days_per_week, 1, 7);
    const minAge = ranged(row.min_age, 14, 99), maxAge = ranged(row.max_age, 14, 99);
    if (hoursPerDay === undefined || daysPerWeek === undefined || minAge === undefined || maxAge === undefined
      || (minAge !== null && maxAge !== null && minAge > maxAge)) return report(ref, "bad_number");
    const amountRaw = typeof row.compensation_amount === "number" ? String(row.compensation_amount) : row.compensation_amount;
    const amount = absent(amountRaw) ? null : typeof amountRaw === "string" && AMOUNT.test(amountRaw.trim()) ? amountRaw.trim() : undefined;
    if (amount === undefined) return report(ref, "bad_amount");
    const statusRaw = legacyInt(row.status);
    const status = typeof statusRaw === "number" ? legacyJobStatus(statusRaw) : undefined;
    if (!status || status.kind === "unmapped") return report(ref, "unmapped_status");
    const genderRaw = legacyInt(row.gender);
    const gender = typeof genderRaw === "number" ? legacyJobGender(genderRaw) : undefined;
    if (!gender || gender.kind === "unmapped") return report(ref, "unmapped_gender");
    let compensationType: string | null = null;
    if (!absent(row.compensation_type)) {
      const mapped = typeof row.compensation_type === "string" ? legacyJobCompensationType(row.compensation_type.trim()) : undefined;
      if (!mapped || mapped.kind === "unmapped") return report(ref, "unmapped_compensation_type");
      compensationType = mapped.value;
    }
    const rawSkills = (skillsOf.get(uuid) ?? []).map((s) => formText(s, 100));
    if (rawSkills.some((s) => !s)) return report(ref, "bad_skill");
    const skills = [...new Set(rawSkills as string[])].sort();
    if (skills.length > 30) return report(ref, "too_many_skills");
    const createdAt = legacyTime(row.created_at), legacyUpdatedAt = legacyTime(row.updated_at);
    const availableFrom = legacyDate(row.available_from), availableTo = legacyDate(row.available_to);
    if (!createdAt || legacyUpdatedAt === undefined || availableFrom === undefined || availableTo === undefined
      || (availableFrom !== null && availableTo !== null && availableFrom > availableTo)) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, requestUuid, requestDigest, areaId: area, position, positionAr, hoursPerDay, daysPerWeek,
      compensationType, compensationAmount: amount, minAge, maxAge, gender: gender.value, availableFrom, availableTo,
      status: status.value === "draft" ? "draft" as const : "closed" as const, legacyStatus: statusRaw as 0 | 1 | 2 | 10, skills, createdAt, legacyUpdatedAt };
    planned.push({ ...body, digest: digestOf(body) });
  });

  return {
    revision: RECRUIT_JOB_REVISION,
    jobs: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, orphanSkills, legacyRefs: refs.sort(),
  };
}

/** The jobs an interest plan binds to, from the job plan of the same run. */
export function jobInterestParents(jobs: readonly { readonly legacyUuid: string; readonly digest: string }[]): JobInterestParents {
  return new Map(jobs.map((j) => [j.legacyUuid, j.digest]));
}

// --- Plan: interests ---------------------------------------------------------------------------

export type JobInterestIssueCode = "duplicate_ref"
  /** No candidate, or a malformed one. */
  | "bad_subject"
  /** A job this plan did not accept (absent, deleted, refused or held). */
  | "no_job"
  /** A candidate with no sign-in link (`legacy_account_links`). */
  | "no_person"
  /** One of several interests of the same person in the same job: all are held. */
  | "duplicate_interest"
  | "unmapped_status"
  /** Creation missing, a decided interest's update time missing, or any time malformed. */
  | "bad_timestamp";
export interface JobInterestIssue { readonly legacyRef: string; readonly code: JobInterestIssueCode }
export interface JobInterestImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly jobUuid: string;
  /** The digest this plan wrote for the job: the interest binds to that exact job. */
  readonly jobDigest: string;
  readonly principalId: string;
  readonly status: ApplicationStatus;
  /** Legacy's own status word. */
  readonly legacyStatus: "INTERESTED" | "SHORTLISTED" | "REJECTED";
  readonly createdAt: string;
  /** Legacy's update time, set exactly when shortlisted or rejected: never a proven decision time. */
  readonly legacyUpdatedAt: string | null;
  readonly digest: string;
}
export interface JobInterestPlan {
  readonly revision: typeof RECRUIT_JOB_REVISION;
  readonly interests: readonly JobInterestImportRow[];
  readonly issues: readonly JobInterestIssue[];
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

/** Maps every interest to read-only history on a job this plan accepted. */
export function planJobInterests(rows: readonly Row[], people: JobPersonMap, jobs: JobInterestParents): JobInterestPlan {
  const issues: JobInterestIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.job_interest_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  // Every row resolves, so a row whose own ref is unusable or shared still holds the interest it would share.
  type Resolved = { jobUuid: string; jobDigest: string; principalId: string; key: string };
  const resolve = (row: Row): Resolved | JobInterestIssueCode => {
    const candidate = legacyId(row.candidate_id);
    if (!candidate) return "bad_subject";
    const jobUuid = rawRef(row.job_uuid), jobDigest = jobUuid ? jobs.get(jobUuid) : undefined;
    if (!jobUuid || !jobDigest) return "no_job";
    const principalId = people.get(candidate);
    if (!principalId) return "no_person";
    return { jobUuid, jobDigest, principalId, key: JSON.stringify([jobUuid, principalId]) };
  };
  const resolutions = rows.map(resolve);
  const perKey = new Map<string, number>();
  for (const r of resolutions) if (typeof r !== "string") perKey.set(r.key, (perKey.get(r.key) ?? 0) + 1);

  const refs: string[] = [];
  const planned: JobInterestImportRow[] = [];
  const report = (legacyRef: string, code: JobInterestIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = jobInterestRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const r = resolutions[i]!;
    if (typeof r === "string") return report(ref, r);
    if (perKey.get(r.key)! > 1) return report(ref, "duplicate_interest");
    const raw = typeof row.status === "string" ? row.status.trim() : "";
    const mapped = legacyJobInterestStatus(raw);
    if (mapped.kind === "unmapped") return report(ref, "unmapped_status");
    const createdAt = legacyTime(row.created_at), updatedAt = legacyTime(row.updated_at);
    const decided = mapped.value !== "interested";
    if (!createdAt || updatedAt === undefined || (decided && !updatedAt)) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, jobUuid: r.jobUuid, jobDigest: r.jobDigest, principalId: r.principalId, status: mapped.value,
      legacyStatus: raw as "INTERESTED" | "SHORTLISTED" | "REJECTED", createdAt, legacyUpdatedAt: decided ? updatedAt : null };
    planned.push({ ...body, digest: digestOf(body) });
  });
  return {
    revision: RECRUIT_JOB_REVISION,
    interests: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** Counts per code for the receipt: no refs, no text. */
export function jobCounts(jobs: JobPlan, interests: JobInterestPlan) {
  const tally = (list: readonly { readonly code: string }[]) => {
    const out: Record<string, number> = {};
    for (const i of list) out[i.code] = (out[i.code] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    jobs: { planned: jobs.jobs.length, issues: tally(jobs.issues), unaccounted: jobs.unaccounted, orphanSkills: jobs.orphanSkills },
    interests: { planned: interests.interests.length, issues: tally(interests.issues), unaccounted: interests.unaccounted },
  };
}
