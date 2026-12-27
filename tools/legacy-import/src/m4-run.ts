// M-4 end to end: reads the refreshed legacy copy, maps every M-4 table, and (in write mode)
// imports them in dependency order: catalogues, companies, brand links, stores, contacts, legacy access, then
// M-1's people snapshots and their staged contact values (phone, handle, civil ID, verified
// address HMAC). Each
// step uses its own import store, so the M-4 contract holds per step (id map, digest conflicts,
// savepoints, batch lock). The report carries table names, legacy ids, rule codes, counts and
// digests only: no names, emails, phones or other legacy values. Read-only against legacy.

import { createHmac } from "node:crypto";
import { mapLegacyAccess } from "./m4-access-offers.js";
import { LEGACY_CATALOGUE_TABLES, legacyId as catalogueId, mapLegacyCatalogue, type LegacyCatalogueTable } from "./m4-catalogue.js";
import { COMPANY_SNAPSHOT_COLUMNS, legacyId as companyId, mapLegacyCompanies } from "./m4-organizations.js";
import { integerId as storeId, mapLegacyBrandLinks, mapLegacyStores } from "./m4-stores.js";
import { key as contactKey, mapLegacyContacts } from "./m4-contacts.js";
import { M1_MAPPER_REVISION, M1_SOURCES, legacyId as candidateId, mapLegacyCandidates } from "./m1-people.js";
import { M1_CONTACT_MAPPER_REVISION, M1_CONTACT_SOURCES, mapLegacyPersonContacts, type PersonContactRow } from "./m1-contact.js";
import type { LegacyReader } from "./twin/journey.js";

type Row = Readonly<Record<string, unknown>>;

/** Every legacy table and column M-4 reads. A column outside this list is never selected. */
export const M4_SOURCES = {
  // country_nationality_name_en is read for M-1 (a person's nationality), not for the catalogue.
  country: ["country_id", "country_name_en", "country_nationality_name_en"],
  currency: ["currency_id", "title", "code", "currency_symbol", "decimal_place", "status", "datetime"],
  bank: ["bank_id", "bank_name", "bank_swift_code", "bank_iban_code", "bank_code_abk", "bank_transfer_type", "deleted"],
  tag: ["tag_id", "tag", "created_at", "updated_at"],
  brand: ["brand_uuid", "company_id", "brand_name_en", "brand_created_datetime", "brand_updated_datetime"],
  mall: ["mall_uuid", "mall_name_en", "mall_created_datetime", "mall_updated_datetime"],
  university: ["university_id", "university_name_en", "university_created_at", "university_updated_at", "deleted"],
  area: ["area_uuid", "area_name_en", "area_created_at", "area_updated_at"],
  company: ["company_id", "parent_company_id", "deleted", ...COMPANY_SNAPSHOT_COLUMNS],
  store: ["store_id", "company_id", "brand_uuid", "mall_uuid", "store_name", "store_location", "store_created_at", "store_updated_at", "deleted", "store_manager_uuid"],
  store_manager: ["store_manager_uuid", "store_id", "company_id", "name", "email", "email_verification", "updated_at"],
  contact: ["contact_uuid", "contact_name", "contact_email", "contact_email_verification", "deleted"],
  company_contact: ["company_contact_uuid", "contact_uuid", "company_id", "contact_position", "allow_access", "created_at", "updated_at"],
  contact_email: ["email_uuid", "contact_uuid", "email_address", "email_created_datetime"],
  contact_phone: ["phone_uuid", "contact_uuid", "phone_number", "phone_created_datetime"],
  // M-1 people: the approved profile snapshot columns (M1_SOURCES) and the contact slice's
  // columns (M1_CONTACT_SOURCES: phone, handle, civil ID and its flag, the verified address).
  candidate: [...new Set<string>([...M1_SOURCES.candidate, ...M1_CONTACT_SOURCES.candidate])],
} as const satisfies Record<string, readonly string[]>;
export type M4Table = keyof typeof M4_SOURCES;

/**
 * Steps whose imported rows the id map (`legacy_id_maps`) keys by one legacy id column: legacy table, the id map's
 * entity, that column and the mapper's own id rule that normalised it before it was stored. A later run can tell
 * which of them legacy no longer has (M-7 deletions). Brand links and person contacts are keyed otherwise and are
 * not listed.
 */
