import pg from "pg";
import type { BankResultFileGate } from "./postgres-bank-result-store.js";
import { centralFinanceCompanies, type FinanceTransferDecision } from "./postgres-finance-transfer-reads.js";
import { NAME } from "./postgres-transfer-invoice-reads.js";

/**
 * StudentHub Finance's view of the salary transfers imported from legacy (matrix A-18, earlier transfers; legacy admin
 * `TransferController::actionList` and `actionView` over the transfers made before the cutover). Read only.
 *
 * The rows are the M-5 legacy pay history read model (migration 0664): legacy's own transfers, their sub-company
 * children and their candidate lines, as legacy stored them, tagged `legacy` and never changed. They are not pay: no
 * bank file, invoice or settlement acts on them, and this reader names none.
 *
 * Who sees what is the native Finance transfers rule, unchanged: only a reader who passes the central finance gate, and
 * then only the transfers of companies the per-company `decision` admits. A legacy transfer belongs to its parent
 * company (legacy's `transfer.company_id`); a split transfer's sub-company lines sit under it, as in legacy. Everything
 * else is null, and a transfer the reader may not see reads exactly like a missing one.
 *
 * Each read runs in one REPEATABLE READ snapshot. Not READ ONLY: the production gate locks grants and organizations
 * FOR SHARE.
 */
export type LegacyTransferStatus = "locked" | "payment_sent" | "distributing" | "complete";
export const LEGACY_TRANSFER_STATUSES: readonly LegacyTransferStatus[] = Object.freeze(["locked", "payment_sent", "distributing", "complete"]);
export interface FinanceLegacyTransferEntry {
  /** Legacy's own transfer id, digits only. */
  readonly legacyTransferId: string;
  readonly orgId: string; readonly companyName: string;
  readonly periodStart: string; readonly periodEnd: string; readonly currencyCode: string; readonly status: LegacyTransferStatus;
  /** Legacy's own totals for the transfer, as imported. */
  readonly candidateTotal: string; readonly companyTotal: string;
  readonly lineCount: number; readonly personCount: number;
}
export interface FinanceLegacyTransferPage { readonly transfers: readonly FinanceLegacyTransferEntry[]; readonly page: number; readonly more: boolean }
export interface FinanceLegacyTransferChild { readonly legacyTransferId: string; readonly orgId: string; readonly companyName: string; readonly status: LegacyTransferStatus }
export interface FinanceLegacyTransferLine {
  readonly legacyLineId: string; readonly personId: string; readonly personName: string; readonly storeName: string;
  /** The company the line is billed to: the transfer's own, or one of its sub-companies. */
  readonly orgId: string; readonly companyName: string;
  readonly candidateTotal: string; readonly companyTotal: string;
  /** Legacy marked the line paid; settled is paid on a transfer, and any governing child, that legacy completed. */
  readonly paid: boolean; readonly settled: boolean;
}
export interface FinanceLegacyTransferDetail extends FinanceLegacyTransferEntry {
  readonly children: readonly FinanceLegacyTransferChild[];
  readonly lines: readonly FinanceLegacyTransferLine[];
}

const LEGACY_ID = /^[1-9][0-9]{0,18}$/u;
const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ";
const ENTRY = `t.legacy_transfer_id AS "legacyTransferId", t.org_id AS "orgId", ${NAME("o", "p")} AS "companyName",
  t.period_start::text AS "periodStart", t.period_end::text AS "periodEnd", t.currency_code AS "currencyCode", t.legacy_status AS status,
  t.candidate_total::text AS "candidateTotal", t.company_total::text AS "companyTotal",
  (SELECT count(*)::int FROM legacy_pay_history_lines l WHERE l.transfer_ref = t.legacy_ref) AS "lineCount",
  (SELECT count(DISTINCT l.person_id)::int FROM legacy_pay_history_lines l WHERE l.transfer_ref = t.legacy_ref) AS "personCount"`;
const FROM = `FROM legacy_pay_history_transfers t JOIN organizations o ON o.id = t.org_id LEFT JOIN organization_profiles p ON p.org_id = t.org_id
  WHERE t.org_id = ANY($1::text[])`;
/** Newest period first, then the newest legacy id (ids are digits, so the longer one is the larger). */
const NEWEST_FIRST = "ORDER BY t.period_end DESC, t.period_start DESC, length(t.legacy_transfer_id) DESC, t.legacy_transfer_id DESC";

