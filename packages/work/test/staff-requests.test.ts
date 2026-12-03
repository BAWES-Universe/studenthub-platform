import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseAmount, parseExpenseContent, StaffRequestService, STAFF_REQUEST_PAGE_SIZE,
  type ExpenseContent, type StaffExpense, type StaffLeave, type StaffRequestCursor, type StaffRequestStore, type WorkGrant,
} from "../src/index.js";

class Memory implements StaffRequestStore {
  leaveRows: StaffLeave[] = [];
  expenseRows: StaffExpense[] = [];
  /** Runs once before the next write, to stand in for a parallel writer. */
  beforeWrite: (() => void) | undefined;
  #race() { const f = this.beforeWrite; this.beforeWrite = undefined; f?.(); }
  async insertLeave(l: { id: string; staffId: string; kind: StaffLeave["kind"]; fromDate: string; toDate: string; note: string | null; filedBy: string; at: Date }) {
    const row: StaffLeave = { id: l.id, staffId: l.staffId, kind: l.kind, fromDate: l.fromDate, toDate: l.toDate, note: l.note, status: "pending", filedBy: l.filedBy, decidedBy: null, decidedAt: null, source: "app", createdAt: l.at.toISOString() };
    this.leaveRows.push(row);
    return row;
  }
  async leave(id: string) { return this.leaveRows.find((l) => l.id === id); }
  async leaves(f: { staffId?: string; status?: string; after?: StaffRequestCursor; limit: number }) {
    return this.leaveRows.filter((l) => (!f.staffId || l.staffId === f.staffId) && (!f.status || l.status === f.status)
      && (!f.after || l.fromDate < f.after.date || (l.fromDate === f.after.date && l.id > f.after.id)))
      .sort((a, b) => b.fromDate.localeCompare(a.fromDate) || a.id.localeCompare(b.id)).slice(0, f.limit);
  }
  async decideLeave(id: string, status: "approved" | "declined" | "withdrawn", by: string, at: Date) {
    this.#race();
    const i = this.leaveRows.findIndex((l) => l.id === id && l.status === "pending");
    if (i < 0) return undefined;
    return (this.leaveRows[i] = { ...this.leaveRows[i]!, status, decidedBy: by, decidedAt: at.toISOString() });
  }
  async insertExpense(e: ExpenseContent & { id: string; staffId: string; filedBy: string; at: Date }) {
    const { at, ...rest } = e;
    const row: StaffExpense = { ...rest, status: "pending", revision: 1, decidedBy: null, decidedAt: null, closedBy: null, closedAt: null, source: "app", createdAt: at.toISOString(), updatedAt: at.toISOString() };
    this.expenseRows.push(row);
    return row;
  }
  async expense(id: string) { return this.expenseRows.find((e) => e.id === id); }
  async expenses(f: { staffId?: string; status?: string; after?: StaffRequestCursor; limit: number }) {
    return this.expenseRows.filter((e) => (!f.staffId || e.staffId === f.staffId) && (!f.status || e.status === f.status)
      && (!f.after || e.purchaseDate < f.after.date || (e.purchaseDate === f.after.date && e.id > f.after.id)))
      .sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate) || a.id.localeCompare(b.id)).slice(0, f.limit);
  }
  #update(id: string, when: (e: StaffExpense) => boolean, change: (e: StaffExpense) => StaffExpense) {
    this.#race();
    const i = this.expenseRows.findIndex((e) => e.id === id && when(e));
    if (i < 0) return undefined;
    return (this.expenseRows[i] = change(this.expenseRows[i]!));
  }
  async editExpense(id: string, revision: number, c: ExpenseContent, at: Date) {
    return this.#update(id, (e) => e.revision === revision && e.status === "pending", (e) => ({ ...e, ...c, revision: e.revision + 1, updatedAt: at.toISOString() }));
  }
  async decideExpense(id: string, revision: number, status: "approved" | "cancelled", by: string, at: Date) {
    return this.#update(id, (e) => e.revision === revision && e.status === "pending", (e) => ({ ...e, status, decidedBy: by, decidedAt: at.toISOString() }));
  }
  async closeExpense(id: string, status: "reimbursed" | "cancelled", by: string, at: Date) {
    return this.#update(id, (e) => e.status === "approved" && (status === "cancelled" || e.reimbursable), (e) => ({ ...e, status, closedBy: by, closedAt: at.toISOString() }));
  }
}

