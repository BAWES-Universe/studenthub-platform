import { randomUUID } from "node:crypto";
import pg from "pg";
import { databaseUrl } from "../connection.js";

// Recruit import writes (cutover lane, lease extension 2026-12-03 in docs/lanes/recruit/LEASE.md).
// The importer (tools/legacy-import) reads the legacy mirror, plans each row through the recruit
// lane's own rules and calls these. Contract, as the work lane's import store:
// - keyed by the legacy uuid column; a re-run with the same digest writes nothing (unchanged);
// - a legacy record already held with another digest is a conflict carrying both digests, never
//   overwritten;
// - a row the table refuses (a live record with the same name or phone, a rule) is reported with a
//   code and the batch goes on; each row runs in its own savepoint;
// - one transaction per batch, every ref of the batch locked first in one global order;
// - nothing is written to the outbox, the audit or any notice: an imported row is history, not an
//   act by staff.

/** A full-timer as the importer planned it (`tools/legacy-import/src/recruit-fulltimers.ts`). */
export interface RecruitImportFulltimer {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly nameKey: string;
  readonly fields: {
    readonly name: string; readonly phone: string | null; readonly email: string | null; readonly nationalityId: string | null; readonly countryId: string | null;
    readonly areaId: string | null; readonly universityId: string | null; readonly latitude: number | null; readonly longitude: number | null;
    readonly gender: "male" | "female" | "other" | null; readonly birthDate: string | null; readonly employed: boolean | null; readonly drivingLicence: boolean | null;
    readonly currentSalary: string | null; readonly expectedSalary: string | null; readonly currencyCode: string; readonly tags: readonly string[];
    readonly skills: readonly string[]; readonly experience: readonly string[]; readonly cvReference: string | null;
  };
  /** Legacy times as instants; null leaves the database's own time. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

/** A request as the importer planned it (`tools/legacy-import/src/recruit-requests.ts`). Company-level: no store. */
export interface RecruitImportRequest {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly fields: {
    readonly orgId: string; readonly positionTitle: string; readonly description: string; readonly compensationText: string;
    readonly positionType: "full_time" | "part_time"; readonly headcount: number; readonly periodStart: string | null; readonly periodEnd: string | null;
    readonly payModel: "hourly" | "fixed_price" | "monthly_salary" | null; readonly gender: "any" | "male" | "female" | "other"; readonly location: string | null;
    readonly priority: number; readonly status: "draft" | "open" | "filling" | "filled" | "closed"; readonly closeReason: "fulfilled" | "cancelled" | null;
  };
  /** Legacy times as instants; null leaves the database's own time. */
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export type RecruitImportRefusal =
  /** A live record (staff-made or imported) already holds this name or phone: staff decide which stands. */
  | "duplicate_name" | "duplicate_phone"
  /** The table refused the row (a check, a missing catalogue item, text Postgres can't hold). */
  | "invalid";
export interface RecruitImportResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: RecruitImportRefusal }[];
}
/**
 * Two questions, kept apart. Receipt: did the import store what the plan says (each planned uuid held with the
 * planned digest)? Live parity: does the editable record still hold the planned fields today? A digest is a
 * receipt of what was written, never proof of the live row, so live parity re-reads the persisted business fields.
 * Imported created/updated times are not compared: this is business-field parity, not every column.
 */
export interface RecruitImportReconciliation {
  /** Legacy uuids the run covered (planned or reported). */
  readonly legacy: number;
  /** Covered uuids with an imported record. */
  readonly present: number;
  /** Planned uuids with no imported record. */
  readonly missing: readonly string[];
  /** Planned uuids held with another digest (an earlier run wrote other legacy data; never overwritten). */
  readonly changed: readonly string[];
  /** Imported records whose uuid the run did not cover. */
  readonly extra: readonly string[];
  /** Reported uuids an earlier run imported: kept, not verified. */
  readonly held: readonly string[];
  /** Planned uuids held with the planned digest whose persisted fields no longer equal the plan (edited by staff). */
  readonly edited: readonly string[];
  /** Planned uuids held with the planned digest whose record staff archived. */
  readonly archived: readonly string[];
  /** No missing, changed, extra or held uuid. */
  readonly receiptMatchesPlan: boolean;
  /** Business-field parity: every planned record present, unarchived and equal to the plan in each business field (not its times). */
  readonly liveMatchesPlan: boolean;
}

const LEGACY_UUID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const DIGEST = /^[0-9a-f]{64}$/;
/** Reconciliation input that contradicts itself; the message is the code alone (no ref, no field). */
export class RecruitImportInputError extends Error {
  readonly code: "planned_ref_repeated" | "planned_ref_reported";
  constructor(code: "planned_ref_repeated" | "planned_ref_reported") { super(code); this.name = "RecruitImportInputError"; this.code = code; }
}
const sixDecimals = (n: number | null) => n === null || (Number.isFinite(n) && Number(n.toFixed(6)) === n);
const code = (e: unknown) => (e as { code?: string }).code ?? "";
const constraint = (e: unknown) => (e as { constraint?: string }).constraint ?? "";

