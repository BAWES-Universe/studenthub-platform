// Recruit import, R4: legacy invitations planned as read-only invitation history (`recruit_invitations`, migration
// 0453; legacy keys 0460; imported history read-only 0462; digest and legacy status 0464).
//
// This module is the read, the person lookup and the plan. It writes nothing: the write goes through
// `PostgresRecruitImportStore.importInvitations`. It is tested on synthetic rows only, and no run reads a legacy copy.
//
// - The read: `invitation`, counted before and after one fixed-column read (`recruit.inputIncomplete`). Equal counts
//   prove the read has the table's row count, not that the table was unchanged: a run is activated only on an
//   immutable source or with snapshot proof. Who created or updated the row (legacy staff and company ids), the
//   email-seen time, the story and the job interest are not read.
// - Status goes through the recruit lane's `legacyInvitationStatus`: 1 is sent, or seen once `invitation_seen_in` is
//   set; 2 declined; 3 accepted. Any other value is reported, never guessed.
// - Times are legacy's own, as Asia/Kuwait instants: created from `invitation_created_at` (required), seen from
//   `invitation_app_seen_at` where set, and an answer (accepted or declined) from `invitation_updated_at`, the only
//   answer time legacy has. A required time that is missing or malformed holds the row (`bad_timestamp`).
// - The person comes through the sign-in link (`legacy_account_links`); the request must be one this run accepted (the R1 plan), and its
//   digest goes with the row so the store binds the invitation to that exact request.
// - Every member of a group that would be one invitation (the same request and person) is held
//   (`duplicate_invitation`), and no member wins by date; a row whose own ref is unusable or shared counts too.
// - No outbox row, event, notice or card is made.
//
// Reports and receipts carry legacy references and rule codes only: no name or text. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { legacyInvitationStatus } from "../../../packages/recruit/src/legacy-maps.js";
import type { InvitationStatus } from "../../../packages/recruit/src/invitations.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_INVITATION_REVISION = "recruit-invitations-v1";

