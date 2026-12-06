// Review of everyone's leave and expenses (legacy admin `staff-leave-list`,
// `staff-expense-list` and `staff-expense-view`, the review half of A-14):
// - /work/staff-leave: an operator admin sees every leave request, by staff
//   member and status, and approves or declines a pending one;
// - /work/staff-expenses: an operator admin or operator finance sees every
//   expense claim; /work/staff-expenses/<id> shows one. An operator admin
//   approves or declines a pending claim and cancels an approved one; an
//   operator admin or operator finance marks an approved claim that is to be
//   paid back as reimbursed.
// Each step names the claim's revision and the state it was read in, so a
// stale page never decides a newer claim or turns into another step (legacy
// set any status from any status). Every rule stays in StaffRequestService;
// this screen only hides the buttons the reader can't use.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EXPENSE_STATUSES, LEAVE_STATUSES, kuwaitDate,
  type ExpenseStatus, type LeaveStatus, type StaffExpense, type StaffLeave, type StaffRequestRefusal,
} from "../../../../packages/work/src/index.js";
import type { WorkHttpServices } from "./http.js";
import { docLanguage, esc, notice, plain, readForm, redirect, sessionCookie, tooLarge, write } from "./pages.js";
import { pageDocument } from "../web-ui.js";
import { workCopyFor, type WorkCopy } from "./copy.js";
import { cursorText, expenseFacts, parseCursor, requestCopy } from "./staff-request-pages.js";

const LEAVE = "/work/staff-leave", EXPENSES = "/work/staff-expenses";
const ROUTE = /^\/work\/(?:(staff-leave)(?:\/([0-9a-f-]{36})\/(approve|decline))?|(staff-expenses)(?:\/([0-9a-f-]{36})(?:\/(approve|decline|cancel|reimburse))?)?)$/;
const STEP_FORM_LIMIT = 1024;