const GRANTS: Record<string, WorkGrant[]> = {
  admin: [{ orgId: "root", role: "admin", scope: "subtree" }],
  staff: [{ orgId: "root", role: "staff", scope: "subtree" }],
  "staff-2": [{ orgId: "root", role: "staff", scope: "subtree" }],
  finance: [{ orgId: "root", role: "finance", scope: "subtree" }],
  companyFinance: [{ orgId: "company", role: "finance", scope: "subtree" }],
  groupStaff: [{ orgId: "group", role: "staff", scope: "subtree" }],
  owner: [{ orgId: "company", role: "org-owner", scope: "self" }],
};
function service(store = new Memory()) {
  let n = 0;
  const svc = new StaffRequestService({ store, grants: { listGrantsForPrincipal: async (id) => GRANTS[id] ?? [] },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, now: () => new Date("2026-12-03T08:00:00Z") });
  return { store, svc };
}
const EXPENSE = { supplier: "Lulu", category: "meals", purchaseDate: "2026-12-01", amount: "12.5", currencyCode: "KWD", vat: "0.5", reimbursable: true, description: "Team lunch" };
const FORBIDDEN = { kind: "refused", code: "forbidden" } as const;

test("STAFF_LEAVE a staff member files leave, reads and withdraws only their own", async () => {
  const { svc } = service();
  const filed = await svc.fileLeave("staff", { kind: "vacation", fromDate: "2026-12-20", toDate: "2026-12-24", note: " Family trip " });
  assert.equal(filed.kind, "filed");
  const leave = filed.kind === "filed" ? filed.leave : assert.fail();
  assert.deepEqual([leave.staffId, leave.status, leave.note, leave.filedBy], ["staff", "pending", "Family trip", "staff"]);
  // Someone else's request reads as not found, and they can't withdraw it.
  assert.deepEqual(await svc.leave("staff-2", leave.id), { kind: "refused", code: "not_found" });
  assert.deepEqual(await svc.withdrawLeave("staff-2", leave.id), { kind: "refused", code: "not_found" });
  assert.equal((await svc.leave("staff", leave.id)).kind, "leave");
  await svc.fileLeave("staff-2", { kind: "sick", fromDate: "2026-12-21", toDate: "2026-12-21" });
  const mine = await svc.leaves("staff");
  assert.deepEqual(mine.kind === "leaves" && mine.leaves.map((l) => l.staffId), ["staff"]);
  // Asking for another staff member's list is refused, not quietly answered with one's own.
  assert.deepEqual(await svc.leaves("staff", { staffId: "staff-2" }), FORBIDDEN);
  const withdrawn = await svc.withdrawLeave("staff", leave.id);
  assert.deepEqual(withdrawn.kind === "decided" && [withdrawn.leave.status, withdrawn.leave.decidedBy], ["withdrawn", "staff"]);
  assert.deepEqual(await svc.withdrawLeave("staff", leave.id), { kind: "refused", code: "not_pending" });
});

