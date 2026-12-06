// Leave and expenses on My work (legacy staff app `staff-leave` and
// `staff-expenses`, the person-facing half of A-14):
// - /me/work/leave: a staff member asks for leave, sees their requests and
//   withdraws one still pending (legacy deleted it);
// - /me/work/expenses: a staff member claims an expense, sees their claims,
//   opens one, edits it while pending and cancels it while pending.
// Staff and finance review of everyone's requests is a separate screen.
// Same pattern as the other work screens: server-rendered, same-origin form
// posts, the actor from the session cookie, every rule in StaffRequestService.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EXPENSE_CATEGORIES, LEAVE_KINDS,
  type ExpenseCategory, type ExpenseStatus, type LeaveKind, type LeaveStatus, type StaffExpense, type StaffLeave, type StaffRequestCursor, type StaffRequestRefusal,
} from "../../../../packages/work/src/index.js";
import type { WorkHttpServices } from "./http.js";
import { docLanguage, esc, notice, plain, readForm, redirect, sessionCookie, tooLarge, write } from "./pages.js";
import { pageDocument } from "../web-ui.js";
import { workCopyFor, type WorkCopy } from "./copy.js";

const LEAVE = "/me/work/leave", EXPENSES = "/me/work/expenses";
const ROUTE = /^\/me\/work\/(?:(leave)(?:\/([0-9a-f-]{36})\/(withdraw))?|(expenses)(?:\/([0-9a-f-]{36})(?:\/(withdraw))?)?)$/;
/**
 * The longest fields are a 4000-character description and a 225-character supplier. Form-encoded, a character
 * from U+0800 up (Chinese, for example) takes 9 bytes (%XX three times), so the worst case is about 38 KB;
 * 48 KB leaves room for the other fields.
 */
export const STAFF_REQUEST_FORM_LIMIT = 48 * 1024;

