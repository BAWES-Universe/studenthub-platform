// Cutover lane M-5 finance history: the legacy-history read model's writes and its stored view (migration 0664).
// Scope (GPT desk verdict, #393 comment 7364941808): legacy pay history is never canonical pay. This store
// touches only the legacy_pay_history_* tables; it reads and writes nothing in pay_transfers,
// pay_transfer_lines or any pay, export, settlement or invoice table, and none of those reference these.
// Contract, as the other import stores:
// - keyed by legacy ref (`lht:<transfer_id>`); a transfer is written whole with its children and lines,
//   in its own savepoint, or not at all;
// - a re-run with the same digest writes nothing (unchanged); a transfer already held with another digest
//   is a conflict carrying both digests, never overwritten (the tables refuse any update);
// - a transfer the tables refuse (an unknown person, store or organization, a line or child another
//   transfer holds, a rule) is reported with a code and the batch goes on;
// - one transaction per batch, batches serialized with a transaction advisory lock;
// - nothing is written to the outbox, the audit or any notice, and no row carries an actor: an imported
//   row is a receipt of legacy, not an act by staff.
// Results carry legacy refs, codes and digests only.

import pg from "pg";
import type { Pool as PgPool, PoolClient, PoolConfig } from "pg";
import { HELD_PEOPLE_FOR_SHARE_SQL } from "./legacy-person.js";

export type LegacyPayStatus = "locked" | "payment_sent" | "distributing" | "complete";

/** A transfer as the importer planned it (`tools/legacy-import/src/m5-pay.ts`, `LegacyHistoryTransfer`). */
export interface LegacyPayHistoryTransferRow {
  readonly source: "legacy";
  readonly legacyRef: string;
  readonly legacyTransferId: string;
  readonly orgId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currencyCode: "KWD";
  readonly legacyStatus: LegacyPayStatus;
  readonly candidateTotal: string;
  readonly companyTotal: string;
  readonly children: readonly { readonly legacyTransferId: string; readonly orgId: string; readonly legacyStatus: LegacyPayStatus }[];
  readonly lines: readonly {
    readonly legacyRef: string; readonly legacyLineId: string; readonly personId: string; readonly storeId: string; readonly orgId: string;
    readonly currencyCode: "KWD"; readonly candidateTotal: string; readonly companyTotal: string;
    readonly contractType: "HOURLY" | "MONTHLY_SALARY" | "FIXED_PRICE" | "none" | "unknown";
    readonly paid: boolean; readonly settled: boolean; readonly arithmetic: "formula" | "commission_rounding" | "differs" | "not_checked";
    readonly digest: string;
  }[];
  readonly digest: string;
}

export type LegacyPayHistoryRefusal =
  /** A person, store or organization the platform does not hold. */
  | "missing_reference"
  /** A line or child transfer another transfer already holds. */
  | "line_taken" | "child_taken"
  /** A rule the tables hold (a ref, currency, status, amount or flag they refuse). */
  | "invalid"
  /**
   * A line's legacy candidate is no longer linked to the person the plan named (relinked or unlinked after the run read
   * its links), or the caller named no candidate for it: nothing of the transfer is written.
   */
  | "linkChanged";
export interface LegacyPayHistoryImportResult {
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: readonly { readonly legacyRef: string; readonly existingDigest: string; readonly incomingDigest: string }[];
  readonly refused: readonly { readonly legacyRef: string; readonly code: LegacyPayHistoryRefusal }[];
}
/**
 * The stored read model as `reconcilePayHistory` takes it, from the persisted rows: refs and digests, each transfer's
 * children (id, organization, status) and each line's parent ref, amounts and settlement. Grouping is read, not inferred.
 */
export interface LegacyPayHistoryStored {
  readonly transfers: readonly {
    readonly legacyRef: string; readonly digest: string;
    readonly children: readonly { readonly legacyTransferId: string; readonly orgId: string; readonly legacyStatus: LegacyPayStatus }[];
  }[];
  readonly lines: readonly {
    readonly legacyRef: string; readonly digest: string; readonly transferRef: string;
    readonly candidateTotal: string; readonly companyTotal: string; readonly settled: boolean;
  }[];
}

const REF = /^lht:[1-9][0-9]{0,18}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const errCode = (e: unknown) => (e as { code?: string }).code ?? "";
const constraintOf = (e: unknown) => (e as { constraint?: string }).constraint ?? "";
const refusalOf = (e: unknown): LegacyPayHistoryRefusal | undefined => {
  const c = errCode(e), k = constraintOf(e);
  if (c === "23503") return "missing_reference";
  if (c === "23505" && k.startsWith("legacy_pay_history_lines_")) return "line_taken";
  if (c === "23505" && k.startsWith("legacy_pay_history_children_")) return "child_taken";
  return ["23514", "23505", "23502", "22P02", "22003", "22007", "22008", "22021"].includes(c) ? "invalid" : undefined;
};

