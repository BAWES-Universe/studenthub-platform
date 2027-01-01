import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import { FINANCE_TRANSFER_STATUSES, LEGACY_TRANSFER_STATUSES, type BankFileManifestSummaryPage, type FinanceLegacyTransferDetail, type FinanceLegacyTransferPage, type LegacyTransferStatus, type CompanyTransferStatus, type FinanceTransferDetail, type FinanceTransferLine, type FinanceTransferPage, type WrongHourlyPage } from "@studenthub/db/billing";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import type { FinanceTransferAction } from "@studenthub/db/billing";
import { BANK_RESULTS_PATH, transferIdOf } from "./bank-results-http.js";
import { TRANSFER_STATUS_NAME, transferStatus } from "./invoices-http.js";

/**
 * Finance transfers (matrix A-18; legacy admin `TransferController::actionList` and `actionView`). The pages read; the
 * detail page offers the actions the viewer may take now, which post to finance-transfer-actions-http.ts.
 *
 * GET /finance/transfers lists the salary transfers of every company StudentHub Finance settles, newest period
 * first, 100 a page (`?page=N`), optionally of one status (`?status=locked`), each linking to its detail.
 * GET /finance/transfers/<id> shows the transfer and each line: person, store, what the person is paid, what
 * the company is billed, and whether the line is paid, with a link to the transfer's bank result record.
 *
 * GET /finance/transfers/earlier lists the transfers imported from the old system (the M-5 legacy pay history), with
 * legacy's own status and totals, newest period first, 100 a page, optionally of one legacy status; GET
 * /finance/transfers/earlier/<legacy id> shows one with its sub-companies and every line. Nothing on them is actionable:
 * no bank file, bank result, invoice or settlement acts on an earlier transfer.
 *
 * Only StudentHub's own finance users reach these pages (the same central gate as the bank result files, and
 * the same per-company rule as settling a transfer). Everyone else, a company's own finance users included,
 * gets not found, and a transfer outside the reader's companies reads exactly like a missing one.
 */
export const FINANCE_TRANSFERS_PATH = "/finance/transfers";
export interface FinanceTransferReads {
  list(principalId: string, filter: { status?: CompanyTransferStatus; page?: number }): Promise<FinanceTransferPage | null>;
  transfer(principalId: string, transferId: string): Promise<FinanceTransferDetail | null>;
  /** Transfers with wrong hourly; optional so a read port without it leaves that page unavailable. */
  wrongHourly?(principalId: string, filter: { status?: CompanyTransferStatus; page?: number }): Promise<WrongHourlyPage | null>;
}
/** The transfers imported from the old system, read through the same gate and per-company rule. */
export interface FinanceLegacyTransferReads {
  list(principalId: string, filter: { status?: LegacyTransferStatus; page?: number }): Promise<FinanceLegacyTransferPage | null>;
  transfer(principalId: string, legacyTransferId: string): Promise<FinanceLegacyTransferDetail | null>;
}
export interface FinanceTransfersHttp {
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  list(viewer: string, filter: { status?: CompanyTransferStatus; page: number }): Promise<FinanceTransferPage | null>;
  transfer(viewer: string, transferId: string): Promise<FinanceTransferDetail | null>;
  /** A-19: one page of a transfer's prepared bank file manifests as Finance's page shows them; null when not the viewer's, or when not wired. */
  manifests(viewer: string, transferId: string, after: string | undefined): Promise<BankFileManifestSummaryPage | null>;
  /** Transfers with wrong hourly as Finance's page shows them; null when not the viewer's; undefined when not wired. */
  wrongHourly(viewer: string, filter: { status?: CompanyTransferStatus; page: number }): Promise<WrongHourlyPage | null | undefined>;
  /** Earlier transfers as Finance's page shows them; null when not the viewer's; undefined when not wired. */
  earlier(viewer: string, filter: { status?: LegacyTransferStatus; page: number }): Promise<FinanceLegacyTransferPage | null | undefined>;
  /** One earlier transfer; null when missing or not the viewer's; undefined when not wired. */
  earlierTransfer(viewer: string, legacyTransferId: string): Promise<FinanceLegacyTransferDetail | null | undefined>;
  /** A-18: the actions the viewer may take on the transfer now, as its page offers them; null when none can be decided; undefined when not wired. */
  actions(viewer: string, transferId: string): Promise<{ readonly status: string; readonly version: number; readonly actions: readonly FinanceTransferAction[] } | null | undefined>;
}
/** The A-18 actions store's read of what the viewer may do now; the store decides again on the writing transaction. */
export interface FinanceTransferActionReads { available(principalId: string, transferId: string): Promise<{ readonly status: string; readonly version: number; readonly actions: readonly FinanceTransferAction[] } | null> }
/** The A-19 store's read the bank files page uses; the store itself decides access again. */
export interface BankFileManifestReads { summaries(principalId: string, transferId: string, after?: string): Promise<BankFileManifestSummaryPage | null> }

