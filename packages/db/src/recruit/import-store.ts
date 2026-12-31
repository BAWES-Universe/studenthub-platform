import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { databaseUrl } from "../connection.js";
import { HELD_PERSON_HOLDS_SQL } from "../import/legacy-person.js";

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
  /**
   * The recruiter legacy recorded and legacy's own assignment time (R2), written to the request's legacy recruiter
   * (0463), never to its live assignee. History only: it grants no read or write on the request or its people, so a
   * grant the person has since lost does not erase it, and their own deletion still does (ON DELETE SET NULL).
   */
  readonly recruiter?: { readonly principalId: string; readonly assignedAt: string } | null;
}

/**
 * A legacy suggestion as the importer planned it (`tools/legacy-import/src/recruit-suggestions.ts`): a read-only card
 * recording what legacy recorded (0462, 0463), bound to the exact request and full-timer the same run accepted.
 */
export interface RecruitImportSuggestion {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly subject: { readonly kind: "person"; readonly principalId: string } | { readonly kind: "fulltimer"; readonly fulltimerUuid: string; readonly fulltimerDigest: string };
  readonly stage: "suggested" | "withdrawn" | "offered";
  readonly legacyStatus: 1 | 2 | 3;
  readonly suggestedAt: string | null;
}
export type RecruitImportSuggestionRefusal =
  /** No imported request with this uuid, or one held with other data than this run planned. */
  | "no_request" | "request_not_accepted"
  /** No such person; no imported full-timer with this uuid, or one held with other data. */
  | "no_person" | "no_fulltimer" | "fulltimer_not_accepted"
  /** The person's account link is no longer the one this run read (unlinked or moved): nothing is written for them. */
  | "linkChanged"
  /** Another card already holds this person or full-timer on the request: never merged or overwritten. */
  | "card_conflict"
  | "invalid";
export interface RecruitImportSuggestionResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: RecruitImportSuggestionRefusal }[];
}

/**
 * A legacy invitation as the importer planned it (`tools/legacy-import/src/recruit-invitations.ts`): read-only history
 * (0462, 0464) of one person invited to the exact request the same run accepted. Legacy's times are kept as they are.
 */
export interface RecruitImportInvitation {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly principalId: string;
  readonly status: "sent" | "seen" | "accepted" | "declined";
  readonly legacyStatus: 1 | 2 | 3;
  readonly createdAt: string;
  readonly seenAt: string | null;
  readonly answeredAt: string | null;
}
export type RecruitImportInvitationRefusal =
  /** No imported request with this uuid, or one held with other data than this run planned. */
  | "no_request" | "request_not_accepted"
  /** No such person. */
  | "no_person"
  /** The person's account link is no longer the one this run read (unlinked or moved): nothing is written for them. */
  | "linkChanged"
  /** The person already has an invitation on the request: never merged or overwritten. */
  | "invitation_conflict"
  | "invalid";
export interface RecruitImportInvitationResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: RecruitImportInvitationRefusal }[];
}
/**
 * A legacy request application as the importer planned it (`tools/legacy-import/src/recruit-applications.ts`):
 * read-only history (0462, 0465) of one person applying to the exact request the same run accepted. Legacy's times are
 * kept as they are; the decision time is legacy's update time.
 */
export interface RecruitImportApplication {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly principalId: string;
  readonly status: "applied" | "accepted" | "rejected";
  readonly legacyStatus: 0 | 1 | 2 | 3;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}
export type RecruitImportApplicationRefusal =
  /** No imported request with this uuid, or one held with other data than this run planned. */
  | "no_request" | "request_not_accepted"
  /** No such person. */
  | "no_person"
  /** The person's account link is no longer the one this run read (unlinked or moved): nothing is written for them. */
  | "linkChanged"
  /** The person already has an application on the request: never merged or overwritten. */
  | "application_conflict"
  | "invalid";
export interface RecruitImportApplicationResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: RecruitImportApplicationRefusal }[];
}
/**
 * A legacy request interview as the importer planned it (`tools/legacy-import/src/recruit-interviews.ts`): read-only
 * history (0466) hung on the exact imported application the same run accepted, with that application's request and
 * person. No card, duration, mode, location or outcome: legacy records none of them on the interview. Legacy's times are
 * kept as they are; a closed interview's time is legacy's update time, never a proven close time.
 */
export interface RecruitImportInterview {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly applicationUuid: string;
  readonly applicationDigest: string;
  readonly requestUuid: string;
  readonly principalId: string;
  readonly status: "scheduled" | "cancelled";
  readonly legacyStatus: 0 | 1 | 2 | 3;
  readonly createdAt: string;
  readonly interviewAt: string;
  readonly legacyUpdatedAt: string | null;
}
export type RecruitImportInterviewRefusal =
  /** No imported application with this uuid, or one held with other data than this run planned. */
  | "no_application" | "application_not_accepted"
  /** The held application sits on another request or belongs to another person than planned. */
  | "application_mismatch"
  /** The person's account link is no longer the one this run read (unlinked or moved): nothing is written for them. */
  | "linkChanged"
  | "invalid";
export interface RecruitImportInterviewResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: RecruitImportInterviewRefusal }[];
}
/**
 * A legacy job as the importer planned it (`tools/legacy-import/src/recruit-jobs.ts`): read-only history (0467) on the
 * exact imported request the same run accepted. No free text and no author: legacy's descriptions are never copied. An
 * imported job is never active (a legacy draft stays a draft; active and closed are stored closed).
 */
export interface RecruitImportJob {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly areaId: string | null;
  readonly position: string;
  readonly positionAr: string | null;
  readonly hoursPerDay: number | null;
  readonly daysPerWeek: number | null;
  readonly compensationType: string | null;
  readonly compensationAmount: string | null;
  readonly minAge: number | null;
  readonly maxAge: number | null;
  readonly gender: "any" | "male" | "female" | "other";
  readonly availableFrom: string | null;
  readonly availableTo: string | null;
  readonly status: "draft" | "closed";
  readonly legacyStatus: 0 | 1 | 2 | 10;
  readonly skills: readonly string[];
  readonly createdAt: string;
  readonly legacyUpdatedAt: string | null;
}
export type RecruitImportJobRefusal = "no_request" | "request_not_accepted" | "invalid";
/** A legacy job interest as the importer planned it: read-only application history (0467) on the exact imported job the same run accepted. */
export interface RecruitImportJobInterest {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly jobUuid: string;
  readonly jobDigest: string;
  readonly principalId: string;
  readonly status: "interested" | "shortlisted" | "rejected";
  readonly legacyStatus: "INTERESTED" | "SHORTLISTED" | "REJECTED";
  readonly createdAt: string;
  readonly legacyUpdatedAt: string | null;
}
export type RecruitImportJobInterestRefusal =
  | "no_job" | "job_not_accepted" | "no_person"
  /** The person's account link is no longer the one this run read (unlinked or moved): nothing is written for them. */
  | "linkChanged"
  /** The person already has an application on the job: never merged or overwritten. */
  | "interest_conflict"
  | "invalid";
/**
 * A legacy checklist step as the importer planned it (`tools/legacy-import/src/recruit-checklist.ts`): an inert history
 * reference (0468) with a deterministic placeholder name keyed by its source uuid. Legacy's labels are never read. It is
 * never active or required; legacy's own required flag is kept apart.
 */
export interface RecruitImportChecklistStep {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly legacyRequired: boolean;
  readonly createdAt: string;
  readonly legacyUpdatedAt: string | null;
}
/**
 * The only names an imported checklist step may carry: bilingual placeholders keyed by its source uuid. The importer's
 * planner (`checklistPlaceholderEn`/`Ar`) derives the same text; the db suite asserts the two agree.
 */