export class PostgresFinanceLegacyTransferReads {
  readonly #pool: pg.Pool;
  readonly #gate: BankResultFileGate;
  readonly #decision: FinanceTransferDecision;
  constructor(pool: pg.Pool, gate: BankResultFileGate, decision: FinanceTransferDecision) {
    this.#pool = pool; this.#gate = gate; this.#decision = decision;
  }

  /** One page of earlier transfers, newest period first, optionally of one legacy status; `more` when an older page exists. */
  async list(principalId: string, filter: { status?: LegacyTransferStatus; page?: number } = {}, size = 100): Promise<FinanceLegacyTransferPage | null> {
    const page = filter.page ?? 1;
    if (!principalId?.trim() || !Number.isSafeInteger(page) || page < 1) return null;
    if (filter.status !== undefined && !LEGACY_TRANSFER_STATUSES.includes(filter.status)) return null;
    const limit = Math.min(Math.max(1, size), 500);
    return this.#snapshot(async (client) => {
      const companies = await this.#companies(client, principalId);
      if (!companies) return null;
      // The page is chosen first, from the transfers alone, and only its transfers are counted, as on the native list.
      const rows = (await client.query<FinanceLegacyTransferEntry>(`SELECT ${ENTRY} ${FROM} AND t.legacy_ref IN (SELECT t.legacy_ref ${FROM}
          AND ($2::text IS NULL OR t.legacy_status = $2) ${NEWEST_FIRST} LIMIT $3 OFFSET $4)
        ${NEWEST_FIRST}`, [companies, filter.status ?? null, limit + 1, (page - 1) * limit])).rows;
      const more = rows.length > limit; rows.length = Math.min(rows.length, limit);
      return { transfers: rows, page, more };
    });
  }

  /** One earlier transfer with its sub-company children and every line; null when missing or not the reader's to see. */
  async transfer(principalId: string, legacyTransferId: string): Promise<FinanceLegacyTransferDetail | null> {
    if (!principalId?.trim() || !LEGACY_ID.test(legacyTransferId)) return null;
    return this.#snapshot(async (client) => {
      const companies = await this.#companies(client, principalId);
      if (!companies) return null;
      const t = (await client.query<FinanceLegacyTransferEntry>(`SELECT ${ENTRY} ${FROM} AND t.legacy_ref = 'lht:' || $2`, [companies, legacyTransferId])).rows[0];
      if (!t) return null;
      const ref = `lht:${t.legacyTransferId}`;
      const children = (await client.query<FinanceLegacyTransferChild>(
        `SELECT c.legacy_transfer_id AS "legacyTransferId", c.org_id AS "orgId", ${NAME("o", "p")} AS "companyName", c.legacy_status AS status
         FROM legacy_pay_history_children c JOIN organizations o ON o.id = c.org_id LEFT JOIN organization_profiles p ON p.org_id = c.org_id
         WHERE c.transfer_ref = $1 ORDER BY length(c.legacy_transfer_id), c.legacy_transfer_id`, [ref])).rows;
      const lines = (await client.query<FinanceLegacyTransferLine>(
        `SELECT l.legacy_line_id AS "legacyLineId", l.person_id AS "personId",
           COALESCE(NULLIF(btrim(pp.display_name), ''), NULLIF(btrim(pr.display_name), ''), l.person_id) AS "personName",
           s.name AS "storeName", l.org_id AS "orgId", ${NAME("o", "p")} AS "companyName",
           l.candidate_total::text AS "candidateTotal", l.company_total::text AS "companyTotal", l.paid, l.settled
         FROM legacy_pay_history_lines l JOIN principals pr ON pr.id = l.person_id LEFT JOIN person_profiles pp ON pp.principal_id = l.person_id
           JOIN organization_stores s ON s.id = l.store_id JOIN organizations o ON o.id = l.org_id LEFT JOIN organization_profiles p ON p.org_id = l.org_id
         WHERE l.transfer_ref = $1 ORDER BY "personName", length(l.legacy_line_id), l.legacy_line_id`, [ref])).rows;
      return { ...t, children, lines };
    });
  }

  /** The companies with earlier transfers that the reader may see, or null when the reader is not central finance. */
  #companies(client: pg.PoolClient, principalId: string): Promise<string[] | null> {
    return centralFinanceCompanies(client, this.#gate, this.#decision, principalId, "SELECT DISTINCT org_id FROM legacy_pay_history_transfers");
  }

  async #snapshot<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query(SNAPSHOT);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; } finally { client.release(); }
  }
}
