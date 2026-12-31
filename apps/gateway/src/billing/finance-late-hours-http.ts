import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { LateHours, LateHoursDecision, LateHoursInput, LateHoursPayingLine, LateHoursRecord } from "@studenthub/db/billing";
import { sameOrigin, sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { FINANCE_GENERATE_PATH } from "./finance-generate-http.js";

/**
 * Late hours (matrix A-18, the F2 prior-period exception): hours approved in a period after it was generated, which
 * no line pays, and settled ones whose Work changed since Finance's decision. Every Generate of the company holds on
 * them until Finance records, for the exact version of the Work it reviewed, what became of each lineage.
 *
 * GET /finance/generate/late?company=<id>[&transfer=<draft>][&recorded=<command>] is Finance's page: each entry with
 * its person, claimed period, session (day, length, status) and any earlier decision, and a form to record it as paid
 * by an amount of a line Finance added for that person (with what each line has left), or waived with a reason,
 * after a confirmation. A recorded decision comes back to this page with its receipt and a link to a fresh preview
 * of the draft Finance came from.
 * POST /finance/generate/late takes `company`, `root`, `version` (the Work as shown), `command` (one per form shown),
 * `kind` (paid or waived), `line` and `amount` or `reason`, `confirm=yes`, and optionally `transfer`. A form post is
 * answered with a redirect to the receipt, JSON with 201. Hours that changed since they were shown are refused as
 * stale and nothing is recorded. The same form sent again replays.
 *
 * Access is A-18's write rule, decided by the store on its own transaction: StudentHub's finance users, only the
 * companies they settle. Everyone else gets not found. Posts must come from the gateway origin.
 */
export const FINANCE_LATE_HOURS_PATH = `${FINANCE_GENERATE_PATH}/late`;
export interface FinanceLateHoursView { readonly late: readonly LateHours[]; readonly lines: readonly LateHoursPayingLine[] }
export interface FinanceLateHoursPorts {
  list(viewer: string, companyId: string): Promise<FinanceLateHoursView | null>;
  decide(viewer: string, companyId: string, input: LateHoursInput): Promise<LateHoursDecision>;
  receipt(viewer: string, companyId: string, command: string): Promise<LateHoursRecord | null>;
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
    receipt: (viewer, company, command) => ports.receipt(viewer, company, command),
  };
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
const back = (company: string, transfer?: string) => `${FINANCE_LATE_HOURS_PATH}?company=${encodeURIComponent(company)}${transfer ? `&transfer=${encodeURIComponent(transfer)}` : ""}`;
function reply(req: IncomingMessage, res: ServerResponse, status: number, error: string, title: string, message: string, again?: string): true {
  if (wantsHtml(req.headers.accept)) {
    const link = again ? `<a href="${esc(again)}">Review the late hours again</a>` : `<a href="${FINANCE_GENERATE_PATH}">Generate a transfer</a>`;
    writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p role="alert">${esc(message)}</p><p>${link}</p></main>`), { "cache-control": "no-store" }); return true;
  }
  return json(res, status, { error });
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, "not_found", "Not found", "The page could not be found.");
const MESSAGES: Readonly<Record<string, [number, string]>> = Object.freeze({
  invalid_input: [400, "Choose paid or waived, give the line and amount or the reason, and confirm."],
  not_late: [409, "These hours are not late, or were already recorded. Nothing was recorded."],
  stale: [409, "These hours changed since you looked at them. Nothing was recorded. Review them again."],
  invalid_line: [409, "That line is not one Finance added for this person at this company, or it pays nothing. Nothing was recorded."],
  over_allocated: [409, "That line does not have that much left to allocate. Nothing was recorded."],
  command_conflict: [409, "This form was already used for something else. Nothing was recorded. Reload the page."],
});
async function body(req: IncomingMessage, limit = 8192): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > limit) { req.resume(); return undefined; }
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) { const b = Buffer.from(c); if ((n += b.length) > limit) { req.resume(); return undefined; } chunks.push(b); }
  return Buffer.concat(chunks).toString("utf8");
}
const FIELDS = ["company", "root", "version", "command", "kind", "line", "amount", "reason", "confirm", "transfer"];
/**
 * A form or a JSON object of strings. A browser sends every field of the form, so the one that doesn't belong to
 * the chosen kind may come empty and is ignored; a filled one is a mistake, not ignored.
 */
function decisionOf(text: string | undefined, type: string | undefined): { company: string; transfer?: string; input: LateHoursInput } | undefined {
  if (text === undefined) return undefined;
  let entries: [string, unknown][];
  if (type?.startsWith("application/x-www-form-urlencoded")) entries = [...new URLSearchParams(text)];
  else if (type?.startsWith("application/json")) {
    try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) return undefined; entries = Object.entries(v); } catch { return undefined; }
  } else return undefined;
  const keys = entries.map(([k]) => k);
  if (new Set(keys).size !== keys.length || entries.some(([k, v]) => typeof v !== "string" || !FIELDS.includes(k))) return undefined;
  const f = Object.fromEntries(entries) as Record<string, string>;
  if (!f.company || !f.root || !f.version || !f.command || f.confirm !== "yes" || (f.transfer !== undefined && !UUID.test(f.transfer))) return undefined;
  const base = { rootId: f.root, version: f.version, command: f.command };
  const transfer = f.transfer || undefined;
  if (f.kind === "paid" && f.line && f.amount && !f.reason) return { company: f.company, transfer, input: { ...base, kind: "paid", lineId: f.line, amount: f.amount } };
  if (f.kind === "waived" && f.reason?.trim() && !f.line && !f.amount) return { company: f.company, transfer, input: { ...base, kind: "waived", reason: f.reason } };
  return undefined;
}
const length = (seconds: number | null) => seconds === null ? "still running" : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
const who = (l: { personName: string | null; personId: string }) => l.personName ?? l.personId;
/** Late hours are paid in KWD only, from a KWD line for a KWD claim (0563); nothing is converted. */
const PAID_IN = "KWD";
function earlier(r: LateHoursRecord): string {
  return r.kind === "paid" ? `paid ${r.amount} ${r.currencyCode ?? ""} from line ${r.lineId}` : `waived: ${r.reason}`;
}
function entryHtml(companyId: string, transfer: string | undefined, l: LateHours, lines: readonly LateHoursPayingLine[]): string {
  const id = `late-${l.rootId}`;
  const session = l.session ? `${esc(l.session.workDate)}, ${esc(length(l.session.durationSeconds))}, ${esc(l.session.status)}` : "removed from Work";
  // Only KWD lines, and only for hours claimed in KWD: no amount is converted.
  const payable = l.currencyCode === PAID_IN;
  const options = payable ? lines.filter((p) => p.personId === l.personId && p.currencyCode === PAID_IN).map((p) =>
    `<option value="${esc(p.lineId)}">${esc(p.period.start)} to ${esc(p.period.end)} transfer: line pays ${esc(p.candidateTotal)} ${esc(p.currencyCode)}, ${esc(p.unallocated)} ${esc(p.currencyCode)} not yet allocated</option>`).join("") : "";
  return `<section aria-labelledby="${id}"><h2 id="${id}">${esc(who(l))}: ${esc(l.period.start)} to ${esc(l.period.end)}</h2>`
    + `<p>Session now: ${session}.</p>`
    + (l.previous ? `<p role="note">Changed since it was recorded as ${esc(earlier(l.previous))} (${esc(l.previous.decidedAt.slice(0, 10))}). Record it again for the hours as they are now.</p>` : "")
    + `<form method="post" action="${FINANCE_LATE_HOURS_PATH}">`
    + `<input type="hidden" name="company" value="${esc(companyId)}"><input type="hidden" name="root" value="${esc(l.rootId)}">`
    + `<input type="hidden" name="version" value="${esc(l.version)}"><input type="hidden" name="command" value="${randomUUID()}">`
    + (transfer ? `<input type="hidden" name="transfer" value="${esc(transfer)}">` : "")
    + `<fieldset><legend>What became of these hours</legend>`
    + (!payable ? `<p role="note">These hours were claimed on a ${esc(l.currencyCode)} transfer. Late hours are paid in ${PAID_IN} only, so they can only be waived here.</p>`
      : `<p><label><input type="radio" name="kind" value="paid" required> Paid by a ${PAID_IN} line Finance added</label></p>`
        + (options ? `<p><label>Line <select name="line"><option value="">Choose a line</option>${options}</select></label> <label>Amount (${PAID_IN}) <input name="amount" inputmode="decimal" pattern="[0-9]+(\\.[0-9]{1,3})?"></label></p>`
          : `<p>No ${PAID_IN} line Finance added pays this person yet. Add one to a ${PAID_IN} transfer of this company first.</p>`))
    + `<p><label><input type="radio" name="kind" value="waived"${payable ? "" : " required"}> Waived</label> <label>Reason <textarea name="reason" maxlength="500"></textarea></label></p>`
    + `</fieldset><p><label><input type="checkbox" name="confirm" value="yes" required> I checked these hours and this decision.</label></p>`
    + `<p><button>Record</button></p></form></section>`;
}
function pageHtml(companyId: string, transfer: string | undefined, view: FinanceLateHoursView, recorded: LateHoursRecord | null): string {
  const generate = transfer ? `${FINANCE_GENERATE_PATH}/${encodeURIComponent(transfer)}` : FINANCE_GENERATE_PATH;
  const receipt = recorded ? `<section role="status" aria-label="Recorded"><h2>Recorded</h2><p>${esc(who(recorded))}'s hours (lineage ${esc(recorded.rootId)}) are recorded as ${esc(earlier(recorded))}, by you on ${esc(recorded.decidedAt.slice(0, 10))}.</p>`
    + `<p><a href="${esc(generate)}">${transfer ? "Back to the Generate preview" : "Generate a transfer"}</a></p></section>` : "";
  return `<main><h1>Late hours</h1>${receipt}<p>Hours approved in a period after it was generated, and recorded hours that changed since. No transfer of this company can be generated until each one is recorded for the hours as they are now: paid by an amount of a line Finance added, or waived. The paid period is not reopened.</p>`
    + (view.late.length ? view.late.map((l) => entryHtml(companyId, transfer, l, view.lines)).join("") : "<p>There are no late hours for this company.</p>")
    + `<p><a href="${esc(generate)}">${transfer ? "Back to the Generate preview" : "Generate a transfer"}</a> · <a href="${esc(back(companyId, transfer))}">Reload</a></p></main>`;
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
      const transfer = url.searchParams.get("transfer") ?? undefined, recorded = url.searchParams.get("recorded") ?? undefined;
      if (new Set(keys).size !== keys.length || keys.some((k) => !["company", "transfer", "recorded"].includes(k)) || !company
        || (transfer !== undefined && !UUID.test(transfer)) || (recorded !== undefined && !UUID.test(recorded))) return notFound(req, res);
      const view = await service.list(viewer, company);
      if (!view) return notFound(req, res);
      const receipt = recorded ? await service.receipt(viewer, company, recorded) : null;
      if (recorded && !receipt) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, { companyId: company, late: view.late, lines: view.lines, ...(receipt ? { recorded: receipt } : {}) });
      writeHtml(res, 200, pageDocument("Late hours", pageHtml(company, transfer, view, receipt)), { "cache-control": "no-store" }); return true;
    }
    if (url.search) { req.resume(); return notFound(req, res); }
    const form = decisionOf(await body(req), req.headers["content-type"]);
    if (!form) return reply(req, res, 400, "invalid_input", "Check the form", MESSAGES.invalid_input![1]);
    const r = await service.decide(viewer, form.company, form.input);
    if (r.kind === "refused") {
      if (r.code === "not_found") return notFound(req, res);
      const [status, message] = MESSAGES[r.code]!;
      return reply(req, res, status, r.code, "Not recorded", message, back(form.company, form.transfer));
    }
    if (wantsHtml(req.headers.accept)) {
      res.writeHead(303, { location: `${back(form.company, form.transfer)}&recorded=${form.input.command}`, "cache-control": "no-store" }); res.end(); return true;
    }
    return json(res, 201, r);
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "late_hours_unavailable", "Unavailable", "Late hours are not available right now.");
    res.destroy(); return true;
  }
}
