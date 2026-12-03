// Internal staff leave and expenses (work lane). Implements the work package's
// StaffRequestStore port by shape. Each write names the state it expects
// (pending, the revision read, approved) in its WHERE clause, so a write that
// lost a race changes nothing and returns undefined.

import type { Pool as PgPool, PoolConfig } from "pg";
import { PoolOwner } from "./postgres-work-store.js";

type LeaveKind = "vacation" | "sick" | "casual";
type LeaveStatus = "pending" | "approved" | "declined" | "withdrawn";
type ExpenseCategory = "accommodations" | "company_resources" | "education_training" | "meals" | "miscellaneous" | "rent_utilities" | "software_license" | "travel";
type ExpenseStatus = "pending" | "approved" | "reimbursed" | "cancelled";

export interface WorkStaffLeaveRecord {
  readonly id: string;
  readonly staffId: string;
  readonly kind: LeaveKind;
  readonly fromDate: string;
  readonly toDate: string;
  readonly note: string | null;
  readonly status: LeaveStatus;
  readonly filedBy: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly source: "app" | "import";
  readonly createdAt: string;
}
export interface WorkStaffExpenseContent {
  readonly supplier: string;
  readonly category: ExpenseCategory;
  readonly purchaseDate: string;
  readonly amount: string;
  readonly currencyCode: string;
  readonly vat: string | null;
  readonly reimbursable: boolean;
  readonly description: string | null;
}
export interface WorkStaffExpenseRecord extends WorkStaffExpenseContent {
  readonly id: string;
  readonly staffId: string;
  readonly status: ExpenseStatus;
  readonly revision: number;
  readonly filedBy: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly closedBy: string | null;
  readonly closedAt: string | null;
  readonly source: "app" | "import";
  readonly createdAt: string;
  readonly updatedAt: string;
}
interface Cursor { readonly date: string; readonly id: string }

const LEAVE_COLUMNS = `id, staff_principal_id, kind, to_char(from_date,'YYYY-MM-DD') AS from_date, to_char(to_date,'YYYY-MM-DD') AS to_date, note, status, filed_by, decided_by, decided_at, source, created_at`;
interface LeaveRow { id: string; staff_principal_id: string; kind: LeaveKind; from_date: string; to_date: string; note: string | null; status: LeaveStatus; filed_by: string | null; decided_by: string | null; decided_at: Date | null; source: "app" | "import"; created_at: Date }
const leaveFromRow = (r: LeaveRow): WorkStaffLeaveRecord => Object.freeze({
  id: r.id, staffId: r.staff_principal_id, kind: r.kind, fromDate: r.from_date, toDate: r.to_date, note: r.note, status: r.status,
  filedBy: r.filed_by, decidedBy: r.decided_by, decidedAt: r.decided_at?.toISOString() ?? null, source: r.source, createdAt: r.created_at.toISOString(),
});

const EXPENSE_COLUMNS = `id, staff_principal_id, supplier, category, to_char(purchase_date,'YYYY-MM-DD') AS purchase_date, amount::text AS amount, currency_code, vat::text AS vat,
  reimbursable, description, status, revision, filed_by, decided_by, decided_at, closed_by, closed_at, source, created_at, updated_at`;
