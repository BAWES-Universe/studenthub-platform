import pg from "pg";
import { databaseUrl } from "../connection.js";

/**
 * A candidate's own pay history (F4.9; legacy candidate `AccountController::actionSalary` and
 * `actionSalaryDetail`).
 *
 * A person sees only their own pay lines that have been paid out: the line is marked paid and its
 * transfer is distributing or complete, as legacy lists `paid = 1` lines of transfers in
 * SALARY_DISTRIBUTION_IN_PROGRESS or COMPLETE. Newest period first, ten to a page. Only the
 * candidate's side is read: the company total, the company rate, the transfer cost and the
 * calculation's result never leave this store. Another person's line, an unpaid line and a line of
 * a deleted transfer all answer null, so a reader cannot tell them apart.
 */
export const PAY_HISTORY_PAGE_SIZE = 10;
export const PAY_HISTORY_CALCULATION_VERSION = "studenthub.payroll.f2-preview.v1";

export interface PayHistoryEntry {
  readonly lineId: string;
  readonly companyName: string;
  readonly storeName: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currencyCode: string;
  readonly total: string;
  readonly status: "paid";
}
export interface PayHistoryDetail extends PayHistoryEntry {
  /** Worked time and the candidate's own hourly rate, when the line was generated from an hourly contract; null otherwise. */
  readonly worked: { readonly hours: string; readonly minutes: number; readonly hourlyRate: string } | null;
}
export interface PayHistoryPage { readonly page: number; readonly pageCount: number; readonly total: number; readonly entries: readonly PayHistoryEntry[] }

/**
 * A pay line received in the previous system, from the M-5 legacy pay history read model (migration 0664). It is a
 * receipt of legacy, never native pay: it carries no line id, no company side and no calculation, and it is read
 * apart from pay_transfers, never added to native totals.
 */
export interface LegacyPayHistoryEntry {
  readonly companyName: string;
  readonly storeName: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currencyCode: string;
  readonly total: string;
  readonly status: "paid";
  readonly source: "legacy";
}
export interface LegacyPayHistoryPage { readonly page: number; readonly pageCount: number; readonly total: number; readonly entries: readonly LegacyPayHistoryEntry[] }

const DECIMAL = /^[0-9]{1,9}(\.[0-9]{1,3})?$/;
const SELECT = `l.id AS "lineId", COALESCE(NULLIF(btrim(p.name_en), ''), o.name) AS "companyName", s.name AS "storeName",
  t.period_start::text AS "periodStart", t.period_end::text AS "periodEnd", l.currency_code AS "currencyCode", l.candidate_total::text AS total`;
const FROM = `FROM pay_transfer_lines l JOIN pay_transfers t ON t.id = l.transfer_id JOIN organization_stores s ON s.id = l.store_id
  JOIN organizations o ON o.id = t.company_id LEFT JOIN organization_profiles p ON p.org_id = t.company_id
  WHERE l.person_id = $1 AND l.paid AND NOT t.deleted AND t.status IN ('distributing', 'complete')`;
const ORDER = `ORDER BY t.period_end DESC, t.period_start DESC, l.id DESC`;

// Legacy's own salary page (AccountController::actionSalary) listed a person's lines marked paid whose transfer, the one
// the line names, was being distributed or complete. Legacy keeps every line on the parent transfer, so the parent's
// status governs here; a split transfer's children (one per sub-company, each with its own status) don't change what
// legacy showed. The company is the line's own (a split transfer covers several); only the candidate's side is read.
const LEGACY_SELECT = `COALESCE(NULLIF(btrim(p.name_en), ''), o.name) AS "companyName", s.name AS "storeName",
  tr.period_start::text AS "periodStart", tr.period_end::text AS "periodEnd", lp.currency_code AS "currencyCode", lp.candidate_total::text AS total`;
const LEGACY_FROM = `FROM legacy_pay_history_lines lp JOIN legacy_pay_history_transfers tr ON tr.legacy_ref = lp.transfer_ref
  JOIN organization_stores s ON s.id = lp.store_id JOIN organizations o ON o.id = lp.org_id LEFT JOIN organization_profiles p ON p.org_id = lp.org_id
  WHERE lp.person_id = $1 AND lp.paid AND tr.legacy_status IN ('distributing', 'complete')`;
/** The same ten to a page as native pay, counted apart. */
const LEGACY_PAGE_SIZE: number = PAY_HISTORY_PAGE_SIZE;
const LEGACY_ORDER = `ORDER BY tr.period_end DESC, tr.period_start DESC, length(lp.legacy_line_id) DESC, lp.legacy_line_id DESC`;
/**
 * The longest each earlier-pay statement may run before PostgreSQL cancels it. The earlier pay is optional and shares
 * this reader pool with native pay, so a slow read must give its connection back rather than hold it.
 */
