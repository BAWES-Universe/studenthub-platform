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
export interface RecruitImportReconciliation {
  /** Legacy uuids the run covered (planned or reported). */
  readonly legacy: number;
  /** Covered uuids with an imported record. */
  readonly present: number;
  /** Planned uuids with no imported record. */
  readonly missing: readonly string[];
  /** Imported records whose uuid the run did not cover. */
  readonly extra: readonly string[];
  /** Reported uuids an earlier run imported: kept, not verified. */
  readonly held: readonly string[];
  readonly clean: boolean;
}

const LEGACY_UUID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const DIGEST = /^[0-9a-f]{64}$/;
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
    // A uuid or digest the table could never hold is refused before any query touches it.
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest);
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
   * Imported full-timers against what the run covered. `planned` uuids should be present; `reported` uuids
   * (refused, held or reported by the plan) should be absent unless an earlier run wrote them, when they are held.
   */
  async reconcileFulltimers(planned: readonly string[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const { rows } = await this.#pool.query<{ u: string }>("SELECT legacy_fulltimer_uuid AS u FROM recruit_fulltimers WHERE legacy_fulltimer_uuid IS NOT NULL ORDER BY 1");
    const stored = new Set(rows.map((r) => r.u));
    const p = new Set(planned), r = new Set(reported.filter((u) => !p.has(u)));
    const missing = [...p].filter((u) => !stored.has(u)).sort();
    const held = [...r].filter((u) => stored.has(u)).sort();
    const extra = [...stored].filter((u) => !p.has(u) && !r.has(u)).sort();
    const present = [...p, ...r].filter((u) => stored.has(u)).length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, extra, held, clean: !missing.length && !extra.length && !held.length });
  }
}