type ErrorPage = readonly [string, string];
const en = {
  off: "Leave and expense review isn't switched on here yet.",
  signIn: "Sign in to review leave and expenses.",
  adminsOnly: ["Admins only", "Only StudentHub operator admins review leave requests."] as ErrorPage,
  reviewersOnly: ["Admins and finance only", "Only StudentHub operator admins and finance review expense claims."] as ErrorPage,
  notFound: ["Not found", "There is no such request."] as ErrorPage,
  badForm: ["Couldn't read the form", "Send the form from this page."] as ErrorPage,
  brokenLink: ["Broken link", "This page link isn't valid. Go back to the list."] as ErrorPage,
  leaveTitle: "Staff leave", expensesTitle: "Staff expenses", expenseTitle: "Staff expense",
  filter: "Filter", status: "Status", all: "All", staffIdOptional: "Staff ID (optional)", show: "Show", more: "Show more",
  leaveColumns: ["Staff", "Kind", "Days", "Note", "Status"],
  expenseColumns: ["Staff", "Purchase date", "Supplier", "Category", "Amount", "Paid back to them", "Status"],
  noLeave: "No leave requests match.", noExpenses: "No expense claims match.",
  staff: "Staff", filedBy: "Filed by", decided: "Decided", closed: "Closed",
  by: (who: string, when: string) => `${who}, ${when}`,
  approve: "Approve", decline: "Decline", cancel: "Cancel this approved expense", reimburse: "Mark as paid back",
  noSteps: "There is nothing more to do on it.",
  done: { approved: "It was approved.", declined: "It was declined.", cancelled: "It was cancelled.", reimbursed: "It was marked as paid back." } as Record<string, string>,
  refused: {
    forbidden: "You can't take that step.",
    invalid_input: "Send the form from this page.",
    not_found: "There is no such request.",
    not_pending: "It has already been decided. Here it is as it is now.",
    not_approved: "It isn't approved any more. Here it is as it is now.",
    stale: "It changed since you opened it. Here it is as it is now.",
    not_reimbursable: "It isn't to be paid back.",
  } as Record<StaffRequestRefusal, string>,
};
type ReviewCopy = typeof en;
const ar: ReviewCopy = {
  off: "مراجعة الإجازات والمصروفات غير مفعّلة هنا بعد.",
  signIn: "سجّل الدخول لمراجعة الإجازات والمصروفات.",
  adminsOnly: ["للمشرفين فقط", "يراجع مشرفو StudentHub فقط طلبات الإجازة."],
  reviewersOnly: ["للمشرفين والمالية فقط", "يراجع مشرفو StudentHub وفريق المالية فقط المصروفات."],
  notFound: ["غير موجود", "لا يوجد طلب كهذا."],
  badForm: ["تعذّرت قراءة النموذج", "أرسل النموذج من هذه الصفحة."],
  brokenLink: ["رابط غير صالح", "رابط هذه الصفحة غير صالح. ارجع إلى القائمة."],
  leaveTitle: "إجازات الموظفين", expensesTitle: "مصروفات الموظفين", expenseTitle: "مصروف موظف",
  filter: "تصفية", status: "الحالة", all: "الكل", staffIdOptional: "رقم الموظف (اختياري)", show: "عرض", more: "عرض المزيد",
  leaveColumns: ["الموظف", "النوع", "الأيام", "ملاحظة", "الحالة"],
  expenseColumns: ["الموظف", "تاريخ الشراء", "المورّد", "الفئة", "المبلغ", "يُرد إليه", "الحالة"],
  noLeave: "لا توجد طلبات إجازة مطابقة.", noExpenses: "لا توجد مصروفات مطابقة.",
  staff: "الموظف", filedBy: "قدّمه", decided: "القرار", closed: "الإغلاق",
  by: (who, when) => `${who}، ${when}`,
  approve: "موافقة", decline: "رفض", cancel: "ألغِ هذا المصروف الموافق عليه", reimburse: "تم رد المبلغ",
  noSteps: "لا يوجد ما يُفعل عليه بعد الآن.",
  done: { approved: "تمت الموافقة.", declined: "تم الرفض.", cancelled: "تم الإلغاء.", reimbursed: "تم تسجيل رد المبلغ." },
  refused: {
    forbidden: "لا يمكنك اتخاذ هذه الخطوة.",
    invalid_input: "أرسل النموذج من هذه الصفحة.",
    not_found: "لا يوجد طلب كهذا.",
    not_pending: "تم البت فيه. هذه حالته الآن.",
    not_approved: "لم يعد موافقًا عليه. هذه حالته الآن.",
    stale: "تغيّر منذ فتحته. هذه حالته الآن.",
    not_reimbursable: "لا يُرد مبلغه.",
  },
};
const COPY: Readonly<Record<"en" | "ar", ReviewCopy>> = Object.freeze({ en, ar });
const reviewCopy = (c: WorkCopy): ReviewCopy => COPY[c.lang];

function shell(title: string, body: string, c: WorkCopy): string {
  const t = reviewCopy(c);
  const nav = `<nav class="p-card" aria-label="${esc(t.filter)}"><a href="${LEAVE}">${esc(t.leaveTitle)}</a> · <a href="${EXPENSES}">${esc(t.expensesTitle)}</a></nav>`;
  return pageDocument(title, `<main id="main" class="profile-ui"><div class="p-shell"><div class="p-main p-stack"><header class="p-header"><h1>${esc(title)}</h1></header>${nav}${body}</div></div></main>`, docLanguage(c));
}

/** The links from the staff time screen to these screens. */
export function staffReviewLinks(c: WorkCopy): string {
  const t = reviewCopy(c);
  return `<nav class="p-card" aria-label="${esc(t.leaveTitle)}"><a href="${LEAVE}">${esc(t.leaveTitle)}</a> · <a href="${EXPENSES}">${esc(t.expensesTitle)}</a></nav>`;
}

type Message = { readonly kind: "success" | "error"; readonly text: string } | null;
type Reviewer = { readonly admin: boolean; readonly finance: boolean };
type Page = { readonly status: number; readonly html: string };

async function namesFor(services: WorkHttpServices, ids: Iterable<string | null>): Promise<(id: string) => string> {
  const wanted = [...new Set([...ids].filter((id): id is string => id !== null))];
  const names = wanted.length && services.personNames ? await services.personNames(wanted) : new Map<string, string>();
  return (id) => esc(names.get(id) ?? id);
}