interface ExpenseRow {
  id: string; staff_principal_id: string; supplier: string; category: ExpenseCategory; purchase_date: string; amount: string; currency_code: string; vat: string | null;
  reimbursable: boolean; description: string | null; status: ExpenseStatus; revision: number; filed_by: string | null; decided_by: string | null; decided_at: Date | null;
  closed_by: string | null; closed_at: Date | null; source: "app" | "import"; created_at: Date; updated_at: Date;
}
const expenseFromRow = (r: ExpenseRow): WorkStaffExpenseRecord => Object.freeze({
  id: r.id, staffId: r.staff_principal_id, supplier: r.supplier, category: r.category, purchaseDate: r.purchase_date, amount: r.amount, currencyCode: r.currency_code, vat: r.vat,
  reimbursable: r.reimbursable, description: r.description, status: r.status, revision: r.revision, filedBy: r.filed_by, decidedBy: r.decided_by,
  decidedAt: r.decided_at?.toISOString() ?? null, closedBy: r.closed_by, closedAt: r.closed_at?.toISOString() ?? null, source: r.source,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

export class PostgresWorkStaffRequestStore {
  readonly #db: PoolOwner;
  constructor(poolOrConfig: PgPool | PoolConfig) { this.#db = new PoolOwner(poolOrConfig); }
  async close(): Promise<void> { await this.#db.close(); }

  // Leave

  async insertLeave(l: { id: string; staffId: string; kind: LeaveKind; fromDate: string; toDate: string; note: string | null; filedBy: string; at: Date }): Promise<WorkStaffLeaveRecord> {
    const { rows } = await this.#db.pool.query<LeaveRow>(
      `INSERT INTO work_staff_leave(id, staff_principal_id, kind, from_date, to_date, note, filed_by, source, created_at) VALUES($1,$2,$3,$4::date,$5::date,$6,$7,'app',$8) RETURNING ${LEAVE_COLUMNS}`,
      [l.id, l.staffId, l.kind, l.fromDate, l.toDate, l.note, l.filedBy, l.at]);
    return leaveFromRow(rows[0]!);
  }

  async leave(id: string): Promise<WorkStaffLeaveRecord | undefined> {
    const { rows } = await this.#db.pool.query<LeaveRow>(`SELECT ${LEAVE_COLUMNS} FROM work_staff_leave WHERE id = $1`, [id]);
    return rows[0] ? leaveFromRow(rows[0]) : undefined;
  }

  /** Newest first day first, then id; after the cursor. */
  async leaves(f: { staffId?: string; status?: LeaveStatus; after?: Cursor; limit: number }): Promise<readonly WorkStaffLeaveRecord[]> {
    const { rows } = await this.#db.pool.query<LeaveRow>(
      `SELECT ${LEAVE_COLUMNS} FROM work_staff_leave
       WHERE ($1::text IS NULL OR staff_principal_id = $1) AND ($2::text IS NULL OR status = $2)
         AND ($3::date IS NULL OR from_date < $3::date OR (from_date = $3::date AND id > $4::uuid))
       ORDER BY from_date DESC, id LIMIT $5`,
      [f.staffId ?? null, f.status ?? null, f.after?.date ?? null, f.after?.id ?? null, f.limit]);
    return Object.freeze(rows.map(leaveFromRow));
  }

  async decideLeave(id: string, status: "approved" | "declined" | "withdrawn", by: string, at: Date): Promise<WorkStaffLeaveRecord | undefined> {
    const { rows } = await this.#db.pool.query<LeaveRow>(
      `UPDATE work_staff_leave SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1 AND status = 'pending' RETURNING ${LEAVE_COLUMNS}`, [id, status, by, at]);
    return rows[0] ? leaveFromRow(rows[0]) : undefined;
  }

  // Expenses

  async insertExpense(e: WorkStaffExpenseContent & { id: string; staffId: string; filedBy: string; at: Date }): Promise<WorkStaffExpenseRecord> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(
      `INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, vat, reimbursable, description, filed_by, source, created_at, updated_at)
       VALUES($1,$2,$3,$4,$5::date,$6::numeric,$7,$8::numeric,$9,$10,$11,'app',$12,$12) RETURNING ${EXPENSE_COLUMNS}`,
      [e.id, e.staffId, e.supplier, e.category, e.purchaseDate, e.amount, e.currencyCode, e.vat, e.reimbursable, e.description, e.filedBy, e.at]);
    return expenseFromRow(rows[0]!);
  }

  async expense(id: string): Promise<WorkStaffExpenseRecord | undefined> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(`SELECT ${EXPENSE_COLUMNS} FROM work_staff_expenses WHERE id = $1`, [id]);
    return rows[0] ? expenseFromRow(rows[0]) : undefined;
  }

  /** Newest purchase first, then id; after the cursor. */
  async expenses(f: { staffId?: string; status?: ExpenseStatus; after?: Cursor; limit: number }): Promise<readonly WorkStaffExpenseRecord[]> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS} FROM work_staff_expenses
       WHERE ($1::text IS NULL OR staff_principal_id = $1) AND ($2::text IS NULL OR status = $2)
         AND ($3::date IS NULL OR purchase_date < $3::date OR (purchase_date = $3::date AND id > $4::uuid))
       ORDER BY purchase_date DESC, id LIMIT $5`,
      [f.staffId ?? null, f.status ?? null, f.after?.date ?? null, f.after?.id ?? null, f.limit]);
    return Object.freeze(rows.map(expenseFromRow));
  }

  async editExpense(id: string, revision: number, c: WorkStaffExpenseContent, at: Date): Promise<WorkStaffExpenseRecord | undefined> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(
      `UPDATE work_staff_expenses SET supplier = $3, category = $4, purchase_date = $5::date, amount = $6::numeric, currency_code = $7, vat = $8::numeric,
         reimbursable = $9, description = $10, revision = revision + 1, updated_at = greatest($11::timestamptz, updated_at)
       WHERE id = $1 AND revision = $2 AND status = 'pending' RETURNING ${EXPENSE_COLUMNS}`,
      [id, revision, c.supplier, c.category, c.purchaseDate, c.amount, c.currencyCode, c.vat, c.reimbursable, c.description, at]);
    return rows[0] ? expenseFromRow(rows[0]) : undefined;
  }

  async decideExpense(id: string, revision: number, status: "approved" | "cancelled", by: string, at: Date): Promise<WorkStaffExpenseRecord | undefined> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(
      `UPDATE work_staff_expenses SET status = $3, decided_by = $4, decided_at = $5, updated_at = greatest($5::timestamptz, updated_at)
       WHERE id = $1 AND revision = $2 AND status = 'pending' RETURNING ${EXPENSE_COLUMNS}`, [id, revision, status, by, at]);
    return rows[0] ? expenseFromRow(rows[0]) : undefined;
  }

  async closeExpense(id: string, revision: number, status: "reimbursed" | "cancelled", by: string, at: Date): Promise<WorkStaffExpenseRecord | undefined> {
    const { rows } = await this.#db.pool.query<ExpenseRow>(
      `UPDATE work_staff_expenses SET status = $3, closed_by = $4, closed_at = $5, updated_at = greatest($5::timestamptz, updated_at)
       WHERE id = $1 AND revision = $2 AND status = 'approved' AND ($3 = 'cancelled' OR reimbursable) RETURNING ${EXPENSE_COLUMNS}`, [id, revision, status, by, at]);
    return rows[0] ? expenseFromRow(rows[0]) : undefined;
  }
}
