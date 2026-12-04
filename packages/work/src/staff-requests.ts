// Internal staff leave and expenses (legacy `staff_leave` and `staff_expenses`):
// StudentHub's own staff ask for leave and claim expenses on /me/work, and an
// operator admin decides. Like staff time, these are the operator's own people,
// not candidates working at companies.
//
// Who:
// - any operator staff member (staff or admin on the operator organization)
//   files, reads and withdraws their own requests, and edits their own pending
//   expense (legacy had no ownership check on view, update or delete);
// - an operator admin reads everyone's, files for a staff member (legacy admin
//   create), approves or declines leave, and approves or cancels expenses;
// - an operator admin or operator finance (finance on the operator
//   organization) reads expenses and marks an approved reimbursable expense
//   reimbursed. StudentHub records that it was paid; it never moves money.

import { cleanText, isIsoDate, isPrincipalId, isUuid, isOperatorStaff, OPERATOR_ORG_IDS, type IsoDate, type WorkGrant } from "./common.js";
import { isOperatorAdmin } from "./staff-time.js";
import type { GrantsPort } from "./placement.js";

export const LEAVE_KINDS = Object.freeze(["vacation", "sick", "casual"] as const);
export type LeaveKind = (typeof LEAVE_KINDS)[number];
export const LEAVE_STATUSES = Object.freeze(["pending", "approved", "declined", "withdrawn"] as const);
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];

/** Legacy expense categories 1..8, in legacy order. */
export const EXPENSE_CATEGORIES = Object.freeze(["accommodations", "company_resources", "education_training", "meals", "miscellaneous", "rent_utilities", "software_license", "travel"] as const);
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];
export const EXPENSE_STATUSES = Object.freeze(["pending", "approved", "reimbursed", "cancelled"] as const);
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

export interface StaffLeave {
  readonly id: string;
  readonly staffId: string;
  readonly kind: LeaveKind;
  readonly fromDate: IsoDate;
  readonly toDate: IsoDate;
  readonly note: string | null;
  readonly status: LeaveStatus;
  readonly filedBy: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly source: "app" | "import";
  readonly createdAt: string;
}

export interface StaffExpense {
  readonly id: string;
  readonly staffId: string;
  readonly supplier: string;
  readonly category: ExpenseCategory;
  readonly purchaseDate: IsoDate;
  /** Decimal text with three places, as stored (numeric(12,3)). */
  readonly amount: string;
  readonly currencyCode: string;
  readonly vat: string | null;
  readonly reimbursable: boolean;
  readonly description: string | null;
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

/** What an expense says; the same fields on filing and on an edit. */
export interface ExpenseContent {
  readonly supplier: string;
  readonly category: ExpenseCategory;
  readonly purchaseDate: IsoDate;
  readonly amount: string;
  readonly currencyCode: string;
  readonly vat: string | null;
  readonly reimbursable: boolean;
  readonly description: string | null;
}

/** Newest first: leave by its first day, expenses by purchase date, then id. */
export interface StaffRequestCursor { readonly date: IsoDate; readonly id: string }

export interface StaffRequestStore {
  insertLeave(leave: { readonly id: string; readonly staffId: string; readonly kind: LeaveKind; readonly fromDate: IsoDate; readonly toDate: IsoDate; readonly note: string | null; readonly filedBy: string; readonly at: Date }): Promise<StaffLeave>;
  leave(id: string): Promise<StaffLeave | undefined>;
  leaves(filter: { readonly staffId?: string; readonly status?: LeaveStatus; readonly after?: StaffRequestCursor; readonly limit: number }): Promise<readonly StaffLeave[]>;
  /** Decides a pending request; undefined when it is no longer pending. */
  decideLeave(id: string, status: "approved" | "declined" | "withdrawn", by: string, at: Date): Promise<StaffLeave | undefined>;

