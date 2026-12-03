// Recruit import, R1: legacy requests planned for the recruit lane's `recruit_requests` (migration 0450,
// legacy keys and company-level requests 0460, digest 0461).
//
// This module is the read, the company lookup and the plan. It writes nothing: the write goes through
// `PostgresRecruitImportStore.importRequests`. It is tested on synthetic rows only, and no run reads a
// legacy copy.
//
// - The read: `request`, counted before and after one fixed-column read (`recruit.inputIncomplete`).
//   Only the columns the target holds are read. Equal counts prove the read has the table's row count,
//   not that the table was unchanged: a run is activated only on an immutable source or with snapshot proof.
// - Legacy `request` names a company and no store, so an imported request is company-level (0460): the
//   company's readers see it, store managers do not, and nothing that needs a store runs on it.
// - The company resolves through the M-4 organization map; a company the map does not hold is reported
//   (`no_company`), never guessed.
// - Status goes through the recruit lane's own map (`legacyRequestStatus`); position type and gender
//   through legacy's own constants (common/models/Request.php: POSITION_TYPE_FULL_TIME 1, PART_TIME 2;
//   GENDER_ANY 0, MALE 1, FEMALE 2, OTHER 3). A value outside them is reported, never guessed.
// - Fields go through the recruit lane's own form rules (`parseRequestFields`), so an imported request
//   is one a company could have saved. A request that fails them is reported with a rule code, never
//   repaired or half imported.
// - The assigned recruiter (`staff_id`, `request_assigned_at`, recruit slice R2) is written at insert,
//   because an imported request is read-only afterwards (0462). The staff member resolves through the
//   M-5 one-to-one rule (`resolveStaff`); the import store checks at write time that the person still
//   holds a recruiter or staff grant (subtree) on the operator organization. Anything else leaves the
//   request unassigned with a code (`recruiter_unresolved`, `recruiter_no_time`, `recruiter_bad_time`,
//   and the store's `recruiter_ineligible`), and the request is still imported. A missing legacy
//   assignment time is never replaced by the current time. The recorded assignee is history: it gives
//   no authority to act on the request (0462).
// - Not carried here: the request's skills, nationality, contact, fees, follow-up interval, feedback,
//   additional info and the per-status times. The target has no field for them.
//
// Reports and receipts carry legacy references and rule codes only: no title, description or other
// text. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import type { StaffResolution } from "./m5-staff.js";
import { legacyStaffId } from "../../../packages/work/src/legacy-staff.js";
import { legacyRequestStatus, parseRequestFields, type CloseReason, type Gender, type PayModel, type PositionType, type RequestStatus } from "../../../packages/recruit/src/requests.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_REQUEST_REVISION = "recruit-requests-v2";