export class PostgresRecruitImportStore {
  readonly #pool: pg.Pool;
  readonly #owns: boolean;
  constructor(options: { readonly connectionString?: string; readonly pool?: pg.Pool } = {}) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /** Full-timers (R9). A refused or held row is never retried inside the batch. */
  async importFulltimers(rows: readonly RecruitImportFulltimer[]): Promise<RecruitImportResult> {
    const refused: { legacyUuid: string; code: RecruitImportRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    // A uuid, digest or coordinate the table could never hold as given is refused before any query touches it.
    const usable = rows.filter((r) => {
      // A coordinate finer than the column's six decimals would be rounded on insert: a repair, so refused.
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && sixDecimals(r.fields.latitude) && sixDecimals(r.fields.longitude);
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      // Two batches naming one uuid would both miss it and one insert would fail its whole batch: lock every
      // uuid first, in one global order, so the second waits and finds the row unchanged or a conflict.
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_fulltimers:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      for (const row of usable) {
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          const f = row.fields;
          await client.query(`INSERT INTO recruit_fulltimers(id, name, name_key, phone, email, nationality_id, country_id, area_id, university_id, latitude, longitude, gender, birth_date,
            employed, driving_licence, current_salary, expected_salary, currency_code, tags, skills, experience, legacy_cv_reference, legacy_fulltimer_uuid, legacy_digest, created_at, updated_at)
            VALUES($1::uuid, $2, $3, $4, $5, $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::numeric, $11::numeric, $12, $13::date, $14, $15, $16, $17, $18, $19::text[], $20::text[], $21::text[], $22, $23, $24,
              coalesce($25::timestamptz, clock_timestamp()), coalesce($26::timestamptz, $25::timestamptz, clock_timestamp()))`,
            [randomUUID(), f.name, row.nameKey, f.phone, f.email, f.nationalityId, f.countryId, f.areaId, f.universityId, f.latitude, f.longitude, f.gender, f.birthDate,
              f.employed, f.drivingLicence, f.currentSalary, f.expectedSalary, f.currencyCode, [...f.tags], [...f.skills], [...f.experience], f.cvReference,
              row.legacyUuid, row.digest, row.createdAt, row.updatedAt]);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (code(e) === "23505" && constraint(e) === "recruit_fulltimers_name_key") refused.push({ legacyUuid: row.legacyUuid, code: "duplicate_name" });
          else if (code(e) === "23505" && constraint(e) === "recruit_fulltimers_phone_key") refused.push({ legacyUuid: row.legacyUuid, code: "duplicate_phone" });
          else if (["23514", "23503", "22021", "22P02", "22003", "22007", "22008"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
          else throw e;
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally { client.release(); }
    return Object.freeze({ inserted, unchanged, conflicts: Object.freeze(conflicts), refused: Object.freeze(refused) });
  }

  /**
   * Imported full-timers against what the run covered. `planned` rows should be present with their digest and,
   * live, their fields; `reported` uuids (refused, held or reported by the plan) should be absent unless an
   * earlier run wrote them, when they are held.
   */
  async reconcileFulltimers(planned: readonly RecruitImportFulltimer[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    // An inconsistent question gets no answer: a uuid planned twice (the Map would keep one) or both planned and
    // reported (the filter would drop the report) could otherwise reconcile clean. A uuid reported twice is
    // normal (every row sharing a uuid is reported), so reports collapse to a set.
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const { rows } = await this.#pool.query<StoredFulltimer>(`SELECT legacy_fulltimer_uuid AS u, legacy_digest AS digest, archived_at IS NOT NULL AS archived,
      name, name_key, phone, email, nationality_id::text, country_id::text, area_id::text, university_id::text, latitude::float8, longitude::float8, gender,
      birth_date::text, employed, driving_licence, current_salary, expected_salary, currency_code, tags, skills, experience, legacy_cv_reference
      FROM recruit_fulltimers WHERE legacy_fulltimer_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const archived = sorted(receipted.filter((row) => stored.get(row.legacyUuid)!.archived).map((row) => row.legacyUuid));
    const edited = sorted(receipted.filter((row) => !sameFields(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived,
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length && !archived.length });
  }

  /**
   * Requests (R1). Company-level: legacy names no store, so none is written (0460). A refused or held row is never
   * retried inside the batch. No request event is written: an imported request is history, not a status change.
   */
  async importRequests(rows: readonly RecruitImportRequest[]): Promise<RecruitImportResult> {
    const refused: { legacyUuid: string; code: RecruitImportRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest);
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_requests:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      for (const row of usable) {
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          const f = row.fields;
          await client.query(`INSERT INTO recruit_requests(id, org_id, store_id, created_by_principal_id, position_title, description, compensation_text, position_type, headcount,
            period_start, period_end, pay_model, gender, location, priority, status, close_reason, assigned_recruiter_principal_id, legacy_request_uuid, legacy_digest, created_at, updated_at)
            VALUES($1::uuid, $2, NULL, NULL, $3, $4, $5, $6, $7, $8::date, $9::date, $10, $11, $12, $13, $14, $15, NULL, $16, $17,
              coalesce($18::timestamptz, clock_timestamp()), coalesce($19::timestamptz, $18::timestamptz, clock_timestamp()))`,
            [randomUUID(), f.orgId, f.positionTitle, f.description, f.compensationText, f.positionType, f.headcount, f.periodStart, f.periodEnd, f.payModel,
              f.gender, f.location, f.priority, f.status, f.closeReason, row.legacyUuid, row.digest, row.createdAt, row.updatedAt]);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (["23514", "23503", "23502", "22021", "22P02", "22003", "22007", "22008"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
          else throw e;
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally { client.release(); }
    return Object.freeze({ inserted, unchanged, conflicts: Object.freeze(conflicts), refused: Object.freeze(refused) });
  }

  /**
   * Imported requests against what the run covered, as `reconcileFulltimers`. Live parity re-reads the persisted
   * business fields, status included: a request staff moved on since the import is `edited`. Requests are never
   * archived, so `archived` stays empty; a request that gained a store is `edited`.
   */
  async reconcileRequests(planned: readonly RecruitImportRequest[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const { rows } = await this.#pool.query<StoredRequest>(`SELECT legacy_request_uuid AS u, legacy_digest AS digest, org_id, store_id::text, position_title, description,
      compensation_text, position_type, headcount, period_start::text, period_end::text, pay_model, gender, location, priority, status, close_reason
      FROM recruit_requests WHERE legacy_request_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !sameRequest(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }
}

interface StoredRequest {
  readonly u: string; readonly digest: string; readonly org_id: string; readonly store_id: string | null; readonly position_title: string; readonly description: string;
  readonly compensation_text: string; readonly position_type: string; readonly headcount: number; readonly period_start: string | null; readonly period_end: string | null;
  readonly pay_model: string | null; readonly gender: string; readonly location: string | null; readonly priority: number; readonly status: string; readonly close_reason: string | null;
}
/** The persisted request against the planned one, business field by business field; an imported request has no store. Times are not compared. */
function sameRequest(row: RecruitImportRequest, s: StoredRequest): boolean {
  const f = row.fields;
  const live = [s.org_id, s.store_id, s.position_title, s.description, s.compensation_text, s.position_type, s.headcount, s.period_start, s.period_end, s.pay_model,
    s.gender, s.location, s.priority, s.status, s.close_reason];
  const plan = [f.orgId, null, f.positionTitle, f.description, f.compensationText, f.positionType, f.headcount, f.periodStart, f.periodEnd, f.payModel,
    f.gender, f.location, f.priority, f.status, f.closeReason];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredFulltimer {
  readonly u: string; readonly digest: string; readonly archived: boolean; readonly name: string; readonly name_key: string; readonly phone: string | null; readonly email: string | null;
  readonly nationality_id: string | null; readonly country_id: string | null; readonly area_id: string | null; readonly university_id: string | null;
  readonly latitude: number | null; readonly longitude: number | null; readonly gender: string | null; readonly birth_date: string | null; readonly employed: boolean | null;
  readonly driving_licence: boolean | null; readonly current_salary: string | null; readonly expected_salary: string | null; readonly currency_code: string;
  readonly tags: readonly string[]; readonly skills: readonly string[]; readonly experience: readonly string[]; readonly legacy_cv_reference: string | null;
}
/** The persisted record against the planned one, business field by business field, lists in order. Imported times are not compared. */
function sameFields(row: RecruitImportFulltimer, s: StoredFulltimer): boolean {
  const f = row.fields;
  const live = [s.name, s.name_key, s.phone, s.email, s.nationality_id, s.country_id, s.area_id, s.university_id, s.latitude, s.longitude, s.gender, s.birth_date,
    s.employed, s.driving_licence, s.current_salary, s.expected_salary, s.currency_code, s.tags, s.skills, s.experience, s.legacy_cv_reference];
  const plan = [f.name, row.nameKey, f.phone, f.email, f.nationalityId, f.countryId, f.areaId, f.universityId, f.latitude, f.longitude, f.gender, f.birthDate,
    f.employed, f.drivingLicence, f.currentSalary, f.expectedSalary, f.currencyCode, f.tags, f.skills, f.experience, f.cvReference];
  return JSON.stringify(live) === JSON.stringify(plan);
}
