import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { PayContract } from "@studenthub/pay-contracts";
import { PostgresWorkPayableSource, type WorkPayableInputRecord, type WorkPayableLineageRecord } from "../postgres-work-appeals.js";
import { transactionFor } from "../postgres-pay-contract-store.js";
import { lateHoursOf, type LateHours } from "./postgres-late-hours.js";

/**
 * The reads behind the F2 locked rebuild (LockedGenerationRebuild), all on the
 * generation store's own client and transaction. Work, contract and transfer
 * rows the batch depends on stay locked until that transaction ends, so the
 * lines it appends are valued from the rows as they are at COMMIT.
 * It never writes and never authorizes: PostgresGenerationStore.authorizeAndLock does.
 */
export interface LockedGenerationTransfer {
  readonly id: string; readonly companyId: string;
  readonly period: { readonly start: string; readonly end: string };
  readonly currencyCode: string; readonly status: string; readonly deleted: boolean;
}
export interface LockedGenerationClaim { readonly personId: string; readonly contractId: string | null; readonly period: { readonly start: string; readonly end: string } }
export interface LockedFinalizedRoot { readonly rootId: string; readonly personId: string; readonly recognizedRevision: string }
export interface LockedRateContract { readonly contract: PayContract; readonly currencyCode: string | null }

// A line's roots are paid, or on their way to it, once its transfer leaves draft.
const FINALIZED = ["locked", "payment_sent", "distributing", "complete"];
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

export class PostgresLockedGenerationReads {
  readonly #c: pg.PoolClient;
  readonly #work: PostgresWorkPayableSource;
  constructor(client: pg.PoolClient) { this.#c = client; this.#work = new PostgresWorkPayableSource({ client }); }

  /** The transfer row. FOR UPDATE again is a no-op for the store, which already holds it, and a lock for any other caller. */
  async transfer(id: string): Promise<LockedGenerationTransfer | undefined> {
    const { rows } = await this.#c.query<{ id: string; company_id: string; period_start: string; period_end: string; currency_code: string; status: string; deleted: boolean }>(
      `SELECT id, company_id, to_char(period_start,'YYYY-MM-DD') AS period_start, to_char(period_end,'YYYY-MM-DD') AS period_end,
        currency_code, status, deleted FROM pay_transfers WHERE id = $1 FOR UPDATE`, [id]);
    const r = rows[0];
    return r ? { id: r.id, companyId: r.company_id, period: { start: r.period_start, end: r.period_end }, currencyCode: r.currency_code, status: r.status, deleted: r.deleted } : undefined;
  }

  /**
   * Work payable v1 for exactly this company, no sub-companies. The assignments read, and
   * every session of the company in the period whatever its status (approved, pending,
   * rejected or still open), are then held FOR SHARE: every Work writer that could change
   * one (a decision, a correction, a close or a delete) locks the session first, so it waits
   * for this transaction. A pending session approved meanwhile is therefore approved after
   * COMMIT, never between this read and the claim. The rows are read again under those
   * locks and must not differ. The rebuild holds any claim with undecided hours, so a
   * late approval can never land behind a claim this batch made.
   */
  async payableInputs(orgId: string, period: { readonly start: string; readonly end: string }): Promise<readonly WorkPayableInputRecord[]> {
    const query = { orgId, period, includeSubtree: false } as const;
    const first = await this.#work.payableInputs(query);
    await this.#c.query("SELECT 1 FROM work_assignments WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE", [sorted(first.map(i => i.assignmentId))]);
    await this.#c.query("SELECT 1 FROM work_sessions WHERE org_id = $1 AND work_date BETWEEN $2::date AND $3::date ORDER BY id FOR SHARE", [orgId, period.start, period.end]);
    const held = await this.#work.payableInputs(query);
    if (!isDeepStrictEqual(first, held)) throw new Error("generation_work_changed");
    return held;
  }