type ErrorPage = readonly [string, string];
const en = {
  off: "Leave and expenses aren't switched on here yet.",
  signIn: "Sign in to see your leave and expenses.",
  staffOnly: ["Staff only", "Only StudentHub staff ask for leave and claim expenses here."] as ErrorPage,
  notFound: ["Not found", "There is no such request of yours."] as ErrorPage,
  badForm: ["Couldn't read the form", "Send the form from this page."] as ErrorPage,
  brokenLink: ["Broken link", "This page link isn't valid. Go back to the list."] as ErrorPage,
  myWork: "My work",
  leaveTitle: "My leave", expensesTitle: "My expenses", expenseTitle: "Expense",
  leaveLink: "Leave", expensesLink: "Expenses",
  kinds: { vacation: "Vacation", sick: "Sick leave", casual: "Casual leave" } as Record<LeaveKind, string>,
  leaveStatus: { pending: "Waiting for a decision", approved: "Approved", declined: "Declined", withdrawn: "Withdrawn" } as Record<LeaveStatus, string>,
  categories: {
    accommodations: "Accommodations", company_resources: "Company resources", education_training: "Education and training", meals: "Meals",
    miscellaneous: "Miscellaneous", rent_utilities: "Rent and utilities", software_license: "Software license", travel: "Travel",
  } as Record<ExpenseCategory, string>,
  expenseStatus: { pending: "Waiting for a decision", approved: "Approved", reimbursed: "Reimbursed", cancelled: "Cancelled" } as Record<ExpenseStatus, string>,
  askLeave: "Ask for leave", kind: "Kind", from: "First day", to: "Last day", note: "Note (optional)", send: "Send",
  noLeave: "You haven't asked for leave yet.", withdraw: "Withdraw", more: "Show more",
  leaveColumns: ["Kind", "Days", "Note", "Status"],
  days: (from: string, to: string) => from === to ? from : `${from} to ${to}`,
  claim: "Claim an expense", supplier: "Supplier", category: "Category", purchaseDate: "Purchase date", amount: "Amount",
  currency: "Currency", vat: "VAT (optional)", reimbursable: "I paid this myself and should be paid back", description: "Description (optional)",
  noExpenses: "You haven't claimed an expense yet.", open: "Open",
  expenseColumns: ["Purchase date", "Supplier", "Category", "Amount", "Status"],
  money: (amount: string, currency: string) => `${currency} ${amount}`,
  yes: "Yes", no: "No", reimbursableLabel: "Paid back to you",
  edit: "Change this expense", save: "Save changes", cancelExpense: "Cancel this expense",
  pendingOnly: "Only an expense waiting for a decision can be changed or cancelled.",
  attemptTitle: "Your changes, not saved",
  attemptNote: "Nothing was saved. Compare them with the expense as it is now above, and save again if you still want them.",
  done: { leave: "Your leave request was sent.", withdrawn: "Your leave request was withdrawn.", expense: "Your expense was sent.", saved: "Your changes were saved.", cancelled: "Your expense was cancelled." } as Record<string, string>,
  refused: {
    forbidden: "Only StudentHub staff ask for leave and claim expenses here.",
    invalid_input: "Check the form: every required field filled in, the last day on or after the first, an amount above 0 with up to 3 decimals, and VAT no more than the amount.",
    not_found: "There is no such request of yours.",
    not_pending: "It has already been decided, so it can't be changed now.",
    not_approved: "It isn't approved.",
    stale: "It changed since you opened it. Here it is as it is now.",
    not_reimbursable: "It isn't to be paid back.",
  } as Record<StaffRequestRefusal, string>,
};
type RequestCopy = typeof en;
const ar: RequestCopy = {
  off: "الإجازات والمصروفات غير مفعّلة هنا بعد.",
  signIn: "سجّل الدخول لرؤية إجازاتك ومصروفاتك.",
  staffOnly: ["للموظفين فقط", "يطلب موظفو StudentHub فقط الإجازات ويقدّمون المصروفات هنا."],
  notFound: ["غير موجود", "لا يوجد طلب كهذا باسمك."],
  badForm: ["تعذّرت قراءة النموذج", "أرسل النموذج من هذه الصفحة."],
  brokenLink: ["رابط غير صالح", "رابط هذه الصفحة غير صالح. ارجع إلى القائمة."],
  myWork: "عملي",
  leaveTitle: "إجازاتي", expensesTitle: "مصروفاتي", expenseTitle: "مصروف",
  leaveLink: "الإجازات", expensesLink: "المصروفات",
  kinds: { vacation: "إجازة سنوية", sick: "إجازة مرضية", casual: "إجازة عارضة" },
  leaveStatus: { pending: "بانتظار القرار", approved: "موافق عليها", declined: "مرفوضة", withdrawn: "مسحوبة" },
  categories: {
    accommodations: "السكن", company_resources: "موارد الشركة", education_training: "التعليم والتدريب", meals: "الوجبات",
    miscellaneous: "متفرقات", rent_utilities: "الإيجار والخدمات", software_license: "ترخيص برامج", travel: "السفر",
  },
  expenseStatus: { pending: "بانتظار القرار", approved: "موافق عليه", reimbursed: "تم رد المبلغ", cancelled: "ملغى" },
  askLeave: "اطلب إجازة", kind: "النوع", from: "اليوم الأول", to: "اليوم الأخير", note: "ملاحظة (اختياري)", send: "إرسال",
  noLeave: "لم تطلب أي إجازة بعد.", withdraw: "سحب الطلب", more: "عرض المزيد",
  leaveColumns: ["النوع", "الأيام", "ملاحظة", "الحالة"],
  days: (from, to) => from === to ? from : `من ${from} إلى ${to}`,
  claim: "قدّم مصروفًا", supplier: "المورّد", category: "الفئة", purchaseDate: "تاريخ الشراء", amount: "المبلغ",
  currency: "العملة", vat: "ضريبة القيمة المضافة (اختياري)", reimbursable: "دفعت هذا المبلغ بنفسي ويجب رده لي", description: "الوصف (اختياري)",
  noExpenses: "لم تقدّم أي مصروف بعد.", open: "فتح",
  expenseColumns: ["تاريخ الشراء", "المورّد", "الفئة", "المبلغ", "الحالة"],
  money: (amount, currency) => `${amount} ${currency}`,
  yes: "نعم", no: "لا", reimbursableLabel: "يُرد إليك",
  edit: "عدّل هذا المصروف", save: "حفظ التعديلات", cancelExpense: "ألغِ هذا المصروف",
  pendingOnly: "لا يمكن تعديل المصروف أو إلغاؤه إلا وهو بانتظار القرار.",
  attemptTitle: "تعديلاتك، لم تُحفظ",
  attemptNote: "لم يُحفظ شيء. قارنها بالمصروف كما هو الآن أعلاه، واحفظ مرة أخرى إن كنت ما زلت تريدها.",
  done: { leave: "تم إرسال طلب الإجازة.", withdrawn: "تم سحب طلب الإجازة.", expense: "تم إرسال المصروف.", saved: "تم حفظ التعديلات.", cancelled: "تم إلغاء المصروف." },
  refused: {
    forbidden: "يطلب موظفو StudentHub فقط الإجازات ويقدّمون المصروفات هنا.",
    invalid_input: "راجع النموذج: كل الحقول المطلوبة معبأة، واليوم الأخير في اليوم الأول أو بعده، والمبلغ أكبر من 0 وبثلاث خانات عشرية على الأكثر، والضريبة لا تزيد على المبلغ.",
    not_found: "لا يوجد طلب كهذا باسمك.",
    not_pending: "تم البت فيه، فلا يمكن تغييره الآن.",
    not_approved: "ليس موافقًا عليه.",
    stale: "تغيّر منذ فتحته. هذه حالته الآن.",
    not_reimbursable: "لا يُرد مبلغه.",
  },
};
const COPY: Readonly<Record<"en" | "ar", RequestCopy>> = Object.freeze({ en, ar });
export const requestCopy = (c: WorkCopy): RequestCopy => COPY[c.lang];