export function createFinanceTransfersHttp(ports: { sessions: Pick<SessionStore, "get">; reads: FinanceTransferReads; bankFiles?: BankFileManifestReads; legacy?: FinanceLegacyTransferReads; actions?: FinanceTransferActionReads }): FinanceTransfersHttp {
  return {
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    list: (viewer, filter) => ports.reads.list(viewer, filter),
    transfer: (viewer, id) => ports.reads.transfer(viewer, id),
    manifests: async (viewer, id, after) => ports.bankFiles ? ports.bankFiles.summaries(viewer, id, after) : null,
    wrongHourly: async (viewer, filter) => ports.reads.wrongHourly ? ports.reads.wrongHourly(viewer, filter) : undefined,
    earlier: async (viewer, filter) => ports.legacy ? ports.legacy.list(viewer, filter) : undefined,
    earlierTransfer: async (viewer, id) => ports.legacy ? ports.legacy.transfer(viewer, id) : undefined,
    actions: async (viewer, id) => ports.actions ? ports.actions.available(viewer, id) : undefined,
  };
}

/** `page` absent is 1 and `status` absent is every status; any other parameter, or a value outside these, is undefined. */
export function filterOf(query: URLSearchParams): { status?: CompanyTransferStatus; page: number } | undefined {
  const keys = [...query.keys()];
  if (new Set(keys).size !== keys.length || keys.some((k) => k !== "page" && k !== "status")) return undefined;
  const rawPage = query.get("page"), rawStatus = query.get("status");
  if (rawPage !== null && !/^[1-9][0-9]{0,5}$/.test(rawPage)) return undefined;
  if (rawStatus !== null && !FINANCE_TRANSFER_STATUSES.includes(rawStatus as CompanyTransferStatus)) return undefined;
  return { page: rawPage === null ? 1 : Number(rawPage), ...(rawStatus === null ? {} : { status: rawStatus as CompanyTransferStatus }) };
}

const EARLIER_PARAMETERS: ReadonlySet<string> = new Set(["page", "status"]);
const PAGE_NUMBER = /^[1-9][0-9]{0,5}$/;
/** `page` absent is 1 and `status` absent is every legacy status; any other parameter, or a value outside these, is undefined. */
export function earlierFilterOf(query: URLSearchParams): { status?: LegacyTransferStatus; page: number } | undefined {
  const keys = [...query.keys()];
  if (new Set(keys).size !== keys.length || !keys.every((k) => EARLIER_PARAMETERS.has(k))) return undefined;
  const rawPage = query.get("page"), rawStatus = query.get("status");
  if (rawPage !== null && !PAGE_NUMBER.test(rawPage)) return undefined;
  if (rawStatus !== null && !LEGACY_TRANSFER_STATUSES.includes(rawStatus as LegacyTransferStatus)) return undefined;
  return { page: rawPage === null ? 1 : Number(rawPage), ...(rawStatus === null ? {} : { status: rawStatus as LegacyTransferStatus }) };
}

