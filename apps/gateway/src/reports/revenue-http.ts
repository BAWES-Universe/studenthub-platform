import type { IncomingMessage, ServerResponse } from "node:http";
import type { RevenueMonthRow, RevenuePage } from "../../../../packages/reports/src/revenue.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * GET /reports/revenue: revenue per currency (contract P-4, screen A-31), for whoever the access lane lets read
 * finance reports (operator admins and operator finance, subtree). Everyone else, staff included, gets the same
 * not found whatever the method. Read only.
 */
export interface RevenueHttpService { mayViewRevenue(viewer: string): Promise<boolean>; page(viewer: string): Promise<RevenuePage | undefined> }

export const REVENUE_PATH = "/reports/revenue";
const OPERATIONS_PATH = "/reports/operations";
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (m: string) => { const [y, n] = m.split("-"); return `${MONTH_NAMES[Number(n) - 1] ?? m} ${y}`; };
const STATUS_LABEL: Record<string, string> = { draft: "Draft", locked: "Locked", payment_sent: "Payment sent", distributing: "Payment received, paying candidates", complete: "Complete", cancelled: "Cancelled" };

function notFound(req: IncomingMessage, res: ServerResponse): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, 404, pageDocument("Not found", `<main><h1>Not found</h1><p>The page could not be found.</p></main>`), { "cache-control": "no-store" }); return true; }
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ status: "not_found" })); return true;
}

/** Every page uses the shared page margin (`profile-main`), and each table sits in the shared `directory-table` box, which scrolls sideways on a narrow screen rather than breaking words mid-word. */
function revenueHtml(page: RevenuePage, staff: boolean): string {
  const received = page.received.length ? `<div class="directory-table"><table><thead><tr><th scope="col">Currency</th><th scope="col">Paid by companies</th><th scope="col">Belonging to candidates</th><th scope="col">Gross profit</th><th scope="col">Transfers</th><th scope="col">Candidate lines</th></tr></thead><tbody>`
    + page.received.map(r => `<tr><th scope="row">${esc(r.currency)}</th><td>${esc(r.companyTotal)}</td><td>${esc(r.candidateTotal)}</td><td>${esc(r.grossProfit)}</td><td>${r.transfers}</td><td>${r.lines}</td></tr>`).join("")
    + `</tbody></table></div>` : `<p>No payments received yet.</p>`;
  const currencies = [...new Set(page.monthly.map(r => r.currency))];
  const monthly = currencies.map(c => `<h3>${esc(c)}</h3><div class="directory-table"><table><thead><tr><th scope="col">Month</th><th scope="col">Transfers</th><th scope="col">Billed to companies</th><th scope="col">Belonging to candidates</th><th scope="col">Gross profit</th><th scope="col">Payment received</th></tr></thead><tbody>`
    + page.monthly.filter(r => r.currency === c).map(r => `<tr><th scope="row">${esc(monthName(r.month))}</th><td>${r.transfers}</td><td>${esc(r.companyTotal)}</td><td>${esc(r.candidateTotal)}</td><td>${esc(r.grossProfit)}</td><td>${esc(r.received)}</td></tr><tr><td colspan="6"><a href="${REVENUE_PATH}/${encodeURIComponent(r.currency)}/${encodeURIComponent(r.month)}">Open ${esc(monthName(r.month))} ${esc(r.currency)}</a></td></tr>`).join("")
    + `</tbody></table></div>`).join("");
  const recon = page.reconciliation.length ? `<div class="directory-table"><table><thead><tr><th scope="col">Currency</th><th scope="col">Status</th><th scope="col">Transfers</th><th scope="col">Candidate lines</th><th scope="col">Company total</th><th scope="col">Candidate total</th><th scope="col">Difference</th></tr></thead><tbody>`
    + page.reconciliation.map(r => `<tr><td>${esc(r.currency)}</td><td>${esc(STATUS_LABEL[r.status] ?? r.status)}</td><td>${r.transfers}</td><td>${r.lines}</td><td>${esc(r.companyTotal)}</td><td>${esc(r.candidateTotal)}</td><td>${esc(r.grossProfit)}</td></tr>`).join("")
    + `</tbody></table></div>` : `<p>No transfers yet.</p>`;
  return `<main class="profile-main"><h1>Revenue</h1><p>Counted live from the transfer lines as of ${esc(page.day)} (Kuwait time). Every amount is per currency; currencies are never added together. Deleted transfers are left out.</p>`
    + `<h2>Payment received</h2><p>Transfers whose payment was sent or received, or that are complete.</p>${received}`
    + `<p>Not available yet:</p><ul>${page.missing.map(m => `<li>${esc(m.label)}: Not available <small>(waits on ${esc(m.waitsOn)})</small></li>`).join("")}</ul>`
    + `<h2>By month</h2><p>The last 12 whole months, by the month each transfer's pay period ends, oldest first. Drafts and cancelled transfers are left out.</p>${monthly || "<p>No transfers yet.</p>"}`
    + `<h2>Reconciliation</h2><p>Every transfer by status, with the sums of its candidate lines. The payment received figures above are the payment sent, payment received and complete rows.</p>${recon}`
    // Operations is a staff page: a finance-only viewer gets no link to a page that would answer not found.
    + (staff ? `<p><a href="${OPERATIONS_PATH}">Back to operations</a></p>` : "") + `</main>`;
}