function shell(title: string, body: string, c: WorkCopy): string {
  const t = requestCopy(c);
  const nav = `<nav class="p-card" aria-label="${esc(t.myWork)}"><a href="/me/work">${esc(t.myWork)}</a> · <a href="${LEAVE}">${esc(t.leaveLink)}</a> · <a href="${EXPENSES}">${esc(t.expensesLink)}</a></nav>`;
  return pageDocument(title, `<main id="main" class="profile-ui"><div class="p-shell"><div class="p-main p-stack"><header class="p-header"><h1>${esc(title)}</h1></header>${nav}${body}</div></div></main>`, docLanguage(c));
}

/** The links from /me/work to these screens. */
export function staffRequestLinks(c: WorkCopy): string {
  const t = requestCopy(c);
  return `<nav class="p-card" aria-label="${esc(t.leaveLink)}"><a href="${LEAVE}">${esc(t.leaveLink)}</a> · <a href="${EXPENSES}">${esc(t.expensesLink)}</a></nav>`;
}

export const cursorText = (cursor: StaffRequestCursor) => `${cursor.date}~${cursor.id}`;
/** A list's `after`: absent is the first page, undefined a broken link. */
export function parseCursor(value: string | null): StaffRequestCursor | null | undefined {
  if (value === null || value === "") return null;
  const m = /^(\d{4}-\d{2}-\d{2})~([0-9a-f-]{36})$/.exec(value);
  return m ? { date: m[1]!, id: m[2]! } : undefined;
}

const options = <K extends string>(values: readonly K[], labels: Record<K, string>, selected: string | undefined) =>
  values.map((v) => `<option value="${esc(v)}"${v === selected ? " selected" : ""}>${esc(labels[v])}</option>`).join("");

type Message = { readonly kind: "success" | "error"; readonly text: string } | null;
type Values = Readonly<Record<string, string>>;