  insertExpense(expense: ExpenseContent & { readonly id: string; readonly staffId: string; readonly filedBy: string; readonly at: Date }): Promise<StaffExpense>;
  expense(id: string): Promise<StaffExpense | undefined>;
  expenses(filter: { readonly staffId?: string; readonly status?: ExpenseStatus; readonly after?: StaffRequestCursor; readonly limit: number }): Promise<readonly StaffExpense[]>;
  /** Rewrites a pending expense at `revision`; undefined when it is no longer pending or at that revision. */
  editExpense(id: string, revision: number, content: ExpenseContent, at: Date): Promise<StaffExpense | undefined>;
  /** pending -> approved | cancelled at `revision`; undefined when it moved first. */
  decideExpense(id: string, revision: number, status: "approved" | "cancelled", by: string, at: Date): Promise<StaffExpense | undefined>;
  /** approved -> reimbursed | cancelled at `revision`; undefined when it is no longer approved at that revision. */
  closeExpense(id: string, revision: number, status: "reimbursed" | "cancelled", by: string, at: Date): Promise<StaffExpense | undefined>;
}

export const STAFF_REQUEST_PAGE_SIZE = 50;
export type StaffRequestRefusal = "forbidden" | "invalid_input" | "not_found" | "not_pending" | "not_approved" | "stale" | "not_reimbursable";
type Refused = { readonly kind: "refused"; readonly code: StaffRequestRefusal };
const refused = (code: StaffRequestRefusal): Refused => ({ kind: "refused", code });

/** Finance on an operator organization, subtree-scoped like the other operator predicates: reads expenses and records reimbursements. */
export function isOperatorFinance(grants: readonly WorkGrant[]): boolean {
  return grants.some((g) => g.role === "finance" && OPERATOR_ORG_IDS.includes(g.orgId) && g.scope === "subtree");
}

/** A stored revision: a whole number from 1 up. */
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

const AMOUNT = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/;
/** A positive amount with at most three decimals, as three-place text; anything else undefined. */
export function parseAmount(value: unknown, options: { readonly zero?: boolean } = {}): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!AMOUNT.test(text)) return undefined;
  const [whole, fraction = ""] = text.split(".");
  if (!options.zero && /^0$/.test(whole!) && /^0*$/.test(fraction)) return undefined;
  return `${whole}.${fraction.padEnd(3, "0")}`;
}
/** Compares two three-place amounts. */
function amountMillis(amount: string): bigint { return BigInt(amount.replace(".", "")); }

/** Validates and normalises what a person typed into an expense. */
export function parseExpenseContent(input: Record<string, unknown>): ExpenseContent | undefined {
  const supplier = cleanText(input.supplier, 225);
  const category = typeof input.category === "string" && (EXPENSE_CATEGORIES as readonly string[]).includes(input.category) ? input.category as ExpenseCategory : undefined;
  const purchaseDate = isIsoDate(input.purchaseDate) ? input.purchaseDate : undefined;
  const amount = parseAmount(input.amount);
  const currencyCode = input.currencyCode === undefined || input.currencyCode === "" ? "KWD" : typeof input.currencyCode === "string" && /^[A-Z]{3}$/.test(input.currencyCode) ? input.currencyCode : undefined;
  const vat = input.vat === undefined || input.vat === null || input.vat === "" ? null : parseAmount(input.vat, { zero: true });
  const description = input.description === undefined || input.description === null || input.description === "" ? null : cleanText(input.description, 4000);
  if (!supplier || !category || !purchaseDate || !amount || !currencyCode || vat === undefined || description === undefined || typeof input.reimbursable !== "boolean") return undefined;
  if (vat !== null && amountMillis(vat) > amountMillis(amount)) return undefined;
  return { supplier, category, purchaseDate, amount, currencyCode, vat, reimbursable: input.reimbursable, description };
}

export interface StaffRequestServiceOptions {
  readonly store: StaffRequestStore;
  readonly grants: GrantsPort;
  readonly newId: () => string;
  readonly now?: () => Date;
}

interface Who { readonly staff: boolean; readonly admin: boolean; readonly finance: boolean }

export class StaffRequestService {
  readonly #store: StaffRequestStore;
  readonly #grants: GrantsPort;
  readonly #newId: () => string;
  readonly #now: () => Date;

  constructor(options: StaffRequestServiceOptions) {
    this.#store = options.store;
    this.#grants = options.grants;
    this.#newId = options.newId;
    this.#now = options.now ?? (() => new Date());
  }

