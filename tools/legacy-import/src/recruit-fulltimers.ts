// Recruit import, first slice: legacy full-timers (people looking for full-time work with no
// StudentHub account) planned for the recruit lane's `recruit_fulltimers` (migration 0457).
//
// This module is the read, the catalogue lookups and the plan. It writes nothing: the write goes
// through a recruit-lane import store that does not exist yet. Until then the plan is tested on
// synthetic rows only, and no run reads a legacy copy.
//
// - The read: `fulltimer`, `fulltimer_tags`, `fulltimer_skill` and `fulltimer_experience`, each
//   counted before and after one fixed-column read (`recruit.inputIncomplete`).
// - Fields go through the recruit lane's own form rules (`parseFulltimer`), so an imported record
//   is one staff could have saved. A record that fails them is reported with a rule code, never
//   repaired or half imported.
// - Nationality, country, university and area resolve through the M-4 catalogue id map; an id the
//   map does not hold is reported (`no_catalogue_item`), never dropped to empty.
// - Legacy refused a second full-timer with the same name or phone, and so does the target
//   (`recruit_fulltimers_name_key`, `recruit_fulltimers_phone_key`): records sharing either are all
//   reported, and staff decide which one stands.
//
// Reports and receipts carry legacy references and rule codes only: no name, phone, email, salary
// or CV path. Nothing here sends a notice.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { kuwaitInstant } from "./m4-catalogue.js";
import { fulltimerNameKey, normalizePhone, parseFulltimer, type FulltimerFields } from "../../../packages/recruit/src/fulltimers.js";
import { legacyFulltimerGender, legacyYesNo } from "../../../packages/recruit/src/legacy-maps.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const RECRUIT_FULLTIMER_REVISION = "recruit-fulltimers-v1";