export async function renderLeave(services: WorkHttpServices, actor: string, after: StaffRequestCursor | null, message: Message, values: Values, c: WorkCopy): Promise<string | undefined> {
  const t = requestCopy(c);
  const page = await services.staffRequests!.leaves(actor, { mine: true, after });
  if (page.kind === "refused") return undefined;
  const row = (l: StaffLeave) => `<tr><td>${esc(t.kinds[l.kind])}</td><td>${esc(t.days(c.longDate(l.fromDate), c.longDate(l.toDate)))}</td><td>${esc(l.note ?? "")}</td><td>${esc(t.leaveStatus[l.status])}${l.status === "pending"
    ? ` <form method="post" action="${LEAVE}/${esc(l.id)}/withdraw"><button type="submit">${esc(t.withdraw)}</button></form>` : ""}</td></tr>`;
  const list = page.leaves.length === 0 ? `<p>${esc(t.noLeave)}</p>`
    : `<table><thead><tr>${t.leaveColumns.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${page.leaves.map(row).join("")}</tbody></table>`;
  const more = page.next ? `<p><a href="${LEAVE}?after=${esc(encodeURIComponent(cursorText(page.next)))}">${esc(t.more)}</a></p>` : "";
  const form = `<form method="post" action="${LEAVE}" class="p-card" aria-labelledby="ask-heading"><h2 id="ask-heading">${esc(t.askLeave)}</h2>
<label>${esc(t.kind)}<select name="kind" required>${options(LEAVE_KINDS, t.kinds, values.kind)}</select></label>
<label>${esc(t.from)}<input type="date" name="fromDate" value="${esc(values.fromDate ?? "")}" required></label>
<label>${esc(t.to)}<input type="date" name="toDate" value="${esc(values.toDate ?? "")}" required></label>
<label>${esc(t.note)}<textarea name="note" maxlength="2000">${esc(values.note ?? "")}</textarea></label>
<button class="p-button" type="submit">${esc(t.send)}</button></form>`;
  return shell(t.leaveTitle, `${message ? notice(message.kind, message.text) : ""}${form}<section class="p-card">${list}${more}</section>`, c);
}

function expenseFields(t: RequestCopy, v: Values): string {
  return `<label>${esc(t.supplier)}<input name="supplier" value="${esc(v.supplier ?? "")}" maxlength="225" required></label>
<label>${esc(t.category)}<select name="category" required>${options(EXPENSE_CATEGORIES, t.categories, v.category)}</select></label>
<label>${esc(t.purchaseDate)}<input type="date" name="purchaseDate" value="${esc(v.purchaseDate ?? "")}" required></label>
<label>${esc(t.amount)}<input name="amount" inputmode="decimal" value="${esc(v.amount ?? "")}" required></label>
<label>${esc(t.currency)}<input name="currencyCode" value="${esc(v.currencyCode ?? "KWD")}" maxlength="3" pattern="[A-Z]{3}" required></label>
<label>${esc(t.vat)}<input name="vat" inputmode="decimal" value="${esc(v.vat ?? "")}"></label>
<label><input type="checkbox" name="reimbursable" value="yes"${v.reimbursable === "yes" ? " checked" : ""}> ${esc(t.reimbursable)}</label>
<label>${esc(t.description)}<textarea name="description" maxlength="4000">${esc(v.description ?? "")}</textarea></label>`;
}

export async function renderExpenses(services: WorkHttpServices, actor: string, after: StaffRequestCursor | null, message: Message, values: Values, c: WorkCopy): Promise<string | undefined> {
  const t = requestCopy(c);
  const page = await services.staffRequests!.expenses(actor, { mine: true, after });
  if (page.kind === "refused") return undefined;
  const row = (e: StaffExpense) => `<tr><td>${esc(c.longDate(e.purchaseDate))}</td><td><a href="${EXPENSES}/${esc(e.id)}">${esc(e.supplier)}</a></td><td>${esc(t.categories[e.category])}</td><td>${esc(t.money(e.amount, e.currencyCode))}</td><td>${esc(t.expenseStatus[e.status])}</td></tr>`;
  const list = page.expenses.length === 0 ? `<p>${esc(t.noExpenses)}</p>`
    : `<table><thead><tr>${t.expenseColumns.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${page.expenses.map(row).join("")}</tbody></table>`;
  const more = page.next ? `<p><a href="${EXPENSES}?after=${esc(encodeURIComponent(cursorText(page.next)))}">${esc(t.more)}</a></p>` : "";
  const form = `<form method="post" action="${EXPENSES}" class="p-card" aria-labelledby="claim-heading"><h2 id="claim-heading">${esc(t.claim)}</h2>
${expenseFields(t, values)}<button class="p-button" type="submit">${esc(t.send)}</button></form>`;
  return shell(t.expensesTitle, `${message ? notice(message.kind, message.text) : ""}${form}<section class="p-card">${list}${more}</section>`, c);
}