export const FINANCE_EARLIER_TRANSFERS_PATH = `${FINANCE_TRANSFERS_PATH}/earlier`;
const EARLIER_DETAIL = /^\/finance\/transfers\/earlier\/([1-9][0-9]{0,18})$/;
const DETAIL = /^\/finance\/transfers\/([^/]+)$/;
const LINE_DETAIL = /^\/finance\/transfers\/([^/]+)\/lines\/([^/]+)$/;
/** A-18 transfer actions (finance-transfer-actions-http.ts) as the transfer page offers them. */
export const FINANCE_TRANSFER_ACTION_LABEL: Readonly<Record<FinanceTransferAction, string>> = {
  lock: "Lock the transfer and issue its invoices",
  cancel: "Cancel the transfer",
  payment_sent: "Mark the company's payment as sent",
  payment_received: "Mark the company's payment as received",
  admin_unlock: "Unlock it back to a draft (administrators)",
  admin_revert: "Take it back to locked (administrators)",
};
export const transferActionsHref = (transferId: string) => `${FINANCE_TRANSFERS_PATH}/${encodeURIComponent(transferId)}/actions`;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const detailHref = (id: string) => `${FINANCE_TRANSFERS_PATH}/${encodeURIComponent(id)}`;
const listHref = (filter: { status?: CompanyTransferStatus; page: number }) => {
  const q = new URLSearchParams();
  if (filter.status) q.set("status", filter.status);
  if (filter.page > 1) q.set("page", String(filter.page));
  const s = q.toString();
  return s ? `${FINANCE_TRANSFERS_PATH}?${s}` : FINANCE_TRANSFERS_PATH;
};

/** Legacy's own transfer statuses, in the words the native list uses for the same states. */
const LEGACY_STATUS_NAME: Readonly<Record<LegacyTransferStatus, string>> = { locked: TRANSFER_STATUS_NAME.locked, payment_sent: TRANSFER_STATUS_NAME.payment_sent,
  distributing: TRANSFER_STATUS_NAME.distributing, complete: TRANSFER_STATUS_NAME.complete };