export const M4_ID_MAPPED = {
  "catalogue.country": { table: "country", entity: "catalogue_item", id: "country_id", normalise: catalogueId },
  "catalogue.currency": { table: "currency", entity: "catalogue_item", id: "currency_id", normalise: catalogueId },
  "catalogue.bank": { table: "bank", entity: "catalogue_item", id: "bank_id", normalise: catalogueId },
  "catalogue.tag": { table: "tag", entity: "catalogue_item", id: "tag_id", normalise: catalogueId },
  "catalogue.brand": { table: "brand", entity: "catalogue_item", id: "brand_uuid", normalise: catalogueId },
  "catalogue.mall": { table: "mall", entity: "catalogue_item", id: "mall_uuid", normalise: catalogueId },
  "catalogue.university": { table: "university", entity: "catalogue_item", id: "university_id", normalise: catalogueId },
  "catalogue.area": { table: "area", entity: "catalogue_item", id: "area_uuid", normalise: catalogueId },
  company: { table: "company", entity: "organization", id: "company_id", normalise: companyId },
  store: { table: "store", entity: "organization_store", id: "store_id", normalise: storeId },
  company_contact: { table: "company_contact", entity: "company_contact", id: "company_contact_uuid", normalise: contactKey },
  candidate: { table: "candidate", entity: "person_snapshot", id: "candidate_id", normalise: candidateId },
} as const satisfies Record<string, { readonly table: M4Table; readonly entity: string; readonly id: string; readonly normalise: (value: unknown) => string | null }>;

/** One id map row, as `legacy_id_maps` holds it. */
export interface MappedLegacyId { readonly legacyTable: string; readonly entity: string; readonly legacyId: string }

/**
 * Per step in M4_ID_MAPPED: the legacy ids the id map holds that this run's legacy read no longer has, sorted. A row
 * legacy soft-deleted is still read, so it is not here (the mapper reports it under its own rule); a row legacy
 * hard-deleted after an earlier run imported it is. The importer never deletes or changes the platform row: these
 * are reported for disposition.
 */
export function vanishedFromLegacy(sources: M4Sources, mapped: readonly MappedLegacyId[]): Record<keyof typeof M4_ID_MAPPED, string[]> {
  const out = {} as Record<keyof typeof M4_ID_MAPPED, string[]>;
  for (const [step, m] of Object.entries(M4_ID_MAPPED) as [keyof typeof M4_ID_MAPPED, (typeof M4_ID_MAPPED)[keyof typeof M4_ID_MAPPED]][]) {
    // Legacy ids are normalised with the step's own mapper rule, as the id map stored them (a padded " m-1" was written as "m-1").
    const present = new Set(sources[m.table].map((row) => m.normalise(row[m.id])).filter((v): v is string => v !== null));
    out[step] = [...new Set(mapped.filter((x) => x.legacyTable === m.table && x.entity === m.entity && !present.has(x.legacyId)).map((x) => x.legacyId))].sort();
  }
  return out;
}
export type M4Sources = Readonly<Record<M4Table, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** One read-only statement per table: a JSON object of the listed columns per row. */
export function sourceSql(table: M4Table): string {
  const columns = M4_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("m4.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}

export async function readM4Sources(reader: LegacyReader): Promise<M4Sources> {
  const out = {} as Record<M4Table, readonly Row[]>;
  for (const table of Object.keys(M4_SOURCES) as M4Table[]) {
    try {
      out[table] = await reader.rows(sourceSql(table), []);
    } catch {
      // A fixed code naming the table; the reader's own error text never reaches the report.
      throw new Error(`m4.read.${table}`);
    }
  }
  return out;
}

/** The Kuwait calendar date of an instant (Asia/Kuwait is UTC+3 all year). */
export function kuwaitDay(instant: string): string {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) throw new Error("m4.badNow");
  return new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
}

const CATALOGUE_TABLES = Object.keys(LEGACY_CATALOGUE_TABLES) as LegacyCatalogueTable[];

/**
 * Every mapping, pure. `today` is the run's Kuwait date (YYYY-MM-DD): M-1's minimum-age rule is
 * applied as of that day, so the plan identity binds it and a write on another day needs a new plan.
 */
export function planM4(sources: M4Sources, today: string, digestKey: Buffer) {
  const catalogue = CATALOGUE_TABLES.map((table) => ({ table, ...mapLegacyCatalogue(table, sources[table]) }));
  const companies = mapLegacyCompanies(sources.company);
  const brandLinks = mapLegacyBrandLinks(sources.brand);
  const stores = mapLegacyStores(sources.store, sources.brand);
  const contacts = mapLegacyContacts(sources.company_contact, sources.contact, sources.contact_email, sources.contact_phone);
  const access = mapLegacyAccess(sources, digestKey, companies, stores);
  const people = mapLegacyCandidates({ candidate: sources.candidate, country: sources.country, university: sources.university, area: sources.area }, today);
  // Only the candidates M-1 imports, from the same rows.
  const personContacts = mapLegacyPersonContacts(sources.candidate, people.people);
  /** Rows read per legacy table, so a row the mappers set aside still changes the identity. */
  const sourceRows = Object.fromEntries((Object.keys(M4_SOURCES) as M4Table[]).sort().map((t) => [t, sources[t].length]));
  return { catalogue, companies, brandLinks, stores, contacts, access, people, personContacts, sourceRows };
}
export type M4Plan = ReturnType<typeof planM4>;

/** What each import store returns, reduced to what the report keeps. */
export interface StepWrite {
  readonly inserted: number;
  readonly withdrawn?: number;
  readonly merged?: number;
  readonly adopted?: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyId: string }[];
  readonly refused: readonly { readonly legacyId: string; readonly code: string }[];
}