test("STAFF_LEAVE input is checked: kind, real dates in order, note length", async () => {
  const { svc } = service();
  const bad = { kind: "refused", code: "invalid_input" };
  assert.deepEqual(await svc.fileLeave("staff", { kind: "holiday", fromDate: "2026-12-20", toDate: "2026-12-20" }), bad);
  assert.deepEqual(await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-12-21", toDate: "2026-12-20" }), bad);
  assert.deepEqual(await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-02-30", toDate: "2026-03-01" }), bad);
  assert.deepEqual(await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20", note: "x".repeat(2001) }), bad);
  assert.equal((await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20", note: "" })).kind, "filed");
  assert.deepEqual(await svc.leave("staff", "not-a-uuid"), bad);
  assert.deepEqual(await svc.leaves("admin", { status: "maybe" }), bad);
});

test("STAFF_LEAVE only operator staff file; only an operator admin files for someone else and decides", async () => {
  const { svc } = service();
  for (const who of ["owner", "groupStaff", "finance", "nobody"]) {
    assert.deepEqual(await svc.fileLeave(who, { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20" }), FORBIDDEN, who);
    assert.deepEqual(await svc.leaves(who), FORBIDDEN, who);
  }
  assert.deepEqual(await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20", staffId: "staff-2" }), FORBIDDEN);
  // An admin files for an operator staff member only.
  assert.deepEqual(await svc.fileLeave("admin", { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20", staffId: "owner" }), { kind: "refused", code: "invalid_input" });
  const filed = await svc.fileLeave("admin", { kind: "sick", fromDate: "2026-12-20", toDate: "2026-12-22", staffId: "staff" });
  const leave = filed.kind === "filed" ? filed.leave : assert.fail();
  assert.deepEqual([leave.staffId, leave.filedBy], ["staff", "admin"]);
  assert.deepEqual(await svc.decideLeave("staff", leave.id, "approved"), FORBIDDEN);
  assert.deepEqual(await svc.decideLeave("admin", leave.id, "withdrawn"), { kind: "refused", code: "invalid_input" });
  const decided = await svc.decideLeave("admin", leave.id, "approved");
  assert.deepEqual(decided.kind === "decided" && [decided.leave.status, decided.leave.decidedBy], ["approved", "admin"]);
  // Decided once: no second decision, and the staff member can no longer withdraw it.
  assert.deepEqual(await svc.decideLeave("admin", leave.id, "declined"), { kind: "refused", code: "not_pending" });
  assert.deepEqual(await svc.withdrawLeave("staff", leave.id), { kind: "refused", code: "not_pending" });
  assert.equal((await svc.leave("admin", leave.id)).kind, "leave");
});

test("STAFF_LEAVE_LIST an admin reads everyone's or one staff member's, by status, in pages", async () => {
  const { svc } = service();
  for (let i = 0; i < STAFF_REQUEST_PAGE_SIZE + 2; i++) {
    const day = `2026-12-${String(1 + (i % 28)).padStart(2, "0")}`;
    await svc.fileLeave(i % 2 ? "staff" : "staff-2", { kind: "casual", fromDate: day, toDate: day });
  }
  const first = await svc.leaves("admin");
  assert.equal(first.kind === "leaves" && first.leaves.length, STAFF_REQUEST_PAGE_SIZE);
  const next = first.kind === "leaves" ? first.next : null;
  assert.ok(next);
  const second = await svc.leaves("admin", { after: next });
  assert.equal(second.kind === "leaves" && second.leaves.length, 2);
  assert.equal(second.kind === "leaves" && second.next, null);
  const seen = new Set([...(first.kind === "leaves" ? first.leaves : []), ...(second.kind === "leaves" ? second.leaves : [])].map((l) => l.id));
  assert.equal(seen.size, STAFF_REQUEST_PAGE_SIZE + 2);
  const one = await svc.leaves("admin", { staffId: "staff" });
  assert.ok(one.kind === "leaves" && one.leaves.every((l) => l.staffId === "staff") && one.leaves.length === (STAFF_REQUEST_PAGE_SIZE + 2) / 2);
  // `mine` keeps an admin's own page to their own requests.
  const own = await svc.leaves("admin", { mine: true });
  assert.equal(own.kind === "leaves" && own.leaves.length, 0);
  const pending = await svc.leaves("admin", { status: "approved" });
  assert.equal(pending.kind === "leaves" && pending.leaves.length, 0);
});

test("STAFF_LEAVE a decision that lost a race says not pending", async () => {
  const { store, svc } = service();
  const filed = await svc.fileLeave("staff", { kind: "casual", fromDate: "2026-12-20", toDate: "2026-12-20" });
  const id = filed.kind === "filed" ? filed.leave.id : assert.fail();
  store.beforeWrite = () => { store.leaveRows[0] = { ...store.leaveRows[0]!, status: "withdrawn", decidedBy: "staff", decidedAt: "2026-12-03T07:59:00.000Z" }; };
  assert.deepEqual(await svc.decideLeave("admin", id, "approved"), { kind: "refused", code: "not_pending" });
});

test("STAFF_EXPENSE amounts are positive with at most three decimals; VAT is at most the amount", () => {
  assert.equal(parseAmount("12.5"), "12.500");
  assert.equal(parseAmount(" 7 "), "7.000");
  assert.equal(parseAmount("0.001"), "0.001");
  for (const bad of ["0", "0.000", "-1", "1.2345", "1e3", "01", "", "1,5", "1234567890"]) assert.equal(parseAmount(bad), undefined, bad);
  assert.equal(parseAmount(12 as unknown), undefined);
  assert.equal(parseAmount("0", { zero: true }), "0.000");
  assert.equal(parseExpenseContent({ ...EXPENSE })?.amount, "12.500");
  assert.equal(parseExpenseContent({ ...EXPENSE, vat: "12.500" })?.vat, "12.500");
  assert.equal(parseExpenseContent({ ...EXPENSE, vat: "12.501" }), undefined);
  assert.equal(parseExpenseContent({ ...EXPENSE, vat: "" })?.vat, null);
  assert.equal(parseExpenseContent({ ...EXPENSE, currencyCode: undefined })?.currencyCode, "KWD");
  for (const [field, value] of [["currencyCode", "kwd"], ["category", "fuel"], ["supplier", " "], ["purchaseDate", "2026-13-01"], ["reimbursable", "yes"], ["description", "x".repeat(4001)]] as const) {
    assert.equal(parseExpenseContent({ ...EXPENSE, [field]: value }), undefined, field);
  }
});

test("STAFF_EXPENSE a staff member files, edits while pending and cancels only their own", async () => {
  const { svc } = service();
  const filed = await svc.fileExpense("staff", EXPENSE);
  const expense = filed.kind === "filed" ? filed.expense : assert.fail();
  assert.deepEqual([expense.staffId, expense.status, expense.revision, expense.amount, expense.vat], ["staff", "pending", 1, "12.500", "0.500"]);
  assert.deepEqual(await svc.expense("staff-2", expense.id), { kind: "refused", code: "not_found" });
  assert.deepEqual(await svc.editExpense("staff-2", expense.id, 1, EXPENSE), { kind: "refused", code: "not_found" });
  assert.deepEqual(await svc.withdrawExpense("staff-2", expense.id, 1), { kind: "refused", code: "not_found" });
  const edited = await svc.editExpense("staff", expense.id, 1, { ...EXPENSE, amount: "15" });
  assert.deepEqual(edited.kind === "edited" && [edited.expense.amount, edited.expense.revision], ["15.000", 2]);
  // An edit against the revision before is stale, so the later one is never overwritten blind.
  assert.deepEqual(await svc.editExpense("staff", expense.id, 1, EXPENSE), { kind: "refused", code: "stale" });
  assert.deepEqual(await svc.withdrawExpense("staff", expense.id, 1), { kind: "refused", code: "stale" });
  const cancelled = await svc.withdrawExpense("staff", expense.id, 2);
  assert.deepEqual(cancelled.kind === "decided" && [cancelled.expense.status, cancelled.expense.decidedBy], ["cancelled", "staff"]);
  assert.deepEqual(await svc.editExpense("staff", expense.id, 2, EXPENSE), { kind: "refused", code: "not_pending" });
  const mine = await svc.expenses("staff");
  assert.equal(mine.kind === "expenses" && mine.expenses.length, 1);
  assert.deepEqual(await svc.expenses("staff", { staffId: "staff-2" }), FORBIDDEN);
});

test("STAFF_EXPENSE an admin approves the revision they read; an approved expense can't be edited or withdrawn", async () => {
  const { svc } = service();
  const filed = await svc.fileExpense("staff", EXPENSE);
  const id = filed.kind === "filed" ? filed.expense.id : assert.fail();
  await svc.editExpense("staff", id, 1, { ...EXPENSE, amount: "99" });
  assert.deepEqual(await svc.decideExpense("staff", id, 2, "approved"), FORBIDDEN);
  assert.deepEqual(await svc.decideExpense("finance", id, 2, "approved"), FORBIDDEN);
  // The admin read revision 1 (12.500); the staff member has since asked for 99.000.
  assert.deepEqual(await svc.decideExpense("admin", id, 1, "approved"), { kind: "refused", code: "stale" });
  const approved = await svc.decideExpense("admin", id, 2, "approved");
  assert.deepEqual(approved.kind === "decided" && [approved.expense.status, approved.expense.decidedBy, approved.expense.amount], ["approved", "admin", "99.000"]);
  assert.deepEqual(await svc.editExpense("staff", id, 2, EXPENSE), { kind: "refused", code: "not_pending" });
  assert.deepEqual(await svc.withdrawExpense("staff", id, 2), { kind: "refused", code: "not_pending" });
  assert.deepEqual(await svc.decideExpense("admin", id, 2, "approved"), { kind: "refused", code: "not_pending" });
  // An admin can still cancel an approved expense; the approval is kept beside it.
  const cancelled = await svc.decideExpense("admin", id, 2, "cancelled");
  assert.deepEqual(cancelled.kind === "decided" && [cancelled.expense.status, cancelled.expense.decidedBy, cancelled.expense.closedBy], ["cancelled", "admin", "admin"]);
  assert.deepEqual(await svc.reimburseExpense("admin", id), { kind: "refused", code: "not_pending" });
});

test("STAFF_EXPENSE_REIMBURSE admin or operator finance reimburses an approved reimbursable expense once", async () => {
  const { svc } = service();
  const a = await svc.fileExpense("staff", EXPENSE), b = await svc.fileExpense("staff", { ...EXPENSE, reimbursable: false });
  const paid = a.kind === "filed" ? a.expense.id : assert.fail(), card = b.kind === "filed" ? b.expense.id : assert.fail();
  assert.deepEqual(await svc.reimburseExpense("finance", paid), { kind: "refused", code: "not_pending" });
  await svc.decideExpense("admin", paid, 1, "approved");
  await svc.decideExpense("admin", card, 1, "approved");
  for (const who of ["staff", "companyFinance", "owner"]) assert.deepEqual(await svc.reimburseExpense(who, paid), FORBIDDEN, who);
  assert.deepEqual(await svc.reimburseExpense("finance", card), { kind: "refused", code: "not_reimbursable" });
  const done = await svc.reimburseExpense("finance", paid);
  assert.deepEqual(done.kind === "decided" && [done.expense.status, done.expense.decidedBy, done.expense.closedBy], ["reimbursed", "admin", "finance"]);
  assert.deepEqual(await svc.reimburseExpense("admin", paid), { kind: "refused", code: "not_pending" });
  assert.deepEqual(await svc.decideExpense("admin", paid, 1, "cancelled"), { kind: "refused", code: "not_pending" });
});

test("STAFF_EXPENSE_LIST admin and operator finance read everyone's; others nothing", async () => {
  const { svc } = service();
  await svc.fileExpense("staff", EXPENSE);
  await svc.fileExpense("staff-2", { ...EXPENSE, purchaseDate: "2026-12-02" });
  await svc.fileExpense("admin", { ...EXPENSE, staffId: "staff-2", purchaseDate: "2026-11-30" });
  for (const who of ["admin", "finance"]) {
    const all = await svc.expenses(who);
    assert.deepEqual(all.kind === "expenses" && all.expenses.map((e) => [e.staffId, e.purchaseDate]), [["staff-2", "2026-12-02"], ["staff", "2026-12-01"], ["staff-2", "2026-11-30"]], who);
    const one = await svc.expenses(who, { staffId: "staff-2", status: "pending" });
    assert.equal(one.kind === "expenses" && one.expenses.length, 2, who);
    const read = all.kind === "expenses" ? all.expenses[0]!.id : assert.fail();
    assert.equal((await svc.expense(who, read)).kind, "expense", who);
  }
  for (const who of ["owner", "companyFinance", "groupStaff"]) assert.deepEqual(await svc.expenses(who), FORBIDDEN, who);
  assert.deepEqual(await svc.fileExpense("finance", EXPENSE), FORBIDDEN);
  assert.deepEqual(await svc.fileExpense("staff", { ...EXPENSE, staffId: "staff-2" }), FORBIDDEN);
});

test("STAFF_EXPENSE a write that lost a race says stale or not pending", async () => {
  const { store, svc } = service();
  const filed = await svc.fileExpense("staff", EXPENSE);
  const id = filed.kind === "filed" ? filed.expense.id : assert.fail();
  store.beforeWrite = () => { store.expenseRows[0] = { ...store.expenseRows[0]!, revision: 2 }; };
  assert.deepEqual(await svc.decideExpense("admin", id, 1, "approved"), { kind: "refused", code: "stale" });
  store.beforeWrite = () => { store.expenseRows[0] = { ...store.expenseRows[0]!, status: "cancelled", decidedBy: "staff", decidedAt: "2026-12-03T07:59:00.000Z" }; };
  assert.deepEqual(await svc.editExpense("staff", id, 2, EXPENSE), { kind: "refused", code: "not_pending" });
});
