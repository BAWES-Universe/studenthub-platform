import pg from "pg";
import type { BankResultFileGate } from "./postgres-bank-result-store.js";
import { TRANSFER, TRANSFERS, type CompanyTransferEntry, type CompanyTransferStatus } from "./postgres-transfer-invoice-reads.js";

/**
 * StudentHub Finance's view of the salary transfers of every company it settles (matrix A-18; legacy admin
 * `TransferController::actionList` and `actionView`). Read only.
 *
 * Only a reader who passes the central finance gate (the same one as the bank result pages) sees anything,
 * and then only the transfers of companies the per-company `decision` admits: the same rule that lets them
 * settle a transfer from a bank result file. Everything else, a company's own finance users included, is null,
 * and a transfer they may not see reads exactly like a missing one.
 *
 * Each read runs in one REPEATABLE READ snapshot, so the list's counts and totals and a transfer's lines come
 * from one moment. Not READ ONLY: the production gate locks grants and organizations FOR SHARE.
 */
export type FinanceTransferDecision = (grants: readonly { org_id: string; role: string; scope: string }[], orgId: string, ancestors: readonly string[]) => boolean;
export const FINANCE_TRANSFER_STATUSES: readonly CompanyTransferStatus[] = Object.freeze(["draft", "locked", "payment_sent", "distributing", "complete", "cancelled"]);
export interface FinanceTransferPage { readonly transfers: readonly CompanyTransferEntry[]; readonly page: number; readonly more: boolean }
export interface FinanceTransferLine {
  readonly lineId: string; readonly personId: string; readonly personName: string; readonly storeName: string;
  readonly candidateTotal: string; readonly companyTotal: string; readonly paid: boolean;
}
/** `candidateTotal` is what every line pays its person; `paidTotal` and `paidCount` are only the lines already marked paid. */
export interface FinanceTransferDetail extends CompanyTransferEntry {
  readonly candidateTotal: string; readonly paidTotal: string; readonly paidCount: number; readonly lines: readonly FinanceTransferLine[];
}

/** A line whose recorded hourly rate is not the person's current rate at that store (legacy "wrong hourly"). No person is named. */
export interface WrongHourlyLine {
  readonly lineId: string; readonly storeName: string;
  /** The candidate hourly rate the line was calculated with. */
  readonly recordedRate: string;
  /** The candidate hourly rate of the person's active hourly contract at that store in effect today (Kuwait). */
  readonly currentRate: string;
  /** That contract's currency code, which may differ from the transfer's: a currency change alone lists the line. */
  readonly currentCurrency: string;
}
export interface WrongHourlyTransfer extends CompanyTransferEntry { readonly wrongLines: readonly WrongHourlyLine[] }
/** `asOf` is the one Kuwait date both the list and its lines took "in effect today" on (YYYY-MM-DD). */
export interface WrongHourlyPage { readonly transfers: readonly WrongHourlyTransfer[]; readonly page: number; readonly more: boolean; readonly asOf: string }

/**
 * The lines of the transfers `transfers` selects (an SQL condition on `l.transfer_id`), as of the Kuwait date in parameter `asOf`, whose recorded candidate hourly rate differs from the
 * person's current one at the line's store. Legacy admin `TransferController::actionSuspiciousList` compares a line's
 * `candidate_hourly_rate` with the candidate's current rate at the same store; here the recorded rate is the hourly
 * rate in the line's calculation and the current one is that of the person's active hourly contract for that store in
 * effect today in Kuwait (started on or before today, not ended before it), the newest-starting one if several are.
 * A line with no recorded hourly rate, or a person with no active hourly contract there, is never listed.
 */
/** The line's recorded candidate hourly rate, or null when its calculation has no well-formed one (never a cast error). */
const RECORDED_RATE = `CASE WHEN l.calculation #>> '{input,rate,payModel}' = 'hourly'
  AND l.calculation #>> '{input,rate,candidateHourlyRate}' ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'
  THEN (l.calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,3) END`;
