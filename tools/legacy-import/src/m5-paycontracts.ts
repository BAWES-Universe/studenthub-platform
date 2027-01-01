// M-5 pay contracts: legacy `contract` and its one detail row, planned as at most one `pay_contracts` row each
// (migration 0182), so Generate pays imported people on the contracts legacy pays them on.
//
// Design: /mnt/project-files/importer/paycontracts/DESIGN.md (GPT desk #1293, 8249621986 and 8249737491).
//
// - The read: each table is counted before and after one fixed-column read, and the numbers must agree
//   (`m5contract.inputIncomplete`). `contract.detail` is free text (SensitiveText) and is never selected.
// - Identity: a candidate through the live legacy link, else the access lane's held person (`no_person`);
//   a company and a store through the M-4 maps (`no_company`, `no_store`); a currency through the catalogue.
// - Values are copied exactly. Anything the 0182 checks would refuse is held with a code, never altered,
//   and no date, rate or total is made up.
// - Reconciliation is per type: every legacy row is planned or held, so `unexplained` is a count of rows the
//   plan cannot account for and must be 0.
//
// It writes nothing. Reports carry legacy contract ids and rule codes only.

import { createHash } from "node:crypto";

import type { LegacyReader } from "./twin/journey.js";
import { canonicalDecimal, compareDecimal, isPositiveDecimal } from "../../../packages/pay-contracts/src/decimal.js";

type Row = Readonly<Record<string, unknown>>;

/** Changes whenever what a run reads, resolves or plans changes. */
export const M5_CONTRACT_REVISION = "m5-pay-contracts-v1";

export const M5_CONTRACT_SOURCES = {
  contract: ["contract_uuid", "candidate_id", "company_id", "parent_company_id", "store_id", "type", "start_date", "end_date",
    "transfer_cost", "currency_code", "status", "deleted", "auto_generate", "created_at", "updated_at"],
  hourly_contract: ["contract_uuid", "candidate_hourly_rate", "company_hourly_rate"],
  fixed_price_contract: ["contract_uuid", "candidate_total", "company_total", "completion_percentage"],
  monthly_salary_contract: ["contract_uuid", "candidate_total", "company_total", "salary_day"],
} as const satisfies Record<string, readonly string[]>;
export type M5ContractTable = keyof typeof M5_CONTRACT_SOURCES;
export type M5ContractSources = Readonly<Record<M5ContractTable, readonly Row[]>>;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
export function m5ContractSourceSql(table: M5ContractTable): string {
  const columns = M5_CONTRACT_SOURCES[table];
  if (!NAME.test(table) || !columns.every((c) => NAME.test(c))) throw new Error("m5contract.badSourceName");
  return `SELECT JSON_OBJECT(${columns.map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``;
}
const countSql = (table: M5ContractTable) => `SELECT JSON_OBJECT('n', COUNT(*)) FROM \`${table}\``;

export type M5ContractInputCode = `m5contract.read.${M5ContractTable}` | "m5contract.inputIncomplete";
/** Thrown with a fixed code only: a reader error could carry values. */
export class M5ContractInputError extends Error {
  constructor(readonly code: M5ContractInputCode) { super(code); this.name = "M5ContractInputError"; }
}

async function count(reader: LegacyReader, table: M5ContractTable): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(countSql(table), []); } catch { throw new M5ContractInputError("m5contract.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new M5ContractInputError("m5contract.inputIncomplete");
  return n;
}

/** Reads the four tables whole; refuses unless each read is its whole table, unchanged during the read. */
export async function readM5ContractSources(reader: LegacyReader): Promise<M5ContractSources> {
  const out = {} as Record<M5ContractTable, readonly Row[]>;
  for (const table of Object.keys(M5_CONTRACT_SOURCES) as M5ContractTable[]) {
    const before = await count(reader, table);
    try { out[table] = await reader.rows(m5ContractSourceSql(table), []); } catch { throw new M5ContractInputError(`m5contract.read.${table}`); }
    const after = await count(reader, table);
    if (out[table].length !== before || after !== before) throw new M5ContractInputError("m5contract.inputIncomplete");
  }
  return out;
}

// --- Lookups -----------------------------------------------------------------------------------

/** Legacy candidate id to the person: the live link, else the held person. */
export type ContractPeople = ReadonlyMap<string, string>;
/** Legacy store id to the platform store key. */
export type ContractStores = ReadonlyMap<string, string>;
/** Legacy company id to the platform organization. */
export type ContractCompanies = ReadonlyMap<string, string>;
/** Currency code to the active catalogue currency item. */
export type ContractCurrencies = ReadonlyMap<string, string>;

const LEGACY_ID = /^[1-9][0-9]{0,18}$/;
const CONTRACT_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
const CURRENCY = /^[A-Z]{3}$/;
const legacyId = (v: unknown): string | undefined => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : undefined;
  return s !== undefined && LEGACY_ID.test(s) ? s : undefined;
};
const contractRef = (v: unknown): string | undefined => typeof v === "string" && CONTRACT_REF.test(v) ? v : undefined;