function filters(path: string, statuses: readonly string[], labels: Record<string, string>, status: string | undefined, staff: string | undefined, c: WorkCopy): string {
  const t = reviewCopy(c);
  const opts = [`<option value="">${esc(t.all)}</option>`, ...statuses.map((s) => `<option value="${esc(s)}"${s === status ? " selected" : ""}>${esc(labels[s] ?? s)}</option>`)].join("");
  return `<form method="get" action="${path}" class="p-card" aria-label="${esc(t.filter)}"><label>${esc(t.status)}<select name="status">${opts}</select></label><label>${esc(t.staffIdOptional)}<input name="staff" value="${esc(staff ?? "")}" maxlength="200"></label><button type="submit">${esc(t.show)}</button></form>`;
}

const step = (path: string, label: string, revision?: number) =>
  `<form method="post" action="${path}">${revision !== undefined ? `<input type="hidden" name="revision" value="${revision}">` : ""}<button type="submit">${esc(label)}</button></form>`;

export async function renderLeaveReview(services: WorkHttpServices, actor: string, query: URLSearchParams, message: Message, c: WorkCopy): Promise<Page> {
  const t = reviewCopy(c), r = requestCopy(c);
  const after = parseCursor(query.get("after"));
  if (after === undefined) return { status: 400, html: plain(400, ...t.brokenLink, c)[1] };
  const status = query.get("status") || undefined, staff = query.get("staff") || undefined;
  const page = await services.staffRequests!.leaves(actor, { ...(status ? { status } : {}), ...(staff ? { staffId: staff } : {}), after });
  if (page.kind === "refused") return page.code === "forbidden" ? { status: 403, html: plain(403, ...t.adminsOnly, c)[1] } : { status: 400, html: plain(400, ...t.brokenLink, c)[1] };
  const who = await namesFor(services, page.leaves.map((l) => l.staffId));
  const row = (l: StaffLeave) => `<tr><td>${who(l.staffId)}</td><td>${esc(r.kinds[l.kind])}</td><td>${esc(r.days(c.longDate(l.fromDate), c.longDate(l.toDate)))}</td><td>${esc(l.note ?? "")}</td><td>${esc(r.leaveStatus[l.status])}${l.status === "pending"
    ? `${step(`${LEAVE}/${esc(l.id)}/approve`, t.approve)}${step(`${LEAVE}/${esc(l.id)}/decline`, t.decline)}` : ""}</td></tr>`;
  const table = page.leaves.length === 0 ? `<div class="p-empty"><p>${esc(t.noLeave)}</p></div>`
    : `<table><thead><tr>${t.leaveColumns.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${page.leaves.map(row).join("")}</tbody></table>`;
  const more = page.next ? `<nav class="p-card"><a href="${LEAVE}?${esc(new URLSearchParams({ ...(status ? { status } : {}), ...(staff ? { staff } : {}), after: cursorText(page.next) }).toString())}">${esc(t.more)}</a></nav>` : "";
  return { status: 200, html: shell(t.leaveTitle, `${message ? notice(message.kind, message.text) : ""}${filters(LEAVE, LEAVE_STATUSES, r.leaveStatus, status, staff, c)}<section class="p-card">${table}</section>${more}`, c) };
}