// The current contracts are chosen once for every person and store (DISTINCT ON keeps the newest-starting one, then the
// lowest id) and joined to the lines, rather than looked up line by line: at legacy volume the list checks every line of
// every transfer, and one hash join of the two sets costs a fraction of 70,000 index lookups (X-5 evidence).
// Before the recorded rate is read, a line whose rate text is exactly the current rate (as the pay run copies it from
// the contract) in the same currency is set aside: such a line is never wrong, and checking every line's rate against
// its pattern took most of the list's time at legacy volume (docs/parity/volume/wrong-hourly-evidence.md). A rate
// written any other way, or a NULL on either side, falls through to the full check, so the result is the same.
const wrongHourly = (transfers: string, asOf: string) => `SELECT l.transfer_id, l.id, l.person_id, l.store_id, ${RECORDED_RATE} AS recorded,
    cur.rate AS current, cur.currency_code AS current_currency
  FROM pay_transfer_lines l
  JOIN (SELECT DISTINCT ON (c.candidate_principal_id, lower(c.store_id)) c.candidate_principal_id AS person_id, lower(c.store_id) AS store_id,
      c.candidate_hourly_rate AS rate, COALESCE(NULLIF(btrim(k.code), ''), k.name, '') AS currency_code
    FROM pay_contracts c LEFT JOIN catalogue_items k ON k.id = c.currency_id
    WHERE c.pay_model = 'hourly' AND c.status = 'active'
      AND c.start_date <= ${asOf}::date
      AND (c.end_date IS NULL OR c.end_date >= ${asOf}::date)
    ORDER BY c.candidate_principal_id, lower(c.store_id), c.start_date DESC, c.id) cur ON cur.person_id = l.person_id AND cur.store_id = l.store_id::text
  WHERE l.transfer_id ${transfers} AND NOT (cur.currency_code = l.currency_code AND l.calculation #>> '{input,rate,candidateHourlyRate}' = cur.rate::text)
    AND (${RECORDED_RATE} <> cur.rate OR (${RECORDED_RATE} IS NOT NULL AND cur.currency_code <> l.currency_code))`;

/**
 * The companies listed by `candidates` (a query of one text column) that the reader may see as central finance,
 * or null when the reader does not pass the central gate. Each company is decided with its own ancestor chain,
 * nearest first; the depth guard keeps a malformed parent loop finite. Shared by every Finance page.
 */
export async function centralFinanceCompanies(client: pg.PoolClient, gate: BankResultFileGate, decision: FinanceTransferDecision,
  principalId: string, candidates: string): Promise<string[] | null> {
  if (!await gate(client, principalId)) return null;
  const grants = (await client.query<{ org_id: string; role: string; scope: string }>(
    "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role, scope", [principalId])).rows;
  const chains = (await client.query<{ company: string; ancestors: string[] }>(`WITH RECURSIVE chain(company, id, parent_org_id, depth) AS (
      SELECT o.id, o.id, o.parent_org_id, 0 FROM organizations o WHERE o.id IN (${candidates})
      UNION ALL SELECT c.company, o.id, o.parent_org_id, c.depth + 1 FROM organizations o JOIN chain c ON o.id = c.parent_org_id WHERE c.depth < 64)
    SELECT company, COALESCE(array_agg(id ORDER BY depth) FILTER (WHERE depth > 0), ARRAY[]::text[]) AS ancestors FROM chain GROUP BY company ORDER BY company`)).rows;
  return chains.filter((c) => decision(grants, c.company, c.ancestors)).map((c) => c.company);
}

const TRANSFER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ";
/** Newest period first; the Finance transfers list picks its page and shows it in this one order. */
const NEWEST_FIRST = "ORDER BY t.period_end DESC, t.period_start DESC, t.id DESC";

export class PostgresFinanceTransferReads {
  readonly #pool: pg.Pool;
  readonly #gate: BankResultFileGate;
  readonly #decision: FinanceTransferDecision;
  constructor(pool: pg.Pool, gate: BankResultFileGate, decision: FinanceTransferDecision) {
    this.#pool = pool; this.#gate = gate; this.#decision = decision;
  }