/** The ids a plan looks up: candidates, companies, stores and currency codes, each sorted and unique. */
export function contractLookupIds(sources: M5ContractSources): { candidates: string[]; companies: string[]; stores: string[]; currencies: string[] } {
  const c = new Set<string>(), o = new Set<string>(), s = new Set<string>(), k = new Set<string>();
  for (const row of sources.contract) {
    const cand = legacyId(row.candidate_id); if (cand) c.add(cand);
    const co = legacyId(row.company_id); if (co) o.add(co);
    const st = legacyId(row.store_id); if (st) s.add(st);
    if (typeof row.currency_code === "string" && CURRENCY.test(row.currency_code)) k.add(row.currency_code);
  }
  const sorted = (x: Set<string>) => [...x].sort();
  return { candidates: sorted(c), companies: sorted(o), stores: sorted(s), currencies: sorted(k) };
}

// --- Plan --------------------------------------------------------------------------------------

export type PayModel = "hourly" | "fixed_price" | "monthly_salary";
export const PAY_MODELS: readonly PayModel[] = ["hourly", "fixed_price", "monthly_salary"];
const TYPE_TO_MODEL: Readonly<Record<string, PayModel>> = { HOURLY: "hourly", FIXED_PRICE: "fixed_price", MONTHLY_SALARY: "monthly_salary" };

export type HeldCode = "bad_ref" | "duplicate_ref" | "unknown_type" | "no_person" | "no_company" | "no_store" | "no_start"
  | "bad_dates" | "unknown_currency" | "unknown_status" | "no_detail" | "two_details" | "shape";
export const HELD_CODES: readonly HeldCode[] = ["bad_ref", "duplicate_ref", "unknown_type", "no_person", "no_company", "no_store",
  "no_start", "bad_dates", "unknown_currency", "unknown_status", "no_detail", "two_details", "shape"];

export interface PlannedContract {
  /** Legacy `contract_uuid`; the store keeps the platform id for it in `legacy_id_maps`. */
  readonly legacyRef: string;
  /** The legacy candidate, so the store can recheck the person under its commit. */
  readonly legacyCandidateId: string;
  readonly candidatePrincipalId: string;
  readonly companyOrgId: string;
  readonly storeId: string;
  readonly payModel: PayModel;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly currencyId: string;
  readonly transferCost: string;
  readonly autoGenerate: boolean;
  readonly status: "active" | "inactive" | "deleted";
  readonly candidateHourlyRate: string | null;
  readonly companyHourlyRate: string | null;
  readonly candidateTotal: string | null;
  readonly companyTotal: string | null;
  readonly completionPercentage: number | null;
  readonly salaryDay: number | null;
  /** Legacy timestamps as recorded (Kuwait wall clock), or null when legacy has none. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** Legacy's billing company (`parent_company_id`), kept for the pay lane; not a `pay_contracts` column. */
  readonly billingCompanyLegacyId: string;
  /** Covers every planned value, so a re-run with a changed legacy row is a conflict, never an overwrite. */
  readonly digest: string;
}

export interface HeldContract { readonly legacyRef: string; readonly code: HeldCode }

export interface TypeCounts {
  readonly legacy: number;
  readonly notDeleted: number;
  /** Not deleted and in its date window on the run date, by the weekly salary job's rule (status is not read). */
  readonly activeToday: number;
  readonly planned: number;
  readonly held: number;
}

