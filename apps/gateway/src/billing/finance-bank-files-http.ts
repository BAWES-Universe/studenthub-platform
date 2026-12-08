import type { IncomingMessage, ServerResponse } from "node:http";
import type { BankFileManifestSummary, BankFileManifestSummaryPage, BankFileVoidReason, CompanyTransferEntry, CompanyTransferStatus, FinanceTransferPage } from "@studenthub/db/billing";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { BANK_RESULTS_PATH, transferIdOf } from "./bank-results-http.js";
import { FINANCE_TRANSFERS_PATH, type FinanceTransfersHttp } from "./finance-transfers-http.js";

/**
 * Finance bank files (matrix A-19; legacy admin payables, transfer files and bank advice), first slice. Read only.
 *
 * GET /finance/bank-files lists the salary transfers a bank file is for, by stage: locked and waiting for a bank
 * file (the default), sent to the bank, or received and being paid out. 100 a page, newest period first
 * (`?stage=sent&page=2`). Each transfer links to its lines and to its bank payments, and the page links to the
 * bank result files.
 *
 * GET /finance/bank-files/transfers/<id> shows a transfer's prepared bank file manifests, newest first, 20 a page
 * (`?after=<batch id>` continues after the last one shown): when each was prepared (Kuwait time), at which transfer version, its line count, total and digest, whether it was voided and why, whether
 * its payees are frozen and its file facts (format, serial, effective date) set. It shows no line, person, account
 * number or name. A deleted transfer's manifests stay readable here by its id, as history, and the page says the
 * transfer was deleted; the lists above leave deleted transfers out. Nothing on it prepares, voids or freezes anything.
 *
 * Making, downloading or sending a bank file is not here: the bank file contract (docs/parity/bank-file-contract,
 * section 6) needs an immutable prepared file bound to the transfer's locked lines before any bytes are offered,
 * and each bank's format and the approval steps are still unconfirmed. The page says so instead of offering it.
 *
 * Access is exactly A-18's: StudentHub's own finance users through the central finance gate, only the companies
 * the per-company rule admits. Everyone else, a company's own finance users included, gets not found.
 */
export const FINANCE_BANK_FILES_PATH = "/finance/bank-files";

export const BANK_FILE_STAGES = Object.freeze(["waiting", "sent", "paying"] as const);
export type BankFileStage = (typeof BANK_FILE_STAGES)[number];
const STAGE_STATUS: Readonly<Record<BankFileStage, CompanyTransferStatus>> = Object.freeze({ waiting: "locked", sent: "payment_sent", paying: "distributing" });
const STAGE_NAME: Readonly<Record<BankFileStage, string>> = Object.freeze({ waiting: "Waiting for a bank file", sent: "Sent to the bank", paying: "Received, paying salaries" });

/** `stage` absent is waiting and `page` absent is 1; any other parameter, a repeated one, or a value outside these is undefined. */
export function bankFileFilterOf(query: URLSearchParams): { stage: BankFileStage; page: number } | undefined {
  const keys = [...query.keys()];
  if (new Set(keys).size !== keys.length || keys.some((k) => k !== "page" && k !== "stage")) return undefined;
  const rawPage = query.get("page"), rawStage = query.get("stage");
  if (rawPage !== null && !/^[1-9][0-9]{0,5}$/.test(rawPage)) return undefined;
  if (rawStage !== null && !(BANK_FILE_STAGES as readonly string[]).includes(rawStage)) return undefined;
  return { stage: (rawStage ?? "waiting") as BankFileStage, page: rawPage === null ? 1 : Number(rawPage) };
}

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** No query is the newest page; `after` alone, a batch id, continues after that manifest. Anything else is undefined. */
export function preparedCursorOf(query: URLSearchParams): { after: string | undefined } | undefined {
  const keys = [...query.keys()];
  if (keys.length > 1 || keys.some((k) => k !== "after")) return undefined;
  const raw = query.get("after");
  if (raw === null) return { after: undefined };
  return BATCH_ID.test(raw) ? { after: raw } : undefined;
}

