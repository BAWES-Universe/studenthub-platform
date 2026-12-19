import type { IncomingMessage, ServerResponse } from "node:http";
import { FINANCE_TRANSFER_STATUSES, type CompanyTransferStatus, type WrongHourlyPage, type WrongHourlyTransfer } from "@studenthub/db/billing";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { FINANCE_TRANSFERS_PATH, filterOf, type FinanceTransfersHttp } from "./finance-transfers-http.js";
import { TRANSFER_STATUS_NAME, transferStatus } from "./invoices-http.js";

/**
 * Transfers with wrong hourly (legacy admin `suspicious-transfer-list` over `TransferController::actionSuspiciousList`,
 * the "Transfers with wrong hourly" action point). Read only.
 *
 * GET /finance/wrong-hourly lists the salary transfers that have at least one line whose recorded candidate hourly
 * rate is not the rate of the person's hourly contract at that store in effect today (Kuwait), newest period first,
 * 50 a page (`?page=N`), optionally of one status (`?status=locked`). Each transfer shows those lines (store, the rate
 * the line was calculated with and the rate in effect today, and a link to the line) and links to the transfer. It
 * names no person: the line link opens Finance's line page, behind the same gate, for that. It decides and changes nothing: whether a difference is a mistake
 * (a rate typed wrong) or expected (a raise since) is Finance's call on the transfer itself.
 *
 * Access is exactly A-18's: StudentHub's own finance users through the central finance gate, only the companies the
 * per-company rule admits. Everyone else, a company's own finance users included, gets not found.
 */
export const FINANCE_WRONG_HOURLY_PATH = "/finance/wrong-hourly";

const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const listHref = (filter: { status?: CompanyTransferStatus; page: number }) => {
  const q = new URLSearchParams();
  if (filter.status) q.set("status", filter.status);
  if (filter.page > 1) q.set("page", String(filter.page));
  const s = q.toString();
  return s ? `${FINANCE_WRONG_HOURLY_PATH}?${s}` : FINANCE_WRONG_HOURLY_PATH;
};

function transferHtml(t: WrongHourlyTransfer): string {
  const href = `${FINANCE_TRANSFERS_PATH}/${encodeURIComponent(t.transferId)}`;
  const rows = t.wrongLines.map((l) => `<tr><td><a href="${esc(`${href}/lines/${encodeURIComponent(l.lineId)}`)}">${esc(l.lineId)}</a></td><td>${esc(l.storeName)}</td>`
    + `<td>${esc(t.currencyCode)} ${esc(l.recordedRate)}</td><td>${esc(l.currentCurrency)} ${esc(l.currentRate)}</td></tr>`).join("");
  return `<section><h2><a href="${esc(href)}">${esc(t.companyName)}, ${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}</a></h2>`
    + `<p>${esc(transferStatus(t.status, t.paymentReceivedOn))}. ${t.wrongLines.length} of ${t.lineCount} ${t.lineCount === 1 ? "line" : "lines"} with a different hourly rate.</p>`
    + `<table><thead><tr><th>Line</th><th>Store</th><th>Hourly rate on the line</th><th>Hourly rate in effect today</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function listHtml(result: WrongHourlyPage, status: CompanyTransferStatus | undefined): string {
  const filters = [`<a href="${FINANCE_WRONG_HOURLY_PATH}"${status ? "" : ' aria-current="page"'}>All</a>`,
    ...FINANCE_TRANSFER_STATUSES.map((s) => `<a href="${esc(listHref({ status: s, page: 1 }))}"${status === s ? ' aria-current="page"' : ""}>${esc(TRANSFER_STATUS_NAME[s])}</a>`)].join(" · ");
  const nav = [result.page > 1 ? `<a href="${esc(listHref({ ...(status ? { status } : {}), page: result.page - 1 }))}">Newer</a>` : "",
    result.more ? `<a href="${esc(listHref({ ...(status ? { status } : {}), page: result.page + 1 }))}">Older</a>` : ""].filter(Boolean).join(" ");
  return `<main><h1>Transfers with wrong hourly</h1><p>Transfers with a line paid at a different hourly rate from the person's contract rate at that store in effect today, newest period first. `
    + `A difference may be a mistake or a change of rate since; check it on the transfer. Rates in effect on ${esc(longDate(result.asOf))}, Kuwait time.</p><p>${filters}</p>`
    + (result.transfers.length ? result.transfers.map(transferHtml).join("") : "<p>No transfers here.</p>")
    + `${nav ? `<p>${nav}</p>` : ""}<p><a href="${FINANCE_TRANSFERS_PATH}">All transfers</a></p></main>`;
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, error: string, title: string, message: string): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p></main>`), { "cache-control": "no-store" }); return true; }
  return json(res, status, { error });
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, "not_found", "Not found", "This page does not exist.");
const unavailable = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 503, "wrong_hourly_unavailable", "Transfers with wrong hourly unavailable", "This list is not available right now.");

/** Handles /finance/wrong-hourly and anything under it (not found); false for any other path. */
export async function handleFinanceWrongHourly(req: IncomingMessage, res: ServerResponse, service: FinanceTransfersHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  if (path !== FINANCE_WRONG_HOURLY_PATH && !path.startsWith(`${FINANCE_WRONG_HOURLY_PATH}/`)) return false;
  req.resume();
  try {
    if (!service) return unavailable(req, res);
    if (path !== FINANCE_WRONG_HOURLY_PATH) return notFound(req, res);
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to see transfers.");
    const filter = filterOf(url.searchParams);
    if (!filter) return notFound(req, res);
    const result = await service.wrongHourly(viewer, filter);
    if (result === undefined) return unavailable(req, res);
    if (!result) return notFound(req, res);
    if (!wantsHtml(req.headers.accept)) return json(res, 200, result);
    writeHtml(res, 200, pageDocument("Transfers with wrong hourly", listHtml(result, filter.status)), { "cache-control": "no-store" }); return true;
  } catch {
    if (!res.headersSent) return unavailable(req, res);
    res.destroy(); return true;
  }
}