export interface ContractPlan {
  readonly contracts: readonly PlannedContract[];
  readonly held: readonly HeldContract[];
  /** Per legacy type as recorded, plus `unknown` for any other type value. */
  readonly byType: Readonly<Record<PayModel | "unknown", TypeCounts>>;
  /** Salary flags on other types: imported as false, since legacy's weekly job reads only salary contracts. */
  readonly autoGenerateIgnored: number;
  /** Rows the plan neither planned nor held. Always 0 unless the planner is wrong; the run fails on any. */
  readonly unexplained: number;
}

// MySQL JSON_OBJECT renders a DATETIME with up to 6 fractional digits (".000000"), so those are accepted.
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[ T]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,6})?)?$/;
/** The calendar date legacy recorded (MySQL datetime, Kuwait wall clock, any fraction dropped), or undefined when unreadable. */
function legacyDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const m = DATE.exec(value);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || y < 1900) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}
function legacyStamp(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && DATE.test(value) && legacyDate(value) !== undefined ? value.replace("T", " ") : undefined;
}
const isNull = (v: unknown) => v === null || v === undefined;
const flag = (v: unknown): boolean | undefined => v === 1 || v === true || v === "1" ? true : v === 0 || v === false || v === "0" ? false : undefined;
const smallInt = (v: unknown, lo: number, hi: number): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^[0-9]{1,3}$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
};

/** Legacy's weekly job: not deleted, started (NULL start counts as started) and not ended (NULL end counts as open). */
function activeOn(row: Row, runDate: string): boolean {
  if (flag(row.deleted) !== false) return false;
  const start = isNull(row.start_date) ? undefined : legacyDate(row.start_date);
  const end = isNull(row.end_date) ? undefined : legacyDate(row.end_date);
  if (!isNull(row.start_date) && start === undefined) return false;
  if (!isNull(row.end_date) && end === undefined) return false;
  return (start === undefined || start <= runDate) && (end === undefined || end >= runDate);
}

function digestOf(c: Omit<PlannedContract, "digest">): string {
  const ordered = [c.legacyRef, c.legacyCandidateId, c.candidatePrincipalId, c.companyOrgId, c.storeId, c.payModel, c.startDate, c.endDate, c.currencyId,
    c.transferCost, c.autoGenerate, c.status, c.candidateHourlyRate, c.companyHourlyRate, c.candidateTotal, c.companyTotal,
    c.completionPercentage, c.salaryDay, c.createdAt, c.updatedAt, c.billingCompanyLegacyId];
  return createHash("sha256").update(`${M5_CONTRACT_REVISION}\n${JSON.stringify(ordered)}`).digest("hex");
}

/**
 * Plans every legacy contract. `runDate` is the Kuwait calendar date of the run (YYYY-MM-DD), used only for the
 * `activeToday` count. Each row is planned or held exactly once; the first failing rule names the hold.
 */