export const LEGACY_STATEMENT_TIMEOUT_MS = 2000;
/** PostgreSQL's own ceiling for statement_timeout (INT_MAX milliseconds); a larger value would only fail at the first read. */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

/** The candidate's side of an F2 calculation, or null when the line carries anything else. */
export function candidateWorked(calculation: unknown): PayHistoryDetail["worked"] {
  if (!calculation || typeof calculation !== "object") return null;
  const c = calculation as { version?: unknown; input?: { hours?: unknown; minutes?: unknown; rate?: { payModel?: unknown; candidateHourlyRate?: unknown } } };
  if (c.version !== PAY_HISTORY_CALCULATION_VERSION || !c.input || typeof c.input !== "object") return null;
  const { hours, minutes, rate } = c.input;
  if (!rate || typeof rate !== "object" || rate.payModel !== "hourly") return null;
  if (typeof hours !== "string" || !/^[0-9]{1,6}$/.test(hours) || !Number.isSafeInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 59) return null;
  if (typeof rate.candidateHourlyRate !== "string" || !DECIMAL.test(rate.candidateHourlyRate)) return null;
  return { hours, minutes: minutes as number, hourlyRate: rate.candidateHourlyRate };
}

export class PostgresPayHistoryReads {
  readonly #pool: pg.Pool;
  readonly #owns: boolean;
  readonly #legacyTimeoutMs: number;
  constructor(options: { connectionString?: string; pool?: pg.Pool; legacyStatementTimeoutMs?: number } = {}) {
    this.#owns = !options.pool;
    const timeout = options.legacyStatementTimeoutMs ?? LEGACY_STATEMENT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_STATEMENT_TIMEOUT_MS) throw new RangeError("invalid_legacy_statement_timeout");
    this.#legacyTimeoutMs = timeout;
    this.#pool = options.pool ?? new pg.Pool({ connectionString: options.connectionString ?? databaseUrl() });
  }
  async close(): Promise<void> { if (this.#owns) await this.#pool.end(); }

  /** One page (from 1) of the person's paid lines, newest first; a page past the end is empty. */
  async list(personId: string, page: number): Promise<PayHistoryPage> {
    if (!Number.isSafeInteger(page) || page < 1) throw new RangeError("invalid_page");
    const [count, rows] = await Promise.all([
      this.#pool.query<{ n: string }>(`SELECT count(*)::text AS n ${FROM}`, [personId]),
      this.#pool.query<PayHistoryEntry>(`SELECT ${SELECT} ${FROM} ${ORDER} LIMIT ${PAY_HISTORY_PAGE_SIZE} OFFSET $2`, [personId, (page - 1) * PAY_HISTORY_PAGE_SIZE]),
    ]);
    const total = Number(count.rows[0]?.n ?? 0);
    return { page, pageCount: Math.max(1, Math.ceil(total / PAY_HISTORY_PAGE_SIZE)), total, entries: rows.rows.map(row => ({ ...row, status: "paid" as const })) };
  }

  /**
   * One page (from 1) of the person's paid lines from the previous system, newest first; a page past the end is empty.
   * Both statements run on one connection under a local statement timeout, so a slow read is cancelled by PostgreSQL
   * (SQLSTATE 57014) and its connection returns to the pool instead of being held.
   */
  async legacyList(personId: string, page: number): Promise<LegacyPayHistoryPage> {
    if (!Number.isSafeInteger(page) || page < 1) throw new RangeError("invalid_page");
    const client = await this.#pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${this.#legacyTimeoutMs}`);
      const count = await client.query<{ n: string }>(`SELECT count(*)::text AS n ${LEGACY_FROM}`, [personId]);
      const rows = await client.query<Omit<LegacyPayHistoryEntry, "status" | "source">>(`SELECT ${LEGACY_SELECT} ${LEGACY_FROM} ${LEGACY_ORDER} OFFSET $2 LIMIT ${LEGACY_PAGE_SIZE}`, [personId, (page - 1) * LEGACY_PAGE_SIZE]);
      await client.query("COMMIT");
      const total = Number(count.rows[0]?.n ?? 0);
      return { page, pageCount: Math.max(1, Math.ceil(total / LEGACY_PAGE_SIZE)), total, entries: rows.rows.map(row => ({ ...row, status: "paid" as const, source: "legacy" as const })) };
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      // A failed read's connection is discarded rather than reused mid-transaction.
      client.release(failure);
    }
  }

  /** One of the person's paid lines, or null. */
  async detail(personId: string, lineId: string): Promise<PayHistoryDetail | null> {
    const row = (await this.#pool.query<PayHistoryEntry & { calculation: unknown }>(
      `SELECT ${SELECT}, l.calculation ${FROM} AND l.id = $2`, [personId, lineId])).rows[0];
    if (!row) return null;
    const { calculation, ...entry } = row;
    return { ...entry, status: "paid", worked: candidateWorked(calculation) };
  }
}