export const RECRUIT_REQUEST_COLUMNS = ["request_uuid", "company_id", "request_position_type", "request_position_title", "request_job_description",
  "request_compensation", "request_number_of_employees", "request_location", "request_status", "request_priority", "gender",
  "request_created_datetime", "request_updated_datetime", "staff_id", "request_assigned_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitRequestSourceSql(): string {
  if (!RECRUIT_REQUEST_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_REQUEST_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`request\``;
}
const COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `request`";

export type RecruitRequestInputCode = "recruit.read.request" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitRequestInputError extends Error {
  constructor(readonly code: RecruitRequestInputCode) { super(code); this.name = "RecruitRequestInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(COUNT_SQL, []); } catch { throw new RecruitRequestInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitRequestInputError("recruit.inputIncomplete");
  return n;
}

/** Reads `request` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitRequestSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitRequestSourceSql(), []); } catch { throw new RecruitRequestInputError("recruit.read.request"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitRequestInputError("recruit.inputIncomplete");
  return rows;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy company id to the platform organization. */
export type RequestCompanyMap = ReadonlyMap<string, string>;
/** The M-4 organization map: one platform organization per legacy company. */
export const REQUEST_COMPANY_MAP_SQL = `SELECT legacy_id, platform_id AS org_id FROM legacy_id_maps
  WHERE legacy_table = 'company' AND entity = 'organization' AND legacy_id = ANY($1::text[]) ORDER BY legacy_id`;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
/** Every legacy staff id named as a request's recruiter, for the M-5 staff resolution. */
export function requestStaffIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyStaffId(r.staff_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

/** Every company id the plan will look up. */
export function requestCompanyIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.company_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type RequestIssueCode = "duplicate_ref"
  /** A company id that is not one, or that the M-4 organization map does not hold. */
  | "no_company"
  /** A status, position type or gender outside legacy's own constants. */
  | "unmapped_status" | "unmapped_position_type" | "unmapped_gender"
  /** The request fails a rule of the recruit lane's form; the code names the first one found. */
  | "bad_title" | "bad_description" | "bad_compensation" | "bad_headcount" | "bad_location" | "bad_priority"
  | "invalid_fields"
  /** A created or updated time that is present but zero, ambiguous or malformed (none stays the database's own time). */
  | "bad_timestamp"
  /**
   * Imported anyway, without a recruiter: a staff id the M-5 rule does not resolve one to one, a recruiter with no
   * legacy assignment time, or an assignment time that is zero, ambiguous or malformed.
   */
  | "recruiter_unresolved" | "recruiter_no_time" | "recruiter_bad_time";
/** Codes reported while the request is still imported. */
export const REQUEST_NONBLOCKING: ReadonlySet<RequestIssueCode> = new Set(["recruiter_unresolved", "recruiter_no_time", "recruiter_bad_time"]);
export interface RequestIssue { readonly legacyRef: string; readonly code: RequestIssueCode }

/** A request's business fields as the target holds them. */
export interface RequestImportFields {
  readonly orgId: string;
  readonly positionTitle: string;
  readonly description: string;
  readonly compensationText: string;
  readonly positionType: PositionType;
  readonly headcount: number;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly payModel: PayModel | null;
  readonly gender: Gender;
  readonly location: string | null;
  readonly priority: number;
  readonly status: RequestStatus;
  readonly closeReason: CloseReason | null;
}
export interface RequestImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly fields: RequestImportFields;
  /** Legacy times as Asia/Kuwait instants; null where legacy has none. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** The recruiter legacy recorded, with legacy's own assignment time; null when legacy had none or it did not resolve. */
  readonly recruiter: { readonly principalId: string; readonly assignedAt: string } | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface RequestPlan {
  readonly revision: typeof RECRUIT_REQUEST_REVISION;
  readonly requests: readonly RequestImportRow[];
  readonly issues: readonly RequestIssue[];
  /** Request rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const requestRef = (uuid: string) => `rq:${uuid}`;
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
/** A legacy integer column: a safe integer (a number, or digits as text), null when empty; undefined otherwise. */
const legacyInt = (v: unknown): number | null | undefined =>
  v === null || v === undefined || v === "" ? null
    : typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined)
      : typeof v === "string" && /^-?\d{1,9}$/.test(v.trim()) ? Number(v.trim()) : undefined;
/** A legacy integer as a number where it is one; otherwise the raw value, so the form's own rule refuses it in its order. */
const intOrRaw = (v: unknown): unknown => legacyInt(v) ?? v;
const POSITION_TYPES = new Map<number, PositionType>([[1, "full_time"], [2, "part_time"]]);
/** Legacy's form leaves gender unset as "any" (GENDER_ANY 0); an empty column is that same default. */
const GENDERS = new Map<number | null, Gender>([[null, "any"], [0, "any"], [1, "male"], [2, "female"], [3, "other"]]);
/** Stands for the store the form requires; an imported request keeps none (0460), and this id is never written. */
const NO_STORE = "00000000-0000-4000-8000-000000000000";

const NO_STAFF: Pick<StaffResolution, "principals"> = { principals: new Map() };

/** Maps every request through the recruit lane's form rules, with its company and recruiter resolved. */
export function planRequests(rows: readonly Row[], companies: RequestCompanyMap, staff: Pick<StaffResolution, "principals"> = NO_STAFF): RequestPlan {
  const issues: RequestIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.request_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);

  const planned: RequestImportRow[] = [];
  const refs: string[] = [];
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = requestRef(uuid);
    refs.push(ref);
    const report = (code: RequestIssueCode) => { issues.push({ legacyRef: ref, code }); };
    if (seen.get(uuid)! > 1) return report("duplicate_ref");

    const companyId = legacyId(row.company_id), orgId = companyId ? companies.get(companyId) : undefined;
    if (!orgId) return report("no_company");
    const status = typeof row.request_status === "string" ? legacyRequestStatus(row.request_status) : undefined;
    if (!status || status.kind === "unmapped") return report("unmapped_status");
    const typeRaw = legacyInt(row.request_position_type), positionType = typeRaw === undefined || typeRaw === null ? undefined : POSITION_TYPES.get(typeRaw);
    if (!positionType) return report("unmapped_position_type");
    const genderRaw = legacyInt(row.gender), gender = genderRaw === undefined ? undefined : GENDERS.get(genderRaw);
    if (!gender) return report("unmapped_gender");
    const createdAt = legacyTime(row.request_created_datetime), updatedAt = legacyTime(row.request_updated_datetime);
    if (createdAt === undefined || updatedAt === undefined) return report("bad_timestamp");

    const candidate: Record<string, unknown> = {
      storeId: NO_STORE, positionTitle: row.request_position_title, description: row.request_job_description,
      compensationText: row.request_compensation, positionType, headcount: intOrRaw(row.request_number_of_employees),
      periodStart: null, periodEnd: null, payModel: null, gender, location: row.request_location,
      // Only a blank priority takes the form's default 0; a malformed one goes to the form as it is and is refused.
      priority: legacyInt(row.request_priority) === null ? 0 : intOrRaw(row.request_priority), draft: false,
    };
    const parsed = parseRequestFields(candidate);
    if (!parsed) return report(whyNot(candidate));
    const fields: RequestImportFields = {
      orgId, positionTitle: parsed.positionTitle, description: parsed.description, compensationText: parsed.compensationText,
      positionType: parsed.positionType, headcount: parsed.headcount, periodStart: parsed.periodStart, periodEnd: parsed.periodEnd,
      payModel: parsed.payModel, gender: parsed.gender, location: parsed.location, priority: parsed.priority,
      status: status.status, closeReason: status.closeReason,
    };
    let recruiter: RequestImportRow["recruiter"] = null;
    // Legacy clears the assignee to null; an empty or zero id is the same "nobody".
    const rawStaff = typeof row.staff_id === "string" ? row.staff_id.trim() : row.staff_id;
    const blank = rawStaff === null || rawStaff === undefined || rawStaff === "" || rawStaff === 0 || rawStaff === "0";
    if (!blank) {
      const principalId = staff.principals.get(legacyStaffId(row.staff_id) ?? "");
      const assignedAt = legacyTime(row.request_assigned_at);
      if (!principalId) report("recruiter_unresolved");
      else if (assignedAt === null) report("recruiter_no_time");
      else if (assignedAt === undefined) report("recruiter_bad_time");
      else recruiter = { principalId, assignedAt };
    }
    const body = { legacyRef: ref, legacyUuid: uuid, fields, createdAt, updatedAt, recruiter };
    planned.push({ ...body, digest: digestOf(body) });
  });

  const byRef = <T extends { legacyRef: string }>(a: T, b: T) => a.legacyRef.localeCompare(b.legacyRef);
  return {
    revision: RECRUIT_REQUEST_REVISION,
    requests: planned.sort(byRef),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** The first form rule a request fails, checked field by field against `parseRequestFields` itself. */
function whyNot(candidate: Record<string, unknown>): RequestIssueCode {
  const blank = { storeId: NO_STORE, positionTitle: "x", description: "x", compensationText: "x", positionType: "full_time", headcount: 1,
    periodStart: null, periodEnd: null, payModel: null, gender: "any", location: null, priority: 0, draft: false };
  const fails = (key: string) => parseRequestFields({ ...blank, [key]: candidate[key] }) === undefined;
  if (fails("positionTitle")) return "bad_title";
  if (fails("description")) return "bad_description";
  if (fails("compensationText")) return "bad_compensation";
  if (fails("headcount")) return "bad_headcount";
  if (fails("location")) return "bad_location";
  if (fails("priority")) return "bad_priority";
  return "invalid_fields";
}

/** Counts per code for the receipt: no refs, no text. */
export function requestCounts(plan: RequestPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.requests.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted };
}