export const RECRUIT_INVITATION_COLUMNS = ["invitation_uuid", "request_uuid", "candidate_id", "invitation_status", "invitation_seen_in",
  "invitation_app_seen_at", "invitation_created_at", "invitation_updated_at"] as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitInvitationSourceSql(): string {
  if (!RECRUIT_INVITATION_COLUMNS.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${RECRUIT_INVITATION_COLUMNS.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`invitation\``;
}
const COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `invitation`";

export type RecruitInvitationInputCode = "recruit.read.invitation" | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitInvitationInputError extends Error {
  constructor(readonly code: RecruitInvitationInputCode) { super(code); this.name = "RecruitInvitationInputError"; }
}

async function count(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(COUNT_SQL, []); } catch { throw new RecruitInvitationInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitInvitationInputError("recruit.inputIncomplete");
  return n;
}

/** Reads `invitation` whole; refuses unless the read has as many rows as the table had before and after it (cardinality, not a snapshot). */
export async function readRecruitInvitationSources(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await count(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(recruitInvitationSourceSql(), []); } catch { throw new RecruitInvitationInputError("recruit.read.invitation"); }
  const after = await count(reader);
  if (rows.length !== before || after !== before) throw new RecruitInvitationInputError("recruit.inputIncomplete");
  return rows;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the platform person (principal). */
export type InvitationPersonMap = ReadonlyMap<string, string>;
/** A legacy candidate maps to a principal only through `legacy_account_links`, the link the person made by signing in (or staff made),
 * one per candidate and one per principal (0215), as M-5 does. M-1's `person_snapshot` map names the legacy id, not a person. */
export const INVITATION_PERSON_MAP_SQL = `SELECT legacy_candidate_id AS legacy_id, principal_id FROM legacy_account_links
  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id`;
/** The requests this run accepted: legacy uuid to the digest the R1 plan wrote. */
export type InvitationParents = ReadonlyMap<string, string>;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return LEGACY_ID.test(s) ? s : undefined;
};
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const absent = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Every candidate id the plan will look up. */
export function invitationCandidateIds(rows: readonly Row[]): readonly string[] {
  return [...new Set(rows.map((r) => legacyId(r.candidate_id)).filter((id): id is string => id !== undefined))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// --- Plan --------------------------------------------------------------------------------------

export type InvitationIssueCode = "duplicate_ref"
  /** No candidate, or a malformed one. */
  | "bad_subject"
  /** A request this run did not accept (absent, refused or held in the R1 plan). */
  | "no_request"
  /** A candidate with no sign-in link (`legacy_account_links`). */
  | "no_person"
  /** One of several invitations of the same person to the same request: all are held. */
  | "duplicate_invitation"
  /** A status outside legacy's own constants, or a malformed seen marker. */
  | "unmapped_status"
  /** A required time (creation; the answer time of an answered invitation) missing, or any time malformed. */
  | "bad_timestamp";
export interface InvitationIssue { readonly legacyRef: string; readonly code: InvitationIssueCode }

export type ImportedInvitationStatus = Extract<InvitationStatus, "sent" | "seen" | "accepted" | "declined">;
export interface InvitationImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly requestUuid: string;
  /** The digest the R1 plan wrote for the request: the invitation binds to that exact request. */
  readonly requestDigest: string;
  readonly principalId: string;
  readonly status: ImportedInvitationStatus;
  readonly legacyStatus: 1 | 2 | 3;
  /** Legacy's times as Asia/Kuwait instants. */
  readonly createdAt: string;
  readonly seenAt: string | null;
  /** Set exactly when the status is accepted or declined. */
  readonly answeredAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface InvitationPlan {
  readonly revision: typeof RECRUIT_INVITATION_REVISION;
  readonly invitations: readonly InvitationImportRow[];
  readonly issues: readonly InvitationIssue[];
  /** Invitation rows whose uuid is not usable: counted only. */
  readonly unaccounted: number;
  readonly legacyRefs: readonly string[];
}

export const invitationRef = (uuid: string) => `iv:${uuid}`;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
const legacyInt = (v: unknown): number | undefined =>
  typeof v === "number" ? (Number.isSafeInteger(v) ? v : undefined) : typeof v === "string" && /^-?\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : undefined;

/** Maps every invitation to read-only history on a request this run accepted. */
export function planInvitations(rows: readonly Row[], people: InvitationPersonMap, requests: InvitationParents): InvitationPlan {
  const issues: InvitationIssue[] = [];
  let unaccounted = 0;
  const uuids = rows.map((r) => rawRef(r.invitation_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);

  // First pass: every row's request and person, or the first reason it has none. Rows whose own ref is unusable or
  // shared resolve too, so such a row still holds the invitation it would share: no peer wins in its place.
  type Resolved = { requestUuid: string; requestDigest: string; principalId: string; key: string };
  const resolve = (row: Row): Resolved | InvitationIssueCode => {
    const candidate = absent(row.candidate_id) ? undefined : legacyId(row.candidate_id);
    if (!candidate) return "bad_subject";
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
  const planned: InvitationImportRow[] = [];
  const report = (legacyRef: string, code: InvitationIssueCode) => { issues.push({ legacyRef, code }); };
  rows.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted++; return; }
    const ref = invitationRef(uuid);
    refs.push(ref);
    if (seen.get(uuid)! > 1) return report(ref, "duplicate_ref");
    const r = resolutions[i]!;
    if (typeof r === "string") return report(ref, r);
    if (perKey.get(r.key)! > 1) return report(ref, "duplicate_invitation");
    const raw = legacyInt(row.invitation_status);
    const seenIn = absent(row.invitation_seen_in) ? null : legacyInt(row.invitation_seen_in);
    if (raw === undefined || seenIn === undefined) return report(ref, "unmapped_status");
    const mapped = legacyInvitationStatus(raw, seenIn !== null);
    if (mapped.kind === "unmapped" || mapped.value === "withdrawn") return report(ref, "unmapped_status");
    const status = mapped.value as ImportedInvitationStatus;
    const createdAt = legacyTime(row.invitation_created_at);
    const seenAt = legacyTime(row.invitation_app_seen_at);
    const updatedAt = legacyTime(row.invitation_updated_at);
    const answered = status === "accepted" || status === "declined";
    if (!createdAt || seenAt === undefined || updatedAt === undefined || (answered && !updatedAt)) return report(ref, "bad_timestamp");
    const body = { legacyRef: ref, legacyUuid: uuid, requestUuid: r.requestUuid, requestDigest: r.requestDigest, principalId: r.principalId,
      status, legacyStatus: raw as 1 | 2 | 3, createdAt, seenAt, answeredAt: answered ? updatedAt : null };
    planned.push({ ...body, digest: digestOf(body) });
  });

  return {
    revision: RECRUIT_INVITATION_REVISION,
    invitations: planned.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, legacyRefs: refs.sort(),
  };
}

/** Counts per code for the receipt: no refs, no text. */
export function invitationCounts(plan: InvitationPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: number } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.invitations.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted };
}

/** The requests an invitation plan binds to, from the R1 request plan of the same run. */
export function invitationParents(requests: readonly { readonly legacyUuid: string; readonly digest: string }[]): InvitationParents {
  return new Map(requests.map((r) => [r.legacyUuid, r.digest]));
}
