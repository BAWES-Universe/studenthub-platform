// Cutover lane M-5 pay contracts: legacy contracts written as `pay_contracts` rows (migration 0182), mapped in
// `legacy_id_maps` (legacy_table 'contract', entity 'pay_contract').
// Design: /mnt/project-files/importer/paycontracts/DESIGN.md.
// Contract, as the other import stores:
// - keyed by legacy contract ref; a contract is written with its map row in its own savepoint, or not at all;
// - a re-run with the same digest writes nothing (unchanged); a mapped contract with another digest is a conflict
//   carrying both digests, never overwritten;
// - a row the tables refuse (an unknown person, organization or currency, a rule) is reported with a code and the
//   batch goes on;
// - before a contract is written or counted unchanged, its candidate's person is read again in this transaction,
//   after the candidate-scoped lock (LEGACY_CANDIDATE_LOCK_SQL, which the link store also takes before it adds or
//   removes a link, so a first link cannot commit between this read and the commit): the live legacy link, else the
//   held person (access lane, migration 0422). A person changed since the plan read it is `linkChanged`, and
//   nothing of the contract is written;
// - one transaction, serialized with a transaction advisory lock; nothing is written to the outbox, the audit or
//   any notice. Contracts native staff created are never read or touched: only mapped rows are.
// Results carry legacy refs, codes and digests only.

import { randomUUID } from "node:crypto";

import pg from "pg";
import type { Pool as PgPool, PoolClient, PoolConfig } from "pg";

import { LEGACY_CANDIDATE_LOCK_SQL } from "../postgres-legacy-link-store.js";

/** A contract as the importer planned it (`tools/legacy-import/src/m5-paycontracts.ts`, `PlannedContract`). */
export interface LegacyPayContractRow {
  readonly legacyRef: string;
  readonly legacyCandidateId: string;
  readonly candidatePrincipalId: string;
  readonly companyOrgId: string;
  readonly storeId: string;
  readonly payModel: "hourly" | "fixed_price" | "monthly_salary";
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
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly digest: string;
}

export type LegacyPayContractRefusal = "missing_reference" | "invalid" | "linkChanged";
export interface LegacyPayContractImportResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyRef: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyRef: string; readonly code: LegacyPayContractRefusal }[];
}

/** One mapped contract as persisted, for reconciliation against the plan. */
export interface LegacyPayContractStored {
  readonly legacyRef: string;
  readonly digest: string;
  readonly candidatePrincipalId: string;
  readonly companyOrgId: string;
  readonly storeId: string;
  readonly payModel: string;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly currencyId: string;
  readonly transferCost: string;
  readonly autoGenerate: boolean;
  readonly status: string;
  readonly candidateHourlyRate: string | null;
  readonly companyHourlyRate: string | null;
  readonly candidateTotal: string | null;
  readonly companyTotal: string | null;
  readonly completionPercentage: number | null;
  readonly salaryDay: number | null;
}

export const LEGACY_CONTRACT_TABLE = "contract";
export const LEGACY_CONTRACT_ENTITY = "pay_contract";
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
const LEGACY_ID = /^[1-9][0-9]{0,17}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?$/;
const errCode = (e: unknown) => (e as { code?: string }).code ?? "";
const refusalOf = (e: unknown): LegacyPayContractRefusal | undefined => {
  const c = errCode(e);
  if (c === "23503") return "missing_reference";
  return ["23514", "23505", "23502", "22P02", "22003", "22007", "22008", "22021"].includes(c) ? "invalid" : undefined;
};

/** The person for a legacy candidate, locked to this transaction: the live link, else the held person. */
const LINK_SQL = "SELECT principal_id FROM legacy_account_links WHERE legacy_candidate_id = $1 FOR SHARE";
const HELD_SQL = "SELECT principal_id FROM legacy_held_people WHERE legacy_candidate_id = $1 FOR SHARE";

const INSERT_SQL = `INSERT INTO pay_contracts (id, candidate_principal_id, company_org_id, store_id, pay_model, start_date, end_date,
  currency_id, transfer_cost, auto_generate, status, candidate_hourly_rate, company_hourly_rate, candidate_total, company_total,
  completion_percentage, salary_day, created_at, updated_at, deleted_at)
  VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9::numeric, $10, $11, $12::numeric, $13::numeric, $14::numeric, $15::numeric, $16, $17,
    COALESCE(($18::timestamp AT TIME ZONE 'Asia/Kuwait'), now()), COALESCE(($19::timestamp AT TIME ZONE 'Asia/Kuwait'), now()),
    CASE WHEN $11 = 'deleted' THEN ($19::timestamp AT TIME ZONE 'Asia/Kuwait') END)`;

const STORED_SQL = `SELECT m.legacy_id AS legacy_ref, m.digest, c.candidate_principal_id, c.company_org_id, c.store_id, c.pay_model,
    c.start_date::text AS start_date, c.end_date::text AS end_date, c.currency_id::text AS currency_id, c.transfer_cost::text AS transfer_cost,
    c.auto_generate, c.status, c.candidate_hourly_rate::text AS candidate_hourly_rate, c.company_hourly_rate::text AS company_hourly_rate,
    c.candidate_total::text AS candidate_total, c.company_total::text AS company_total, c.completion_percentage, c.salary_day
  FROM legacy_id_maps m LEFT JOIN pay_contracts c ON c.id::text = m.platform_id
  WHERE m.legacy_table = 'contract' AND m.entity = 'pay_contract' ORDER BY m.legacy_id`;