  /** One page of transfers, newest period first, optionally of one status; `more` when an older page exists. */
  async list(principalId: string, filter: { status?: CompanyTransferStatus; page?: number } = {}, size = 100): Promise<FinanceTransferPage | null> {
    const page = filter.page ?? 1;
    if (!principalId?.trim() || !Number.isSafeInteger(page) || page < 1) return null;
    if (filter.status !== undefined && !FINANCE_TRANSFER_STATUSES.includes(filter.status)) return null;
    const limit = Math.min(Math.max(1, size), 500);
    return this.#snapshot(async (client) => {
      const companies = await this.#companies(client, principalId);
      if (!companies) return null;
      // The page's transfers are chosen first, from pay_transfers alone, and only they are counted and totalled: with
      // LIMIT and OFFSET on the whole list, every skipped transfer's lines were counted too, so a late page cost as
      // much as reading every page before it (at legacy volume, page 72 took 130 ms instead of 12 ms).
      // The page is chosen through the same shared TRANSFERS read as the rows shown, so the two never filter differently.
      const rows = (await client.query<CompanyTransferEntry>(`SELECT ${TRANSFER} ${TRANSFERS} AND t.id IN (SELECT t.id ${TRANSFERS}
          AND ($2::text IS NULL OR t.status = $2) ${NEWEST_FIRST} LIMIT $3 OFFSET $4)
        ${NEWEST_FIRST}`, [companies, filter.status ?? null, limit + 1, (page - 1) * limit])).rows;
      const more = rows.length > limit; rows.length = Math.min(rows.length, limit);
      return { transfers: rows, page, more };
    });
  }

  /** One transfer with each line's person, store, both amounts and paid flag; null when missing or not the reader's to see. */
  async transfer(principalId: string, transferId: string): Promise<FinanceTransferDetail | null> {
    if (!principalId?.trim() || !TRANSFER_ID.test(transferId)) return null;
    return this.#snapshot(async (client) => {
      const companies = await this.#companies(client, principalId);
      if (!companies) return null;
      const t = (await client.query<CompanyTransferEntry>(`SELECT ${TRANSFER} ${TRANSFERS} AND t.id = $2`, [companies, transferId])).rows[0];
      if (!t) return null;
      const lines = (await client.query<FinanceTransferLine>(
        `SELECT l.id AS "lineId", l.person_id AS "personId",
           COALESCE(NULLIF(btrim(pp.display_name), ''), NULLIF(btrim(pr.display_name), ''), l.person_id) AS "personName",
           s.name AS "storeName", l.candidate_total::text AS "candidateTotal", l.company_total::text AS "companyTotal", l.paid
         FROM pay_transfer_lines l JOIN principals pr ON pr.id = l.person_id LEFT JOIN person_profiles pp ON pp.principal_id = l.person_id
           JOIN organization_stores s ON s.id = l.store_id
         WHERE l.transfer_id = $1 ORDER BY "personName", l.id`, [t.transferId])).rows;
      const totals = (await client.query<{ candidateTotal: string; paidTotal: string; paidCount: number }>(
        `SELECT COALESCE(sum(candidate_total), 0)::numeric(40,3)::text AS "candidateTotal",
           COALESCE(sum(candidate_total) FILTER (WHERE paid), 0)::numeric(40,3)::text AS "paidTotal",
           count(*) FILTER (WHERE paid)::int AS "paidCount"
         FROM pay_transfer_lines WHERE transfer_id = $1`, [t.transferId])).rows[0]!;
      return { ...t, candidateTotal: totals.candidateTotal, paidTotal: totals.paidTotal, paidCount: totals.paidCount, lines };
    });
  }

  /**
   * Transfers with wrong hourly (legacy admin "Transfers with wrong hourly"): one page of the reader's transfers that
   * have at least one line whose recorded hourly rate differs from the person's current rate at that store, newest
   * period first, optionally of one status, each with those lines. Read only; it changes and decides nothing.
   */
  async wrongHourly(principalId: string, filter: { status?: CompanyTransferStatus; page?: number } = {}, size = 50): Promise<WrongHourlyPage | null> {
    const page = filter.page ?? 1;
    if (!principalId?.trim() || !Number.isSafeInteger(page) || page < 1) return null;
    if (filter.status !== undefined && !FINANCE_TRANSFER_STATUSES.includes(filter.status)) return null;
    const limit = Math.min(Math.max(1, size), 200);
    return this.#snapshot(async (client) => {
      const companies = await this.#companies(client, principalId);
      if (!companies) return null;
      // One Kuwait date for the list and its lines, read once, so a request across Kuwait midnight cannot mix two.
      const asOf = (await client.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
      const rows = (await client.query<CompanyTransferEntry>(`SELECT ${TRANSFER} ${TRANSFERS} AND (t.status = $2 OR $2::text IS NULL)
        AND EXISTS (${wrongHourly("= t.id", "$5")})
        ORDER BY "periodEnd" DESC, "periodStart" DESC, "transferId" DESC LIMIT $3 OFFSET $4`, [companies, filter.status ?? null, limit + 1, (page - 1) * limit, asOf])).rows;
      const older = rows.length > limit; rows.length = Math.min(rows.length, limit);
      const lines = rows.length ? (await client.query<WrongHourlyLine & { transferId: string }>(
        `SELECT w.transfer_id AS "transferId", w.id AS "lineId", s.name AS "storeName", w.recorded::text AS "recordedRate", w.current::text AS "currentRate", w.current_currency AS "currentCurrency"
         FROM (${wrongHourly("= ANY($1::text[])", "$2")}) w JOIN organization_stores s ON s.id = w.store_id
         ORDER BY w.id`, [rows.map((r) => r.transferId), asOf])).rows : [];
      return { transfers: rows.map((t) => ({ ...t, wrongLines: lines.filter((l) => l.transferId === t.transferId).map(({ transferId: _, ...l }) => l) })), page, more: older, asOf };
    });
  }

  /** The companies with transfers that the reader may see, or null when the reader is not central finance. */
  #companies(client: pg.PoolClient, principalId: string): Promise<string[] | null> {
    return centralFinanceCompanies(client, this.#gate, this.#decision, principalId, "SELECT DISTINCT company_id FROM pay_transfers WHERE NOT deleted");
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