/** The import stores, by step. Each writes one batch in its own transaction. */
export interface M4Writers {
  catalogue(table: LegacyCatalogueTable, items: M4Plan["catalogue"][number]["items"], now: string): Promise<StepWrite>;
  companies(rows: M4Plan["companies"]["organizations"]): Promise<StepWrite>;
  brandLinks(rows: M4Plan["brandLinks"]["links"]): Promise<StepWrite>;
  stores(rows: M4Plan["stores"]["stores"], now: string): Promise<StepWrite>;
  contacts(rows: M4Plan["contacts"]["contacts"], now: string): Promise<StepWrite>;
  legacyAccess(rows: M4Plan["access"]["rows"], invocation: string, policy: "staffOnly" | "offer", removed: M4Plan["access"]["removed"]): Promise<StepWrite & {
    readonly withdrawn: number;
    readonly stale: readonly string[];
    readonly issues: readonly { readonly rule: string; readonly legacyId: string }[];
  }>;
  people(rows: M4Plan["people"]["people"]): Promise<StepWrite>;
  personContacts(rows: M4Plan["personContacts"]["contacts"]): Promise<StepWrite>;
}

export interface M4Step {
  readonly step: string;
  /** Rows the legacy table holds. */
  readonly legacy: number;
  /** Rows the mapper produced for import. */
  readonly mapped: number;
  /** Issue counts by rule code. */
  readonly rules: Readonly<Record<string, number>>;
  /** Legacy ids by rule code, sorted; issues with no usable id are counted only. */
  readonly issueIds: Readonly<Record<string, readonly string[]>>;
  readonly write?: {
    readonly inserted: number;
    readonly withdrawn?: number;
    readonly merged: number;
    readonly adopted: number;
    readonly unchanged: number;
    readonly conflicts: readonly string[];
    readonly refused: Readonly<Record<string, readonly string[]>>;
  };
}

export interface M4Report {
  readonly schemaVersion: 1;
  readonly mode: "plan" | "write";
  readonly steps: readonly M4Step[];
  /** True when nothing was refused or in conflict at write time. Mapper issues are reported, not failures. */
  readonly ok: boolean;
}