export async function renderExpenseReview(services: WorkHttpServices, actor: string, query: URLSearchParams, c: WorkCopy): Promise<Page> {
  const t = reviewCopy(c), r = requestCopy(c);
  const after = parseCursor(query.get("after"));
  if (after === undefined) return { status: 400, html: plain(400, ...t.brokenLink, c)[1] };
  const status = query.get("status") || undefined, staff = query.get("staff") || undefined;
  const page = await services.staffRequests!.expenses(actor, { ...(status ? { status } : {}), ...(staff ? { staffId: staff } : {}), after });
  if (page.kind === "refused") return page.code === "forbidden" ? { status: 403, html: plain(403, ...t.reviewersOnly, c)[1] } : { status: 400, html: plain(400, ...t.brokenLink, c)[1] };
  const who = await namesFor(services, page.expenses.map((e) => e.staffId));
  const row = (e: StaffExpense) => `<tr><td>${who(e.staffId)}</td><td>${esc(c.longDate(e.purchaseDate))}</td><td><a href="${EXPENSES}/${esc(e.id)}">${esc(e.supplier)}</a></td><td>${esc(r.categories[e.category])}</td><td>${esc(r.money(e.amount, e.currencyCode))}</td><td>${esc(e.reimbursable ? r.yes : r.no)}</td><td>${esc(r.expenseStatus[e.status])}</td></tr>`;
  const table = page.expenses.length === 0 ? `<div class="p-empty"><p>${esc(t.noExpenses)}</p></div>`
    : `<table><thead><tr>${t.expenseColumns.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${page.expenses.map(row).join("")}</tbody></table>`;
  const more = page.next ? `<nav class="p-card"><a href="${EXPENSES}?${esc(new URLSearchParams({ ...(status ? { status } : {}), ...(staff ? { staff } : {}), after: cursorText(page.next) }).toString())}">${esc(t.more)}</a></nav>` : "";
  return { status: 200, html: shell(t.expensesTitle, `${filters(EXPENSES, EXPENSE_STATUSES, r.expenseStatus, status, staff, c)}<section class="p-card">${table}</section>${more}`, c) };
}

/** The steps the reader can take on the claim as read: a pending claim is decided by an admin; an approved one is cancelled by an admin or, if it is to be paid back, marked reimbursed by an admin or finance. */
function expenseSteps(e: StaffExpense, reviewer: Reviewer, c: WorkCopy): string {
  const t = reviewCopy(c), base = `${EXPENSES}/${esc(e.id)}`;
  const steps = e.status === "pending" ? (reviewer.admin ? [step(`${base}/approve`, t.approve, e.revision), step(`${base}/decline`, t.decline, e.revision)] : [])
    : e.status === "approved" ? [
      ...(e.reimbursable && (reviewer.admin || reviewer.finance) ? [step(`${base}/reimburse`, t.reimburse, e.revision)] : []),
      ...(reviewer.admin ? [step(`${base}/cancel`, t.cancel, e.revision)] : []),
    ] : [];
  return steps.length ? `<section class="p-card">${steps.join("")}</section>` : `<p>${esc(t.noSteps)}</p>`;
}

export async function renderExpenseReviewOne(services: WorkHttpServices, actor: string, id: string, reviewer: Reviewer, message: Message, c: WorkCopy): Promise<Page> {
  const t = reviewCopy(c);
  const read = await services.staffRequests!.expense(actor, id);
  if (read.kind === "refused") return read.code === "forbidden" ? { status: 403, html: plain(403, ...t.reviewersOnly, c)[1] } : { status: 404, html: plain(404, ...t.notFound, c)[1] };
  const e = read.expense;
  const who = await namesFor(services, [e.staffId, e.filedBy, e.decidedBy, e.closedBy]);
  const at = (when: string | null) => when ? c.longDate(kuwaitDate(new Date(when))) : "";
  const extra = `<dt>${esc(t.staff)}</dt><dd>${who(e.staffId)}</dd>${e.filedBy && e.filedBy !== e.staffId ? `<dt>${esc(t.filedBy)}</dt><dd>${who(e.filedBy)}</dd>` : ""}`
    + (e.decidedBy ? `<dt>${esc(t.decided)}</dt><dd>${t.by(who(e.decidedBy), esc(at(e.decidedAt)))}</dd>` : "")
    + (e.closedBy ? `<dt>${esc(t.closed)}</dt><dd>${t.by(who(e.closedBy), esc(at(e.closedAt)))}</dd>` : "");
  return { status: 200, html: shell(t.expenseTitle, `${message ? notice(message.kind, message.text) : ""}<section class="p-card">${expenseFacts(e, c, extra)}</section>${expenseSteps(e, reviewer, c)}`, c) };
}

const statusFor = (code: StaffRequestRefusal) => code === "invalid_input" ? 400 : code === "not_found" ? 404 : code === "forbidden" ? 403 : 409;
/** A revision from the form: digits only, else a value the service refuses. */
const revisionOf = (value: string | undefined): number | undefined => value !== undefined && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;