  lineage(rootIds: readonly string[]): Promise<readonly WorkPayableLineageRecord[]> { return this.#work.lineage(rootIds); }

  /** Every line these people hold, in any transfer, any status, manual or generated. */
  async claims(personIds: readonly string[]): Promise<readonly LockedGenerationClaim[]> {
    const { rows } = await this.#c.query<{ person_id: string; contract_id: string | null; period_start: string; period_end: string }>(
      `SELECT l.person_id, NULLIF(l.calculation->>'contractId','') AS contract_id,
        to_char(t.period_start,'YYYY-MM-DD') AS period_start, to_char(t.period_end,'YYYY-MM-DD') AS period_end
       FROM pay_transfer_lines l JOIN pay_transfers t ON t.id = l.transfer_id
       WHERE l.person_id = ANY($1::text[]) ORDER BY l.person_id, l.id`, [sorted(personIds)]);
    return rows.map(r => ({ personId: r.person_id, contractId: r.contract_id, period: { start: r.period_start, end: r.period_end } }));
  }

  /**
   * Of these lineage roots, the ones a line outside draft already carries. Pay keeps no
   * acknowledged Work basis yet, so each comes back without one and F2 sends it to review.
   */
  async finalizedRoots(rootIds: readonly string[]): Promise<readonly LockedFinalizedRoot[]> {
    const { rows } = await this.#c.query<{ root_id: string; person_ids: string[]; line_ids: string[] }>(
      `SELECT r.value AS root_id, array_agg(DISTINCT l.person_id ORDER BY l.person_id) AS person_ids, array_agg(l.id ORDER BY l.id) AS line_ids
       FROM pay_transfer_lines l JOIN pay_transfers t ON t.id = l.transfer_id
       CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.calculation->'provenance'->'roots')='array'
         THEN l.calculation->'provenance'->'roots' ELSE '[]'::jsonb END) r
       WHERE t.status = ANY($2::text[]) AND r.value = ANY($1::text[])
       GROUP BY r.value ORDER BY r.value`, [sorted(rootIds), FINALIZED]);
    return rows.map(r => {
      if (r.person_ids.length !== 1) throw new Error("finalized_root_owner_ambiguous");
      return { rootId: r.root_id, personId: r.person_ids[0]!, recognizedRevision: `lines:${r.line_ids.join(",")}` };
    });
  }

  /** People with an imported legacy pay line in a transfer whose period overlaps this one. */
  async legacyPayOverlaps(personIds: readonly string[], period: { readonly start: string; readonly end: string }): Promise<readonly string[]> {
    const { rows } = await this.#c.query<{ person_id: string }>(
      `SELECT DISTINCT l.person_id FROM legacy_pay_history_lines l JOIN legacy_pay_history_transfers t ON t.legacy_ref = l.transfer_ref
       WHERE l.person_id = ANY($1::text[]) AND t.period_start <= $3::date AND t.period_end >= $2::date ORDER BY l.person_id`,
      [sorted(personIds), period.start, period.end]);
    return rows.map(r => r.person_id);
  }

  /**
   * The company's late hours (postgres-late-hours.ts): approved hours behind an earlier claim that no line pays and
   * Finance has not settled. Read as they stand, so hours that became late after any earlier lock are found here.
   */
  lateHours(companyId: string): Promise<readonly LateHours[]> { return lateHoursOf(this.#c, companyId); }

  /** The contracts, locked FOR UPDATE in id order (the contract editor's own lock), with their currency code. */
  async contracts(ids: readonly string[]): Promise<readonly LockedRateContract[]> {
    const tx = transactionFor(this.#c);
    const out: LockedRateContract[] = [];
    for (const id of sorted(ids)) {
      const contract = await tx.find(id);
      if (!contract) continue;
      const { rows } = await this.#c.query<{ code: string | null }>(
        "SELECT code FROM catalogue_items WHERE id = $1 AND catalogue_type = 'currency' FOR SHARE", [contract.currencyId]);
      out.push({ contract, currencyCode: rows[0]?.code ?? null });
    }
    return out;
  }
}