const valuesOf = (e: StaffExpense): Values => ({
  supplier: e.supplier, category: e.category, purchaseDate: e.purchaseDate, amount: e.amount, currencyCode: e.currencyCode,
  vat: e.vat ?? "", reimbursable: e.reimbursable ? "yes" : "", description: e.description ?? "",
});

/** An expense's content and status as a definition list; `extra` adds rows before the status. */
export function expenseFacts(e: StaffExpense, c: WorkCopy, extra = ""): string {
  const t = requestCopy(c);
  return `<dl><dt>${esc(t.supplier)}</dt><dd>${esc(e.supplier)}</dd><dt>${esc(t.category)}</dt><dd>${esc(t.categories[e.category])}</dd>
<dt>${esc(t.purchaseDate)}</dt><dd>${esc(c.longDate(e.purchaseDate))}</dd><dt>${esc(t.amount)}</dt><dd>${esc(t.money(e.amount, e.currencyCode))}</dd>
${e.vat !== null ? `<dt>${esc(t.vat)}</dt><dd>${esc(t.money(e.vat, e.currencyCode))}</dd>` : ""}<dt>${esc(t.reimbursableLabel)}</dt><dd>${esc(e.reimbursable ? t.yes : t.no)}</dd>
${e.description ? `<dt>${esc(t.description)}</dt><dd>${esc(e.description)}</dd>` : ""}${extra}<dt>${esc(t.expenseColumns[4]!)}</dt><dd>${esc(t.expenseStatus[e.status])}</dd></dl>`;
}

/** What the person typed in an edit that wasn't saved, shown read-only beside the expense as it is now. */
function attemptCard(t: RequestCopy, a: Values): string {
  const row = (label: string, value: string | undefined) => value ? `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>` : "";
  const category = (EXPENSE_CATEGORIES as readonly string[]).includes(a.category ?? "") ? t.categories[a.category as ExpenseCategory] : a.category;
  return `<section class="p-card" aria-labelledby="attempt-heading"><h2 id="attempt-heading">${esc(t.attemptTitle)}</h2><p>${esc(t.attemptNote)}</p><dl>`
    + row(t.supplier, a.supplier) + row(t.category, category) + row(t.purchaseDate, a.purchaseDate) + row(t.amount, a.amount) + row(t.currency, a.currencyCode)
    + row(t.vat, a.vat) + row(t.reimbursableLabel, a.reimbursable === "yes" ? t.yes : t.no) + row(t.description, a.description) + `</dl></section>`;
}

/**
 * One of the person's own expenses. `values` refills the edit form after a refused edit, bound to the revision
 * that was sent (so saving it again is refused if the expense moved); `attempt` is an edit that lost a race,
 * shown read-only while the form shows the expense as it is now, so nothing typed is lost or silently reapplied.
 */
