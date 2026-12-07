// Recruit import C1: the legacy request checklist planned as inert history references (`recruit_checklist_items`,
// migration 0452; history steps 0468; GPT design agreement on #393 7469765789).
//
// This module is the read and the plan. It writes nothing: the writes go through
// `PostgresRecruitImportStore.importChecklist`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - Legacy keeps one admin-managed list of steps (`request_checklist`); a step is done on a request once a note names it
//   (`note.request_checklist_uuid`, a later slice). This slice stages only the steps, so imported ticks have something to
//   name.
// - The labels are never read: `status_name` and `status_name_ar` are SensitiveText in the data map, so they are not in
//   the column list, and nothing selects, copies, hashes or logs them. An imported step carries a deterministic bilingual
//   placeholder keyed by its source uuid, so two steps stay apart even where legacy gave them one sort order. Real
//   staff-facing labels need an owner-approved uuid-to-label mapping before any adoption.
// - `sort_order` is not read either (the data map asks for semantic review before import); an imported step is ordered by
//   nothing and shown by its placeholder.
// - Legacy's required flag goes through an explicit map (0 no, 1 yes); anything else, absent included, is held
//   (`unmapped_required`). It is kept as `legacyRequired` only: an imported step is never a required step here.
// - Legacy's times are kept as Asia/Kuwait instants; a creation time missing, or any time malformed, holds the step.
// - An imported step is history (status 'history'): never active, never required, never in the native catalogue, its
//   progress or its forms, and read-only by any writer.
// - No outbox row, event or notice is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_CHECKLIST_REVISION = "recruit-checklist-v1";

/** The labels (`status_name`, `status_name_ar`) and `sort_order` are deliberately absent. */
export const RECRUIT_CHECKLIST_COLUMNS = ["request_checklist_uuid", "is_require", "created_at", "updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TABLE = "request_checklist";
export function recruitChecklistSourceSql(): string {
  if (!NAME.test(TABLE) || !RECRUIT_CHECKLIST_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_CHECKLIST_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${TABLE}\``;
}

export type RecruitChecklistInputCode = "recruit.read.request_checklist" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitChecklistInputError extends Error {
  constructor(readonly code: RecruitChecklistInputCode) { super(code); this.name = "RecruitChecklistInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(`SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${TABLE}\``, []); } catch { throw new RecruitChecklistInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitChecklistInputError("recruit.inputIncomplete");
  return n;
}
/**
 * Reads the table whole; refuses unless the read has as many rows as the table had before and after it. Equal counts
 * prove cardinality, not an unchanged table: a run is activated only on an immutable source or with snapshot proof.
 */
export async function readRecruitChecklistSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitChecklistSourceSql(), []); } catch { throw new RecruitChecklistInputError("recruit.read.request_checklist"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitChecklistInputError("recruit.inputIncomplete");
  return rows;
}

export type ChecklistIssueCode = "duplicate_ref"
  /** A required flag outside legacy's 0 or 1, absent included. */
  | "unmapped_required"
  /** Creation missing, or any time malformed. */
  | "bad_timestamp"
  /** Two steps whose placeholders would read the same: both held. */
  | "duplicate_placeholder";
export interface ChecklistIssue { readonly legacyRef: string; readonly code: ChecklistIssueCode }

export interface ChecklistImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  /** Deterministic placeholders keyed by the source uuid; never legacy's label. */
  readonly nameEn: string;
  readonly nameAr: string;
  /** Legacy's own required flag: history only, never a required step here. */
  readonly legacyRequired: boolean;
  /** Legacy's times as Asia/Kuwait instants; no update recorded stays null. */
  readonly createdAt: string;
  readonly legacyUpdatedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface ChecklistPlan {
  readonly revision: typeof RECRUIT_CHECKLIST_REVISION;
  readonly steps: readonly ChecklistImportRow[];
  readonly issues: readonly ChecklistIssue[];
  /** Rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const checklistRef = (uuid: string) => `rc:${uuid}`;
/** The short key a placeholder carries: from the source uuid only. */
export const checklistPlaceholderKey = (uuid: string) => createHash("sha256").update(`recruit-checklist:${uuid}`).digest("hex").slice(0, 12);
export const checklistPlaceholderEn = (uuid: string) => `Legacy step ${checklistPlaceholderKey(uuid)}`;
export const checklistPlaceholderAr = (uuid: string) => `خطوة من النظام السابق ${checklistPlaceholderKey(uuid)}`;

const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
const legacyTime = (v: unknown): string | null | undefined => absent(v) ? null : kuwaitInstant(v) ?? undefined;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const REQUIRED: Readonly<Record<string, boolean>> = { "0": false, "1": true };
const required = (v: unknown): boolean | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : typeof v === "boolean" ? (v ? "1" : "0") : "";
  return Object.hasOwn(REQUIRED, s) ? REQUIRED[s] : undefined;
};

/** Maps every legacy step to an inert history reference with a placeholder name. */
export function planChecklist(rows: readonly Row[]): ChecklistPlan {
  const issues: ChecklistIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.request_checklist_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  const refs: string[] = [];
  const planned: ChecklistImportRow[] = [];
  const report = (legacyRef: string, code: ChecklistIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = checklistRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const legacyRequired = required(row.is_require);
    if (legacyRequired === undefined) return report(ref, "unmapped_required");
    const createdAt = legacyTime(row.created_at), legacyUpdatedAt = legacyTime(row.updated_at);
    if (!createdAt || legacyUpdatedAt === undefined) return report(ref, "bad_timestamp");
    const base = { legacyRef: ref, legacyUuid: uuid, nameEn: checklistPlaceholderEn(uuid), nameAr: checklistPlaceholderAr(uuid), legacyRequired, createdAt, legacyUpdatedAt };
    planned.push({ ...base, digest: digestOf({ revision: RECRUIT_CHECKLIST_REVISION, ...base }) });
  });
  // Placeholders must stay apart: any two that would read the same are both held.
  const byName = new Map<string, number>();
  for (const s of planned) byName.set(s.nameEn, (byName.get(s.nameEn) ?? 0) + 1);
  const steps = planned.filter((s) => {
    if (byName.get(s.nameEn)! > 1) { report(s.legacyRef, "duplicate_placeholder"); return false; }
    return true;
  });
  return Object.freeze({ revision: RECRUIT_CHECKLIST_REVISION, steps: Object.freeze(steps), issues: Object.freeze(issues), unaccounted, legacyRefs: Object.freeze(refs.sort()) });
}

/** Counts by rule code: what a receipt may carry. */
export function checklistCounts(plan: ChecklistPlan): Readonly<Record<string, number>> {
  const counts: Record<string, number> = { planned: plan.steps.length, unaccounted: plan.unaccounted };
  for (const i of plan.issues) counts[i.code] = (counts[i.code] ?? 0) + 1;
  return Object.freeze(counts);
}

/** The steps this plan accepted: legacy uuid to the step's digest (for imported ticks, a later slice). */
export function checklistParents(steps: readonly ChecklistImportRow[]): ReadonlyMap<string, string> {
  return new Map(steps.map((s) => [s.legacyUuid, s.digest]));
}
