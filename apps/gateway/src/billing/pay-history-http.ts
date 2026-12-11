import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { LegacyPayHistoryPage, PayHistoryDetail, PayHistoryPage } from "@studenthub/db/billing";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * F4.9 own pay history (legacy candidate `AccountController::actionSalary` and `actionSalaryDetail`).
 *
 * GET /pay lists the signed-in person's paid pay lines, newest first, ten to a page (`?page=n`).
 * GET /pay/<lineId> is one of them. Each person reads only their own lines; anyone else's line,
 * an unpaid one and a missing one are the same not found. Only the candidate's side is shown.
 *
 * Pay received in the previous system (the imported legacy pay history) shows below, in its own labelled section with
 * its own pager (`?legacy=n`), when the reads offer it. It is never merged into the native list, counts or pager, it has
 * no detail page, and the JSON list carries it only when asked for with `?legacy=n`. It is optional: when its read
 * fails, native pay still shows, with the earlier pay marked temporarily unavailable (never as no history), and JSON
 * that asked for it carries `legacy: { error: "legacy_pay_history_unavailable" }` beside the native page. A slow read
 * counts as unavailable too: the response waits up to `LEGACY_READ_WAIT_MS` (two seconds) for it, then shows native pay
 * with the earlier pay marked unavailable. That bounds the response only: the abandoned legacy query is not cancelled and
 * keeps its connection from the reader pool that native pay shares, so the database side must be bounded too before
 * the earlier pay is switched on.
 */
export interface PayHistoryReads {
  list(personId: string, page: number): Promise<PayHistoryPage>;
  detail(personId: string, lineId: string): Promise<PayHistoryDetail | null>;
  legacyList?(personId: string, page: number): Promise<LegacyPayHistoryPage>;
}
export interface PayHistoryHttp {
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  list(viewer: string, page: number): Promise<PayHistoryPage>;
  detail(viewer: string, lineId: string): Promise<PayHistoryDetail | null>;
  /** The viewer's pay from the previous system; undefined where the legacy history isn't wired. */
  legacyList?(viewer: string, page: number): Promise<LegacyPayHistoryPage>;
}

export function createPayHistoryHttp(ports: { sessions: Pick<SessionStore, "get">; reads: PayHistoryReads }): PayHistoryHttp {
  return {
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    list: (viewer, page) => ports.reads.list(viewer, page),
    detail: (viewer, lineId) => ports.reads.detail(viewer, lineId),
    ...(ports.reads.legacyList ? { legacyList: (viewer: string, page: number) => ports.reads.legacyList!(viewer, page) } : {}),
  };
}

export const PAY_HISTORY_PATH = "/pay";
/** The longest the list waits for the earlier pay before showing it as temporarily unavailable. */
export const LEGACY_READ_WAIT_MS = 2000;

/** The earlier pay read, or "unavailable" when it fails or takes longer than `waitMs`. */
function legacyWithin(read: Promise<LegacyPayHistoryPage>, waitMs: number): Promise<LegacyPayHistoryPage | "unavailable"> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"unavailable">(resolve => { timer = setTimeout(() => resolve("unavailable"), waitMs); });
  return Promise.race([read.catch((): "unavailable" => "unavailable"), late]).finally(() => clearTimeout(timer));
}
const LIST = /^\/pay\/?$/, DETAIL = /^\/pay\/([^/]+)$/;
const LINE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PAGE = /^[1-9][0-9]{0,5}$/;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function cookie(header: string | undefined): string | undefined {
  for (const item of header?.split(";") ?? []) {
    const [key, ...parts] = item.trim().split("="); const value = parts.join("=");
    if (key === "__Host-studenthub_session" && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return undefined;
}
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, error: string, title: string, message: string): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p></main>`), { "cache-control": "no-store" }); return true; }
  return json(res, status, { error });
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, "not_found", "Not found", "The page could not be found.");
const period = (e: { periodStart: string; periodEnd: string }) => `${longDate(e.periodStart)} to ${longDate(e.periodEnd)}`;

/** A pager link: the pager's own page always, the other pager's only where it has moved off its first page. */
const nativeLink = (page: number, legacy: number | null) => `${PAY_HISTORY_PATH}?page=${page}${legacy !== null && legacy > 1 ? `&amp;legacy=${legacy}` : ""}`;
const legacyLink = (page: number, legacy: number) => `${PAY_HISTORY_PATH}?${page > 1 ? `page=${page}&amp;` : ""}legacy=${legacy}`;

const LEGACY_HEADING = `<section aria-labelledby="legacy-pay"><h2 id="legacy-pay">Earlier pay (from the previous system)</h2>`;
/** The earlier pay as read, "unavailable" when its read failed, or null when it isn't wired or wasn't read. */
type LegacyState = LegacyPayHistoryPage | "unavailable" | null;

function legacyHtml(legacy: LegacyPayHistoryPage | "unavailable", page: number): string {
  if (legacy === "unavailable") return `${LEGACY_HEADING}<p role="status">Earlier pay is temporarily unavailable. Please try again later.</p></section>`;
  if (legacy.total === 0) return "";
  const rows = legacy.entries.map(e => `<tr><td>${esc(period(e))}</td><td>${esc(e.companyName)}</td><td>${esc(e.storeName)}</td>`
    + `<td>${esc(e.currencyCode)} ${esc(e.total)}</td><td>Recorded as paid</td></tr>`).join("");
  const nav = [legacy.page > 1 ? `<a href="${legacyLink(page, legacy.page - 1)}">Newer</a>` : "", legacy.page < legacy.pageCount ? `<a href="${legacyLink(page, legacy.page + 1)}">Older</a>` : ""]
    .filter(Boolean).join(" ");
  const body = legacy.entries.length
    ? `<table><thead><tr><th>Period</th><th>Company</th><th>Store</th><th>Amount</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
      + `<p>Page ${legacy.page} of ${legacy.pageCount}</p>${nav ? `<nav>${nav}</nav>` : ""}`
    : `<p>There is no earlier pay on page ${legacy.page}.</p><nav><a href="${PAY_HISTORY_PATH}">Back to my pay</a></nav>`;
  return `${LEGACY_HEADING}<p>Pay you received before StudentHub moved to this system, as the previous system recorded it.</p>${body}</section>`;
}