const ID = /^(?:\?|[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
const RULE = /^[a-z_]+(?:\.[A-Za-z_]+)?$/;

function step(name: string, legacy: number, mapped: number, issues: readonly { readonly rule: string; readonly legacyId: string }[], write?: StepWrite): M4Step {
  const rules: Record<string, number> = {};
  const issueIds: Record<string, string[]> = {};
  for (const issue of issues) {
    if (!RULE.test(issue.rule) || !ID.test(issue.legacyId)) throw new Error("m4.report.unsafeIssue");
    rules[issue.rule] = (rules[issue.rule] ?? 0) + 1;
    if (issue.legacyId !== "?") (issueIds[issue.rule] ??= []).push(issue.legacyId);
  }
  for (const ids of Object.values(issueIds)) ids.sort();
  let written: M4Step["write"];
  if (write) {
    const refused: Record<string, string[]> = {};
    for (const r of write.refused) {
      if (!RULE.test(r.code) || !ID.test(r.legacyId)) throw new Error("m4.report.unsafeRefusal");
      (refused[r.code] ??= []).push(r.legacyId);
    }
    for (const ids of Object.values(refused)) ids.sort();
    const conflicts = write.conflicts.map((c) => c.legacyId);
    if (!conflicts.every((id) => ID.test(id))) throw new Error("m4.report.unsafeConflict");
    written = { inserted: write.inserted, ...(write.withdrawn !== undefined ? { withdrawn: write.withdrawn } : {}), merged: write.merged ?? 0, adopted: write.adopted ?? 0, unchanged: write.unchanged, conflicts: conflicts.sort(), refused };
  }
  return { step: name, legacy, mapped, rules, issueIds, ...(written ? { write: written } : {}) };
}

/**
 * Maps every table and, with writers, imports them in dependency order. Without writers it is a
 * plan: nothing is written anywhere. A writer that throws stops the run; the steps before it
 * stay committed (each is idempotent, so the next run carries on).
 */
export async function runM4(sources: M4Sources,
  write: { writers: M4Writers; invocation: string; policy: "offer" | "staffOnly" } | null, now: string,
  plan: M4Plan, onStep: (step: M4Step) => void = () => undefined): Promise<M4Report & { staleAccess?: readonly string[] }> {
  const writers = write?.writers;
  const steps: M4Step[] = [];
  // A step is reported once its writer returned and its result passed the checks. A failed run
  // therefore lists the confirmed steps; the step after them may have committed in part.
  const add = (item: M4Step) => { steps.push(item); onStep(item); };
  for (const c of plan.catalogue) {
    add(step(`catalogue.${c.table}`, sources[c.table].length, c.items.length, c.issues, writers ? await writers.catalogue(c.table, c.items, now) : undefined));
  }
  add(step("company", sources.company.length, plan.companies.organizations.length, plan.companies.issues,
    writers ? await writers.companies(plan.companies.organizations) : undefined));
  add(step("brand_company", sources.brand.length, plan.brandLinks.links.length, plan.brandLinks.issues,
    writers ? await writers.brandLinks(plan.brandLinks.links) : undefined));
  add(step("store", sources.store.length, plan.stores.stores.length, plan.stores.issues,
    writers ? await writers.stores(plan.stores.stores, now) : undefined));
  add(step("company_contact", sources.company_contact.length, plan.contacts.contacts.length, plan.contacts.issues,
    writers ? await writers.contacts(plan.contacts.contacts, now) : undefined));
  // The plan reports eligibility without consulting the target. A write replaces that
  // provisional answer with the outcome after checking the actual mappings and policy.
  const access = write ? await write.writers.legacyAccess(plan.access.rows, write.invocation, write.policy, plan.access.removed) : undefined;
  add(step("legacy_access", plan.access.legacy, plan.access.rows.length,
    [...plan.access.excluded, ...(access?.issues ?? plan.access.eligibility)], access));
  add(step("candidate", sources.candidate.length, plan.people.people.length, plan.people.issues,
    writers ? await writers.people(plan.people.people) : undefined));
  add(step("candidate_contact", sources.candidate.length, plan.personContacts.contacts.length, plan.personContacts.issues,
    writers ? await writers.personContacts(plan.personContacts.contacts) : undefined));
  const ok = steps.every((s) => !s.write || (s.write.conflicts.length === 0 && Object.keys(s.write.refused).length === 0));
  return { schemaVersion: 1, mode: writers ? "write" : "plan", steps, ok, ...(access ? { staleAccess: access.stale } : {}) };
}

/** Re-checks a whole report before it is written: every id, rule and code has the safe shape. */
export function receiptSafe(report: M4Report): boolean {
  const ids = (list: readonly string[]) => list.every((id) => ID.test(id));
  return report.steps.every((s) => /^[a-z_.]+$/.test(s.step)
    && Object.keys(s.rules).every((r) => RULE.test(r))
    && Object.entries(s.issueIds).every(([r, list]) => RULE.test(r) && ids(list))
    && (!s.write || (ids(s.write.conflicts) && Object.entries(s.write.refused).every(([c, list]) => RULE.test(c) && ids(list)))));
}

/** What a plan is bound to besides its rows. None of it is secret. */
export interface PlanBinding {
  /** The platform commit the importer was built from, as the operator states it. */
  readonly revision: string;
  /** sha256 over the built files the importer actually runs (see `artifactDigest` in m4-cli). */
  readonly artifact: string;
  readonly refresh: { readonly startedAt: string; readonly finishedAt: string; readonly totalRows: number };
  /** The marked staging database's target_id (legacy_import_target, migration 0652). */
  readonly target: string;
  /** The operator organization that top-level companies are written under. */
  readonly operator: string;
  /** The run's Kuwait date (YYYY-MM-DD), the day M-1's age rule was applied on. */
  readonly today: string;
}

/**
 * The keyed digest of a staged contact row (personContactDigest in @studenthub/db under the
 * operator's digest key). A contact row holds low-entropy personal values, so a plain hash of it
 * could be used to guess them: the identity binds only this HMAC.
 */
export type ContactDigest = (row: PersonContactRow) => string;

/**
 * The identity of a plan: everything it is bound to (revision, built artifact, refresh read,
 * destination database, operator parent, Kuwait date and mapper revision), the rows read per
 * legacy table, and step by step every mapped row's legacy id and digest and every issue's rule,
 * legacy id and column. A write run must find the same identity as the plan that was reviewed, so it imports
 * exactly what that plan showed, with the same code, into the same place. An HMAC also protects
 * existing contact digests inside the plan from offline address guessing.
 */
export function planIdentity(plan: M4Plan, binding: PlanBinding, contactDigest: ContactDigest, digestKey: Buffer): string {
  const rows = (list: readonly { readonly digest: string }[], id: (row: never) => string) => list.map((r) => `${id(r as never)}:${r.digest}`);
  // The reconciliation evidence a reviewer saw: every issue as rule, legacy table, legacy id ("?"
  // when it has none, so those count by multiplicity), column name and related legacy id, sorted.
  // Never a value.
  type Issue = { readonly rule: string; readonly legacyId: string; readonly legacyTable?: string; readonly field?: string; readonly target?: string };
  const issues = (list: readonly Issue[]) =>
    list.map((i) => JSON.stringify([i.rule, i.legacyTable ?? null, i.legacyId, i.field ?? null, i.target ?? null])).sort();
  const steps = [
    ...plan.catalogue.map((c) => [`catalogue.${c.table}`, rows(c.items, (r: { legacyId: string }) => r.legacyId), issues(c.issues)]),
    ["company", rows(plan.companies.organizations, (r: { legacyId: string }) => r.legacyId), issues(plan.companies.issues)],
    ["brand_company", rows(plan.brandLinks.links, (r: { brandLegacyId: string }) => r.brandLegacyId), issues(plan.brandLinks.issues)],
    ["store", rows(plan.stores.stores, (r: { legacyId: string }) => r.legacyId), issues(plan.stores.issues)],
    ["company_contact", rows(plan.contacts.contacts, (r: { legacyId: string }) => r.legacyId), issues(plan.contacts.issues)],
    ["legacy_access", plan.access.rows.map((r) => [r.legacyTable, r.legacyId, r.digest]), issues([...plan.access.excluded, ...plan.access.eligibility])],
    ["candidate", rows(plan.people.people, (r: { legacyId: string }) => r.legacyId), issues(plan.people.issues)],
    ["candidate_contact", plan.personContacts.contacts.map((r) => `${r.legacyId}:${contactDigest(r)}`), issues(plan.personContacts.issues)],
  ];
  const { revision, artifact, refresh, target, operator, today } = binding;
  return createHmac("sha256", digestKey).update("m4-plan-v2\0").update(JSON.stringify({
    revision, artifact, refresh: [refresh.startedAt, refresh.finishedAt, refresh.totalRows], target, operator,
    today, mappers: { people: M1_MAPPER_REVISION, contacts: M1_CONTACT_MAPPER_REVISION }, sourceRows: plan.sourceRows, steps,
  })).digest("hex");
}

/** A step as a receipt shows it: counts and rule codes only, never a legacy id. */
export interface ReceiptStep {
  readonly step: string;
  readonly legacy: number;
  readonly mapped: number;
  readonly rules: Readonly<Record<string, number>>;
  readonly write?: { readonly inserted: number; readonly withdrawn?: number; readonly merged: number; readonly adopted: number; readonly unchanged: number; readonly conflicts: number; readonly refused: Readonly<Record<string, number>> };
}

export function receiptStep(step: M4Step): ReceiptStep {
  const w = step.write;
  return {
    step: step.step, legacy: step.legacy, mapped: step.mapped, rules: { ...step.rules },
    ...(w ? { write: { inserted: w.inserted, ...(w.withdrawn !== undefined ? { withdrawn: w.withdrawn } : {}), merged: w.merged, adopted: w.adopted, unchanged: w.unchanged, conflicts: w.conflicts.length,
      refused: Object.fromEntries(Object.entries(w.refused).map(([code, ids]) => [code, ids.length])) } } : {}),
  };
}
