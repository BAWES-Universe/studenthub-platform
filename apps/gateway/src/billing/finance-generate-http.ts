import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { FinanceGenerationCompany, FinanceGenerationCreate, FinanceGenerationPreview } from "@studenthub/db/billing";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { sameOrigin, sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { FINANCE_TRANSFERS_PATH } from "./finance-transfers-http.js";

/**
 * Staff Generate (matrix A-18; legacy staff `TransferController` Generate): StudentHub finance makes a company's
 * draft salary transfer from the Work hours approved in a period, valued from each person's contract.
 *
 * GET /finance/generate shows the form: one company the reader settles, and the first and last day of the period.
 * POST /finance/generate (`company`, `start`, `end`, `command`) creates the KWD draft transfer and opens its preview.
 * `command` is a UUID the form is given each time it is shown: the same form sent again (a lost reply, a second
 * click) opens the draft it already made, and a new form makes a new draft, even for the same company and period.
 * GET /finance/generate/<id> previews the lines generating would add now, with anything that blocks it. It is the
 * same locked rebuild as the commit, rolled back, so it writes nothing.
 * POST /finance/generate/<id> (`key`, `revision`, `version` of the preview shown) adds exactly those lines once. If
 * anything changed since the preview, nothing is written and the fresh preview is shown (409). A retry of the same
 * preview returns the first result; then the transfer's own page opens.
 *
 * Only StudentHub's own finance users reach these pages (A-18's central gate and per-company settle rule, checked
 * again on the writing transaction). Everyone else gets not found. Posts must come from the gateway origin.
 * Nothing here locks, sends or pays a transfer: the bank file and lifecycle are their own steps.
 */
const COMMAND = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const FINANCE_GENERATE_PATH = "/finance/generate";
export type GenerateRefusal = "not_found" | "snapshot_changed" | "not_ready" | "claim_conflict" | "retry_conflict" | "version_conflict" | "not_draft";
export type GenerateCommit = { readonly kind: "committed" | "replayed"; readonly resultingVersion: number; readonly lineIds: readonly string[] } | { readonly kind: "refused"; readonly code: GenerateRefusal };
export interface FinanceGeneratePorts {
  companies(viewer: string): Promise<readonly FinanceGenerationCompany[] | null>;
  create(viewer: string, input: { readonly companyId: string; readonly periodStart: string; readonly periodEnd: string; readonly command: string }): Promise<FinanceGenerationCreate>;
  preview(viewer: string, transferId: string): Promise<FinanceGenerationPreview | null>;
  /** Throws the generation errors; the service maps them. */
  commit(viewer: string, transferId: string, command: { readonly expectedVersion: number; readonly batchKey: string; readonly expectedRevision: string }): Promise<{ readonly kind: "committed" | "replayed"; readonly receipt: { readonly resultingVersion: number; readonly lineIds: readonly string[] } }>;
}
export interface FinanceGenerateHttp extends Omit<FinanceGeneratePorts, "commit"> {
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  readonly origin: string | undefined;
  commit(viewer: string, transferId: string, command: { readonly expectedVersion: number; readonly batchKey: string; readonly expectedRevision: string }): Promise<GenerateCommit>;
}

const REFUSALS: Readonly<Record<string, GenerateRefusal>> = {
  not_found: "not_found",
  generation_snapshot_changed: "snapshot_changed", generation_work_changed: "snapshot_changed",
  generation_not_ready: "not_ready", generation_claim_conflict: "claim_conflict", generation_retry_conflict: "retry_conflict",
  version_conflict: "version_conflict", generation_transfer_not_draft: "not_draft", transfer_not_draft: "not_draft",
};
export function createFinanceGenerateHttp(ports: FinanceGeneratePorts & { sessions: Pick<SessionStore, "get">; origin: string | undefined }): FinanceGenerateHttp {
  return {
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    origin: ports.origin || undefined,
    companies: (viewer) => ports.companies(viewer),
    create: (viewer, input) => ports.create(viewer, input),
    preview: (viewer, id) => ports.preview(viewer, id),
    async commit(viewer, id, command) {
      try {
        const r = await ports.commit(viewer, id, command);
        return { kind: r.kind, resultingVersion: r.receipt.resultingVersion, lineIds: [...r.receipt.lineIds] };
      } catch (error) {
        const code = error instanceof Error ? REFUSALS[error.message] : undefined;
        if (code) return { kind: "refused", code };
        throw error;
      }
    },
  };
}

const PREVIEW = /^\/finance\/generate\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const BLOCKED: Readonly<Record<string, string>> = {
  existing_line_including_manual: "This person already has a line for this contract and period.",
  existing_line_overlaps_period: "This person already has a line, for this contract or with no contract, on a transfer that overlaps this period. Correct or remove that line, or add this person's lines by hand.",
  finalized_lineage_requires_adjustment: "Some of these hours were already paid; that needs an adjustment, not a new line.",
  finalized_lineage_adjustment_review: "Hours already paid have changed since; that needs an adjustment review.",
  finalized_lineage_unresolved: "Hours already paid can no longer be found in Work.",
  ambiguous_company: "These hours belong to more than one company.",
  late_hours_after_generation: "Hours were approved in this period after it was generated, and no line pays them. Record each one on the late hours page first.",
  settled_late_hours_changed: "Hours recorded as late hours (paid by a line Finance added, or waived) changed since. Record them again on the late hours page for the hours as they are now.",
  undecided_hours_in_period: "Some of this person's hours in the period are still waiting for a decision or still running. Approve or reject them first.",
  month_confirmation_port_required: "These hours have no confirmation.",
  month_unconfirmed_or_changed: "These hours changed since they were confirmed.",
  explicit_manual_valuation_required: "This person has no pay contract for these hours; add a line by hand.",
  confirmation_provenance_required: "These hours have no confirmation record.",
  multi_store_valuation_required: "These hours are at more than one store under one contract; add the lines by hand.",
  legacy_calculator_empty: "These hours come to less than one paid hour.",
  legacy_pay_overlaps_period: "The old system already paid this person for part of this period.",
  contract_currency_mismatch: "This person's contract is in another currency than the transfer.",
  contract_not_applicable: "This person's contract no longer covers this period.",
  contract_rate_unavailable: "This person's contract has no rate that can value these hours.",
  contract_not_hourly: "This person's contract is a salary or fixed-price contract, which Generate doesn't value. This period can't be generated: add every line of this transfer by hand.",
};
const time = (line: FinanceGenerationPreview["lines"][number]) => {
  const input = line.calculation.input as { hours?: string; minutes?: number; seconds?: number } | undefined;
  return input ? `${input.hours ?? "0"}h ${input.minutes ?? 0}m ${input.seconds ?? 0}s` : "";
};
const ready = (p: FinanceGenerationPreview) => p.lines.length > 0 && p.blocked.length === 0;

function formHtml(companies: readonly FinanceGenerationCompany[]): string {
  if (!companies.length) return `<main><h1>Generate a transfer</h1><p>There are no companies you can generate transfers for.</p></main>`;
  return `<main><h1>Generate a transfer</h1><p>Creates a draft transfer of the hours approved in the period, valued from each person's contract. You see every line before anything is added.</p>`
    + `<form method="post" action="${FINANCE_GENERATE_PATH}"><p><label>Company <select name="company" required>${companies.map((c) => `<option value="${esc(c.orgId)}">${esc(c.name)}</option>`).join("")}</select></label></p>`
    + `<p><label>First day <input type="date" name="start" required></label> <label>Last day <input type="date" name="end" required></label></p><input type="hidden" name="command" value="${randomUUID()}"><p><button>Create the draft and preview it</button></p></form>`
    + `<p><a href="${FINANCE_TRANSFERS_PATH}">All transfers</a></p></main>`;
}
function previewHtml(p: FinanceGenerationPreview, notice?: string): string {
  const href = `${FINANCE_GENERATE_PATH}/${p.transferId}`;
  const rows = p.lines.map((l) => `<tr><td>${esc(l.personName)}</td><td>${esc(l.storeName)}</td><td>${esc(time(l))}</td><td>${esc(l.candidateTotal)}</td><td>${esc(l.companyTotal)}</td></tr>`).join("");
  const totals = Object.entries(p.totals).map(([currency, t]) => `<p>Total: the people are paid ${esc(t.candidateTotal)} ${esc(currency)}; the company is billed ${esc(t.companyTotal)} ${esc(currency)}.</p>`).join("");
  const blocked = p.blocked.length ? `<h2>Not ready</h2><p>Nothing can be generated until each of these is resolved.</p><ul>${p.blocked.map((b) => `<li>${b.personName ? `${esc(b.personName)}${b.detail ? ` (${esc(b.detail)})` : ""}: ` : ""}${esc(BLOCKED[b.reason] ?? b.reason)}</li>`).join("")}</ul>`
    + (p.blocked.some((b) => b.reason === "late_hours_after_generation" || b.reason === "settled_late_hours_changed")
      ? `<p><a href="${esc(`${FINANCE_GENERATE_PATH}/late?company=${encodeURIComponent(p.orgId)}&transfer=${encodeURIComponent(p.transferId)}`)}">Record the late hours</a></p>` : "") : "";
  const action = ready(p)
    ? `<form method="post" action="${esc(href)}"><input type="hidden" name="key" value="${esc(p.batchKey)}"><input type="hidden" name="revision" value="${esc(p.revision)}"><input type="hidden" name="version" value="${p.version}"><button>${p.lines.length === 1 ? "Add this line" : `Add these ${p.lines.length} lines`}</button></form>`
    : p.lines.length || p.blocked.length ? "" : "<p>No approved hours with a pay contract are waiting in this period.</p>";
  return `<main><h1>Generate: ${esc(p.companyName)}</h1><p>${esc(longDate(p.periodStart))} to ${esc(longDate(p.periodEnd))}, ${esc(p.currencyCode)}</p>${notice ? `<p role="alert">${esc(notice)}</p>` : ""}`
    + (p.lines.length ? `<table><thead><tr><th>Person</th><th>Store</th><th>Approved time</th><th>Person is paid</th><th>Company is billed</th></tr></thead><tbody>${rows}</tbody></table>${totals}` : "")
    + `${blocked}${action}<p><a href="${esc(`${FINANCE_TRANSFERS_PATH}/${p.transferId}`)}">The draft transfer</a> · <a href="${FINANCE_GENERATE_PATH}">Generate another</a></p></main>`;
}

/** A transfer locked or cancelled since: an expected state that a retry can't change, so a 409, never a 503. */
function notDraft(req: IncomingMessage, res: ServerResponse, id: string): true {
  if (!wantsHtml(req.headers.accept)) return json(res, 409, { error: "not_draft" });
  writeHtml(res, 409, pageDocument("Not a draft", `<main><h1>Not a draft</h1><p>This transfer is no longer a draft, so nothing can be generated into it.</p><p><a href="${esc(`${FINANCE_TRANSFERS_PATH}/${id}`)}">The transfer</a> · <a href="${FINANCE_GENERATE_PATH}">Generate a transfer</a></p></main>`), { "cache-control": "no-store" });
  return true;
}
const LOCKED = Symbol("not a draft");

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, error: string, title: string, message: string): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="${FINANCE_GENERATE_PATH}">Generate a transfer</a></p></main>`), { "cache-control": "no-store" }); return true; }
  return json(res, status, { error });
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, "not_found", "Not found", "The page could not be found.");
const seeOther = (res: ServerResponse, location: string): true => { res.writeHead(303, { location, "cache-control": "no-store" }); res.end(); return true; };
async function body(req: IncomingMessage, limit = 4096): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > limit) { req.resume(); return undefined; }
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) { const b = Buffer.from(c); if ((n += b.length) > limit) { req.resume(); return undefined; } chunks.push(b); }
  return Buffer.concat(chunks).toString("utf8");
}
/** Exactly these fields, once each, as a form or a JSON object of strings (numbers allowed for `version`). */
export function fieldsOf<K extends string>(text: string | undefined, contentType: string | undefined, names: readonly K[]): Record<K, string> | undefined {
  if (text === undefined) return undefined;
  let entries: [string, unknown][];
  if (contentType?.startsWith("application/x-www-form-urlencoded")) entries = [...new URLSearchParams(text)];
  else if (contentType?.startsWith("application/json")) {
    try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) return undefined; entries = Object.entries(v); } catch { return undefined; }
  } else return undefined;
  if (entries.length !== names.length || new Set(entries.map(([k]) => k)).size !== names.length || entries.some(([k]) => !names.includes(k as K))) return undefined;
  const out = {} as Record<K, string>;
  for (const [k, v] of entries) { if (typeof v !== "string" && !(k === "version" && Number.isSafeInteger(v))) return undefined; out[k as K] = String(v); }
  return out;
}

/** Handles the Generate paths; false for any other path. */
export async function handleFinanceGenerate(req: IncomingMessage, res: ServerResponse, service: FinanceGenerateHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const index = url.pathname === FINANCE_GENERATE_PATH, preview = index ? null : PREVIEW.exec(url.pathname);
  if (!index && !preview && !url.pathname.startsWith(`${FINANCE_GENERATE_PATH}/`)) return false;
  const post = req.method === "POST";
  try {
    if (!service) { req.resume(); return reply(req, res, 503, "generate_unavailable", "Unavailable", "Generating transfers is not available right now."); }
    if ((!index && !preview) || url.search) { req.resume(); return notFound(req, res); }
    if (req.method !== "GET" && !post) { req.resume(); res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
    // A write is refused from any other origin before the session or the body is looked at.
    if (post && (!service.origin || !sameOrigin(req, service.origin))) { req.resume(); return reply(req, res, 403, "forbidden", "Not allowed", "This request was not sent from StudentHub."); }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    const previewOrLocked = async (who: string, transfer: string): Promise<FinanceGenerationPreview | null | typeof LOCKED> => {
      try { return await service.preview(who, transfer); } catch (e) {
        if (e instanceof Error && e.message === "generation_transfer_not_draft") return LOCKED;
        throw e;
      }
    };
    if (!viewer) { req.resume(); return reply(req, res, 401, "unauthorized", "Sign in", "Sign in to generate transfers."); }
    if (index) {
      const companies = await service.companies(viewer);
      if (!companies) { req.resume(); return notFound(req, res); }
      if (!post) {
        if (!wantsHtml(req.headers.accept)) return json(res, 200, { companies });
        writeHtml(res, 200, pageDocument("Generate a transfer", formHtml(companies)), { "cache-control": "no-store" }); return true;
      }
      const form = fieldsOf(await body(req), req.headers["content-type"], ["company", "start", "end", "command"] as const);
      if (!form || !COMMAND.test(form.command)) return reply(req, res, 400, "invalid_request", "Check the form", "Choose a company and the first and last day of the period.");
      const created = await service.create(viewer, { companyId: form.company, periodStart: form.start, periodEnd: form.end, command: form.command });
      if (created.kind === "refused") return created.code === "invalid_period"
        ? reply(req, res, 400, "invalid_period", "Check the dates", "The period needs a first and a last day, the last one not before the first.")
        : created.code === "invalid_command" ? reply(req, res, 400, "invalid_request", "Check the form", "Choose a company and the first and last day of the period.") : notFound(req, res);
      if (wantsHtml(req.headers.accept) || req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) return seeOther(res, `${FINANCE_GENERATE_PATH}/${created.transferId}`);
      return json(res, created.replayed ? 200 : 201, created);
    }
    const id = preview![1]!;
    if (!post) {
      const shown = await previewOrLocked(viewer, id);
      if (shown === LOCKED) return notDraft(req, res, id);
      if (!shown) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, { ...shown, ready: ready(shown) });
      writeHtml(res, 200, pageDocument("Generate a transfer", previewHtml(shown)), { "cache-control": "no-store" }); return true;
    }
    const form = fieldsOf(await body(req), req.headers["content-type"], ["key", "revision", "version"] as const);
    if (!form || !/^[0-9a-f]{64}$/u.test(form.key) || !/^[0-9a-f]{64}$/u.test(form.revision) || !/^(0|[1-9][0-9]{0,8})$/u.test(form.version))
      return reply(req, res, 400, "invalid_request", "Preview it first", "Open the preview and check the lines, then add them.");
    const result = await service.commit(viewer, id, { expectedVersion: Number(form.version), batchKey: form.key, expectedRevision: form.revision });
    if (result.kind === "refused") {
      if (result.code === "not_found") return notFound(req, res);
      if (result.code === "not_draft") return reply(req, res, 409, "not_draft", "Not a draft", "This transfer is no longer a draft, so nothing can be added to it.");
      // Nothing was written: show what generating would do now.
      const fresh = await previewOrLocked(viewer, id);
      // Locked or cancelled between the commit's refusal and this preview: the same answer as opening it.
      if (fresh === LOCKED) return notDraft(req, res, id);
      if (!wantsHtml(req.headers.accept)) return json(res, 409, { error: result.code, ...(fresh ? { preview: { ...fresh, ready: ready(fresh) } } : {}) });
      if (!fresh) return notFound(req, res);
      writeHtml(res, 409, pageDocument("Generate a transfer", previewHtml(fresh, "Nothing was added: the hours, contracts or lines changed since that preview. Check this one.")), { "cache-control": "no-store" }); return true;
    }
    if (wantsHtml(req.headers.accept) || req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) return seeOther(res, `${FINANCE_TRANSFERS_PATH}/${id}`);
    return json(res, result.kind === "committed" ? 201 : 200, result);
  } catch {
    if (!res.headersSent) return reply(req, res, 503, "generate_unavailable", "Unavailable", "Generating transfers is not available right now.");
    res.destroy(); return true;
  }
}