const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const listHref = (filter: { stage: BankFileStage; page: number }) => {
  const q = new URLSearchParams();
  if (filter.stage !== "waiting") q.set("stage", filter.stage);
  if (filter.page > 1) q.set("page", String(filter.page));
  const s = q.toString();
  return s ? `${FINANCE_BANK_FILES_PATH}?${s}` : FINANCE_BANK_FILES_PATH;
};

const preparedHref = (transferId: string) => `${FINANCE_BANK_FILES_PATH}/transfers/${encodeURIComponent(transferId)}`;

function row(t: CompanyTransferEntry): string {
  const id = encodeURIComponent(t.transferId);
  return `<tr><td><a href="${esc(`${FINANCE_TRANSFERS_PATH}/${id}`)}">${esc(longDate(t.periodStart))} to ${esc(longDate(t.periodEnd))}</a></td><td>${esc(t.companyName)}</td>`
    + `<td>${t.personCount}</td><td>${t.lineCount}</td><td>${esc(t.currencyCode)}</td><td><a href="${esc(`${BANK_RESULTS_PATH}/transfers/${id}`)}">Bank payments</a></td>`
    + `<td><a href="${esc(preparedHref(t.transferId))}">Prepared files</a></td></tr>`;
}

const VOID_REASON: Readonly<Record<BankFileVoidReason, string>> = Object.freeze({ transfer_changed: "the transfer changed", prepared_in_error: "prepared in error" });
const KUWAIT_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuwait", dateStyle: "long", timeStyle: "short" });
/** An instant as Kuwait date and time: a file prepared at 22:00 UTC is prepared the next day in Kuwait. */
const when = (iso: string) => esc(KUWAIT_TIME.format(new Date(iso)));

function manifestRow(m: BankFileManifestSummary): string {
  const state = m.voided ? `Voided on ${when(m.voided.at)}: ${esc(VOID_REASON[m.voided.reason])}` : "Live";
  const payees = m.payees ? `Frozen on ${when(m.payees.frozenAt)} (${m.payees.payeeCount})` : "Not frozen";
  const facts = m.facts ? `${esc(m.facts.formatId)} ${esc(m.facts.formatVersion)}, serial ${m.facts.serial}, effective ${esc(longDate(m.facts.effectiveDate))}` : "Not set";
  return `<tr><td>${when(m.preparedAt)}</td><td>${m.transferVersion}</td><td>${m.lineCount}</td><td>${esc(m.candidateTotal)} ${esc(m.currencyCode)}</td>`
    + `<td><code>${esc(m.manifestSha256.slice(0, 12))}</code></td><td>${state}</td><td>${payees}</td><td>${facts}</td></tr>`;
}

const afterHref = (transferId: string, after: string) => `${preparedHref(transferId)}?after=${encodeURIComponent(after)}`;

function manifestsHtml(transferId: string, result: BankFileManifestSummaryPage, continued: boolean): string {
  const nav = [continued ? `<a href="${esc(preparedHref(transferId))}">Newest</a>` : "",
    result.next ? `<a href="${esc(afterHref(transferId, result.next))}">Older</a>` : ""].filter(Boolean).join(" ");
  return `<main><h1>Prepared bank files</h1>`
    + (result.transferDeleted ? "<p><strong>This transfer was deleted.</strong> Its prepared files are kept here as history.</p>" : "")
    + `<p>Each prepared file fixes, once, which lines of the transfer it pays and the total. Times are Kuwait time. `
    + `Preparing, voiding and freezing aren't switched on here yet, and no file can be made until each bank's format is confirmed.</p>`
    + (result.manifests.length
      ? `<table><caption>Prepared files, newest first</caption><thead><tr><th>Prepared</th><th>Transfer version</th><th>Lines</th><th>Total</th><th>Digest</th>`
        + `<th>State</th><th>Payees</th><th>File facts</th></tr></thead><tbody>${result.manifests.map(manifestRow).join("")}</tbody></table>`
      : continued ? "<p>No more prepared files.</p>" : "<p>No file has been prepared for this transfer.</p>")
    + `${nav ? `<p>${nav}</p>` : ""}<p><a href="${esc(`${FINANCE_TRANSFERS_PATH}/${encodeURIComponent(transferId)}`)}">The transfer</a> · <a href="${FINANCE_BANK_FILES_PATH}">Bank files</a></p></main>`;
}

