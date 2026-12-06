import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresWorkStaffRequestStore } from "@studenthub/db/work";
import { StaffRequestService } from "../../work/src/index.js";

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresWorkStaffRequestStore;
before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  store = new PostgresWorkStaffRequestStore(pool);
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = 'root'")).rowCount) await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));
});
after(async () => pool.end());

async function principal(prefix: string, grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = []) {
  const id = `staff-requests-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants as never);
  return id;
}
// One root admin per database (one_root_admin_grant): reuse it when another suite made it first.
async function rootAdmin() {
  return (await pool.query<{ principal_id: string }>("SELECT principal_id FROM grants WHERE org_id = 'root' AND role = 'admin' AND scope = 'subtree' LIMIT 1")).rows[0]?.principal_id
    ?? await principal("admin", [{ orgId: "root", role: "admin", scope: "subtree" }]);
}
const service = () => new StaffRequestService({ store, grants: authz, newId: () => randomUUID(), now: () => new Date("2031-06-01T08:00:00Z") });
const EXPENSE = { supplier: "Lulu", category: "travel", purchaseDate: "2031-05-30", amount: "120.25", vat: "6", reimbursable: true, description: "Taxi to the client" };
const fails = async (sql: string, params: unknown[], message: RegExp) => assert.rejects(pool.query(sql, params), message);

test("STAFF_REQUESTS_PG leave: file, list own, admin decides once, stored as typed", async () => {
  const staff = await principal("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const other = await principal("other", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const admin = await rootAdmin();
  const svc = service();
  const filed = await svc.fileLeave(staff, { kind: "vacation", fromDate: "2031-07-01", toDate: "2031-07-03", note: "Trip" });
  const leave = filed.kind === "filed" ? filed.leave : assert.fail(JSON.stringify(filed));
  assert.deepEqual([leave.kind, leave.fromDate, leave.toDate, leave.note, leave.status, leave.filedBy, leave.source], ["vacation", "2031-07-01", "2031-07-03", "Trip", "pending", staff, "app"]);
  await svc.fileLeave(staff, { kind: "sick", fromDate: "2031-07-10", toDate: "2031-07-10" });
  await svc.fileLeave(other, { kind: "casual", fromDate: "2031-07-05", toDate: "2031-07-05" });
  const mine = await svc.leaves(staff);
  assert.deepEqual(mine.kind === "leaves" && mine.leaves.map((l) => l.fromDate), ["2031-07-10", "2031-07-01"]);
  assert.deepEqual(await svc.leave(other, leave.id), { kind: "refused", code: "not_found" });
  const decided = await svc.decideLeave(admin, leave.id, "approved");
  assert.deepEqual(decided.kind === "decided" && [decided.leave.status, decided.leave.decidedBy, decided.leave.decidedAt], ["approved", admin, "2031-06-01T08:00:00.000Z"]);
  assert.deepEqual(await svc.decideLeave(admin, leave.id, "declined"), { kind: "refused", code: "not_pending" });
  const forOne = await svc.leaves(admin, { staffId: staff, status: "approved" });
  assert.deepEqual(forOne.kind === "leaves" && forOne.leaves.map((l) => l.id), [leave.id]);
});

test("STAFF_REQUESTS_PG leave pages by first day then id without gaps or repeats", async () => {
  const staff = await principal("pages", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const ids = new Set<string>();
  for (let i = 0; i < 55; i++) {
    const day = `2032-01-${String(1 + (i % 5)).padStart(2, "0")}`;
    const filed = await service().fileLeave(staff, { kind: "casual", fromDate: day, toDate: day });
    if (filed.kind === "filed") ids.add(filed.leave.id);
  }
  const first = await service().leaves(staff);
  assert.ok(first.kind === "leaves" && first.next && first.leaves.length === 50);
  const second = await service().leaves(staff, { after: first.next });
  assert.ok(second.kind === "leaves" && second.next === null && second.leaves.length === 5);
  const seen = [...first.leaves, ...second.leaves];
  assert.deepEqual(new Set(seen.map((l) => l.id)), ids);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i - 1]!.fromDate > seen[i]!.fromDate || (seen[i - 1]!.fromDate === seen[i]!.fromDate && seen[i - 1]!.id < seen[i]!.id));
});

test("STAFF_REQUESTS_PG expenses: numeric amounts, revisions, approve, reimburse; finance reads", async () => {
  const staff = await principal("exp", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const finance = await principal("finance", [{ orgId: "root", role: "finance", scope: "subtree" }]);
  const admin = await rootAdmin();
  const svc = service();
  const filed = await svc.fileExpense(staff, EXPENSE);
  const expense = filed.kind === "filed" ? filed.expense : assert.fail(JSON.stringify(filed));
  assert.deepEqual([expense.amount, expense.vat, expense.currencyCode, expense.revision, expense.category], ["120.250", "6.000", "KWD", 1, "travel"]);
  const edited = await svc.editExpense(staff, expense.id, 1, { ...EXPENSE, amount: "130", vat: "" });
  assert.deepEqual(edited.kind === "edited" && [edited.expense.amount, edited.expense.vat, edited.expense.revision], ["130.000", null, 2]);
  assert.deepEqual(await svc.decideExpense(admin, expense.id, 1, "approved"), { kind: "refused", code: "stale" });
  const approved = await svc.decideExpense(admin, expense.id, 2, "approved");
  assert.equal(approved.kind === "decided" && approved.expense.status, "approved");
  const read = await svc.expenses(finance, { staffId: staff });
  assert.deepEqual(read.kind === "expenses" && read.expenses.map((e) => e.id), [expense.id]);
  assert.deepEqual(await svc.reimburseExpense(finance, expense.id, 1), { kind: "refused", code: "stale" });
  const paid = await svc.reimburseExpense(finance, expense.id, 2);
  assert.deepEqual(paid.kind === "decided" && [paid.expense.status, paid.expense.decidedBy, paid.expense.closedBy], ["reimbursed", admin, finance]);
  assert.deepEqual(await svc.reimburseExpense(admin, expense.id, 2), { kind: "refused", code: "not_approved" });
});

test("STAFF_REQUESTS_PG a close binds the revision read, on an expense approved for certain", async () => {
  const staff = await principal("close", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const admin = await rootAdmin();
  const filed = await service().fileExpense(staff, EXPENSE);
  const id = filed.kind === "filed" ? filed.expense.id : assert.fail();
  await service().editExpense(staff, id, 1, { ...EXPENSE, amount: "99" });
  assert.equal((await store.decideExpense(id, 2, "approved", admin, new Date()))?.status, "approved");
  assert.equal(await store.closeExpense(id, 1, "cancelled", admin, new Date()), undefined);
  assert.equal(await store.closeExpense(id, 3, "reimbursed", admin, new Date()), undefined);
  assert.equal((await store.expense(id))?.status, "approved");
  assert.deepEqual(await service().cancelApprovedExpense(admin, id, 1), { kind: "refused", code: "stale" });
  const closed = await store.closeExpense(id, 2, "reimbursed", admin, new Date());
  assert.deepEqual([closed?.status, closed?.revision, closed?.closedBy], ["reimbursed", 2, admin]);
});

test("STAFF_REQUESTS_PG two parallel decisions on one pending expense: one wins", async () => {
  const staff = await principal("race", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const admin = await rootAdmin();
  const filed = await service().fileExpense(staff, EXPENSE);
  const id = filed.kind === "filed" ? filed.expense.id : assert.fail();
  const results = await Promise.all([store.decideExpense(id, 1, "approved", admin, new Date()), store.decideExpense(id, 1, "cancelled", staff, new Date())]);
  assert.equal(results.filter(Boolean).length, 1);
  // A close binds the revision as well as the approved state, in the one UPDATE.
  const approvedAt = (await store.expense(id))!;
  if (approvedAt.status === "approved") {
    assert.equal(await store.closeExpense(id, 2, "cancelled", admin, new Date()), undefined);
    assert.equal((await store.expense(id))?.status, "approved");
    assert.equal((await store.closeExpense(id, 1, "cancelled", admin, new Date()))?.status, "cancelled");
  } else {
    assert.equal(await store.closeExpense(id, 1, "cancelled", admin, new Date()), undefined);
  }
  // A pending decision against an approved or cancelled expense changes nothing.
  assert.equal(await store.decideExpense(id, 1, "cancelled", admin, new Date()), undefined);
  // An edit that read the pending revision changes nothing once it is decided.
  assert.equal(await store.editExpense(id, 1, { supplier: "Lulu", category: "travel", purchaseDate: "2031-05-30", amount: "1.000", currencyCode: "KWD", vat: null, reimbursable: true, description: null }, new Date()), undefined);
});

test("STAFF_REQUESTS_PG the database holds the rules: decided once, steps only, edits while pending, never removed", async () => {
  const staff = await principal("rules", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const admin = await rootAdmin();
  const svc = service();
  const l = await svc.fileLeave(staff, { kind: "casual", fromDate: "2031-08-01", toDate: "2031-08-01" });
  const leaveId = l.kind === "filed" ? l.leave.id : assert.fail();
  const check = /violates check constraint|staff (leave|expense)/;
  await fails("UPDATE work_staff_leave SET to_date = '2031-08-02' WHERE id = $1", [leaveId], /only the decision is written/);
  await fails("UPDATE work_staff_leave SET status = 'approved' WHERE id = $1", [leaveId], check);
  await svc.decideLeave(admin, leaveId, "declined");
  await fails("UPDATE work_staff_leave SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [leaveId, admin], /decided once, from pending/);
  await fails("DELETE FROM work_staff_leave WHERE id = $1", [leaveId], /never removed/);
  await fails("INSERT INTO work_staff_leave(id, staff_principal_id, kind, from_date, to_date, filed_by, source) VALUES($1,$2,'casual','2031-08-02','2031-08-01',$2,'app')", [randomUUID(), staff], check);

  const e = await svc.fileExpense(staff, { ...EXPENSE, reimbursable: false });
  const id = e.kind === "filed" ? e.expense.id : assert.fail();
  await fails("UPDATE work_staff_expenses SET amount = 1 WHERE id = $1", [id], /one revision at a time/);
  await fails("UPDATE work_staff_expenses SET staff_principal_id = $2 WHERE id = $1", [id, admin], /never change/);
  await fails("UPDATE work_staff_expenses SET status = 'reimbursed', decided_by = $2, decided_at = now(), closed_by = $2, closed_at = now() WHERE id = $1", [id, admin], /not a step/);
  await fails("UPDATE work_staff_expenses SET status = 'approved', amount = 1, decided_by = $2, decided_at = now() WHERE id = $1", [id, admin], /changes the status only/);
  await svc.decideExpense(admin, id, 1, "approved");
  await fails("UPDATE work_staff_expenses SET amount = 1, revision = 2 WHERE id = $1", [id], /only a pending expense is edited/);
  // A non-reimbursable expense is never marked reimbursed, even straight in the database.
  await fails("UPDATE work_staff_expenses SET status = 'reimbursed', closed_by = $2, closed_at = now() WHERE id = $1", [id, admin], /not a step/);
  await fails("UPDATE work_staff_expenses SET status = 'cancelled', decided_by = $2, closed_by = $2, closed_at = now() WHERE id = $1", [id, staff], /keeps the approval/);
  await fails("DELETE FROM work_staff_expenses WHERE id = $1", [id], /never removed/);
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, vat, reimbursable, filed_by, source) VALUES($1,$2,'x','meals','2031-01-01',5,'KWD',6,true,$2,'app')", [randomUUID(), staff], check);
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, filed_by, source) VALUES($1,$2,'x','meals','2031-01-01',0,'KWD',true,$2,'app')", [randomUUID(), staff], check);
  // A reimbursed expense is reimbursable, inserted from the app or from an import.
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, status, filed_by, decided_by, decided_at, closed_by, closed_at, source) VALUES($1,$2,'x','meals','2031-01-01',5,'KWD',false,'reimbursed',$2,$3,now(),$3,now(),'app')", [randomUUID(), staff, admin], check);
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, status, source, legacy_ref) VALUES($1,$2,'x','meals','2021-01-01',5,'KWD',false,'reimbursed','import',$3)", [randomUUID(), staff, `staff-expense:${randomUUID()}`], check);
  await pool.query("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, status, source, legacy_ref) VALUES($1,$2,'x','meals','2021-01-01',5,'KWD',true,'reimbursed','import',$3)", [randomUUID(), staff, `staff-expense:${randomUUID()}`]);
  // Not a number is not an amount, from the app or an import.
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, filed_by, source) VALUES($1,$2,'x','meals','2031-01-01','NaN','KWD',true,$2,'app')", [randomUUID(), staff], check);
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, vat, reimbursable, status, source, legacy_ref) VALUES($1,$2,'x','meals','2021-01-01','NaN','KWD','NaN',true,'pending','import',$3)", [randomUUID(), staff, `staff-expense:${randomUUID()}`], check);
  // A request filed in the app starts pending; an import keeps its legacy status.
  await fails("INSERT INTO work_staff_leave(id, staff_principal_id, kind, from_date, to_date, status, filed_by, decided_by, decided_at, source) VALUES($1,$2,'casual','2031-08-01','2031-08-01','approved',$2,$3,now(),'app')", [randomUUID(), staff, admin], /filed in the app starts pending/);
  await fails("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, status, filed_by, decided_by, decided_at, closed_by, closed_at, source) VALUES($1,$2,'x','meals','2031-01-01',5,'KWD',true,'reimbursed',$2,$3,now(),$3,now(),'app')", [randomUUID(), staff, admin], /filed in the app starts pending/);
  await pool.query("INSERT INTO work_staff_expenses(id, staff_principal_id, supplier, category, purchase_date, amount, currency_code, reimbursable, status, source, legacy_ref) VALUES($1,$2,'x','meals','2021-01-01',5,'KWD',true,'approved','import',$3)", [randomUUID(), staff, `staff-expense:${randomUUID()}`]);
  // An imported row carries its legacy reference; an app row never does.
  await fails("INSERT INTO work_staff_leave(id, staff_principal_id, kind, from_date, to_date, filed_by, source, legacy_ref) VALUES($1,$2,'casual','2031-08-01','2031-08-01',$2,'app','legacy-1')", [randomUUID(), staff], check);
  await pool.query("INSERT INTO work_staff_leave(id, staff_principal_id, kind, from_date, to_date, status, source, legacy_ref) VALUES($1,$2,'vacation','2021-08-01','2021-08-02','approved','import',$3)", [randomUUID(), staff, `staff-leave:${randomUUID()}`]);
});