export class PostgresLegacyPayHistoryStore {
  readonly #pool: PgPool;
  readonly #owns: boolean;
  constructor(poolOrConfig: PgPool | PoolConfig) {
    this.#pool = poolOrConfig instanceof pg.Pool ? poolOrConfig : new pg.Pool(poolOrConfig);
    this.#owns = !(poolOrConfig instanceof pg.Pool);
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /**
   * `lineCandidates` names each planned line's legacy candidate (line ref to legacy candidate id). Before a transfer is
   * written, every one of its lines' links is read again in this transaction, `FOR SHARE`, so a relink or unlink after
   * the run read its links cannot write that history to the earlier person, and no link can change until the commit.
   */
  async importTransfers(transfers: readonly LegacyPayHistoryTransferRow[], lineCandidates: ReadonlyMap<string, string>): Promise<LegacyPayHistoryImportResult> {
    let inserted = 0, unchanged = 0;
    const conflicts: { legacyRef: string; existingDigest: string; incomingDigest: string }[] = [];
    const refused: { legacyRef: string; code: LegacyPayHistoryRefusal }[] = [];
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('legacy-import:pay-history', 0))");
      // Plan each statement for its own values. A session's cached generic plan, made while the read model was
      // analyzed empty, seq-scans the transfers for every line's foreign key check, so one run grew quadratic at
      // legacy volume while it held the link locks (invoices lane volume run, pay-history-volume-evidence.md).
      await client.query("SET LOCAL plan_cache_mode = force_custom_plan");
      for (const t of transfers) {
        // A ref, digest or tag the tables could never hold is refused before any query touches it.
        if (!REF.test(t.legacyRef) || !DIGEST.test(t.digest) || t.source !== "legacy" || !t.lines.every((l) => DIGEST.test(l.digest))) {
          refused.push({ legacyRef: t.legacyRef, code: "invalid" });
          continue;
        }
        const { rows: [held] } = await client.query<{ digest: string }>("SELECT digest FROM legacy_pay_history_transfers WHERE legacy_ref = $1", [t.legacyRef]);
        if (held) {
          // An exact replay counts as unchanged only while its links still name the persons it names: a link moved
          // since the plan read it is linkChanged, as for a new transfer, and the stored rows stay as they are.
          if (held.digest !== t.digest) conflicts.push({ legacyRef: t.legacyRef, existingDigest: held.digest, incomingDigest: t.digest });
          else if (await this.#linksHold(client, t, lineCandidates)) unchanged++;
          else refused.push({ legacyRef: t.legacyRef, code: "linkChanged" });
          continue;
        }
        if (!await this.#linksHold(client, t, lineCandidates)) {
          refused.push({ legacyRef: t.legacyRef, code: "linkChanged" });
          continue;
        }
        await client.query("SAVEPOINT legacy_pay_history_row");
        try {
          await this.#insert(client, t);
          await client.query("RELEASE SAVEPOINT legacy_pay_history_row");
          inserted++;
        } catch (e) {
          await client.query("ROLLBACK TO SAVEPOINT legacy_pay_history_row");
          await client.query("RELEASE SAVEPOINT legacy_pay_history_row");
          const code = refusalOf(e);
          if (!code) throw e;
          refused.push({ legacyRef: t.legacyRef, code });
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw e;
    } finally { client.release(broken); }
    return Object.freeze({ inserted, unchanged, conflicts: Object.freeze(conflicts), refused: Object.freeze(refused) });
  }

  /** Every line's legacy candidate is linked, now and until the commit, to the person the line names. */
  async #linksHold(client: PoolClient, t: LegacyPayHistoryTransferRow, lineCandidates: ReadonlyMap<string, string>): Promise<boolean> {
    if (!t.lines.length) return true;
    const want = new Map<string, string>();
    for (const l of t.lines) {
      const candidate = lineCandidates.get(l.legacyRef);
      if (candidate === undefined || (want.has(candidate) && want.get(candidate) !== l.personId)) return false;
      want.set(candidate, l.personId);
    }
    const { rows } = await client.query<{ legacy_candidate_id: string; principal_id: string }>(
      "SELECT legacy_candidate_id, principal_id FROM legacy_account_links WHERE legacy_candidate_id = ANY($1::text[]) FOR SHARE", [[...want.keys()]]);
    const now = new Map(rows.map((r) => [r.legacy_candidate_id, r.principal_id]));
    // A candidate no link names may be a held person (never signed in): locked the same way, read only when needed.
    const unlinked = [...want.keys()].filter((c) => !now.has(c));
    if (unlinked.length) {
      for (const r of (await client.query<{ legacy_candidate_id: string; principal_id: string }>(HELD_PEOPLE_FOR_SHARE_SQL, [unlinked])).rows) now.set(r.legacy_candidate_id, r.principal_id);
    }
    return [...want].every(([candidate, person]) => now.get(candidate) === person);
  }

  async #insert(client: PoolClient, t: LegacyPayHistoryTransferRow): Promise<void> {
    await client.query(`INSERT INTO legacy_pay_history_transfers (legacy_ref, legacy_transfer_id, source, org_id, period_start, period_end, currency_code,
      legacy_status, candidate_total, company_total, digest) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8, $9::numeric, $10::numeric, $11)`,
      [t.legacyRef, t.legacyTransferId, t.source, t.orgId, t.periodStart, t.periodEnd, t.currencyCode, t.legacyStatus, t.candidateTotal, t.companyTotal, t.digest]);
    if (t.children.length) {
      await client.query(`INSERT INTO legacy_pay_history_children (legacy_transfer_id, transfer_ref, org_id, legacy_status)
        SELECT c.id, $1, c.org, c.status FROM unnest($2::text[], $3::text[], $4::text[]) AS c(id, org, status)`,
        [t.legacyRef, t.children.map((c) => c.legacyTransferId), t.children.map((c) => c.orgId), t.children.map((c) => c.legacyStatus)]);
    }
    if (t.lines.length) {
      const col = <K extends keyof LegacyPayHistoryTransferRow["lines"][number]>(k: K) => t.lines.map((l) => l[k]);
      await client.query(`INSERT INTO legacy_pay_history_lines (legacy_ref, legacy_line_id, transfer_ref, person_id, store_id, org_id, currency_code,
        candidate_total, company_total, contract_type, paid, settled, arithmetic, digest)
        SELECT l.ref, l.id, $1, l.person, l.store::uuid, l.org, l.currency, l.candidate::numeric, l.company::numeric, l.contract, l.paid, l.settled, l.arithmetic, l.digest
        FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::boolean[], $12::boolean[], $13::text[], $14::text[])
          AS l(ref, id, person, store, org, currency, candidate, company, contract, paid, settled, arithmetic, digest)`,
        [t.legacyRef, col("legacyRef"), col("legacyLineId"), col("personId"), col("storeId"), col("orgId"), col("currencyCode"), col("candidateTotal"),
          col("companyTotal"), col("contractType"), col("paid"), col("settled"), col("arithmetic"), col("digest")]);
    }
  }