const earlierHref = (filter: { status?: LegacyTransferStatus; page: number }) => {
  const q = new URLSearchParams();
  if (filter.status) q.set("status", filter.status);
  if (filter.page > 1) q.set("page", String(filter.page));
  const s = q.toString();
  return s ? `${FINANCE_EARLIER_TRANSFERS_PATH}?${s}` : FINANCE_EARLIER_TRANSFERS_PATH;
};
const earlierDetailHref = (id: string) => `${FINANCE_EARLIER_TRANSFERS_PATH}/${encodeURIComponent(id)}`;
/** One table row of already escaped cells. */
const row = (...cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
/** Legacy marked a line paid or not; an earlier transfer is never "not paid yet", nothing will pay it here. */
const LEGACY_PAID = { true: "Paid", false: "Not paid" } as const;
const FROM_OLD_SYSTEM = "Imported from the old system as it recorded them. They are read only: no bank file, payment or invoice can be made from them here.";

function earlierListHtml(result: FinanceLegacyTransferPage, status: LegacyTransferStatus | undefined): string {
  const filters = [`<a href="${FINANCE_EARLIER_TRANSFERS_PATH}"${status ? "" : ' aria-current="page"'}>All</a>`,
    ...LEGACY_TRANSFER_STATUSES.map((s) => `<a href="${esc(earlierHref({ status: s, page: 1 }))}"${status === s ? ' aria-current="page"' : ""}>${esc(LEGACY_STATUS_NAME[s])}</a>`)].join(" · ");
  const rows = result.transfers.map((t) => row(`<a href="${esc(earlierDetailHref(t.legacyTransferId))}">${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}</a>`,
    esc(t.companyName), String(t.personCount), `${esc(t.currencyCode)} ${esc(t.companyTotal)}`, esc(LEGACY_STATUS_NAME[t.status]))).join("");
  const nav = [result.page > 1 ? `<a href="${esc(earlierHref({ ...(status ? { status } : {}), page: result.page - 1 }))}">Newer</a>` : "",
    result.more ? `<a href="${esc(earlierHref({ ...(status ? { status } : {}), page: result.page + 1 }))}">Older</a>` : ""].filter(Boolean).join(" ");
  return `<main><h1>Earlier transfers</h1><p>Salary transfers made before StudentHub moved to this system, newest period first. ${esc(FROM_OLD_SYSTEM)}</p><p>${filters}</p>${result.transfers.length
    ? `<table><thead><tr><th>Period</th><th>Company</th><th>People</th><th>Amount</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
    : "<p>No earlier transfers here.</p>"}${nav ? `<p>${nav}</p>` : ""}<p><a href="${FINANCE_TRANSFERS_PATH}">Transfers</a></p></main>`;
}

function earlierDetailHtml(t: FinanceLegacyTransferDetail): string {
  const rows = t.lines.map((l) => row(esc(l.personName), esc(l.storeName), esc(l.companyName), `${esc(t.currencyCode)} ${esc(l.candidateTotal)}`,
    `${esc(t.currencyCode)} ${esc(l.companyTotal)}`, LEGACY_PAID[String(l.paid) as "true" | "false"]).replace("<tr>", `<tr id="line-${esc(l.legacyLineId)}">`)).join("");
  const children = t.children.length ? `<p>Split with ${t.children.map((c) => `${esc(c.companyName)} (${esc(LEGACY_STATUS_NAME[c.status])})`).join(", ")}.</p>` : "";
  return `<main><h1>Earlier transfer</h1><p>${esc(t.companyName)}, ${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}. ${esc(LEGACY_STATUS_NAME[t.status])}.</p>`
    + `<p>Billed to the company: ${esc(t.currencyCode)} ${esc(t.companyTotal)}. Salaries for ${t.personCount} ${t.personCount === 1 ? "person" : "people"}: ${esc(t.currencyCode)} ${esc(t.candidateTotal)}, `
    + `${t.lineCount} ${t.lineCount === 1 ? "line" : "lines"}.</p>${children}<p>${esc(FROM_OLD_SYSTEM)}</p>`
    + (t.lines.length ? `<table><thead><tr><th>Person</th><th>Store</th><th>Company</th><th>Salary</th><th>Billed</th><th>Paid</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>This transfer has no lines.</p>")
    + `<p><a href="${FINANCE_EARLIER_TRANSFERS_PATH}">All earlier transfers</a></p></main>`;
}