export function planPayContracts(sources: M5ContractSources, people: ContractPeople, companies: ContractCompanies,
  stores: ContractStores, currencies: ContractCurrencies, runDate: string): ContractPlan {
  if (legacyDate(runDate) !== runDate) throw new Error("m5contract.badRunDate");
  const details = new Map<string, { model: PayModel; row: Row }[]>();
  const addDetail = (model: PayModel, rows: readonly Row[]) => {
    for (const row of rows) {
      const ref = contractRef(row.contract_uuid);
      if (!ref) continue;
      details.set(ref, [...(details.get(ref) ?? []), { model, row }]);
    }
  };
  addDetail("hourly", sources.hourly_contract);
  addDetail("fixed_price", sources.fixed_price_contract);
  addDetail("monthly_salary", sources.monthly_salary_contract);

  const seen = new Map<string, number>();
  for (const row of sources.contract) {
    const ref = contractRef(row.contract_uuid);
    if (ref) seen.set(ref, (seen.get(ref) ?? 0) + 1);
  }

  const blank = (): { legacy: number; notDeleted: number; activeToday: number; planned: number; held: number } =>
    ({ legacy: 0, notDeleted: 0, activeToday: 0, planned: 0, held: 0 });
  const byType = { hourly: blank(), fixed_price: blank(), monthly_salary: blank(), unknown: blank() };
  const contracts: PlannedContract[] = [];
  const held: HeldContract[] = [];
  let autoGenerateIgnored = 0;

  for (const row of sources.contract) {
    const model: PayModel | undefined = typeof row.type === "string" && Object.hasOwn(TYPE_TO_MODEL, row.type) ? TYPE_TO_MODEL[row.type] : undefined;
    const bucket = byType[model ?? "unknown"];
    bucket.legacy++;
    if (flag(row.deleted) === false) bucket.notDeleted++;
    if (activeOn(row, runDate)) bucket.activeToday++;
    const ref = contractRef(row.contract_uuid);
    const hold = (code: HeldCode) => { held.push({ legacyRef: ref ?? String(row.contract_uuid ?? ""), code }); bucket.held++; };

    if (!ref) { hold("bad_ref"); continue; }
    if ((seen.get(ref) ?? 0) > 1) { hold("duplicate_ref"); continue; }
    if (!model) { hold("unknown_type"); continue; }
    const candidate = legacyId(row.candidate_id);
    const person = candidate ? people.get(candidate) : undefined;
    if (!person) { hold("no_person"); continue; }
    const company = legacyId(row.company_id);
    const org = company ? companies.get(company) : undefined;
    if (!org || !company) { hold("no_company"); continue; }
    const legacyStore = legacyId(row.store_id);
    const store = legacyStore ? stores.get(legacyStore) : undefined;
    if (!store) { hold("no_store"); continue; }
    if (isNull(row.start_date)) { hold("no_start"); continue; }
    const start = legacyDate(row.start_date);
    const end = isNull(row.end_date) ? null : legacyDate(row.end_date);
    if (start === undefined || end === undefined || (end !== null && end < start)) { hold("bad_dates"); continue; }
    const currency = typeof row.currency_code === "string" ? currencies.get(row.currency_code) : undefined;
    if (!currency) { hold("unknown_currency"); continue; }
    const deleted = flag(row.deleted);
    const active = flag(row.status);
    if (deleted === undefined || (deleted === false && active === undefined)) { hold("unknown_status"); continue; }
    const createdAt = legacyStamp(row.created_at), updatedAt = legacyStamp(row.updated_at);
    // A deleted contract's deleted_at is legacy's update time; without one there is no time to record.
    if (createdAt === undefined || updatedAt === undefined || (deleted && updatedAt === null)) { hold("shape"); continue; }
    const found = details.get(ref) ?? [];
    if (found.length === 0) { hold("no_detail"); continue; }
    if (found.length > 1) { hold("two_details"); continue; }
    const detail = found[0]!;
    if (detail.model !== model) { hold("no_detail"); continue; }
    const transferCost = canonicalDecimal(row.transfer_cost);
    if (transferCost === undefined) { hold("shape"); continue; }

    let candidateHourlyRate: string | null = null, companyHourlyRate: string | null = null;
    let candidateTotal: string | null = null, companyTotal: string | null = null;
    let completionPercentage: number | null = null, salaryDay: number | null = null;
    const d = detail.row;
    if (model === "hourly") {
      const a = canonicalDecimal(d.candidate_hourly_rate), b = canonicalDecimal(d.company_hourly_rate);
      if (a === undefined || b === undefined || !isPositiveDecimal(a) || compareDecimal(b, a) < 0) { hold("shape"); continue; }
      candidateHourlyRate = a; companyHourlyRate = b;
    } else {
      const a = canonicalDecimal(d.candidate_total), b = canonicalDecimal(d.company_total);
      if (a === undefined || b === undefined || !isPositiveDecimal(a) || compareDecimal(b, a) < 0) { hold("shape"); continue; }
      candidateTotal = a; companyTotal = b;
      if (model === "fixed_price") {
        // Legacy's completion percentage may be NULL; the platform needs a value, and none is made up.
        const pct = smallInt(d.completion_percentage, 0, 100);
        if (pct === undefined) { hold("shape"); continue; }
        completionPercentage = pct;
      } else {
        const day = smallInt(d.salary_day, 1, 31);
        if (day === undefined) { hold("shape"); continue; }
        salaryDay = day;
      }
    }
    const auto = flag(row.auto_generate) === true;
    if (auto && model !== "monthly_salary") autoGenerateIgnored++;
    const billing = legacyId(row.parent_company_id) ?? company;
    const base: Omit<PlannedContract, "digest"> = {
      legacyRef: ref, legacyCandidateId: candidate!, candidatePrincipalId: person, companyOrgId: org, storeId: store, payModel: model, startDate: start, endDate: end,
      currencyId: currency, transferCost, autoGenerate: auto && model === "monthly_salary",
      status: deleted ? "deleted" : active ? "active" : "inactive",
      candidateHourlyRate, companyHourlyRate, candidateTotal, companyTotal, completionPercentage, salaryDay,
      createdAt, updatedAt, billingCompanyLegacyId: billing,
    };
    contracts.push({ ...base, digest: digestOf(base) });
    bucket.planned++;
  }
  let unexplained = 0;
  for (const t of Object.values(byType)) unexplained += t.legacy - t.planned - t.held;
  return { contracts, held, byType, autoGenerateIgnored, unexplained };
}