export function checklistPlaceholderNames(legacyUuid: string): { readonly nameEn: string; readonly nameAr: string } {
  const key = createHash("sha256").update(`recruit-checklist:${legacyUuid}`).digest("hex").slice(0, 12);
  return { nameEn: `Legacy step ${key}`, nameAr: `خطوة من النظام السابق ${key}` };
}
/**
 * A legacy checklist tick as the importer planned it (`tools/legacy-import/src/recruit-checklist-ticks.ts`): legacy step
 * `stepUuid` was ticked on legacy request `requestUuid` by legacy note `legacyUuid`. No text, time or author.
 */
export interface RecruitImportChecklistTick {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly stepUuid: string;
  readonly stepDigest: string;
}
export type RecruitImportChecklistTickRefusal = "no_request" | "request_not_accepted" | "no_step" | "step_not_accepted" | "invalid";
/**
 * A legacy story as the importer planned it (`tools/legacy-import/src/recruit-stories.ts`, S1): legacy's work record on the
 * imported card `cardUuid`, whose request is `requestUuid`. Status and is_old are legacy's raw values, never mapped.
 */
export interface RecruitImportStory {
  readonly legacyUuid: string;
  readonly digest: string;
  readonly cardUuid: string;
  readonly cardDigest: string;
  readonly requestUuid: string;
  readonly requestDigest: string;
  readonly legacyStatus: number;
  readonly legacyIsOld: 0 | 1 | null;
  readonly timeSpent: number | null;
  readonly numberOfEmployees: number | null;
  readonly recruiterPrincipalId: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}
export type RecruitImportStoryRefusal = "no_card" | "card_not_accepted" | "request_mismatch" | "request_not_accepted"
  /** The card's person link is no longer the one this run read: the story is not written. */
  | "linkChanged" | "invalid";
export interface RecruitImportRowsResult<Code extends string> {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyUuid: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyUuid: string; readonly code: Code }[];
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
/**
 * Requests also list planned uuids whose legacy recruiter is held as forgotten, proven by that person no longer
 * existing (deleted, so ON DELETE SET NULL cleared it, or gone before the import): not an edit. A recruiter missing
 * while the person still exists is `edited`.
 */
export interface RecruitImportRequestReconciliation extends RecruitImportReconciliation {
  readonly recruiterForgotten: readonly string[];
}