function listHtml(result: FinanceTransferPage, status: CompanyTransferStatus | undefined): string {
  const filters = [`<a href="${FINANCE_TRANSFERS_PATH}"${status ? "" : ' aria-current="page"'}>All</a>`,
    ...FINANCE_TRANSFER_STATUSES.map((s) => `<a href="${esc(listHref({ status: s, page: 1 }))}"${status === s ? ' aria-current="page"' : ""}>${esc(TRANSFER_STATUS_NAME[s])}</a>`)].join(" · ");
  const rows = result.transfers.map((t) => `<tr><td><a href="${esc(detailHref(t.transferId))}">${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}</a></td>`
    + `<td>${esc(t.companyName)}</td><td>${t.personCount}</td><td>${esc(t.currencyCode)} ${esc(t.companyTotal)}</td><td>${esc(transferStatus(t.status, t.paymentReceivedOn))}</td></tr>`).join("");
  const nav = [result.page > 1 ? `<a href="${esc(listHref({ ...(status ? { status } : {}), page: result.page - 1 }))}">Newer</a>` : "",
    result.more ? `<a href="${esc(listHref({ ...(status ? { status } : {}), page: result.page + 1 }))}">Older</a>` : ""].filter(Boolean).join(" ");
  return `<main><h1>Transfers</h1><p>Salary transfers of every company, newest period first.</p><p>${filters}</p>${result.transfers.length
    ? `<table><thead><tr><th>Period</th><th>Company</th><th>People</th><th>Amount</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
    : "<p>No transfers here.</p>"}${nav ? `<p>${nav}</p>` : ""}<p><a href="${FINANCE_EARLIER_TRANSFERS_PATH}">Earlier transfers (from the old system)</a> · <a href="${BANK_RESULTS_PATH}">Bank result files</a></p></main>`;
}

function detailHtml(t: FinanceTransferDetail, actions?: { readonly status: string; readonly version: number; readonly actions: readonly FinanceTransferAction[] } | null): string {
  const rows = t.lines.map((l) => `<tr id="line-${esc(l.lineId)}"><td>${esc(l.personName)}</td><td>${esc(l.storeName)}</td><td>${esc(t.currencyCode)} ${esc(l.candidateTotal)}</td>`
    + `<td>${esc(t.currencyCode)} ${esc(l.companyTotal)}</td><td>${l.paid ? "Paid" : "Not paid yet"}</td></tr>`).join("");
  return `<main><h1>Transfer</h1><p>${esc(t.companyName)}, ${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}. ${esc(transferStatus(t.status, t.paymentReceivedOn))}.</p>`
    + `<p>Billed to the company: ${esc(t.currencyCode)} ${esc(t.companyTotal)}. Salaries for ${t.personCount} ${t.personCount === 1 ? "person" : "people"}: ${esc(t.currencyCode)} ${esc(t.candidateTotal)}. `
    + `Paid so far: ${esc(t.currencyCode)} ${esc(t.paidTotal)}, ${t.paidCount} of ${t.lineCount} ${t.lineCount === 1 ? "line" : "lines"}.</p>`
    + (t.lines.length ? `<table><thead><tr><th>Person</th><th>Store</th><th>Salary</th><th>Billed</th><th>Paid</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>This transfer has no lines yet.</p>")
    // The actions are read apart from the transfer: when it changed in between (a status, or lines added to the same draft),
    // no form is offered for a transfer the page doesn't show.
    + (!actions ? "" : actions.status === t.status && actions.version === t.version ? transferActionForms(t.transferId, actions.version, actions.actions)
      : `<p>This transfer changed while the page was loading. <a href="${esc(detailHref(t.transferId))}">Reload it</a> to see what you can do.</p>`)
    + `<p><a href="${esc(`${BANK_RESULTS_PATH}/transfers/${encodeURIComponent(t.transferId)}`)}">Bank payments for this transfer</a></p>`
    + `<p><a href="${FINANCE_TRANSFERS_PATH}">All transfers</a></p></main>`;
}

/** The forms the transfer page shows for the actions the viewer may take now; empty when none. */
export function transferActionForms(transferId: string, version: number, actions: readonly FinanceTransferAction[]): string {
  if (!actions.length) return "";
  return `<section><h2>Actions</h2>${actions.map((action) => `<form method="post" action="${esc(transferActionsHref(transferId))}">`
    + `<input type="hidden" name="action" value="${esc(action)}"><input type="hidden" name="version" value="${version}">`
    + `<button>${esc(FINANCE_TRANSFER_ACTION_LABEL[action])}</button></form>`).join("")}</section>`;
}

function lineIdOf(segment: string): string | undefined {
  let id: string;
  try { id = decodeURIComponent(segment); } catch { return undefined; }
  return /^[A-Za-z0-9._:-]{1,256}$/.test(id) ? id : undefined;
}

