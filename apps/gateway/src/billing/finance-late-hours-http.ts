import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { LateHours, LateHoursDecision } from "@studenthub/db/billing";
import { sameOrigin, sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { FINANCE_GENERATE_PATH } from "./finance-generate-http.js";

/**
 * Late hours (matrix A-18, the F2 prior-period exception): hours approved in a period after it was generated, which
 * no line pays. Every Generate of the company holds on them (`late_hours_after_generation`) until Finance records,
 * once per session lineage, what became of them.
 *
 * GET /finance/generate/late?company=<id> lists the company's late hours: person, contract, the claimed period,
 * the session's day and length.
 * POST /finance/generate/late (`company`, `root`, `command`, and either `line`, the id of a line Finance added for
 * that person at that company, or `reason`, why they are waived) records it. The same `command` replays.
 *
 * Access is A-18's write rule, decided by the store on its own transaction: StudentHub's finance users, only the
 * companies they settle. Everyone else gets not found. Posts must come from the gateway origin.
 */
export const FINANCE_LATE_HOURS_PATH = `${FINANCE_GENERATE_PATH}/late`;
export interface FinanceLateHoursPorts {
  list(viewer: string, companyId: string): Promise<readonly LateHours[] | null>;
  decide(viewer: string, companyId: string, input: { readonly rootId: string; readonly command: string } &
    ({ readonly kind: "paid"; readonly lineId: string } | { readonly kind: "waived"; readonly reason: string })): Promise<LateHoursDecision>;
}
export interface FinanceLateHoursHttp extends FinanceLateHoursPorts {
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  readonly origin: string | undefined;
}
export function createFinanceLateHoursHttp(ports: FinanceLateHoursPorts & { sessions: Pick<SessionStore, "get">; origin: string | undefined }): FinanceLateHoursHttp {
  return {
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    origin: ports.origin || undefined,
    list: (viewer, company) => ports.list(viewer, company),
    decide: (viewer, company, input) => ports.decide(viewer, company, input),
  };
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, error: string, title: string, message: string): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="${FINANCE_GENERATE_PATH}">Generate a transfer</a></p></main>`), { "cache-control": "no-store" }); return true; }
  return json(res, status, { error });
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, "not_found", "Not found", "The page could not be found.");
const MESSAGES: Readonly<Record<string, [number, string]>> = Object.freeze({
  invalid_input: [400, "Give the session, and either the line that pays it or why it is waived."],
  not_late: [409, "These hours are not late, or were already settled."],
  invalid_line: [409, "That line is not one Finance added for this person at this company."],
  command_conflict: [409, "This form was already used for something else. Reload the page."],
});
async function body(req: IncomingMessage, limit = 4096): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > limit) { req.resume(); return undefined; }
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) { const b = Buffer.from(c); if ((n += b.length) > limit) { req.resume(); return undefined; } chunks.push(b); }
  return Buffer.concat(chunks).toString("utf8");
}
/** A form or a JSON object of strings: `company`, `root`, `command`, and exactly one of `line` or `reason`. */
function decisionOf(text: string | undefined, type: string | undefined): Record<string, string> | undefined {
  if (text === undefined) return undefined;
  let entries: [string, unknown][];
  if (type?.startsWith("application/x-www-form-urlencoded")) entries = [...new URLSearchParams(text)];
  else if (type?.startsWith("application/json")) {
    try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) return undefined; entries = Object.entries(v); } catch { return undefined; }
  } else return undefined;
  const keys = entries.map(([k]) => k);
  if (new Set(keys).size !== keys.length || entries.some(([, v]) => typeof v !== "string")) return undefined;
  const allowed = ["company", "root", "command", "line", "reason"];
  if (keys.some((k) => !allowed.includes(k)) || !["company", "root", "command"].every((k) => keys.includes(k)) || keys.includes("line") === keys.includes("reason")) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}
const hours = (seconds: number) => `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
function listHtml(companyId: string, late: readonly LateHours[]): string {
  return `<main><h1>Late hours</h1><p>Hours approved in a period after it was generated. No line pays them, and no transfer of this company can be generated until each one is recorded as paid by a line you added, or waived.</p>`
    + (late.length ? `<table><thead><tr><th>Person</th><th>Period</th><th>Day</th><th>Hours</th><th>Session</th></tr></thead><tbody>${late.map((l) =>
      `<tr><td>${esc(l.personId)}</td><td>${esc(l.period.start)} to ${esc(l.period.end)}</td><td>${esc(l.workDate)}</td><td>${hours(l.durationSeconds)}</td><td><code>${esc(l.rootId)}</code></td></tr>`).join("")}</tbody></table>`
      : "<p>There are no late hours for this company.</p>")
    + `<p><a href="${FINANCE_GENERATE_PATH}">Generate a transfer</a> · <a href="${FINANCE_LATE_HOURS_PATH}?company=${encodeURIComponent(companyId)}">Reload</a></p></main>`;
}

/** Handles /finance/generate/late; false for any other path. */
export async function handleFinanceLateHours(req: IncomingMessage, res: ServerResponse, service: FinanceLateHoursHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  if (url.pathname !== FINANCE_LATE_HOURS_PATH) return false;
  const post = req.method === "POST";
  try {
    if (!service) { req.resume(); return reply(req, res, 503, "late_hours_unavailable", "Unavailable", "Late hours are not available right now."); }
    if (req.method !== "GET" && !post) { req.resume(); res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
    if (post && (!service.origin || !sameOrigin(req, service.origin))) { req.resume(); return reply(req, res, 403, "forbidden", "Not allowed", "This request was not sent from StudentHub."); }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) { req.resume(); return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to see late hours."); }
    if (!post) {
      const keys = [...url.searchParams.keys()], company = url.searchParams.get("company");
      if (keys.length !== 1 || !company) return notFound(req, res);
      const late = await service.list(viewer, company);
      if (!late) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, { companyId: company, late });
      writeHtml(res, 200, pageDocument("Late hours", listHtml(company, late)), { "cache-control": "no-store" }); return true;
    }
    if (url.search) { req.resume(); return notFound(req, res); }
    const form = decisionOf(await body(req), req.headers["content-type"]);
    if (!form) return reply(req, res, 400, "invalid_input", "Check the form", MESSAGES.invalid_input![1]);
    const r = await service.decide(viewer, form.company!, form.line !== undefined
      ? { rootId: form.root!, command: form.command!, kind: "paid", lineId: form.line } : { rootId: form.root!, command: form.command!, kind: "waived", reason: form.reason! });
    if (r.kind === "refused") {
      if (r.code === "not_found") return notFound(req, res);
      const [status, message] = MESSAGES[r.code]!;
      return reply(req, res, status, r.code, "Not recorded", message);
    }
    return json(res, 201, r);
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "late_hours_unavailable", "Unavailable", "Late hours are not available right now.");
    res.destroy(); return true;
  }
}