const LINK_HOLDS_SQL = "SELECT 1 FROM legacy_account_links WHERE principal_id = $1 AND legacy_candidate_id = $2 FOR SHARE";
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
  /** Principal to the legacy candidate whose link the run read; null only where no link is checked (store tests). */
  readonly #linkedCandidate: ReadonlyMap<string, string> | null;
  /**
   * `links` is the run's people map (legacy candidate to principal), the one its rows were planned with. The importers
   * that write a person's history (suggestions, stories on a person's card, invitations, applications, interviews, job interests) then re-read
   * that person's link `FOR SHARE` inside the transaction that commits the row, before any held row counts as
   * unchanged, and refuse `linkChanged` when it no longer names the same candidate. The operator CLI always passes
   * it; `null` turns the check off and is for store tests of the other rules only.
   */
  constructor(options: { readonly connectionString?: string; readonly pool?: pg.Pool; readonly links: ReadonlyMap<string, string> | null }) {
    this.#owns = !options.pool;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
    this.#linkedCandidate = options.links === null ? null : new Map([...options.links].map(([candidate, principal]) => [principal, candidate] as const));
  }
  /**
   * True when principal's live link still names the candidate the run read, locked `FOR SHARE` until this transaction
   * ends so an unlink or relink waits for the commit. One indexed read per principal per call (`seen`).
   */
  async #linkHolds(client: pg.PoolClient, principalId: string, seen: Map<string, boolean>): Promise<boolean> {
    if (this.#linkedCandidate === null) return true;
    const known = seen.get(principalId);
    if (known !== undefined) return known;
    const candidate = this.#linkedCandidate.get(principalId);
    // No link names them: a held person (never signed in) holds while their held row does, locked the same way.
    const holds = candidate !== undefined && ((await client.query(LINK_HOLDS_SQL, [principalId, candidate])).rowCount === 1
      || (await client.query(HELD_PERSON_HOLDS_SQL, [principalId, candidate])).rowCount === 1);
    seen.set(principalId, holds);
    return holds;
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
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && (!r.recruiter || (typeof r.recruiter.principalId === "string" && !Number.isNaN(Date.parse(r.recruiter.assignedAt))));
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
          // The legacy recruiter is history (0463): no live assignee is written, so it opens no access. A person no
          // longer here is not written (as if forgotten); legacy's time is kept.
          const recruiter = row.recruiter ?? null;
          await client.query(`INSERT INTO recruit_requests(id, org_id, store_id, created_by_principal_id, position_title, description, compensation_text, position_type, headcount,
            period_start, period_end, pay_model, gender, location, priority, status, close_reason, legacy_recruiter_principal_id, legacy_recruiter_at, legacy_request_uuid, legacy_digest, created_at, updated_at)
            VALUES($1::uuid, $2, NULL, NULL, $3, $4, $5, $6, $7, $8::date, $9::date, $10, $11, $12, $13, $14, $15, (SELECT id FROM principals WHERE id = $20::text), $21::timestamptz, $16, $17,
              coalesce($18::timestamptz, clock_timestamp()), coalesce($19::timestamptz, $18::timestamptz, clock_timestamp()))`,
            [randomUUID(), f.orgId, f.positionTitle, f.description, f.compensationText, f.positionType, f.headcount, f.periodStart, f.periodEnd, f.payModel,
              f.gender, f.location, f.priority, f.status, f.closeReason, row.legacyUuid, row.digest, row.createdAt, row.updatedAt, recruiter?.principalId ?? null, recruiter?.assignedAt ?? null]);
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
   * archived, so `archived` stays empty; a request that gained a store is `edited`. The legacy recruiter is compared too:
   * one missing because the person no longer exists is `recruiterForgotten`, not an edit; a missing one whose person
   * still exists, and any other difference in recruiter or assignment time, is `edited`.
   */
  async reconcileRequests(planned: readonly RecruitImportRequest[], reported: readonly string[] = []): Promise<RecruitImportRequestReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    // Requests and principals are read in one snapshot, so a person deleted between the two reads cannot look forgotten.
    const plannedRecruiters = [...new Set(planned.flatMap((row) => row.recruiter ? [row.recruiter.principalId] : []))];
    const client = await this.#pool.connect();
    let rows: StoredRequest[];
    let existing: Set<string>;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      rows = (await client.query<StoredRequest>(`SELECT legacy_request_uuid AS u, legacy_digest AS digest, org_id, store_id::text, position_title, description,
      compensation_text, position_type, headcount, period_start::text, period_end::text, pay_model, gender, location, priority, status, close_reason,
      legacy_recruiter_principal_id AS recruiter, to_char(legacy_recruiter_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS assigned_at,
      assigned_recruiter_principal_id AS live_recruiter
      FROM recruit_requests WHERE legacy_request_uuid IS NOT NULL ORDER BY 1`)).rows;
      // Forgetting is proven, never assumed: read which planned recruiters still exist.
      existing = new Set((await client.query<{ id: string }>("SELECT id FROM principals WHERE id = ANY($1::text[])", [plannedRecruiters])).rows.map((x) => x.id));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const forgotten = (row: RecruitImportRequest) => !!row.recruiter && stored.get(row.legacyUuid)!.recruiter === null && !existing.has(row.recruiter.principalId);
    const recruiterForgotten = sorted(receipted.filter(forgotten).map((row) => row.legacyUuid));
    // A live assignee on an imported request is an edit: history never carries one (0463).
    const edited = sorted(receipted.filter((row) => !sameRequest(row, stored.get(row.legacyUuid)!) || stored.get(row.legacyUuid)!.live_recruiter !== null
      || !sameAssignment(row, stored.get(row.legacyUuid)!, forgotten(row))).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [], recruiterForgotten,
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }

  /**
   * Suggestions (R2): one read-only card each, keyed by `legacy_suggestion_uuid`. The card binds to the request and
   * full-timer with the digests this run planned, so a parent held from an earlier run with other data is refused,
   * never used. A card that would join a person or full-timer already on the request is refused (`card_conflict`),
   * never merged. No pipeline event, request status change, outbox row or notice is written: the card is history.
   */
  async importSuggestions(rows: readonly RecruitImportSuggestion[]): Promise<RecruitImportSuggestionResult> {
    const refused: { legacyUuid: string; code: RecruitImportSuggestionRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest)
        && (r.subject.kind === "person" || (LEGACY_UUID.test(r.subject.fulltimerUuid) && DIGEST.test(r.subject.fulltimerDigest)))
        && (r.suggestedAt === null || !Number.isNaN(Date.parse(r.suggestedAt)));
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_pipeline_cards:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      const links = new Map<string, boolean>();
      for (const row of usable) {
        // Before the held check: a replay counts as unchanged only while its person's link still holds.
        if (row.subject.kind === "person" && !await this.#linkHolds(client, row.subject.principalId, links)) { refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" }); continue; }
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        const request = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1 FOR SHARE", [row.requestUuid])).rows[0];
        if (!request) { refused.push({ legacyUuid: row.legacyUuid, code: "no_request" }); continue; }
        if (request.legacy_digest !== row.requestDigest) { refused.push({ legacyUuid: row.legacyUuid, code: "request_not_accepted" }); continue; }
        let person: string | null = null, fulltimer: string | null = null;
        if (row.subject.kind === "person") {
          if (!(await client.query("SELECT 1 FROM principals WHERE id = $1 FOR SHARE", [row.subject.principalId])).rowCount) { refused.push({ legacyUuid: row.legacyUuid, code: "no_person" }); continue; }
          person = row.subject.principalId;
        } else {
          const found = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = $1 FOR SHARE", [row.subject.fulltimerUuid])).rows[0];
          if (!found) { refused.push({ legacyUuid: row.legacyUuid, code: "no_fulltimer" }); continue; }
          if (found.legacy_digest !== row.subject.fulltimerDigest) { refused.push({ legacyUuid: row.legacyUuid, code: "fulltimer_not_accepted" }); continue; }
          fulltimer = found.id;
        }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          await client.query(`INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, fulltimer_id, stage, legacy_suggestion_uuid, legacy_digest, legacy_status, legacy_at, created_at, updated_at)
            VALUES($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8::smallint, $9::timestamptz, coalesce($9::timestamptz, clock_timestamp()), coalesce($9::timestamptz, clock_timestamp()))`,
            [randomUUID(), request.id, person, fulltimer, row.stage, row.legacyUuid, row.digest, row.legacyStatus, row.suggestedAt]);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (code(e) === "23505" && ["recruit_pipeline_cards_request_id_person_principal_id_key", "recruit_pipeline_cards_fulltimer_key"].includes(constraint(e))) {
            refused.push({ legacyUuid: row.legacyUuid, code: "card_conflict" });
          } else if (["23514", "23503", "23502", "22021", "22P02", "22003", "22007", "22008"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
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
   * Imported cards against what the run covered, as `reconcileFulltimers`. Live parity re-reads the persisted parent,
   * subject, stage and legacy status and time. Imported cards are read-only (0462), so `edited` means a write that
   * went around that rule; cards are never archived.
   */
  async reconcileSuggestions(planned: readonly RecruitImportSuggestion[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const { rows } = await this.#pool.query<StoredCard>(`SELECT c.legacy_suggestion_uuid AS u, c.legacy_digest AS digest, r.legacy_request_uuid AS request_uuid, c.person_principal_id,
      f.legacy_fulltimer_uuid AS fulltimer_uuid, c.stage, c.legacy_status, to_char(c.legacy_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS legacy_at, c.assignment_id::text
      FROM recruit_pipeline_cards c JOIN recruit_requests r ON r.id = c.request_id LEFT JOIN recruit_fulltimers f ON f.id = c.fulltimer_id
      WHERE c.legacy_suggestion_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !sameCard(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }

  /**
   * Invitations (R4): one read-only invitation each, keyed by `legacy_invitation_uuid`, bound to the request with the
   * digest this run planned, so a request held from an earlier run with other data is refused, never used. An
   * invitation that would join one the person already has on the request is refused (`invitation_conflict`), never
   * merged. No outbox row, event or notice is written: the invitation is history.
   */
  async importInvitations(rows: readonly RecruitImportInvitation[]): Promise<RecruitImportInvitationResult> {
    const refused: { legacyUuid: string; code: RecruitImportInvitationRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const time = (t: string | null) => t === null || !Number.isNaN(Date.parse(t));
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest)
        && typeof r.principalId === "string" && r.principalId.length > 0 && !Number.isNaN(Date.parse(r.createdAt)) && time(r.seenAt) && time(r.answeredAt);
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_invitations:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      const links = new Map<string, boolean>();
      for (const row of usable) {
        // Before the held check: a replay counts as unchanged only while its person's link still holds.
        if (!await this.#linkHolds(client, row.principalId, links)) { refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" }); continue; }
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_invitations WHERE legacy_invitation_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        const request = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1 FOR SHARE", [row.requestUuid])).rows[0];
        if (!request) { refused.push({ legacyUuid: row.legacyUuid, code: "no_request" }); continue; }
        if (request.legacy_digest !== row.requestDigest) { refused.push({ legacyUuid: row.legacyUuid, code: "request_not_accepted" }); continue; }
        if (!(await client.query("SELECT 1 FROM principals WHERE id = $1 FOR SHARE", [row.principalId])).rowCount) { refused.push({ legacyUuid: row.legacyUuid, code: "no_person" }); continue; }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          await client.query(`INSERT INTO recruit_invitations(id, request_id, person_principal_id, status, legacy_invitation_uuid, legacy_digest, legacy_status, created_at, seen_at, answered_at, updated_at)
            VALUES($1::uuid, $2::uuid, $3, $4, $5, $6, $7::smallint, $8::timestamptz, $9::timestamptz, $10::timestamptz, greatest($8::timestamptz, $9::timestamptz, $10::timestamptz))`,
            [randomUUID(), request.id, row.principalId, row.status, row.legacyUuid, row.digest, row.legacyStatus, row.createdAt, row.seenAt, row.answeredAt]);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (code(e) === "23505" && constraint(e) === "recruit_invitations_request_id_person_principal_id_key") refused.push({ legacyUuid: row.legacyUuid, code: "invitation_conflict" });
          else if (["23514", "23503", "23502", "22021", "22P02", "22003", "22007", "22008"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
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
   * Imported invitations against what the run covered, as `reconcileSuggestions`. Live parity re-reads the persisted
   * request, person, status, legacy status and times. Imported invitations are read-only (0464), so `edited` means a
   * write that went around that rule; invitations are never archived.
   */
  async reconcileInvitations(planned: readonly RecruitImportInvitation[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const at = (c: string) => `to_char(i.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredInvitation>(`SELECT i.legacy_invitation_uuid AS u, i.legacy_digest AS digest, r.legacy_request_uuid AS request_uuid, i.person_principal_id,
      i.status, i.legacy_status, ${at("created_at")}, ${at("seen_at")}, ${at("answered_at")}, i.invited_by_principal_id
      FROM recruit_invitations i JOIN recruit_requests r ON r.id = i.request_id WHERE i.legacy_invitation_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !sameInvitation(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }

  /**
   * Request applications (R7b): one read-only application each, keyed by `legacy_application_uuid`, bound to the
   * request with the digest this run planned, so a request held from an earlier run with other data is refused, never
   * used. An application that would join one the person already has on the request is refused (`application_conflict`),
   * never merged. No outbox row, event, notice or pipeline card is written: the application is history.
   */
  async importApplications(rows: readonly RecruitImportApplication[]): Promise<RecruitImportApplicationResult> {
    const refused: { legacyUuid: string; code: RecruitImportApplicationRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest)
        && typeof r.principalId === "string" && r.principalId.length > 0 && !Number.isNaN(Date.parse(r.createdAt))
        && ((r.status === "applied") === (r.decidedAt === null)) && (r.decidedAt === null || !Number.isNaN(Date.parse(r.decidedAt)));
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_request_applications:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      const links = new Map<string, boolean>();
      for (const row of usable) {
        // Before the held check: a replay counts as unchanged only while its person's link still holds.
        if (!await this.#linkHolds(client, row.principalId, links)) { refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" }); continue; }
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_request_applications WHERE legacy_application_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        const request = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1 FOR SHARE", [row.requestUuid])).rows[0];
        if (!request) { refused.push({ legacyUuid: row.legacyUuid, code: "no_request" }); continue; }
        if (request.legacy_digest !== row.requestDigest) { refused.push({ legacyUuid: row.legacyUuid, code: "request_not_accepted" }); continue; }
        if (!(await client.query("SELECT 1 FROM principals WHERE id = $1 FOR SHARE", [row.principalId])).rowCount) { refused.push({ legacyUuid: row.legacyUuid, code: "no_person" }); continue; }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          await client.query(`INSERT INTO recruit_request_applications(id, request_id, person_principal_id, status, legacy_application_uuid, legacy_digest, legacy_status, created_at, decided_at)
            VALUES($1::uuid, $2::uuid, $3, $4, $5, $6, $7::smallint, $8::timestamptz, $9::timestamptz)`,
            [randomUUID(), request.id, row.principalId, row.status, row.legacyUuid, row.digest, row.legacyStatus, row.createdAt, row.decidedAt]);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (code(e) === "23505" && constraint(e) === "recruit_request_applications_request_id_person_principal_id_key") refused.push({ legacyUuid: row.legacyUuid, code: "application_conflict" });
          else if (["23514", "23503", "23502", "22021", "22P02", "22003", "22007", "22008"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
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
   * Imported applications against what the run covered, as `reconcileInvitations`. Live parity re-reads the persisted
   * request, person, status, legacy status and times, and expects no decider. Imported applications are read-only (0465),
   * so `edited` means a write that went around that rule; applications are never archived.
   */
  async reconcileApplications(planned: readonly RecruitImportApplication[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const at = (c: string) => `to_char(a.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredApplication>(`SELECT a.legacy_application_uuid AS u, a.legacy_digest AS digest, r.legacy_request_uuid AS request_uuid, a.person_principal_id,
      a.status, a.legacy_status, ${at("created_at")}, ${at("decided_at")}, a.decided_by_principal_id
      FROM recruit_request_applications a JOIN recruit_requests r ON r.id = a.request_id WHERE a.legacy_application_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !sameApplication(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }

  /**
   * Interviews (R6). Each is checked against the imported application held under its uuid with the digest this run
   * planned (an application held from an earlier run with other data is refused, never used), and that application's
   * request and person must be the planned ones. No outbox row, event, notice, card or evaluation is written: the
   * interview is history, and no native calendar reads it (they all join a card).
   */
  async importInterviews(rows: readonly RecruitImportInterview[]): Promise<RecruitImportInterviewResult> {
    const refused: { legacyUuid: string; code: RecruitImportInterviewRefusal }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const time = (t: string) => !Number.isNaN(Date.parse(t));
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && LEGACY_UUID.test(r.applicationUuid) && DIGEST.test(r.applicationDigest)
        && LEGACY_UUID.test(r.requestUuid) && typeof r.principalId === "string" && r.principalId.length > 0 && time(r.createdAt) && time(r.interviewAt)
        && ((r.status === "scheduled") === (r.legacyUpdatedAt === null)) && (r.legacyUpdatedAt === null || time(r.legacyUpdatedAt));
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_interviews:' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid)]);
      const links = new Map<string, boolean>();
      for (const row of usable) {
        // Before the held check: a replay counts as unchanged only while its person's link still holds.
        if (!await this.#linkHolds(client, row.principalId, links)) { refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" }); continue; }
        const { rows: held } = await client.query<{ legacy_digest: string }>("SELECT legacy_digest FROM recruit_interviews WHERE legacy_interview_uuid = $1", [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        const application = (await client.query<{ id: string; legacy_digest: string; request_uuid: string | null; person_principal_id: string }>(
          `SELECT a.id, a.legacy_digest, r.legacy_request_uuid AS request_uuid, a.person_principal_id
           FROM recruit_request_applications a JOIN recruit_requests r ON r.id = a.request_id WHERE a.legacy_application_uuid = $1 FOR SHARE OF a`, [row.applicationUuid])).rows[0];
        if (!application) { refused.push({ legacyUuid: row.legacyUuid, code: "no_application" }); continue; }
        if (application.legacy_digest !== row.applicationDigest) { refused.push({ legacyUuid: row.legacyUuid, code: "application_not_accepted" }); continue; }
        if (application.request_uuid !== row.requestUuid || application.person_principal_id !== row.principalId) {
          refused.push({ legacyUuid: row.legacyUuid, code: "application_mismatch" }); continue;
        }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          await client.query(`INSERT INTO recruit_interviews(id, application_id, scheduled_at, status, legacy_interview_uuid, legacy_digest, legacy_status, created_at, closed_at)
            VALUES($1::uuid, $2::uuid, $3::timestamptz, $4, $5, $6, $7::smallint, $8::timestamptz, $9::timestamptz)`,
            [randomUUID(), application.id, row.interviewAt, row.status, row.legacyUuid, row.digest, row.legacyStatus, row.createdAt, row.legacyUpdatedAt]);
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
   * Imported interviews against what the run covered, as `reconcileApplications`. Live parity re-reads the persisted
   * application, request, person, status, legacy status and times, and expects no card, duration, mode, location,
   * scheduler, closer or evaluation. Imported interviews are read-only (0466), so `edited` means a write that went
   * around that rule; interviews are never archived.
   */
  async reconcileInterviews(planned: readonly RecruitImportInterview[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
    const at = (c: string) => `to_char(i.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredInterview>(`SELECT i.legacy_interview_uuid AS u, i.legacy_digest AS digest, a.legacy_application_uuid AS application_uuid, a.legacy_digest AS application_digest,
      r.legacy_request_uuid AS request_uuid, a.person_principal_id, i.status, i.legacy_status, ${at("created_at")}, ${at("scheduled_at")}, ${at("closed_at")},
      i.card_id, i.duration_minutes, i.mode, i.location, i.scheduled_by_principal_id, i.closed_by_principal_id,
      EXISTS (SELECT 1 FROM recruit_interview_evaluations e WHERE e.interview_id = i.id) AS evaluated
      FROM recruit_interviews i LEFT JOIN recruit_request_applications a ON a.id = i.application_id LEFT JOIN recruit_requests r ON r.id = a.request_id
      WHERE i.legacy_interview_uuid IS NOT NULL ORDER BY 1`);
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !sameInterview(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }
  /** Runs one insert-only import batch: per-uuid advisory locks, held digests compared, each row in its own savepoint. */
  async #importBatch<R extends { readonly legacyUuid: string; readonly digest: string }, Code extends string>(
    table: string, key: string, rows: readonly R[], valid: (r: R) => boolean,
    insert: (client: pg.PoolClient, row: R) => Promise<Code | "insert">, conflict: (e: unknown) => Code | undefined,
    person?: { readonly of: (client: pg.PoolClient, r: R) => string | null | Promise<string | null>; readonly code: Code },
  ): Promise<RecruitImportRowsResult<Code | "invalid">> {
    const refused: { legacyUuid: string; code: Code | "invalid" }[] = [];
    const conflicts: { legacyUuid: string; existingDigest: string; incomingDigest: string }[] = [];
    let inserted = 0, unchanged = 0;
    const usable = rows.filter((r) => {
      const ok = LEGACY_UUID.test(r.legacyUuid) && DIGEST.test(r.digest) && valid(r);
      if (!ok) refused.push({ legacyUuid: r.legacyUuid, code: "invalid" });
      return ok;
    });
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended($2 || ':' || u, 0) AS k FROM unnest($1::text[]) u) t ORDER BY k`,
        [usable.map((r) => r.legacyUuid), table]);
      const links = new Map<string, boolean>();
      for (const row of usable) {
        // Before the held check: a replay counts as unchanged only while its person's link still holds.
        const subject = person ? await person.of(client, row) : null;
        if (person && subject !== null && !await this.#linkHolds(client, subject, links)) { refused.push({ legacyUuid: row.legacyUuid, code: person.code }); continue; }
        const { rows: held } = await client.query<{ legacy_digest: string }>(`SELECT legacy_digest FROM ${table} WHERE ${key} = $1`, [row.legacyUuid]);
        if (held[0]) {
          if (held[0].legacy_digest === row.digest) unchanged++;
          else conflicts.push({ legacyUuid: row.legacyUuid, existingDigest: held[0].legacy_digest, incomingDigest: row.digest });
          continue;
        }
        await client.query("SAVEPOINT recruit_import_row");
        try {
          const outcome = await insert(client, row);
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          if (outcome === "insert") inserted++; else refused.push({ legacyUuid: row.legacyUuid, code: outcome });
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT recruit_import_row");
          await client.query("RELEASE SAVEPOINT recruit_import_row");
          const known = conflict(e);
          if (known) refused.push({ legacyUuid: row.legacyUuid, code: known });
          else if (["23514", "23503", "23502", "22021", "22P02", "22003", "22007", "22008", "22001"].includes(code(e))) refused.push({ legacyUuid: row.legacyUuid, code: "invalid" });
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

  /** Receipt and live parity against what the run covered, as `reconcileApplications`. */
  #reconcile<R extends { readonly legacyUuid: string; readonly digest: string }, S extends { readonly u: string; readonly digest: string }>(
    planned: readonly R[], reported: readonly string[], rows: readonly S[], same: (row: R, s: S) => boolean,
  ): RecruitImportReconciliation {
    const stored = new Map(rows.map((r) => [r.u, r]));
    const p = new Map(planned.map((row) => [row.legacyUuid, row]));
    const r = new Set(reported);
    const sorted = (xs: Iterable<string>) => [...xs].sort();
    const missing = sorted([...p.keys()].filter((u) => !stored.has(u)));
    const changed = sorted([...p.values()].filter((row) => stored.has(row.legacyUuid) && stored.get(row.legacyUuid)!.digest !== row.digest).map((row) => row.legacyUuid));
    const held = sorted([...r].filter((u) => stored.has(u)));
    const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));
    const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);
    const edited = sorted(receipted.filter((row) => !same(row, stored.get(row.legacyUuid)!)).map((row) => row.legacyUuid));
    const present = [...p.keys(), ...r].filter((u) => stored.has(u)).length;
    const receiptMatchesPlan = !missing.length && !changed.length && !extra.length && !held.length;
    return Object.freeze({ legacy: p.size + r.size, present, missing, changed, extra, held, edited, archived: [],
      receiptMatchesPlan, liveMatchesPlan: !missing.length && !changed.length && !edited.length });
  }

  #checkPlanned(planned: readonly { readonly legacyUuid: string }[], reported: readonly string[]) {
    const seen = new Set<string>();
    for (const row of planned) {
      if (seen.has(row.legacyUuid)) throw new RecruitImportInputError("planned_ref_repeated");
      seen.add(row.legacyUuid);
    }
    if (reported.some((u) => seen.has(u))) throw new RecruitImportInputError("planned_ref_reported");
  }

  /**
   * Jobs (R7). Each is checked against the imported request held under its uuid with the digest this run planned, as
   * `importApplications`. An imported job is stored draft or closed, with no description and no author; no outbox row,
   * event or notice is written, and the native board (active jobs only) never lists it.
   */
  async importJobs(rows: readonly RecruitImportJob[]): Promise<RecruitImportRowsResult<RecruitImportJobRefusal>> {
    const time = (t: string | null) => t === null || !Number.isNaN(Date.parse(t));
    const day = (d: string | null) => d === null || /^\d{4}-\d{2}-\d{2}$/.test(d);
    return this.#importBatch<RecruitImportJob, RecruitImportJobRefusal>("recruit_jobs", "legacy_job_uuid", rows,
      (r) => LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest) && typeof r.position === "string" && time(r.createdAt) && r.createdAt !== null
        && time(r.legacyUpdatedAt) && day(r.availableFrom) && day(r.availableTo) && Array.isArray(r.skills) && r.skills.every((x) => typeof x === "string")
        && ((r.status === "draft") === (r.legacyStatus === 10 || r.legacyStatus === 0)),
      async (client, row) => {
        const request = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1 FOR SHARE", [row.requestUuid])).rows[0];
        if (!request) return "no_request";
        if (request.legacy_digest !== row.requestDigest) return "request_not_accepted";
        await client.query(`INSERT INTO recruit_jobs(id, request_id, area_id, position, position_ar, hours_per_day, days_per_week, compensation_type, compensation_amount,
            min_age, max_age, gender, available_from, available_to, status, skills, legacy_job_uuid, legacy_digest, legacy_status, created_at, updated_at)
          VALUES($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::smallint, $7::smallint, $8, $9, $10::smallint, $11::smallint, $12, $13::date, $14::date, $15, $16::text[],
            $17, $18, $19::smallint, $20::timestamptz, COALESCE($21::timestamptz, $20::timestamptz))`,
          [randomUUID(), request.id, row.areaId, row.position, row.positionAr, row.hoursPerDay, row.daysPerWeek, row.compensationType, row.compensationAmount,
            row.minAge, row.maxAge, row.gender, row.availableFrom, row.availableTo, row.status, row.skills, row.legacyUuid, row.digest, row.legacyStatus,
            row.createdAt, row.legacyUpdatedAt]);
        return "insert";
      }, () => undefined);
  }

  /**
   * Imported jobs against what the run covered. Live parity re-reads the persisted request, every copied field, the
   * status and legacy status, the times, and expects no description and no author. Imported jobs are read-only (0467).
   * A job with no legacy update holds its creation time as `updated_at`.
   */
  async reconcileJobs(planned: readonly RecruitImportJob[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    this.#checkPlanned(planned, reported);
    const at = (c: string) => `to_char(j.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredJob>(`SELECT j.legacy_job_uuid AS u, j.legacy_digest AS digest, r.legacy_request_uuid AS request_uuid, r.legacy_digest AS request_digest, j.area_id,
      j.position, j.position_ar, j.hours_per_day, j.days_per_week, j.compensation_type, j.compensation_amount, j.min_age, j.max_age, j.gender,
      to_char(j.available_from, 'YYYY-MM-DD') AS available_from, to_char(j.available_to, 'YYYY-MM-DD') AS available_to, j.status, j.legacy_status, j.skills,
      ${at("created_at")}, ${at("updated_at")}, j.description, j.description_ar, j.compensation_description, j.compensation_description_ar,
      j.created_by_principal_id, j.updated_by_principal_id
      FROM recruit_jobs j JOIN recruit_requests r ON r.id = j.request_id WHERE j.legacy_job_uuid IS NOT NULL ORDER BY 1`);
    return this.#reconcile(planned, reported, rows, sameJob);
  }

  /**
   * Job interests (R7). Each is checked against the imported job held under its uuid with the digest this run planned;
   * a second application of the same person to the job is refused (`interest_conflict`), never merged. The decision
   * time is legacy's last update. No outbox row, event or notice is written.
   */
  async importJobInterests(rows: readonly RecruitImportJobInterest[]): Promise<RecruitImportRowsResult<RecruitImportJobInterestRefusal>> {
    return this.#importBatch<RecruitImportJobInterest, RecruitImportJobInterestRefusal>("recruit_job_applications", "legacy_job_interest_uuid", rows,
      (r) => LEGACY_UUID.test(r.jobUuid) && DIGEST.test(r.jobDigest) && typeof r.principalId === "string" && r.principalId.length > 0
        && !Number.isNaN(Date.parse(r.createdAt)) && ((r.status === "interested") === (r.legacyUpdatedAt === null))
        && (r.legacyUpdatedAt === null || !Number.isNaN(Date.parse(r.legacyUpdatedAt))),
      async (client, row) => {
        const job = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_jobs WHERE legacy_job_uuid = $1 FOR SHARE", [row.jobUuid])).rows[0];
        if (!job) return "no_job";
        if (job.legacy_digest !== row.jobDigest) return "job_not_accepted";
        if (!(await client.query("SELECT 1 FROM principals WHERE id = $1 FOR SHARE", [row.principalId])).rowCount) return "no_person";
        await client.query(`INSERT INTO recruit_job_applications(id, job_id, person_principal_id, status, legacy_job_interest_uuid, legacy_digest, legacy_status, created_at, decided_at)
          VALUES($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
          [randomUUID(), job.id, row.principalId, row.status, row.legacyUuid, row.digest, row.legacyStatus, row.createdAt, row.legacyUpdatedAt]);
        return "insert";
      }, (e) => code(e) === "23505" && constraint(e) === "recruit_job_applications_job_id_person_principal_id_key" ? "interest_conflict" : undefined,
      { of: (_client, r) => r.principalId, code: "linkChanged" });
  }

  /**
   * Checklist steps (C1). Each becomes an inert history step (0468): status 'history', not required, sort order 0, its
   * placeholder names and legacy's required flag and times. No outbox row, event or notice is written, and the native
   * catalogue, its progress and its forms never see it.
   */
  async importChecklist(rows: readonly RecruitImportChecklistStep[]): Promise<RecruitImportRowsResult<"invalid">> {
    const time = (t: string | null) => t === null || !Number.isNaN(Date.parse(t));
    // The names are verified here, not trusted: each must be the placeholder its own uuid derives, so no supplied text,
    // a legacy label included, can reach the table through this writer.
    const placeholders = (r: RecruitImportChecklistStep) => {
      const p = typeof r.legacyUuid === "string" ? checklistPlaceholderNames(r.legacyUuid) : undefined;
      return p !== undefined && r.nameEn === p.nameEn && r.nameAr === p.nameAr;
    };
    return this.#importBatch<RecruitImportChecklistStep, "invalid">("recruit_checklist_items", "legacy_uuid", rows,
      (r) => placeholders(r) && typeof r.legacyRequired === "boolean" && r.createdAt !== null && time(r.createdAt) && time(r.legacyUpdatedAt),
      async (client, row) => {
        await client.query(`INSERT INTO recruit_checklist_items(id, name_en, name_ar, required, sort_order, status, legacy_uuid, legacy_digest, legacy_required, created_at, updated_at)
          VALUES($1::uuid, $2, $3, false, 0, 'history', $4, $5, $6::boolean, $7::timestamptz, COALESCE($8::timestamptz, $7::timestamptz))`,
          [randomUUID(), row.nameEn, row.nameAr, row.legacyUuid, row.digest, row.legacyRequired, row.createdAt, row.legacyUpdatedAt]);
        return "insert";
      }, () => undefined);
  }

  /** Imported checklist steps against what the run covered: names, legacy's required flag and times, and history shape. */
  async reconcileChecklist(planned: readonly RecruitImportChecklistStep[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    this.#checkPlanned(planned, reported);
    const at = (c: string) => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredChecklistStep>(`SELECT legacy_uuid AS u, legacy_digest AS digest, name_en, name_ar, legacy_required, required, sort_order, status,
      ${at("created_at")}, ${at("updated_at")} FROM recruit_checklist_items WHERE legacy_uuid IS NOT NULL ORDER BY 1`);
    return this.#reconcile(planned, reported, rows, sameChecklistStep);
  }

  /**
   * Checklist ticks (C2). Each is checked against the imported request and the imported history step held under their
   * uuids with the digests this run planned, and becomes a read-only tick (0710). It is never a native note: no note,
   * outbox row, event or notice is written, and native progress never counts it.
   */
  async importChecklistTicks(rows: readonly RecruitImportChecklistTick[]): Promise<RecruitImportRowsResult<RecruitImportChecklistTickRefusal>> {
    return this.#importBatch<RecruitImportChecklistTick, RecruitImportChecklistTickRefusal>("recruit_legacy_checklist_ticks", "legacy_note_uuid", rows,
      (r) => LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest) && LEGACY_UUID.test(r.stepUuid) && DIGEST.test(r.stepDigest),
      async (client, row) => {
        const request = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_requests WHERE legacy_request_uuid = $1 FOR SHARE", [row.requestUuid])).rows[0];
        if (!request) return "no_request";
        if (request.legacy_digest !== row.requestDigest) return "request_not_accepted";
        const step = (await client.query<{ id: string; legacy_digest: string }>("SELECT id, legacy_digest FROM recruit_checklist_items WHERE legacy_uuid = $1 FOR SHARE", [row.stepUuid])).rows[0];
        if (!step) return "no_step";
        if (step.legacy_digest !== row.stepDigest) return "step_not_accepted";
        await client.query(`INSERT INTO recruit_legacy_checklist_ticks(id, request_id, checklist_item_id, legacy_note_uuid, legacy_digest) VALUES($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
          [randomUUID(), request.id, step.id, row.legacyUuid, row.digest]);
        return "insert";
      }, () => undefined);
  }

  /** Imported checklist ticks against what the run covered: the request and step each names, with their digests. */
  async reconcileChecklistTicks(planned: readonly RecruitImportChecklistTick[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    this.#checkPlanned(planned, reported);
    const { rows } = await this.#pool.query<StoredChecklistTick>(`SELECT t.legacy_note_uuid AS u, t.legacy_digest AS digest, r.legacy_request_uuid AS request_uuid, r.legacy_digest AS request_digest,
      c.legacy_uuid AS step_uuid, c.legacy_digest AS step_digest
      FROM recruit_legacy_checklist_ticks t JOIN recruit_requests r ON r.id = t.request_id JOIN recruit_checklist_items c ON c.id = t.checklist_item_id ORDER BY 1`);
    return this.#reconcile(planned, reported, rows, sameChecklistTick);
  }

  /**
   * Stories (S1). Each is checked against the imported card held under its suggestion uuid with the digest this run
   * planned, and against that card's own request with its planned digest, and becomes a read-only story (0711). Its raw
   * status never moves the card's stage or the request's status: no card, request, pipeline event, outbox row or notice
   * is written.
   */
  async importStories(rows: readonly RecruitImportStory[]): Promise<RecruitImportRowsResult<RecruitImportStoryRefusal>> {
    const whole = (v: number | null) => v === null || (Number.isSafeInteger(v) && v >= 0 && v <= 2_147_483_647);
    const instant = (v: string | null) => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));
    return this.#importBatch<RecruitImportStory, RecruitImportStoryRefusal>("recruit_legacy_stories", "legacy_story_uuid", rows,
      (r) => LEGACY_UUID.test(r.cardUuid) && DIGEST.test(r.cardDigest) && LEGACY_UUID.test(r.requestUuid) && DIGEST.test(r.requestDigest)
        && Number.isInteger(r.legacyStatus) && r.legacyStatus >= 0 && r.legacyStatus <= 7 && (r.legacyIsOld === null || r.legacyIsOld === 0 || r.legacyIsOld === 1)
        && whole(r.timeSpent) && whole(r.numberOfEmployees) && (r.recruiterPrincipalId === null || typeof r.recruiterPrincipalId === "string")
        && instant(r.createdAt) && instant(r.updatedAt),
      async (client, row) => {
        const card = (await client.query<{ id: string; legacy_digest: string; request_id: string }>(
          "SELECT id, legacy_digest, request_id FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid = $1 FOR SHARE", [row.cardUuid])).rows[0];
        if (!card) return "no_card";
        if (card.legacy_digest !== row.cardDigest) return "card_not_accepted";
        const request = (await client.query<{ legacy_request_uuid: string | null; legacy_digest: string | null }>(
          "SELECT legacy_request_uuid, legacy_digest FROM recruit_requests WHERE id = $1 FOR SHARE", [card.request_id])).rows[0];
        if (!request || request.legacy_request_uuid !== row.requestUuid) return "request_mismatch";
        if (request.legacy_digest !== row.requestDigest) return "request_not_accepted";
        await client.query(`INSERT INTO recruit_legacy_stories(id, card_id, request_id, legacy_story_uuid, legacy_digest, legacy_status, legacy_is_old, legacy_time_spent,
          legacy_number_of_employees, legacy_recruiter_principal_id, legacy_created_at, legacy_updated_at)
          VALUES($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)`,
          [randomUUID(), card.id, card.request_id, row.legacyUuid, row.digest, row.legacyStatus, row.legacyIsOld, row.timeSpent, row.numberOfEmployees,
            row.recruiterPrincipalId, row.createdAt, row.updatedAt]);
        return "insert";
      }, () => undefined,
      // A story on a person's card is that person's history: the card's person link is rechecked FOR SHARE in this
      // transaction (a full-timer card has no person, so nothing to check).
      { of: async (client, r) => (await client.query<{ person_principal_id: string | null }>(
        "SELECT person_principal_id FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid = $1 FOR SHARE", [r.cardUuid])).rows[0]?.person_principal_id ?? null,
        code: "linkChanged" });
  }

  /** Imported stories against what the run covered: card and request with their digests, every raw value, recruiter and times. */
  async reconcileStories(planned: readonly RecruitImportStory[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    this.#checkPlanned(planned, reported);
    const at = (c: string) => `to_char(s.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredStory>(`SELECT s.legacy_story_uuid AS u, s.legacy_digest AS digest, c.legacy_suggestion_uuid AS card_uuid, c.legacy_digest AS card_digest,
      r.legacy_request_uuid AS request_uuid, r.legacy_digest AS request_digest, c.request_id = s.request_id AS same_request,
      s.legacy_status, s.legacy_is_old, s.legacy_time_spent, s.legacy_number_of_employees, s.legacy_recruiter_principal_id, ${at("legacy_created_at")}, ${at("legacy_updated_at")}
      FROM recruit_legacy_stories s JOIN recruit_pipeline_cards c ON c.id = s.card_id JOIN recruit_requests r ON r.id = s.request_id ORDER BY 1`);
    return this.#reconcile(planned, reported, rows, sameStory);
  }

  /** Imported job interests against what the run covered: job and its digest, person, status, legacy status and times, and no note or decider. */
  async reconcileJobInterests(planned: readonly RecruitImportJobInterest[], reported: readonly string[] = []): Promise<RecruitImportReconciliation> {
    this.#checkPlanned(planned, reported);
    const at = (c: string) => `to_char(a.${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    const { rows } = await this.#pool.query<StoredJobInterest>(`SELECT a.legacy_job_interest_uuid AS u, a.legacy_digest AS digest, j.legacy_job_uuid AS job_uuid, j.legacy_digest AS job_digest,
      a.person_principal_id, a.status, a.legacy_status, ${at("created_at")}, ${at("decided_at")}, a.note, a.decided_by_principal_id
      FROM recruit_job_applications a JOIN recruit_jobs j ON j.id = a.job_id WHERE a.legacy_job_interest_uuid IS NOT NULL ORDER BY 1`);
    return this.#reconcile(planned, reported, rows, sameJobInterest);
  }
}

interface StoredJob {
  readonly u: string; readonly digest: string; readonly request_uuid: string | null; readonly request_digest: string | null; readonly area_id: string | null; readonly position: string; readonly position_ar: string | null;
  readonly hours_per_day: number | null; readonly days_per_week: number | null; readonly compensation_type: string | null; readonly compensation_amount: string | null;
  readonly min_age: number | null; readonly max_age: number | null; readonly gender: string; readonly available_from: string | null; readonly available_to: string | null;
  readonly status: string; readonly legacy_status: number; readonly skills: readonly string[]; readonly created_at: string; readonly updated_at: string;
  readonly description: string | null; readonly description_ar: string | null; readonly compensation_description: string | null; readonly compensation_description_ar: string | null;
  readonly created_by_principal_id: string | null; readonly updated_by_principal_id: string | null;
}
/** The persisted job against the planned one, field by field, including the parent request's digest; no free text and no author. */
function sameJob(row: RecruitImportJob, s: StoredJob): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.request_uuid, s.request_digest, s.area_id, s.position, s.position_ar, s.hours_per_day, s.days_per_week, s.compensation_type, s.compensation_amount, s.min_age, s.max_age,
    s.gender, s.available_from, s.available_to, s.status, s.legacy_status, s.skills, s.created_at, s.updated_at,
    s.description, s.description_ar, s.compensation_description, s.compensation_description_ar, s.created_by_principal_id, s.updated_by_principal_id];
  const plan = [row.requestUuid, row.requestDigest, row.areaId, row.position, row.positionAr, row.hoursPerDay, row.daysPerWeek, row.compensationType, row.compensationAmount, row.minAge, row.maxAge,
    row.gender, row.availableFrom, row.availableTo, row.status, row.legacyStatus, row.skills, iso(row.createdAt), iso(row.legacyUpdatedAt ?? row.createdAt),
    null, null, null, null, null, null];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredChecklistStep {
  readonly u: string; readonly digest: string; readonly name_en: string; readonly name_ar: string | null; readonly legacy_required: boolean;
  readonly required: boolean; readonly sort_order: number; readonly status: string; readonly created_at: string; readonly updated_at: string;
}
function sameChecklistStep(row: RecruitImportChecklistStep, s: StoredChecklistStep): boolean {
  const iso = (t: string) => new Date(t).toISOString();
  const live = [s.name_en, s.name_ar, s.legacy_required, s.required, s.sort_order, s.status, s.created_at, s.updated_at];
  const plan = [row.nameEn, row.nameAr, row.legacyRequired, false, 0, "history", iso(row.createdAt), iso(row.legacyUpdatedAt ?? row.createdAt)];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredChecklistTick {
  readonly u: string; readonly digest: string; readonly request_uuid: string | null; readonly request_digest: string | null; readonly step_uuid: string | null; readonly step_digest: string | null;
}
function sameChecklistTick(row: RecruitImportChecklistTick, s: StoredChecklistTick): boolean {
  return JSON.stringify([s.request_uuid, s.request_digest, s.step_uuid, s.step_digest]) === JSON.stringify([row.requestUuid, row.requestDigest, row.stepUuid, row.stepDigest]);
}

interface StoredStory {
  readonly u: string; readonly digest: string; readonly card_uuid: string | null; readonly card_digest: string | null; readonly request_uuid: string | null; readonly request_digest: string | null;
  readonly same_request: boolean; readonly legacy_status: number; readonly legacy_is_old: number | null; readonly legacy_time_spent: number | null;
  readonly legacy_number_of_employees: number | null; readonly legacy_recruiter_principal_id: string | null; readonly legacy_created_at: string | null; readonly legacy_updated_at: string | null;
}
/** The persisted story against the planned one, field by field, with the card and its own request bound by digest. */
function sameStory(row: RecruitImportStory, s: StoredStory): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.card_uuid, s.card_digest, s.request_uuid, s.request_digest, s.same_request, s.legacy_status, s.legacy_is_old, s.legacy_time_spent, s.legacy_number_of_employees,
    s.legacy_recruiter_principal_id, s.legacy_created_at, s.legacy_updated_at];
  const plan = [row.cardUuid, row.cardDigest, row.requestUuid, row.requestDigest, true, row.legacyStatus, row.legacyIsOld, row.timeSpent, row.numberOfEmployees,
    row.recruiterPrincipalId, iso(row.createdAt), iso(row.updatedAt)];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredJobInterest {
  readonly u: string; readonly digest: string; readonly job_uuid: string; readonly job_digest: string | null; readonly person_principal_id: string; readonly status: string; readonly legacy_status: string;
  readonly created_at: string; readonly decided_at: string | null; readonly note: string | null; readonly decided_by_principal_id: string | null;
}
function sameJobInterest(row: RecruitImportJobInterest, s: StoredJobInterest): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.job_uuid, s.job_digest, s.person_principal_id, s.status, s.legacy_status, s.created_at, s.decided_at, s.note, s.decided_by_principal_id];
  const plan = [row.jobUuid, row.jobDigest, row.principalId, row.status, row.legacyStatus, iso(row.createdAt), iso(row.legacyUpdatedAt), null, null];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredInterview {
  readonly u: string; readonly digest: string; readonly application_uuid: string | null; readonly application_digest: string | null; readonly request_uuid: string | null; readonly person_principal_id: string | null;
  readonly status: string; readonly legacy_status: number; readonly created_at: string; readonly scheduled_at: string; readonly closed_at: string | null;
  readonly card_id: string | null; readonly duration_minutes: number | null; readonly mode: string | null; readonly location: string | null;
  readonly scheduled_by_principal_id: string | null; readonly closed_by_principal_id: string | null; readonly evaluated: boolean;
}
/** The persisted interview against the planned one: application (uuid and digest), request, person, status, legacy status and times; nothing native on it. */
function sameInterview(row: RecruitImportInterview, s: StoredInterview): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.application_uuid, s.application_digest, s.request_uuid, s.person_principal_id, s.status, s.legacy_status, s.created_at, s.scheduled_at, s.closed_at,
    s.card_id, s.duration_minutes, s.mode, s.location, s.scheduled_by_principal_id, s.closed_by_principal_id, s.evaluated];
  const plan = [row.applicationUuid, row.applicationDigest, row.requestUuid, row.principalId, row.status, row.legacyStatus, iso(row.createdAt), iso(row.interviewAt), iso(row.legacyUpdatedAt),
    null, null, null, null, null, null, false];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredApplication {
  readonly u: string; readonly digest: string; readonly request_uuid: string | null; readonly person_principal_id: string; readonly status: string; readonly legacy_status: number;
  readonly created_at: string; readonly decided_at: string | null; readonly decided_by_principal_id: string | null;
}
/** The persisted application against the planned one: request, person, status, legacy status and times, and no decider. */
function sameApplication(row: RecruitImportApplication, s: StoredApplication): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.request_uuid, s.person_principal_id, s.status, s.legacy_status, s.created_at, s.decided_at, s.decided_by_principal_id];
  const plan = [row.requestUuid, row.principalId, row.status, row.legacyStatus, iso(row.createdAt), iso(row.decidedAt), null];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredInvitation {
  readonly u: string; readonly digest: string; readonly request_uuid: string | null; readonly person_principal_id: string; readonly status: string; readonly legacy_status: number;
  readonly created_at: string; readonly seen_at: string | null; readonly answered_at: string | null; readonly invited_by_principal_id: string | null;
}
/** The persisted invitation against the planned one: request, person, status, legacy status and times, and no inviter. */
function sameInvitation(row: RecruitImportInvitation, s: StoredInvitation): boolean {
  const iso = (t: string | null) => t === null ? null : new Date(t).toISOString();
  const live = [s.request_uuid, s.person_principal_id, s.status, s.legacy_status, s.created_at, s.seen_at, s.answered_at, s.invited_by_principal_id];
  const plan = [row.requestUuid, row.principalId, row.status, row.legacyStatus, iso(row.createdAt), iso(row.seenAt), iso(row.answeredAt), null];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredCard {
  readonly u: string; readonly digest: string; readonly request_uuid: string | null; readonly person_principal_id: string | null; readonly fulltimer_uuid: string | null;
  readonly stage: string; readonly legacy_status: number; readonly legacy_at: string | null; readonly assignment_id: string | null;
}
/** The persisted card against the planned one: parent, subject, stage, legacy status and time. */
function sameCard(row: RecruitImportSuggestion, s: StoredCard): boolean {
  const live = [s.request_uuid, s.person_principal_id, s.fulltimer_uuid, s.stage, s.legacy_status, s.legacy_at, s.assignment_id];
  const plan = [row.requestUuid, row.subject.kind === "person" ? row.subject.principalId : null, row.subject.kind === "fulltimer" ? row.subject.fulltimerUuid : null,
    row.stage, row.legacyStatus, row.suggestedAt === null ? null : new Date(row.suggestedAt).toISOString(), null];
  return JSON.stringify(live) === JSON.stringify(plan);
}

interface StoredRequest {
  readonly u: string; readonly digest: string; readonly org_id: string; readonly store_id: string | null; readonly position_title: string; readonly description: string;
  readonly compensation_text: string; readonly position_type: string; readonly headcount: number; readonly period_start: string | null; readonly period_end: string | null;
  readonly pay_model: string | null; readonly gender: string; readonly location: string | null; readonly priority: number; readonly status: string; readonly close_reason: string | null;
  readonly recruiter: string | null; readonly assigned_at: string | null; readonly live_recruiter: string | null;
}
/** The persisted legacy recruiter and assignment time against the planned ones (none planned: none held); a forgotten person keeps the time. */
function sameAssignment(row: RecruitImportRequest, s: StoredRequest, forgotten: boolean): boolean {
  const plan = row.recruiter ? [forgotten ? null : row.recruiter.principalId, new Date(row.recruiter.assignedAt).toISOString()] : [null, null];
  return JSON.stringify([s.recruiter, s.assigned_at]) === JSON.stringify(plan);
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