function lineDetailHtml(t: FinanceTransferDetail, line: FinanceTransferLine): string {
  const transfer = detailHref(t.transferId);
  const bankPayments = `${BANK_RESULTS_PATH}/transfers/${encodeURIComponent(t.transferId)}`;
  return `<main><h1>${esc(line.personName)}</h1><p>${esc(t.companyName)}, ${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}.</p>`
    + `<dl><dt>Store</dt><dd>${esc(line.storeName)}</dd><dt>Salary</dt><dd>${esc(t.currencyCode)} ${esc(line.candidateTotal)}</dd>`
    + `<dt>Billed to the company</dt><dd>${esc(t.currencyCode)} ${esc(line.companyTotal)}</dd><dt>Payment</dt><dd>${line.paid ? "Paid" : "Not paid yet"}</dd></dl>`
    + `<p><a href="${esc(transfer)}">Back to transfer</a> · <a href="${esc(bankPayments)}">Bank payments for this transfer</a></p></main>`;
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

export async function handleFinanceTransfers(req: IncomingMessage, res: ServerResponse, service: FinanceTransfersHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  const earlierList = path === FINANCE_EARLIER_TRANSFERS_PATH, earlierDetail = EARLIER_DETAIL.exec(path);
  const earlier = earlierList || earlierDetail !== null || path.startsWith(`${FINANCE_EARLIER_TRANSFERS_PATH}/`);
  const list = path === FINANCE_TRANSFERS_PATH, detail = list || earlier ? null : DETAIL.exec(path);
  const lineDetail = list || detail || earlier ? null : LINE_DETAIL.exec(path);
  if (!list && !detail && !lineDetail && !path.startsWith(`${FINANCE_TRANSFERS_PATH}/`)) return false;
  req.resume();
  try {
    if (!service) return reply(req, res, 503, "transfers_unavailable", "Transfers unavailable", "Transfers are not available right now.");
    if (!list && !detail && !lineDetail && !earlierList && !earlierDetail) return notFound(req, res);
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to see transfers.");
    if (earlierList) {
      const filter = earlierFilterOf(url.searchParams);
      if (!filter) return notFound(req, res);
      const result = await service.earlier(viewer, filter);
      if (result === undefined) return reply(req, res, 503, "transfers_unavailable", "Transfers unavailable", "Transfers are not available right now.");
      if (!result) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, result);
      writeHtml(res, 200, pageDocument("Earlier transfers", earlierListHtml(result, filter.status)), { "cache-control": "no-store" }); return true;
    }
    if (earlierDetail) {
      if ([...url.searchParams.keys()].length) return notFound(req, res);
      const result = await service.earlierTransfer(viewer, earlierDetail[1]!);
      if (result === undefined) return reply(req, res, 503, "transfers_unavailable", "Transfers unavailable", "Transfers are not available right now.");
      if (!result) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, result);
      writeHtml(res, 200, pageDocument("Earlier transfer", earlierDetailHtml(result)), { "cache-control": "no-store" }); return true;
    }
    if (list) {
      const filter = filterOf(url.searchParams);
      if (!filter) return notFound(req, res);
      const result = await service.list(viewer, filter);
      if (!result) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, result);
      writeHtml(res, 200, pageDocument("Transfers", listHtml(result, filter.status)), { "cache-control": "no-store" }); return true;
    }
    if (detail) {
      const id = transferIdOf(detail[1]!);
      if (id === undefined) return notFound(req, res);
      const result = await service.transfer(viewer, id);
      if (!result) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, result);
      writeHtml(res, 200, pageDocument("Transfer", detailHtml(result, await service.actions(viewer, id))), { "cache-control": "no-store" }); return true;
    }
    const id = transferIdOf(lineDetail![1]!);
    const lineId = lineIdOf(lineDetail![2]!);
    if (id === undefined || lineId === undefined) return notFound(req, res);
    const result = await service.transfer(viewer, id);
    if (!result) return notFound(req, res);
    const line = result.lines.find((candidate) => candidate.lineId === lineId);
    if (!line) return notFound(req, res);
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { transfer: {
      transferId: result.transferId, orgId: result.orgId, companyName: result.companyName,
      periodStart: result.periodStart, periodEnd: result.periodEnd, currencyCode: result.currencyCode, status: result.status,
    }, line });
    writeHtml(res, 200, pageDocument(line.personName, lineDetailHtml(result, line)), { "cache-control": "no-store" }); return true;
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "transfers_unavailable", "Transfers unavailable", "Transfers are not available right now.");
    res.destroy(); return true;
  }
}
