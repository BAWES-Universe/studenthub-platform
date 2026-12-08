// Recruit import C2: which legacy checklist steps were ticked on which request, as immutable history references
// (`recruit_legacy_checklist_ticks`, migration 0710; GPT design agreement on #393 7469765789).
//
// This module is the read and the plan. It writes nothing: the writes go through
// `PostgresRecruitImportStore.importChecklistTicks`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - Legacy marks a step done on a request with a note that names it (`note.request_checklist_uuid`). Only notes that name
//   a step are read, and only three columns of them: the note's uuid, its request and its step.
// - The note's text, type, times and authors are never read: text, type and both times are SensitiveText in the data map,
//   and the authors are legacy staff ids that need identity resolution. A tick carries no name, text, time or author.
// - A tick hangs off the exact imported request and history step this run accepted (their digests). A request or step the
//   run did not accept is held (`unresolved_request`, `unresolved_step`), never guessed; a note naming a step but no
//   request is held (`no_request_ref`).
// - Two notes ticking the same step on one request stay two ticks: nothing is merged.
// - No outbox row, event or notice is made, and a tick is never a native note.
//
// Reports and receipts carry legacy references and rule codes only.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_CHECKLIST_TICK_REVISION = "recruit-checklist-ticks-v1";

/** Text, type, times and authors are deliberately absent. */
export const RECRUIT_CHECKLIST_TICK_COLUMNS = ["note_uuid", "request_uuid", "request_checklist_uuid"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TABLE = "note";
const FILTER = "`request_checklist_uuid` IS NOT NULL";
export function recruitChecklistTickSourceSql(): string {
  if (!NAME.test(TABLE) || !RECRUIT_CHECKLIST_TICK_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_CHECKLIST_TICK_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${TABLE}\` WHERE ${FILTER}`;
}

export type RecruitChecklistTickInputCode = "recruit.read.note_ticks" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitChecklistTickInputError extends Error {
  constructor(readonly code: RecruitChecklistTickInputCode) { super(code); this.name = "RecruitChecklistTickInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(`SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${TABLE}\` WHERE ${FILTER}`, []); } catch { throw new RecruitChecklistTickInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitChecklistTickInputError("recruit.inputIncomplete");
  return n;
}
/**
 * Reads every note that names a step; refuses unless the read has as many rows as the filtered table had before and after
 * it. Equal counts prove cardinality, not an unchanged table: a run is activated only on an immutable source or with
 * snapshot proof.
 */
export async function readRecruitChecklistTickSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitChecklistTickSourceSql(), []); } catch { throw new RecruitChecklistTickInputError("recruit.read.note_ticks"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitChecklistTickInputError("recruit.inputIncomplete");
  return rows;
}

export type ChecklistTickIssueCode = "duplicate_ref"
  /** The note names a step but no request. */
  | "no_request_ref"
  /** The request is not one this run accepted. */
  | "unresolved_request"
  /** The step is absent, unusable or not one this run accepted. */
  | "unresolved_step";
export interface ChecklistTickIssue { readonly legacyRef: string; readonly code: ChecklistTickIssueCode }

export interface ChecklistTickImportRow {
  readonly legacyRef: string;
  /** The legacy note's uuid: the tick's own key. */
  readonly legacyUuid: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly stepUuid: string;
  readonly stepDigest: string;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface ChecklistTickPlan {
  readonly revision: typeof RECRUIT_CHECKLIST_TICK_REVISION;
  readonly ticks: readonly ChecklistTickImportRow[];
  readonly issues: readonly ChecklistTickIssue[];
  /** Rows whose note uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}
/** Legacy uuid to the digest this run accepted it with. */
export type ChecklistTickParents = ReadonlyMap<string, string>;

export const checklistTickRef = (uuid: string) => `rt:${uuid}`;
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** Maps every note that names a step to a tick on the exact request and step this run accepted. */
export function planChecklistTicks(rows: readonly Row[], requests: ChecklistTickParents, steps: ChecklistTickParents): ChecklistTickPlan {
  const issues: ChecklistTickIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.note_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  const refs: string[] = [];
  const ticks: ChecklistTickImportRow[] = [];
  const report = (legacyRef: string, code: ChecklistTickIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = checklistTickRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const stepUuid = rawRef(row.request_checklist_uuid);
    const stepDigest = stepUuid === undefined ? undefined : steps.get(stepUuid);
    if (stepUuid === undefined || stepDigest === undefined) return report(ref, "unresolved_step");
    const requestUuid = rawRef(row.request_uuid);
    if (requestUuid === undefined) return report(ref, "no_request_ref");
    const requestDigest = requests.get(requestUuid);
    if (requestDigest === undefined) return report(ref, "unresolved_request");
    const base = { legacyRef: ref, legacyUuid: uuid, requestUuid, requestDigest, stepUuid, stepDigest };
    ticks.push({ ...base, digest: digestOf({ revision: RECRUIT_CHECKLIST_TICK_REVISION, ...base }) });
  });
  return Object.freeze({ revision: RECRUIT_CHECKLIST_TICK_REVISION, ticks: Object.freeze(ticks), issues: Object.freeze(issues), unaccounted, legacyRefs: Object.freeze(refs.sort()) });
}

/** Counts by rule code: what a receipt may carry. */
export function checklistTickCounts(plan: ChecklistTickPlan): Readonly<Record<string, number>> {
  const counts: Record<string, number> = { planned: plan.ticks.length, unaccounted: plan.unaccounted };
  for (const i of plan.issues) counts[i.code] = (counts[i.code] ?? 0) + 1;
  return Object.freeze(counts);
}