/** Handles /work/staff-leave… and /work/staff-expenses…; false for any other path. */
export async function handleStaffRequestReviewPages(req: IncomingMessage, res: ServerResponse, services: WorkHttpServices | undefined, origin: string | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://invalid");
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  let c = await workCopyFor(undefined, undefined, req);
  let t = reviewCopy(c);
  try {
    const svc = services?.staffRequests;
    if (!services || !svc || !origin) { req.resume(); write(res, ...plain(503, t.off, t.off, c)); return true; }
    const sessionId = sessionCookie(req.headers.cookie);
    const actor = sessionId ? await services.personFor(sessionId) : undefined;
    if (!actor) { req.resume(); write(res, ...plain(401, t.signIn, t.signIn, c)); return true; }
    c = await workCopyFor(services.language, actor, req);
    t = reviewCopy(c);
    const [, leave, leaveId, leaveStep, , expenseId, expenseStep] = match;
    // A staff member's own requests are on /me/work; here only reviewers, before anything is read.
    const reviewer = await svc.reviewer(actor);
    if (leave ? !reviewer.admin : !reviewer.admin && !reviewer.finance) { req.resume(); write(res, ...plain(403, ...(leave ? t.adminsOnly : t.reviewersOnly), c)); return true; }
    const done = url.searchParams.get("done");
    const success: Message = done && Object.hasOwn(t.done, done) ? { kind: "success", text: t.done[done]! } : null;

    if (req.method === "GET") {
      if (leaveStep || expenseStep) { write(res, ...plain(405, ...t.badForm, c)); return true; }
      const page = leave ? await renderLeaveReview(services, actor, url.searchParams, success, c)
        : expenseId ? await renderExpenseReviewOne(services, actor, expenseId, reviewer, success, c)
        : await renderExpenseReview(services, actor, url.searchParams, c);
      write(res, page.status, page.html);
      return true;
    }
    if (req.method !== "POST" || !(leaveStep || expenseStep)) { req.resume(); write(res, ...plain(405, ...t.badForm, c)); return true; }
    if (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") { req.resume(); write(res, ...plain(403, ...t.badForm, c)); return true; }

    if (leaveId && leaveStep) {
      if (!(await readForm(req, [], STEP_FORM_LIMIT))) { write(res, ...plain(400, ...t.badForm, c)); return true; }
      const decision = leaveStep === "approve" ? "approved" : "declined";
      const result = await svc.decideLeave(actor, leaveId, decision);
      if (result.kind === "decided") { redirect(res, `${LEAVE}?done=${decision}`); return true; }
      const page = await renderLeaveReview(services, actor, new URLSearchParams(), { kind: "error", text: t.refused[result.code] }, c);
      write(res, page.status === 200 ? statusFor(result.code) : page.status, page.html);
      return true;
    }
    const form = await readForm(req, ["revision"], STEP_FORM_LIMIT);
    if (!form) { write(res, ...plain(400, ...t.badForm, c)); return true; }
    const revision = revisionOf(form.revision);
    // Each button names the state it was read in: decline is a pending claim's, cancel an approved one's.
    const result = expenseStep === "approve" ? await svc.decideExpense(actor, expenseId, revision, "approved")
      : expenseStep === "decline" ? await svc.decideExpense(actor, expenseId, revision, "cancelled")
      : expenseStep === "cancel" ? await svc.cancelApprovedExpense(actor, expenseId, revision)
      : await svc.reimburseExpense(actor, expenseId, revision);
    if (result.kind === "decided") {
      const doneKey = expenseStep === "approve" ? "approved" : expenseStep === "decline" ? "declined" : expenseStep === "cancel" ? "cancelled" : "reimbursed";
      redirect(res, `${EXPENSES}/${expenseId}?done=${doneKey}`);
      return true;
    }
    const page = await renderExpenseReviewOne(services, actor, expenseId!, reviewer, { kind: "error", text: t.refused[result.code] }, c);
    write(res, page.status === 200 ? statusFor(result.code) : page.status, page.html);
  } catch (error) {
    if (!res.headersSent) write(res, ...(tooLarge(error, c) ?? plain(503, t.off, t.off, c))); else res.destroy();
  }
  return true;
}