export class PostgresLegacyPayContractStore {
  readonly #pool: PgPool;
  readonly #owns: boolean;
  constructor(poolOrConfig: PgPool | PoolConfig) {
    this.#pool = poolOrConfig instanceof pg.Pool ? poolOrConfig : new pg.Pool(poolOrConfig);
    this.#owns = !(poolOrConfig instanceof pg.Pool);
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  async importContracts(rows: readonly LegacyPayContractRow[]): Promise<LegacyPayContractImportResult> {
    let inserted = 0, unchanged = 0;
    const conflicts: { legacyRef: string; existingDigest: string; incomingDigest: string }[] = [];
    const refused: { legacyRef: string; code: LegacyPayContractRefusal }[] = [];
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('legacy-import:pay-contracts', 0))");
      await client.query("SET LOCAL plan_cache_mode = force_custom_plan");
      for (const r of rows) {
        // A ref, id, digest or stamp the tables could never hold is refused before any query touches it.
        if (!REF.test(r.legacyRef) || !LEGACY_ID.test(r.legacyCandidateId) || !DIGEST.test(r.digest)
          || (r.createdAt !== null && !STAMP.test(r.createdAt)) || (r.updatedAt !== null && !STAMP.test(r.updatedAt))
          || (r.status === "deleted" && r.updatedAt === null)) {
          refused.push({ legacyRef: r.legacyRef, code: "invalid" });
          continue;
        }
        const { rows: [mapped] } = await client.query<{ digest: string }>(
          "SELECT digest FROM legacy_id_maps WHERE legacy_table = 'contract' AND legacy_id = $1 FOR UPDATE", [r.legacyRef]);
        if (mapped) {
          // An exact replay counts as unchanged only while the person still answers as planned.
          if (mapped.digest !== r.digest) conflicts.push({ legacyRef: r.legacyRef, existingDigest: mapped.digest, incomingDigest: r.digest });
          else if (await this.#personHolds(client, r)) unchanged++;
          else refused.push({ legacyRef: r.legacyRef, code: "linkChanged" });
          continue;
        }
        if (!await this.#personHolds(client, r)) {
          refused.push({ legacyRef: r.legacyRef, code: "linkChanged" });
          continue;
        }
        await client.query("SAVEPOINT legacy_pay_contract_row");
        try {
          const id = randomUUID();
          await client.query(INSERT_SQL, [id, r.candidatePrincipalId, r.companyOrgId, r.storeId, r.payModel, r.startDate, r.endDate,
            r.currencyId, r.transferCost, r.autoGenerate, r.status, r.candidateHourlyRate, r.companyHourlyRate, r.candidateTotal,
            r.companyTotal, r.completionPercentage, r.salaryDay, r.createdAt, r.updatedAt]);
          await client.query(`INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest)
            VALUES ('contract', $1, 'pay_contract', $2, 'imported', $3)`, [r.legacyRef, id, r.digest]);
          await client.query("RELEASE SAVEPOINT legacy_pay_contract_row");
          inserted++;
        } catch (error) {
          const code = refusalOf(error);
          if (!code) throw error;
          await client.query("ROLLBACK TO SAVEPOINT legacy_pay_contract_row");
          refused.push({ legacyRef: r.legacyRef, code });
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      // A session whose rollback failed is not handed back to the pool.
      client.release(broken ? true : undefined);
    }
    return { inserted, unchanged, conflicts, refused };
  }

  /** Every mapped contract as persisted. A map row whose contract is gone reads with nulls, so it reconciles as missing. */
  async stored(): Promise<readonly LegacyPayContractStored[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(STORED_SQL);
    return rows.map((x) => ({
      legacyRef: String(x.legacy_ref), digest: String(x.digest), candidatePrincipalId: x.candidate_principal_id as string,
      companyOrgId: x.company_org_id as string, storeId: x.store_id as string, payModel: x.pay_model as string,
      startDate: x.start_date as string, endDate: (x.end_date ?? null) as string | null, currencyId: x.currency_id as string,
      transferCost: x.transfer_cost as string, autoGenerate: x.auto_generate as boolean, status: x.status as string,
      candidateHourlyRate: (x.candidate_hourly_rate ?? null) as string | null, companyHourlyRate: (x.company_hourly_rate ?? null) as string | null,
      candidateTotal: (x.candidate_total ?? null) as string | null, companyTotal: (x.company_total ?? null) as string | null,
      completionPercentage: (x.completion_percentage ?? null) as number | null, salaryDay: (x.salary_day ?? null) as number | null,
    }));
  }

  async #personHolds(client: PoolClient, r: LegacyPayContractRow): Promise<boolean> {
    // The lock first: a link row that does not exist yet cannot be row-locked, so a first sign-in's link waits here.
    await client.query(LEGACY_CANDIDATE_LOCK_SQL, [r.legacyCandidateId]);
    const { rows: [link] } = await client.query<{ principal_id: string }>(LINK_SQL, [r.legacyCandidateId]);
    if (link) return link.principal_id === r.candidatePrincipalId;
    const { rows: [held] } = await client.query<{ principal_id: string }>(HELD_SQL, [r.legacyCandidateId]);
    return held?.principal_id === r.candidatePrincipalId;
  }
}