function listHtml(page: PayHistoryPage, legacy: LegacyState = null, legacyPage: number | null = null): string {
  const rows = page.entries.map(e => `<tr><td>${esc(period(e))}</td><td>${esc(e.companyName)}</td><td>${esc(e.storeName)}</td>`
    + `<td>${esc(e.currencyCode)} ${esc(e.total)}</td><td>Paid</td><td><a href="${esc(`${PAY_HISTORY_PATH}/${encodeURIComponent(e.lineId)}`)}">Details</a></td></tr>`).join("");
  const keep = legacy ? legacyPage : null;
  const nav = [page.page > 1 ? `<a href="${nativeLink(page.page - 1, keep)}">Newer</a>` : "", page.page < page.pageCount ? `<a href="${nativeLink(page.page + 1, keep)}">Older</a>` : ""]
    .filter(Boolean).join(" ");
  // A page past the end keeps its way back: only an empty history says there is nothing at all.
  const body = page.entries.length
    ? `<table><thead><tr><th>Period</th><th>Company</th><th>Store</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      + `<p>Page ${page.page} of ${page.pageCount}</p>${nav ? `<nav>${nav}</nav>` : ""}`
    : page.total === 0
      ? legacy === "unavailable" || (legacy && legacy.total > 0) ? "<p>No pay has been received in this system yet.</p>" : "<p>No pay has been received yet.</p>"
      : `<p>There is no pay on page ${page.page}.</p><nav><a href="${PAY_HISTORY_PATH}">Back to my pay</a></nav>`;
  return `<main><h1>My pay</h1><p>Pay you have received, newest first.</p>${body}${legacy ? legacyHtml(legacy, page.page) : ""}</main>`;
}
function detailHtml(d: PayHistoryDetail): string {
  const worked = d.worked ? `<dt>Hours worked</dt><dd>${esc(d.worked.hours)} h ${d.worked.minutes} min</dd><dt>Hourly rate</dt><dd>${esc(d.currencyCode)} ${esc(d.worked.hourlyRate)}</dd>` : "";
  return `<main><h1>Pay details</h1><dl><dt>Period</dt><dd>${esc(period(d))}</dd><dt>Company</dt><dd>${esc(d.companyName)}</dd><dt>Store</dt><dd>${esc(d.storeName)}</dd>`
    + `${worked}<dt>Amount</dt><dd>${esc(d.currencyCode)} ${esc(d.total)}</dd><dt>Status</dt><dd>Paid</dd></dl><p><a href="${PAY_HISTORY_PATH}">Back to my pay</a></p></main>`;
}

/** Handles the pay history paths; false for any other path. */
export async function handlePayHistory(req: IncomingMessage, res: ServerResponse, service: PayHistoryHttp | undefined, options: { legacyWaitMs?: number } = {}): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const list = LIST.test(url.pathname), detail = DETAIL.exec(url.pathname);
  if (!list && !detail) return false;
  req.resume();
  try {
    if (!service) return reply(req, res, 503, "pay_history_unavailable", "Pay unavailable", "Your pay history is not available right now.");
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    const viewer = await service.viewer(cookie(req.headers.cookie));
    if (!viewer) return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to see your pay.");
    if (detail) {
      let lineId: string;
      try { lineId = decodeURIComponent(detail[1]!); } catch { return notFound(req, res); }
      if (!LINE_ID.test(lineId)) return notFound(req, res);
      const line = await service.detail(viewer, lineId);
      if (!line) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, line);
      writeHtml(res, 200, pageDocument("Pay details", detailHtml(line)), { "cache-control": "no-store" });
      return true;
    }
    const raw = url.searchParams.get("page"), rawLegacy = url.searchParams.get("legacy");
    if (raw !== null && !PAGE.test(raw)) return notFound(req, res);
    if (rawLegacy !== null && (!PAGE.test(rawLegacy) || !service.legacyList)) return notFound(req, res);
    const html = wantsHtml(req.headers.accept);
    const legacyPage = rawLegacy === null ? 1 : Number(rawLegacy);
    const [page, legacy] = await Promise.all([
      service.list(viewer, raw === null ? 1 : Number(raw)),
      // The page shows the earlier pay whenever it is wired; JSON carries it only when asked for, so its shape is unchanged.
      // The earlier pay is optional: a failed read never takes native pay down, and a slow one delays it by two seconds at most.
      service.legacyList && (html || rawLegacy !== null)
        ? legacyWithin(service.legacyList(viewer, legacyPage), options.legacyWaitMs ?? LEGACY_READ_WAIT_MS) : Promise.resolve<LegacyState>(null),
    ]);
    if (!html) return json(res, 200, legacy === "unavailable" ? { ...page, legacy: { error: "legacy_pay_history_unavailable" } } : legacy ? { ...page, legacy } : page);
    writeHtml(res, 200, pageDocument("My pay", listHtml(page, legacy, legacyPage)), { "cache-control": "no-store" });
    return true;
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "pay_history_unavailable", "Pay unavailable", "Your pay history is not available right now.");
    res.destroy(); return true;
  }
}