export async function renderExpense(services: WorkHttpServices, actor: string, id: string, message: Message, values: Values | null, c: WorkCopy, attempt: Values | null = null): Promise<{ status: number; html: string }> {
  const t = requestCopy(c);
  const read = await services.staffRequests!.expense(actor, id);
  if (read.kind === "refused") return read.code === "forbidden" ? { status: 403, html: plain(403, ...t.staffOnly, c)[1] } : { status: 404, html: plain(404, ...t.notFound, c)[1] };
  // Their own only: an admin or finance reader opens other people's claims on the review screen.
  if (read.expense.staffId !== actor) return { status: 404, html: plain(404, ...t.notFound, c)[1] };
  const e = read.expense;
  const facts = expenseFacts(e, c);
  const revision = `<input type="hidden" name="revision" value="${e.revision}">`;
  const sent = values?.revision !== undefined ? `<input type="hidden" name="revision" value="${esc(values.revision)}">` : revision;
  // Typed values the form can no longer take (the expense was decided meanwhile) stay in view, read-only.
  const lost = attempt ?? (e.status !== "pending" ? values : null);
  const actions = e.status === "pending"
    ? `<form method="post" action="${EXPENSES}/${esc(e.id)}" class="p-card" aria-labelledby="edit-heading"><h2 id="edit-heading">${esc(t.edit)}</h2>${sent}${expenseFields(t, values ?? valuesOf(e))}<button class="p-button" type="submit">${esc(t.save)}</button></form>
<form method="post" action="${EXPENSES}/${esc(e.id)}/withdraw" class="p-card">${revision}<button type="submit">${esc(t.cancelExpense)}</button></form>`
    : `<p>${esc(t.pendingOnly)}</p>`;
  return { status: 200, html: shell(t.expenseTitle, `${message ? notice(message.kind, message.text) : ""}<section class="p-card">${facts}</section>${lost ? attemptCard(t, lost) : ""}${actions}`, c) };
}

const EXPENSE_FIELDS = ["supplier", "category", "purchaseDate", "amount", "currencyCode", "vat", "reimbursable", "description"] as const;
/** The form as the service takes it: the checkbox to a boolean, empty optional fields to absent. */
function expenseInput(form: Values): Record<string, unknown> {
  return { supplier: form.supplier, category: form.category, purchaseDate: form.purchaseDate, amount: form.amount,
    currencyCode: form.currencyCode || undefined, vat: form.vat || null, reimbursable: form.reimbursable === "yes", description: form.description || null };
}
const statusFor = (code: StaffRequestRefusal) => code === "invalid_input" ? 400 : code === "not_found" ? 404 : code === "forbidden" ? 403 : 409;