/** Held rows counted by code, sorted, for the receipt. */
export function heldCounts(plan: ContractPlan): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const h of plan.held) out[h.code] = (out[h.code] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// --- Reconciliation ----------------------------------------------------------------------------

/** A mapped contract as persisted (`PostgresLegacyPayContractStore.stored`). */
export interface StoredContract {
  readonly legacyRef: string; readonly digest: string; readonly candidatePrincipalId: string | null; readonly companyOrgId: string | null;
  readonly storeId: string | null; readonly payModel: string | null; readonly startDate: string | null; readonly endDate: string | null;
  readonly currencyId: string | null; readonly transferCost: string | null; readonly autoGenerate: boolean | null; readonly status: string | null;
  readonly candidateHourlyRate: string | null; readonly companyHourlyRate: string | null; readonly candidateTotal: string | null;
  readonly companyTotal: string | null; readonly completionPercentage: number | null; readonly salaryDay: number | null;
}

export interface ContractReconciliation {
  /** Planned but not persisted (or its map row names no contract). */
  readonly missing: readonly string[];
  /** Persisted with a value or digest the plan does not hold. */
  readonly changed: readonly string[];
  /** Mapped on the platform but no longer in legacy's contract table: reported, never deleted. */
  readonly vanished: readonly string[];
  /** Held in this plan but persisted by an earlier run. */
  readonly heldButStored: readonly string[];
  readonly storeMatchesPlan: boolean;
}

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/** Compares the persisted rows, field by field, with the plan. Conflicts show here as changed. */
export function reconcileContracts(plan: ContractPlan, stored: readonly StoredContract[], legacyRefs: ReadonlySet<string>): ContractReconciliation {
  const byRef = new Map(stored.map((s) => [s.legacyRef, s]));
  const missing: string[] = [], changed: string[] = [], vanished: string[] = [], heldButStored: string[] = [];
  for (const c of plan.contracts) {
    const s = byRef.get(c.legacyRef);
    if (!s || s.payModel === null) { missing.push(c.legacyRef); continue; }
    const fields: [unknown, unknown][] = [[s.digest, c.digest], [s.candidatePrincipalId, c.candidatePrincipalId], [s.companyOrgId, c.companyOrgId],
      [s.storeId, c.storeId], [s.payModel, c.payModel], [s.startDate, c.startDate], [s.endDate, c.endDate], [s.currencyId, c.currencyId],
      [s.transferCost, c.transferCost], [s.autoGenerate, c.autoGenerate], [s.status, c.status], [s.candidateHourlyRate, c.candidateHourlyRate],
      [s.companyHourlyRate, c.companyHourlyRate], [s.candidateTotal, c.candidateTotal], [s.companyTotal, c.companyTotal],
      [s.completionPercentage, c.completionPercentage], [s.salaryDay, c.salaryDay]];
    if (!fields.every(([a, b]) => same(a, b))) changed.push(c.legacyRef);
  }
  const planned = new Set(plan.contracts.map((c) => c.legacyRef));
  const heldRefs = new Set(plan.held.map((h) => h.legacyRef));
  for (const s of stored) {
    if (planned.has(s.legacyRef)) continue;
    if (!legacyRefs.has(s.legacyRef)) vanished.push(s.legacyRef);
    else if (heldRefs.has(s.legacyRef)) heldButStored.push(s.legacyRef);
  }
  return { missing, changed, vanished, heldButStored,
    storeMatchesPlan: missing.length === 0 && changed.length === 0 && vanished.length === 0 && heldButStored.length === 0 };
}