  async #who(actorId: string): Promise<Who> {
    const grants = await this.#grants.listGrantsForPrincipal(actorId);
    return { staff: isOperatorStaff(grants), admin: isOperatorAdmin(grants), finance: isOperatorFinance(grants) };
  }

  /**
   * Whose request this is: the actor's own, or with `staffId` an operator
   * admin files for an operator staff member; a refusal otherwise.
   */
  async #filer(actorId: string, staffId: unknown): Promise<string | Refused> {
    const who = await this.#who(actorId);
    if (staffId === undefined || staffId === actorId) return who.staff ? actorId : refused("forbidden");
    if (!isPrincipalId(staffId)) return refused("invalid_input");
    if (!who.admin) return refused("forbidden");
    return isOperatorStaff(await this.#grants.listGrantsForPrincipal(staffId)) ? staffId : refused("invalid_input");
  }

  // Leave

  async fileLeave(actorId: string, input: { readonly kind?: unknown; readonly fromDate?: unknown; readonly toDate?: unknown; readonly note?: unknown; readonly staffId?: unknown }):
    Promise<{ readonly kind: "filed"; readonly leave: StaffLeave } | Refused> {
    const kind = typeof input.kind === "string" && (LEAVE_KINDS as readonly string[]).includes(input.kind) ? input.kind as LeaveKind : undefined;
    const note = input.note === undefined || input.note === null || input.note === "" ? null : cleanText(input.note, 2000);
    if (!kind || !isIsoDate(input.fromDate) || !isIsoDate(input.toDate) || input.fromDate > input.toDate || note === undefined) return refused("invalid_input");
    const staffId = await this.#filer(actorId, input.staffId);
    if (typeof staffId !== "string") return staffId;
    const leave = await this.#store.insertLeave({ id: this.#newId(), staffId, kind, fromDate: input.fromDate, toDate: input.toDate, note, filedBy: actorId, at: this.#now() });
    return { kind: "filed", leave };
  }

  /** One request: its staff member, or an operator admin. */
  async leave(actorId: string, id: unknown): Promise<{ readonly kind: "leave"; readonly leave: StaffLeave } | Refused> {
    if (!isUuid(id)) return refused("invalid_input");
    const who = await this.#who(actorId);
    if (!who.staff && !who.admin) return refused("forbidden");
    const leave = await this.#store.leave(id);
    // Someone else's request reads as not found, so ids can't be probed.
    if (!leave || (leave.staffId !== actorId && !who.admin)) return refused("not_found");
    return { kind: "leave", leave };
  }

  /** A staff member's own requests; an operator admin reads everyone's, or one `staffId`'s. */
  async leaves(actorId: string, options: { readonly staffId?: unknown; readonly status?: unknown; readonly after?: StaffRequestCursor | null; readonly mine?: boolean } = {}):
    Promise<{ readonly kind: "leaves"; readonly leaves: readonly StaffLeave[]; readonly next: StaffRequestCursor | null } | Refused> {
    if (options.staffId !== undefined && !isPrincipalId(options.staffId)) return refused("invalid_input");
    if (options.status !== undefined && !(LEAVE_STATUSES as readonly unknown[]).includes(options.status)) return refused("invalid_input");
    if (options.after && (!isIsoDate(options.after.date) || !isUuid(options.after.id))) return refused("invalid_input");
    const who = await this.#who(actorId);
    if (!who.staff && !who.admin) return refused("forbidden");
    if (!who.admin && options.staffId !== undefined && options.staffId !== actorId) return refused("forbidden");
    const staffId = options.mine || !who.admin ? actorId : options.staffId as string | undefined;
    const rows = await this.#store.leaves({ ...(staffId ? { staffId } : {}), ...(options.status ? { status: options.status as LeaveStatus } : {}), ...(options.after ? { after: options.after } : {}), limit: STAFF_REQUEST_PAGE_SIZE + 1 });
    const page = rows.slice(0, STAFF_REQUEST_PAGE_SIZE), last = page[page.length - 1];
    return { kind: "leaves", leaves: page, next: rows.length > STAFF_REQUEST_PAGE_SIZE && last ? { date: last.fromDate, id: last.id } : null };
  }

  /** The staff member takes back their own pending request (legacy deleted it). */
  async withdrawLeave(actorId: string, id: unknown): Promise<{ readonly kind: "decided"; readonly leave: StaffLeave } | Refused> {
    if (!isUuid(id)) return refused("invalid_input");
    if (!(await this.#who(actorId)).staff) return refused("forbidden");
    const leave = await this.#store.leave(id);
    if (!leave || leave.staffId !== actorId) return refused("not_found");
    return this.#decideLeave(leave, "withdrawn", actorId);
  }

  /** An operator admin approves or declines a pending request. */
  async decideLeave(actorId: string, id: unknown, decision: unknown): Promise<{ readonly kind: "decided"; readonly leave: StaffLeave } | Refused> {
    if (!isUuid(id) || (decision !== "approved" && decision !== "declined")) return refused("invalid_input");
    if (!(await this.#who(actorId)).admin) return refused("forbidden");
    const leave = await this.#store.leave(id);
    if (!leave) return refused("not_found");
    return this.#decideLeave(leave, decision, actorId);
  }

  async #decideLeave(leave: StaffLeave, status: "approved" | "declined" | "withdrawn", by: string): Promise<{ readonly kind: "decided"; readonly leave: StaffLeave } | Refused> {
    if (leave.status !== "pending") return refused("not_pending");
    const decided = await this.#store.decideLeave(leave.id, status, by, this.#now());
    return decided ? { kind: "decided", leave: decided } : refused("not_pending");
  }

  // Expenses

  async fileExpense(actorId: string, input: Record<string, unknown>): Promise<{ readonly kind: "filed"; readonly expense: StaffExpense } | Refused> {
    const content = parseExpenseContent(input);
    if (!content) return refused("invalid_input");
    const staffId = await this.#filer(actorId, input.staffId);
    if (typeof staffId !== "string") return staffId;
    const expense = await this.#store.insertExpense({ ...content, id: this.#newId(), staffId, filedBy: actorId, at: this.#now() });
    return { kind: "filed", expense };
  }

  /** One expense: its staff member, an operator admin, or operator finance. */
  async expense(actorId: string, id: unknown): Promise<{ readonly kind: "expense"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id)) return refused("invalid_input");
    const who = await this.#who(actorId);
    if (!who.staff && !who.admin && !who.finance) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense || (expense.staffId !== actorId && !who.admin && !who.finance)) return refused("not_found");
    return { kind: "expense", expense };
  }

  /** A staff member's own expenses; an operator admin or operator finance reads everyone's, or one `staffId`'s. */
  async expenses(actorId: string, options: { readonly staffId?: unknown; readonly status?: unknown; readonly after?: StaffRequestCursor | null; readonly mine?: boolean } = {}):
    Promise<{ readonly kind: "expenses"; readonly expenses: readonly StaffExpense[]; readonly next: StaffRequestCursor | null } | Refused> {
    if (options.staffId !== undefined && !isPrincipalId(options.staffId)) return refused("invalid_input");
    if (options.status !== undefined && !(EXPENSE_STATUSES as readonly unknown[]).includes(options.status)) return refused("invalid_input");
    if (options.after && (!isIsoDate(options.after.date) || !isUuid(options.after.id))) return refused("invalid_input");
    const who = await this.#who(actorId);
    const all = who.admin || who.finance;
    if (!who.staff && !all) return refused("forbidden");
    if (!all && options.staffId !== undefined && options.staffId !== actorId) return refused("forbidden");
    const staffId = options.mine || !all ? actorId : options.staffId as string | undefined;
    const rows = await this.#store.expenses({ ...(staffId ? { staffId } : {}), ...(options.status ? { status: options.status as ExpenseStatus } : {}), ...(options.after ? { after: options.after } : {}), limit: STAFF_REQUEST_PAGE_SIZE + 1 });
    const page = rows.slice(0, STAFF_REQUEST_PAGE_SIZE), last = page[page.length - 1];
    return { kind: "expenses", expenses: page, next: rows.length > STAFF_REQUEST_PAGE_SIZE && last ? { date: last.purchaseDate, id: last.id } : null };
  }

  /** The staff member (or an operator admin) rewrites a pending expense they read at `revision`. */
  async editExpense(actorId: string, id: unknown, revision: unknown, input: Record<string, unknown>): Promise<{ readonly kind: "edited"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id) || !isRevision(revision)) return refused("invalid_input");
    const content = parseExpenseContent(input);
    if (!content) return refused("invalid_input");
    const who = await this.#who(actorId);
    if (!who.staff && !who.admin) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense || (expense.staffId !== actorId && !who.admin)) return refused("not_found");
    if (expense.status !== "pending") return refused("not_pending");
    if (expense.revision !== revision) return refused("stale");
    const edited = await this.#store.editExpense(id, revision as number, content, this.#now());
    return edited ? { kind: "edited", expense: edited } : this.#moved(id, "pending");
  }

  /** The staff member cancels their own pending expense (legacy deleted it). */
  async withdrawExpense(actorId: string, id: unknown, revision: unknown): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id) || !isRevision(revision)) return refused("invalid_input");
    if (!(await this.#who(actorId)).staff) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense || expense.staffId !== actorId) return refused("not_found");
    return this.#decideExpense(expense, revision as number, "cancelled", actorId);
  }

  /**
   * An operator admin decides a pending expense at the revision they read:
   * approved or cancelled. An expense that is no longer pending is refused,
   * never turned into another step (see `cancelApprovedExpense`).
   */
  async decideExpense(actorId: string, id: unknown, revision: unknown, decision: unknown): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id) || !isRevision(revision) || (decision !== "approved" && decision !== "cancelled")) return refused("invalid_input");
    if (!(await this.#who(actorId)).admin) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense) return refused("not_found");
    return this.#decideExpense(expense, revision as number, decision, actorId);
  }

  async #decideExpense(expense: StaffExpense, revision: number, status: "approved" | "cancelled", by: string): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (expense.status !== "pending") return refused("not_pending");
    if (expense.revision !== revision) return refused("stale");
    const decided = await this.#store.decideExpense(expense.id, revision, status, by, this.#now());
    return decided ? { kind: "decided", expense: decided } : this.#moved(expense.id, "pending");
  }

  /** An operator admin cancels an approved expense they read approved at `revision`; the approval is kept beside it. */
  async cancelApprovedExpense(actorId: string, id: unknown, revision: unknown): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id) || !isRevision(revision)) return refused("invalid_input");
    if (!(await this.#who(actorId)).admin) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense) return refused("not_found");
    return this.#closeExpense(expense, revision as number, "cancelled", actorId);
  }

  /** An operator admin or operator finance records that an approved reimbursable expense, read at `revision`, was paid back. */
  async reimburseExpense(actorId: string, id: unknown, revision: unknown): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (!isUuid(id) || !isRevision(revision)) return refused("invalid_input");
    const who = await this.#who(actorId);
    if (!who.admin && !who.finance) return refused("forbidden");
    const expense = await this.#store.expense(id);
    if (!expense) return refused("not_found");
    if (expense.status === "approved" && !expense.reimbursable) return refused("not_reimbursable");
    return this.#closeExpense(expense, revision as number, "reimbursed", actorId);
  }

  async #closeExpense(expense: StaffExpense, revision: number, status: "reimbursed" | "cancelled", by: string): Promise<{ readonly kind: "decided"; readonly expense: StaffExpense } | Refused> {
    if (expense.status !== "approved") return refused("not_approved");
    if (expense.revision !== revision) return refused("stale");
    const closed = await this.#store.closeExpense(expense.id, revision, status, by, this.#now());
    return closed ? { kind: "decided", expense: closed } : this.#moved(expense.id, "approved");
  }

  /** What the actor may do on the review screens: an operator admin decides; an operator admin or operator finance records a reimbursement. */
  async reviewer(actorId: string): Promise<{ readonly admin: boolean; readonly finance: boolean }> {
    const who = await this.#who(actorId);
    return { admin: who.admin, finance: who.finance };
  }

  /** A write lost a race: stale when it is still in the state the caller saw (so the revision moved), else that state is gone. */
  async #moved(id: string, expected: "pending" | "approved"): Promise<Refused> {
    const now = await this.#store.expense(id);
    if (now && now.status === expected) return refused("stale");
    return refused(expected === "pending" ? "not_pending" : "not_approved");
  }
}