/** Handles /me/work/leave… and /me/work/expenses…; false for any other path. */
export async function handleStaffRequestPages(req: IncomingMessage, res: ServerResponse, services: WorkHttpServices | undefined, origin: string | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://invalid");
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  let c = await workCopyFor(undefined, undefined, req);
  let t = requestCopy(c);
  try {
    const svc = services?.staffRequests;
    if (!services || !svc || !origin) { req.resume(); write(res, ...plain(503, t.off, t.off, c)); return true; }
    const sessionId = sessionCookie(req.headers.cookie);
    const actor = sessionId ? await services.personFor(sessionId) : undefined;
    if (!actor) { req.resume(); write(res, ...plain(401, t.signIn, t.signIn, c)); return true; }
    c = await workCopyFor(services.language, actor, req);
    t = requestCopy(c);
    const forbidden = () => write(res, ...plain(403, ...t.staffOnly, c));
    const [, leave, leaveId, leaveAction, expenses, expenseId, expenseAction] = match;
    const done = url.searchParams.get("done");
    const success: Message = done && Object.hasOwn(t.done, done) ? { kind: "success", text: t.done[done]! } : null;

    if (req.method === "GET") {
      if (leaveAction || expenseAction) { write(res, ...plain(405, ...t.badForm, c)); return true; }
      if (expenseId) { const { status, html } = await renderExpense(services, actor, expenseId, success, null, c); write(res, status, html); return true; }
      const after = parseCursor(url.searchParams.get("after"));
      if (after === undefined) { write(res, ...plain(400, ...t.brokenLink, c)); return true; }
      const html = leave ? await renderLeave(services, actor, after, success, {}, c) : await renderExpenses(services, actor, after, success, {}, c);
      if (html) write(res, 200, html); else forbidden();
      return true;
    }
    if (req.method !== "POST") { req.resume(); write(res, ...plain(405, ...t.badForm, c)); return true; }
    if (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") { req.resume(); write(res, ...plain(403, ...t.staffOnly, c)); return true; }

    if (leave && leaveId) {
      if (!(await readForm(req, [], 1024))) { write(res, ...plain(400, ...t.badForm, c)); return true; }
      const result = await svc.withdrawLeave(actor, leaveId);
      if (result.kind === "decided") { redirect(res, `${LEAVE}?done=withdrawn`); return true; }
      if (result.code === "forbidden") { forbidden(); return true; }
      const html = await renderLeave(services, actor, null, { kind: "error", text: t.refused[result.code] }, {}, c);
      if (html) write(res, statusFor(result.code), html); else forbidden();
      return true;
    }
    if (leave) {
      const form = await readForm(req, ["kind", "fromDate", "toDate", "note"], STAFF_REQUEST_FORM_LIMIT);
      if (!form) { write(res, ...plain(400, ...t.badForm, c)); return true; }
      const result = await svc.fileLeave(actor, { kind: form.kind, fromDate: form.fromDate, toDate: form.toDate, note: form.note || null });
      if (result.kind === "filed") { redirect(res, `${LEAVE}?done=leave`); return true; }
      if (result.code === "forbidden") { forbidden(); return true; }
      const html = await renderLeave(services, actor, null, { kind: "error", text: t.refused[result.code] }, form, c);
      if (html) write(res, statusFor(result.code), html); else forbidden();
      return true;
    }
    if (expenses && expenseId && expenseAction) {
      const form = await readForm(req, ["revision"], 1024);
      if (!form) { write(res, ...plain(400, ...t.badForm, c)); return true; }
      const result = await svc.withdrawExpense(actor, expenseId, revisionOf(form.revision));
      if (result.kind === "decided") { redirect(res, `${EXPENSES}/${expenseId}?done=cancelled`); return true; }
      if (result.code === "forbidden") { forbidden(); return true; }
      const { html } = await renderExpense(services, actor, expenseId, { kind: "error", text: t.refused[result.code] }, null, c);
      write(res, statusFor(result.code), html);
      return true;
    }
    const form = await readForm(req, expenseId ? ["revision", ...EXPENSE_FIELDS] : EXPENSE_FIELDS, STAFF_REQUEST_FORM_LIMIT);
    if (!form) { write(res, ...plain(400, ...t.badForm, c)); return true; }
    if (expenseId) {
      // My expenses edits only the person's own: the service lets an admin edit anyone's, which this page never offers.
      const own = await svc.expense(actor, expenseId);
      if (own.kind !== "expense" || own.expense.staffId !== actor) { write(res, ...plain(own.kind === "refused" && own.code === "forbidden" ? 403 : 404, ...(own.kind === "refused" && own.code === "forbidden" ? t.staffOnly : t.notFound), c)); return true; }
      const result = await svc.editExpense(actor, expenseId, revisionOf(form.revision), expenseInput(form));
      if (result.kind === "edited") { redirect(res, `${EXPENSES}/${expenseId}?done=saved`); return true; }
      if (result.code === "forbidden") { forbidden(); return true; }
      // An invalid edit refills the form at the revision sent. An edit that lost a race (stale, or decided meanwhile)
      // shows the expense as it is now with the typed changes beside it, read-only, for a fresh save.
      const invalid = result.code === "invalid_input";
      const { html } = await renderExpense(services, actor, expenseId, { kind: "error", text: t.refused[result.code] }, invalid ? form : null, c, invalid ? null : form);
      write(res, statusFor(result.code), html);
      return true;
    }
    const result = await svc.fileExpense(actor, expenseInput(form));
    if (result.kind === "filed") { redirect(res, `${EXPENSES}?done=expense`); return true; }
    if (result.code === "forbidden") { forbidden(); return true; }
    const html = await renderExpenses(services, actor, null, { kind: "error", text: t.refused[result.code] }, form, c);
    if (html) write(res, statusFor(result.code), html); else forbidden();
  } catch (error) {
    if (!res.headersSent) write(res, ...(tooLarge(error, c) ?? plain(503, t.off, t.off, c))); else res.destroy();
  }
  return true;
}

/** A revision from the form: digits only, else a value the service refuses. */
const revisionOf = (value: string | undefined): number | undefined => value !== undefined && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;