export const RECRUIT_FULLTIMER_SOURCES = {
  fulltimer: ["fulltimer_uuid", "fulltimer_name", "fulltimer_phone", "fulltimer_email", "nationality_id", "country_id", "university_id",
    "fulltimer_area_uuid", "fulltimer_latitude", "fulltimer_longitude", "fulltimer_gender", "fulltimer_birth_date", "fulltimer_employed",
    "fulltimer_driving_license", "fulltimer_current_salary", "fulltimer_expected_salary", "currency_code", "fulltimer_pdf_cv",
    "fulltimer_created_datetime", "fulltimer_updated_datetime"],
  fulltimer_tags: ["fulltimer_tags_id", "fulltimer_uuid", "tag"],
  fulltimer_skill: ["fulltimer_skill_id", "fulltimer_uuid", "skill", "deleted"],
  fulltimer_experience: ["fulltimer_experience_id", "fulltimer_uuid", "experience", "deleted"],
} as const satisfies Record<string, readonly string[]>;
export type RecruitFulltimerTable = keyof typeof RECRUIT_FULLTIMER_SOURCES;
export type RecruitFulltimerSources = Readonly<Record<RecruitFulltimerTable, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function recruitFulltimerSourceSql(table: RecruitFulltimerTable): string {
  const columns = RECRUIT_FULLTIMER_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("recruit.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}
const countSql = (table: RecruitFulltimerTable) => `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``;

export type RecruitInputCode = `recruit.read.${RecruitFulltimerTable}` | "recruit.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitInputError extends Error {
  constructor(readonly code: RecruitInputCode) { super(code); this.name = "RecruitInputError"; }
}

async function count(reader: LegacyReader, table: RecruitFulltimerTable): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(countSql(table), []); } catch { throw new RecruitInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitInputError("recruit.inputIncomplete");
  return n;
}

/** Reads the four tables whole; refuses unless each read is its whole table, unchanged during the read. */
export async function readRecruitFulltimerSources(reader: LegacyReader): Promise<RecruitFulltimerSources> {
  const out = {} as Record<RecruitFulltimerTable, readonly Row[]>;
  for (const table of Object.keys(RECRUIT_FULLTIMER_SOURCES) as RecruitFulltimerTable[]) {
    const before = await count(reader, table);
    try { out[table] = await reader.rows(recruitFulltimerSourceSql(table), []); } catch { throw new RecruitInputError(`recruit.read.${table}`); }
    const after = await count(reader, table);
    if (out[table].length !== before || after !== before) throw new RecruitInputError("recruit.inputIncomplete");
  }
  return out;
}

// --- Lookups -----------------------------------------------------------------------------------

/** The legacy catalogue tables a full-timer names, as the M-4 catalogue import keyed them. */
export type FulltimerCatalogueTable = "country" | "university" | "area";
/** `<legacy table>:<legacy id>` to the platform catalogue item. */
export type CatalogueMap = ReadonlyMap<string, string>;
export const catalogueKey = (table: FulltimerCatalogueTable, legacyId: string) => `${table}:${legacyId}`;

/** The M-4 catalogue map; a merged item's map already names the item it was merged into. */
export const CATALOGUE_MAP_SQL = `SELECT legacy_table, legacy_id, platform_id FROM legacy_id_maps
  WHERE entity = 'catalogue_item' AND legacy_table = ANY($1::text[]) AND legacy_id = ANY($2::text[]) ORDER BY legacy_table, legacy_id`;

/** As the M-4 catalogue import reads ids, so keys match its map. */
const CATALOGUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const catalogueId = (v: unknown): string | undefined => {
  const t = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  return CATALOGUE_ID.test(t) ? t : undefined;
};
/** Legacy writes 0 or empty for "none" in these id columns. */
const none = (v: unknown) => v === null || v === undefined || v === "" || v === 0 || v === "0";

/** Every catalogue id the plan will look up. */
export function fulltimerLookupIds(sources: RecruitFulltimerSources): readonly { readonly table: FulltimerCatalogueTable; readonly legacyId: string }[] {
  const keys = new Map<string, { table: FulltimerCatalogueTable; legacyId: string }>();
  for (const row of sources.fulltimer) {
    for (const [table, column] of CATALOGUE_COLUMNS) {
      const id = none(row[column]) ? undefined : catalogueId(row[column]);
      if (id) keys.set(catalogueKey(table, id), { table, legacyId: id });
    }
  }
  return [...keys.values()].sort((a, b) => catalogueKey(a.table, a.legacyId).localeCompare(catalogueKey(b.table, b.legacyId)));
}
type CatalogueField = "nationalityId" | "countryId" | "universityId" | "areaId";
const CATALOGUE_COLUMNS: readonly (readonly [FulltimerCatalogueTable, string, CatalogueField])[] = [
  ["country", "nationality_id", "nationalityId"], ["country", "country_id", "countryId"], ["university", "university_id", "universityId"], ["area", "fulltimer_area_uuid", "areaId"],
];

// --- Plan --------------------------------------------------------------------------------------

export type FulltimerIssueCode = "duplicate_ref"
  /** The record fails a rule of the recruit lane's form; the code names the first one found. */
  | "no_name" | "bad_phone" | "bad_email" | "bad_birth_date" | "bad_location" | "unmapped_gender" | "unmapped_employed" | "unmapped_driving_licence" | "bad_currency"
  /** A list over its item limit (tags 30, skills 50, experience 30). */
  | "too_many_list_items"
  /** A list item the form refuses (too long, control characters), or one that is not non-blank text (null, a number, blank). */
  | "bad_list_item"
  /** A skill or experience row whose `deleted` flag is neither live (0) nor deleted (1): the owner is held. */
  | "bad_list_deleted"
  | "invalid_fields"
  /** A created or updated time that is present but zero, ambiguous or malformed (none stays unknown). */
  | "bad_timestamp"
  /** A nationality, country, university or area id the M-4 catalogue map does not hold. */
  | "no_catalogue_item"
  /** Two or more records with one name or one phone: the target, as legacy, holds one of each. */
  | "duplicate_name" | "duplicate_phone";
export interface FulltimerIssue { readonly legacyRef: string; readonly code: FulltimerIssueCode }

export interface FulltimerImportRow {
  readonly legacyRef: string;
  readonly legacyUuid: string;
  readonly fields: FulltimerFields;
  readonly nameKey: string;
  /** Legacy times as Asia/Kuwait instants; null where legacy has none. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** Over everything above: a re-run with the same digest writes nothing. */
  readonly digest: string;
}
export interface FulltimerPlan {
  readonly revision: typeof RECRUIT_FULLTIMER_REVISION;
  readonly fulltimers: readonly FulltimerImportRow[];
  readonly issues: readonly FulltimerIssue[];
  /** Full-timer rows whose uuid is not usable, and list rows naming no usable or known full-timer: counted only. */
  readonly unaccounted: { readonly fulltimers: number; readonly listRows: number };
  /** Soft-deleted skill and experience rows, left out as legacy's own form leaves them out. */
  readonly listRowsDeleted: number;
  readonly legacyRefs: readonly string[];
}

export const fulltimerRef = (uuid: string) => `ft:${uuid}`;
const RAW_REF = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const rawRef = (v: unknown): string | undefined => typeof v === "string" && RAW_REF.test(v.trim()) ? v.trim() : undefined;
const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** A legacy date column: a real `YYYY-MM-DD` (a datetime's date part), or null for empty and legacy's zero date. */
const legacyDate = (v: unknown): string | null | undefined => {
  if (v === null || v === undefined || v === "") return null;
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}:\d{2})?$/.exec(v.trim()) : null;
  if (!m) return undefined;
  return m[1] === "0000-00-00" ? null : m[1];
};
const smallInt = (v: unknown): number | null | undefined =>
  v === null || v === undefined || v === "" ? null : typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d{1,3}$/.test(v.trim()) ? Number(v) : undefined;
/** `fulltimer_employed`, a Yii boolean column: 0 no, 1 yes, empty unknown; anything else is not mapped. */
const legacyEmployed = (v: unknown): { readonly value: boolean | null } | undefined =>
  v === null || v === undefined || v === "" ? { value: null } : v === 1 || v === "1" || v === true ? { value: true } : v === 0 || v === "0" || v === false ? { value: false } : undefined;
/** A legacy datetime as a Kuwait instant; null when legacy has none; undefined when present but not one wall time. */
const legacyTime = (v: unknown): string | null | undefined => v === null || v === undefined || v === "" ? null : kuwaitInstant(v) ?? undefined;
const textOrNull = (v: unknown) => v === null || v === undefined ? null : typeof v === "number" ? String(v) : v;
/** A skill or experience row's `deleted` flag: live, deleted, or unknown (held, never guessed). */
const listState = (v: unknown): "live" | "deleted" | "unknown" =>
  v === 0 || v === "0" || v === false ? "live" : v === 1 || v === "1" || v === true ? "deleted" : "unknown";
/** The identity keys legacy and the target's unique indexes hold one of each, read before any other rule. */
const rawNameKey = (v: unknown) => typeof v === "string" && v.trim() ? fulltimerNameKey(v) : null;
const rawPhoneKey = (v: unknown) => typeof v === "string" || typeof v === "number" ? normalizePhone(String(v)) ?? null : null;

/** Maps every full-timer through the recruit lane's form rules, with lists and catalogue items resolved. */
export function planFulltimers(sources: RecruitFulltimerSources, catalogue: CatalogueMap, today: string): FulltimerPlan {
  const issues: FulltimerIssue[] = [];
  const unaccounted = { fulltimers: 0, listRows: 0 };
  let listRowsDeleted = 0;

  const uuids = sources.fulltimer.map((r) => rawRef(r.fulltimer_uuid));
  const seen = new Map<string, number>();
  for (const u of uuids) if (u) seen.set(u, (seen.get(u) ?? 0) + 1);
  const known = new Set([...seen.keys()]);

  // Lists by full-timer, in legacy id order so the stored order is stable.
  const badDeleted = new Set<string>(), badItem = new Set<string>();
  const lists = { tags: new Map<string, string[]>(), skills: new Map<string, string[]>(), experience: new Map<string, string[]>() };
  const collect = (rows: readonly Row[], idKey: string, valueKey: string, into: Map<string, string[]>, soft: boolean) => {
    const ordered = [...rows].sort((a, b) => String(a[idKey]).localeCompare(String(b[idKey]), "en", { numeric: true }));
    for (const row of ordered) {
      const owner = rawRef(row.fulltimer_uuid);
      if (!owner || !known.has(owner)) { unaccounted.listRows++; continue; }
      if (soft) {
        const state = listState(row.deleted);
        if (state === "unknown") { badDeleted.add(owner); continue; }
        if (state === "deleted") { listRowsDeleted++; continue; }
      }
      // A live item must be non-blank text: a null, a number or a blank is held, never coerced or dropped.
      const value = row[valueKey];
      if (typeof value !== "string" || !value.trim()) { badItem.add(owner); continue; }
      into.set(owner, [...(into.get(owner) ?? []), value]);
    }
  };
  collect(sources.fulltimer_tags, "fulltimer_tags_id", "tag", lists.tags, false);
  collect(sources.fulltimer_skill, "fulltimer_skill_id", "skill", lists.skills, true);
  collect(sources.fulltimer_experience, "fulltimer_experience_id", "experience", lists.experience, true);

  // One name and one phone per record, as legacy and the target's unique indexes hold. Sharers are found on the
  // raw identity before any other rule, so a sharer that also fails a rule is still reported, and all are held.
  const shared = new Set<string>();
  const sharers = (key: (row: Row) => string | null, code: FulltimerIssueCode) => {
    // Every row counts toward a key, a shared or unusable uuid included, so it still makes the others sharers.
    // It is reported by its own rule (`duplicate_ref`, or `unaccounted` with no usable uuid), not again here.
    const keyed = sources.fulltimer.map((row, i) => ({ uuid: uuids[i], k: key(row) }));
    const n = new Map<string, number>();
    for (const { k } of keyed) if (k !== null) n.set(k, (n.get(k) ?? 0) + 1);
    for (const { uuid, k } of keyed) if (uuid && seen.get(uuid) === 1 && k !== null && n.get(k)! > 1) { issues.push({ legacyRef: fulltimerRef(uuid), code }); shared.add(uuid); }
  };
  sharers((row) => rawNameKey(row.fulltimer_name), "duplicate_name");
  sharers((row) => rawPhoneKey(row.fulltimer_phone), "duplicate_phone");

  const planned: FulltimerImportRow[] = [];
  const refs: string[] = [];
  sources.fulltimer.forEach((row, i) => {
    const uuid = uuids[i];
    if (!uuid) { unaccounted.fulltimers++; return; }
    const ref = fulltimerRef(uuid);
    refs.push(ref);
    const report = (code: FulltimerIssueCode) => { issues.push({ legacyRef: ref, code }); };
    if (seen.get(uuid)! > 1) return report("duplicate_ref");
    if (badDeleted.has(uuid)) return report("bad_list_deleted");
    if (badItem.has(uuid)) return report("bad_list_item");

    const refsOut: Partial<Record<CatalogueField, string | null>> = {};
    for (const [table, column, field] of CATALOGUE_COLUMNS) {
      if (none(row[column])) { refsOut[field] = null; continue; }
      const id = catalogueId(row[column]), item = id ? catalogue.get(catalogueKey(table, id)) : undefined;
      if (!item) return report("no_catalogue_item");
      refsOut[field] = item;
    }
    const gender = legacyFulltimerGender(smallInt(row.fulltimer_gender) ?? null);
    if (smallInt(row.fulltimer_gender) === undefined || gender.kind === "unmapped") return report("unmapped_gender");
    // Legacy Fulltimer.php: employed is a Yii boolean (0 no, 1 yes); the driving licence is an enum (1 yes, 2 no).
    const employed = legacyEmployed(row.fulltimer_employed);
    if (employed === undefined) return report("unmapped_employed");
    const licenceRaw = smallInt(row.fulltimer_driving_license), licence = licenceRaw === undefined ? undefined : legacyYesNo(licenceRaw);
    if (!licence || licence.kind === "unmapped") return report("unmapped_driving_licence");
    const birthDate = legacyDate(row.fulltimer_birth_date);
    if (birthDate === undefined) return report("bad_birth_date");
    // Legacy times: none (null or empty) stays unknown; a zero, ambiguous or malformed value holds the record (data map: HOLD).
    const createdAt = legacyTime(row.fulltimer_created_datetime), updatedAt = legacyTime(row.fulltimer_updated_datetime);
    if (createdAt === undefined || updatedAt === undefined) return report("bad_timestamp");

    const candidate = {
      name: textOrNull(row.fulltimer_name), phone: textOrNull(row.fulltimer_phone), email: textOrNull(row.fulltimer_email),
      ...refsOut, latitude: textOrNull(row.fulltimer_latitude), longitude: textOrNull(row.fulltimer_longitude),
      gender: gender.value, birthDate, employed: employed.value, drivingLicence: licence.value,
      currentSalary: textOrNull(row.fulltimer_current_salary), expectedSalary: textOrNull(row.fulltimer_expected_salary),
      currencyCode: textOrNull(row.currency_code) ?? "", tags: lists.tags.get(uuid) ?? [], skills: lists.skills.get(uuid) ?? [],
      experience: lists.experience.get(uuid) ?? [], cvReference: textOrNull(row.fulltimer_pdf_cv),
    };
    const fields = parseFulltimer(candidate, today);
    if (!fields) return report(whyNot(candidate, today));
    if (shared.has(uuid)) return;
    const body = { legacyRef: ref, legacyUuid: uuid, fields, nameKey: fulltimerNameKey(fields.name),
      createdAt, updatedAt };
    planned.push({ ...body, digest: digestOf(body) });
  });

  const byRef = <T extends { legacyRef: string }>(a: T, b: T) => a.legacyRef.localeCompare(b.legacyRef);
  return {
    revision: RECRUIT_FULLTIMER_REVISION,
    fulltimers: planned.sort(byRef),
    issues: issues.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef) || a.code.localeCompare(b.code)),
    unaccounted, listRowsDeleted, legacyRefs: refs.sort(),
  };
}

/** The first form rule a record fails, checked field by field against `parseFulltimer` itself. */
function whyNot(candidate: Record<string, unknown>, today: string): FulltimerIssueCode {
  const blank = { name: "x", phone: null, email: null, nationalityId: null, countryId: null, areaId: null, universityId: null, latitude: null, longitude: null,
    gender: null, birthDate: null, employed: null, drivingLicence: null, currentSalary: null, expectedSalary: null, currencyCode: "KWD", tags: [], skills: [], experience: [], cvReference: null };
  const fails = (keys: readonly string[]) => parseFulltimer({ ...blank, ...Object.fromEntries(keys.map((k) => [k, candidate[k]])) }, today) === undefined;
  if (fails(["name"])) return "no_name";
  if (fails(["phone"])) return "bad_phone";
  if (fails(["email"])) return "bad_email";
  if (fails(["birthDate"])) return "bad_birth_date";
  if (fails(["latitude", "longitude"])) return "bad_location";
  if (fails(["currencyCode"])) return "bad_currency";
  // An item the form refuses on its own is a bad item; a list whose items all pass is over its count.
  for (const k of ["tags", "skills", "experience"]) {
    const items = candidate[k];
    if (!Array.isArray(items)) { if (fails([k])) return "bad_list_item"; continue; }
    if (items.some((item) => parseFulltimer({ ...blank, [k]: [item] }, today) === undefined)) return "bad_list_item";
    if (fails([k])) return "too_many_list_items";
  }
  return "invalid_fields";
}

/** Counts per code for the receipt: no refs, no names. */
export function fulltimerCounts(plan: FulltimerPlan): { readonly planned: number; readonly issues: Readonly<Record<string, number>>; readonly unaccounted: FulltimerPlan["unaccounted"]; readonly listRowsDeleted: number } {
  const issues: Record<string, number> = {};
  for (const i of plan.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return { planned: plan.fulltimers.length, issues: Object.fromEntries(Object.entries(issues).sort(([a], [b]) => a.localeCompare(b))), unaccounted: plan.unaccounted, listRowsDeleted: plan.listRowsDeleted };
}