  /** Every stored transfer and line, as the reconciliation reads them, from one snapshot: amounts as the column's exact text. */
  async stored(): Promise<LegacyPayHistoryStored> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      // One snapshot for both reads, so a batch committing between them never shows lines without their transfer.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      // Children are grouped once and joined, never read per transfer: a correlated subquery here seq-scanned every child
      // for each transfer whenever the read model's statistics were stale (invoices lane volume run).
      const { rows: transfers } = await client.query<LegacyPayHistoryStored["transfers"][number]>(
        `SELECT t.legacy_ref AS "legacyRef", t.digest, COALESCE(c.children, '[]'::json) AS children
         FROM legacy_pay_history_transfers t
         LEFT JOIN (SELECT transfer_ref,
                      json_agg(json_build_object('legacyTransferId', legacy_transfer_id, 'orgId', org_id, 'legacyStatus', legacy_status)
                        ORDER BY legacy_transfer_id) AS children
                    FROM legacy_pay_history_children GROUP BY transfer_ref) c ON c.transfer_ref = t.legacy_ref
         ORDER BY t.legacy_ref`);
      const { rows: lines } = await client.query<LegacyPayHistoryStored["lines"][number]>(
        `SELECT legacy_ref AS "legacyRef", digest, transfer_ref AS "transferRef", candidate_total::text AS "candidateTotal", company_total::text AS "companyTotal", settled
         FROM legacy_pay_history_lines ORDER BY legacy_ref`);
      await client.query("COMMIT");
      return Object.freeze({ transfers: Object.freeze(transfers), lines: Object.freeze(lines) });
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw e;
    } finally { client.release(broken); }
  }
}