function listHtml(result: FinanceTransferPage, stage: BankFileStage): string {
  const tabs = BANK_FILE_STAGES.map((s) => `<a href="${esc(listHref({ stage: s, page: 1 }))}"${s === stage ? ' aria-current="page"' : ""}>${esc(STAGE_NAME[s])}</a>`).join(" · ");
  const nav = [result.page > 1 ? `<a href="${esc(listHref({ stage, page: result.page - 1 }))}">Newer</a>` : "",
    result.more ? `<a href="${esc(listHref({ stage, page: result.page + 1 }))}">Older</a>` : ""].filter(Boolean).join(" ");
  return `<main><h1>Bank files</h1><p>Salary transfers by where their bank file stands, newest period first.</p><p>${tabs}</p>`
    + `<p>Making and downloading a bank file isn't switched on yet: each bank's file format and the approval steps still need to be confirmed. `
    + `Until then, a transfer's lines and amounts are on its transfer page.</p>`
    + (result.transfers.length
      ? `<table><caption>${esc(STAGE_NAME[stage])}</caption><thead><tr><th>Period</th><th>Company</th><th>People</th><th>Lines</th><th>Currency</th><th>Bank</th><th>Prepared</th></tr></thead><tbody>${result.transfers.map(row).join("")}</tbody></table>`
      : "<p>No transfers here.</p>")
    + `${nav ? `<p>${nav}</p>` : ""}<p><a href="${BANK_RESULTS_PATH}">Bank result files</a> · <a href="${FINANCE_TRANSFERS_PATH}">All transfers</a></p></main>`;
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

/** Handles /finance/bank-files and anything under it (not found); false for any other path. */
export async function handleFinanceBankFiles(req: IncomingMessage, res: ServerResponse, service: FinanceTransfersHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  if (path !== FINANCE_BANK_FILES_PATH && !path.startsWith(`${FINANCE_BANK_FILES_PATH}/`)) return false;
  req.resume();
  try {
    if (!service) return reply(req, res, 503, "bank_files_unavailable", "Bank files unavailable", "Bank files are not available right now.");
    const sub = /^\/finance\/bank-files\/transfers\/([^/]+)$/.exec(path);
    const transferId = sub ? transferIdOf(sub[1]!) : undefined;
    if (path !== FINANCE_BANK_FILES_PATH && !transferId) return notFound(req, res);
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to see bank files.");
    if (transferId) {
      const cursor = preparedCursorOf(url.searchParams);
      if (!cursor) return notFound(req, res);
      const result = await service.manifests(viewer, transferId, cursor.after);
      if (!result) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, { transferId, ...result });
      writeHtml(res, 200, pageDocument("Prepared bank files", manifestsHtml(transferId, result, cursor.after !== undefined)), { "cache-control": "no-store" }); return true;
    }
    const filter = bankFileFilterOf(url.searchParams);
    if (!filter) return notFound(req, res);
    const result = await service.list(viewer, { status: STAGE_STATUS[filter.stage], page: filter.page });
    if (!result) return notFound(req, res);
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { stage: filter.stage, ...result });
    writeHtml(res, 200, pageDocument("Bank files", listHtml(result, filter.stage)), { "cache-control": "no-store" }); return true;
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "bank_files_unavailable", "Bank files unavailable", "Bank files are not available right now.");
    res.destroy(); return true;
  }
}