function revenueMonthHtml(day: string, month: RevenueMonthRow): string {
  return `<main class="profile-main"><h1>${esc(monthName(month.month))} — ${esc(month.currency)}</h1>`
    + `<p>Figures read on ${esc(day)} (Kuwait time). Every amount below is in ${esc(month.currency)} alone.</p>`
    + `<dl><dt>Transfers</dt><dd>${esc(String(month.transfers))}</dd>`
    + `<dt>Billed to companies</dt><dd>${esc(month.companyTotal)}</dd>`
    + `<dt>Belonging to candidates</dt><dd>${esc(month.candidateTotal)}</dd>`
    + `<dt>Gross profit</dt><dd>${esc(month.grossProfit)}</dd>`
    + `<dt>Payment received</dt><dd>${esc(month.received)}</dd></dl>`
    + `<p><a href="${REVENUE_PATH}">Back to revenue</a></p></main>`;
}

/** Handles the revenue path; false for any other path. `viewer` is the signed-in person, if any. */
export async function handleRevenue(req: IncomingMessage, res: ServerResponse, service: RevenueHttpService | undefined, path: string, viewer: () => Promise<string | undefined>,
  isStaff: (viewer: string) => Promise<boolean> = async () => false): Promise<boolean> {
  const detail = /^\/reports\/revenue\/([^/]+)\/([^/]+)$/.exec(path);
  if (path !== REVENUE_PATH && !detail) return false;
  req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone who may not read finance reports gets the same not found, whatever the method.
  let allowed = false; if (service && person) try { allowed = await service.mayViewRevenue(person); } catch { /* treated as not allowed */ }
  if (!service || !person || !allowed) return notFound(req, res);
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  if (detail) {
    const currency = detail[1]!, month = detail[2]!;
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    if (!/^[A-Z]{3}$/.test(currency) || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || url.search !== "") return notFound(req, res);
    const page = await service.page(person);
    const row = page?.monthly.find(r => r.currency === currency && r.month === month);
    if (!page || !row) return notFound(req, res);
    if (!wantsHtml(req.headers.accept)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify({ status: "ok", day: page.day, month: row })); return true;
    }
    writeHtml(res, 200, pageDocument(`${monthName(row.month)} — ${row.currency}`, revenueMonthHtml(page.day, row)), { "cache-control": "no-store" });
    return true;
  }
  const page = await service.page(person);
  if (!page) return notFound(req, res);
  if (!wantsHtml(req.headers.accept)) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify({ status: "ok", ...page })); return true;
  }
  let staff = false; try { staff = await isStaff(person); } catch { /* treated as not staff: the link is left out */ }
  writeHtml(res, 200, pageDocument("Revenue", revenueHtml(page, staff)), { "cache-control": "no-store" });
  return true;
}
