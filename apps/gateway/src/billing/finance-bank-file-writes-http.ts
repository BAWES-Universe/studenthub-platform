import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { BankFileFactsFreeze, BankFileFreeze, BankFilePrepare, BankFileRenderReady, BankFileVoid } from "@studenthub/db/billing";
import type { BankFileRender } from "@studenthub/pay-contracts";
import { sameOrigin, sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { fieldsOf } from "./finance-generate-http.js";
import { transferIdOf } from "./bank-results-http.js";

/**
 * Finance bank file writes (matrix A-19, bank file contract section 6, prepare half, and section 7's export gate).
 *
 * POST /finance/bank-files/transfers/<id>/prepare (`version`, `command`) prepares the manifest of a locked transfer at
 * the version Finance saw. POST /finance/bank-files/batches/<batch id>/payees (`command`) freezes its payees.
 * POST /finance/bank-files/batches/<batch id>/facts (`format`, `formatVersion`, `effectiveDate`, `command`) freezes the
 * file's facts. POST /finance/bank-files/batches/<batch id>/void (`command`) voids a prepared file that is not in use at
 * the bank yet, so a new one can be prepared for the transfer. GET /finance/bank-files/batches/<batch id>/download returns the file, rendered only by the pay lane's
 * bank file store (`render`), never by anything here.
 *
 * The store freezes facts only in a format the deploy approved (the wiring passes the legacy ABK workbook) and refuses
 * any other with `format_not_approved`. Nothing here approves a format. A download holds while the deploy has no
 * debit account (the `BANK_FILE_DEBIT_ACCOUNT` secret): the account is read from the deploy's environment only, handed
 * to the store, which freezes a format's facts with it (keeping a fingerprint, never the account) and renders only with
 * that same account, so a frozen file never changes. It is never written to a response header, a page, a log or the
 * repository, and no file is made without it.
 *
 * Answers carry no account number, name, person or line: a prepare answers the manifest's header, a payee freeze its
 * count and digest. The same `command` (a UUID the page makes once per form) replays the same answer. Access is the
 * store's own: StudentHub's finance users through the central finance gate, only the companies the per-company rule
 * admits; everyone else gets not found. Posts must come from the gateway origin.
 */
export const FINANCE_BANK_FILE_WRITES_PATH = "/finance/bank-files";
export const BANK_FILE_DEBIT_ACCOUNT_ENV = "BANK_FILE_DEBIT_ACCOUNT";
type Refused<T> = Extract<T, { kind: "refused" }>;
export interface FinanceBankFileWritePorts {
  prepare(principalId: string, transferId: string, expectedVersion: number, commandId: string): Promise<BankFilePrepare>;
  freezePayees(principalId: string, batchId: string, commandId: string): Promise<BankFileFreeze>;
  /** The store's own void: decided on its transaction, and refused while the file is in use at the bank. */
  void(principalId: string, batchId: string, commandId: string): Promise<BankFileVoid>;
  freezeFacts(principalId: string, batchId: string, chosen: { readonly formatId: string; readonly formatVersion: string; readonly effectiveDate: string }, commandId: string,
    debitAccount: string | null): Promise<BankFileFactsFreeze>;
  render(principalId: string, batchId: string, debitAccount: string | null): Promise<BankFileRender | Refused<BankFileRenderReady>>;
}
export interface FinanceBankFileWritesHttp extends Omit<FinanceBankFileWritePorts, "render" | "freezeFacts"> {
  /** Freezes facts, and renders, with the deploy's debit account, which the service adds; the handler never holds it. */
  freezeFacts(principalId: string, batchId: string, chosen: { readonly formatId: string; readonly formatVersion: string; readonly effectiveDate: string }, commandId: string): Promise<BankFileFactsFreeze>;
  render(principalId: string, batchId: string): Promise<BankFileRender | Refused<BankFileRenderReady>>;
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  readonly origin: string | undefined;
  /** Whether the deploy has its debit account. The account itself never leaves the wiring. */
  debitAccountSet(): boolean;
}
export function createFinanceBankFileWritesHttp(ports: { sessions: Pick<SessionStore, "get">; store: FinanceBankFileWritePorts; origin: string | undefined;
  debitAccount: () => string | undefined }): FinanceBankFileWritesHttp {
  const account = () => ports.debitAccount()?.trim() || null;
  return {
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    origin: ports.origin || undefined,
    debitAccountSet: () => Boolean(ports.debitAccount()?.trim()),
    prepare: (viewer, id, version, command) => ports.store.prepare(viewer, id, version, command),
    freezePayees: (viewer, batch, command) => ports.store.freezePayees(viewer, batch, command),
    void: (viewer, batch, command) => ports.store.void(viewer, batch, command),
    freezeFacts: (viewer, batch, chosen, command) => ports.store.freezeFacts(viewer, batch, chosen, command, account()),
    render: (viewer, batch) => ports.store.render(viewer, batch, account()),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const VERSION = /^(0|[1-9][0-9]{0,8})$/u;
const PREPARE = /^\/finance\/bank-files\/transfers\/([^/]+)\/prepare$/u;
const BATCH = /^\/finance\/bank-files\/batches\/([^/]+)\/(payees|facts|void|download)$/u;

const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, body: { readonly error: string } & Record<string, unknown>, title: string, message: string): true {
  if (wantsHtml(req.headers.accept)) {
    writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/finance/bank-files">Bank files</a></p></main>`), { "cache-control": "no-store" });
    return true;
  }
  return json(res, status, body);
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, { error: "not_found" }, "Not found", "This page does not exist.");
const invalid = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 400, { error: "invalid_request" }, "Check the form", "Open the bank files page and try again.");
const HELD = "This bank file can't be made in that format.";
/** Why an approved format held, by its reason code. */
const FORMAT_HOLDS: Readonly<Record<string, string>> = Object.freeze({
  debit_account_unset: "No bank file can be made or downloaded until the debit account is set up for this deploy.",
  debit_account_changed: "The deploy's debit account changed since this file's facts were frozen, so the file is not made again with another account. Void this file (POST /finance/bank-files/batches/<file id>/void) and prepare a new one for the transfer. A file already sent to the bank stays as it is.",
  currency_not_kwd: "ABK bank files are made in KWD only.",
  bank_routing_missing: "A person's bank has no ABK routing details (IBAN code, SWIFT and ABK code) on file.",
  amount_not_fils: "A line's amount is not in whole fils.",
});
const CONFLICT: Readonly<Record<string, string>> = Object.freeze({
  not_locked: "The transfer is not locked.", version_changed: "The transfer changed since you opened it.", no_lines: "The transfer has no lines.",
  already_prepared: "A file is already prepared for this version of the transfer.", command_conflict: "This form was already used for something else. Reload the page.",
  voided: "This prepared file was voided.", already_voided: "This prepared file is already voided.",
  in_use: "This file is in use at the bank (the transfer was marked sent or paid), so it stays as it is.", transfer_changed: "The transfer changed since this file was prepared.", already_frozen: "This is already frozen.",
  not_frozen: "Its payees are not frozen yet.", date_passed: "The effective date has passed.", facts_missing: "Its file facts are not set yet.",
});
const conflict = (req: IncomingMessage, res: ServerResponse, code: string, extra: Record<string, unknown> = {}) =>
  reply(req, res, 409, { error: code, ...extra }, "Not done", CONFLICT[code] ?? HELD);
const held = (req: IncomingMessage, res: ServerResponse, code: string, extra: Record<string, unknown> = {}) =>
  reply(req, res, 409, { error: code, hold: true, ...extra }, "Held", FORMAT_HOLDS[code === "format_hold" ? String(extra.reason) : code] ?? HELD);
async function body(req: IncomingMessage, limit = 4096): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > limit) { req.resume(); return undefined; }
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) { const b = Buffer.from(c); if ((n += b.length) > limit) { req.resume(); return undefined; } chunks.push(b); }
  return Buffer.concat(chunks).toString("utf8");
}

/** Handles the A-19 write paths; false for any other path, which the read-only bank files handler answers. */
export async function handleFinanceBankFileWrites(req: IncomingMessage, res: ServerResponse, service: FinanceBankFileWritesHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const prepare = PREPARE.exec(url.pathname), batch = prepare ? null : BATCH.exec(url.pathname);
  if (!prepare && !batch) return false;
  const download = batch?.[2] === "download", method = download ? "GET" : "POST";
  try {
    if (!service) { req.resume(); return reply(req, res, 503, { error: "bank_files_unavailable" }, "Bank files unavailable", "Bank files are not available right now."); }
    if (req.method !== method) { req.resume(); res.writeHead(405, { allow: method }); res.end(); return true; }
    if (url.search) { req.resume(); return notFound(req, res); }
    // A write is refused from any other origin before the session or the body is looked at.
    if (!download && (!service.origin || !sameOrigin(req, service.origin))) {
      req.resume(); return reply(req, res, 403, { error: "forbidden" }, "Not allowed", "This request was not sent from StudentHub.");
    }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) { req.resume(); return reply(req, res, 401, { error: "unauthorized" }, "Sign in", "Sign in to work on bank files."); }
    if (prepare) {
      const transferId = transferIdOf(prepare[1]!);
      if (!transferId) { req.resume(); return notFound(req, res); }
      const form = fieldsOf(await body(req), req.headers["content-type"], ["version", "command"] as const);
      if (!form || !VERSION.test(form.version) || !UUID.test(form.command)) return invalid(req, res);
      const r = await service.prepare(viewer, transferId, Number(form.version), form.command);
      if (r.kind === "refused") {
        if (r.code === "not_found") return notFound(req, res);
        if (r.code === "invalid_input") return invalid(req, res);
        return conflict(req, res, r.code, r.code === "already_prepared" ? { batchId: r.batchId } : {});
      }
      const m = r.manifest;
      return json(res, 201, { batchId: m.batchId, transferId: m.transferId, transferVersion: m.transferVersion, currencyCode: m.currencyCode,
        lineCount: m.lineCount, candidateTotal: m.candidateTotal, manifestSha256: m.manifestSha256, preparedAt: m.preparedAt, voided: m.voided });
    }
    const batchId = batch![1]!;
    if (!UUID.test(batchId)) { req.resume(); return notFound(req, res); }
    if (batch![2] === "payees") {
      const form = fieldsOf(await body(req), req.headers["content-type"], ["command"] as const);
      if (!form || !UUID.test(form.command)) return invalid(req, res);
      const r = await service.freezePayees(viewer, batchId, form.command);
      if (r.kind === "held") return reply(req, res, 409, { error: r.code, positions: r.positions }, "Not frozen", "Some people on this file have no bank details yet.");
      if (r.kind === "refused") return r.code === "not_found" ? notFound(req, res) : r.code === "invalid_input" ? invalid(req, res) : conflict(req, res, r.code);
      const p = r.payees;
      return json(res, 201, { batchId: p.batchId, payeeCount: p.payeeCount, payeesSha256: p.payeesSha256, frozenAt: p.frozenAt });
    }
    if (batch![2] === "void") {
      const form = fieldsOf(await body(req), req.headers["content-type"], ["command"] as const);
      if (!form || !UUID.test(form.command)) return invalid(req, res);
      const r = await service.void(viewer, batchId, form.command);
      if (r.kind === "refused") return r.code === "not_found" ? notFound(req, res) : r.code === "invalid_input" ? invalid(req, res) : conflict(req, res, r.code);
      const v = r.manifest;
      return json(res, 200, { batchId: v.batchId, transferId: v.transferId, transferVersion: v.transferVersion, voided: v.voided ? { reason: v.voided.reason, at: v.voided.at } : null });
    }
    if (batch![2] === "facts") {
      const form = fieldsOf(await body(req), req.headers["content-type"], ["format", "formatVersion", "effectiveDate", "command"] as const);
      if (!form || !UUID.test(form.command)) return invalid(req, res);
      const r = await service.freezeFacts(viewer, batchId, { formatId: form.format, formatVersion: form.formatVersion, effectiveDate: form.effectiveDate }, form.command);
      if (r.kind === "refused") {
        if (r.code === "not_found") return notFound(req, res);
        if (r.code === "invalid_input") return invalid(req, res);
        return r.code === "format_not_approved" || r.code === "debit_account_unset" ? held(req, res, r.code) : conflict(req, res, r.code);
      }
      const f = r.facts;
      return json(res, 201, { batchId: f.batchId, formatId: f.formatId, formatVersion: f.formatVersion, serial: f.serial, effectiveDate: f.effectiveDate, frozenAt: f.frozenAt });
    }
    req.resume();
    // The store decides access first. Without the deploy's debit account the ABK format holds and makes no file; and
    // bytes leave only with it set, whatever the format, and only one file a download.
    const r = await service.render(viewer, batchId);
    if (r.kind === "refused") return r.code === "not_found" ? notFound(req, res) : conflict(req, res, r.code);
    if (r.kind === "hold") return held(req, res, r.code, r.code === "format_hold" ? { reason: r.reason } : {});
    if (!service.debitAccountSet()) return held(req, res, "debit_account_unset");
    if (r.files.length !== 1) return held(req, res, "format_mismatch");
    const file = r.files[0]!;
    res.writeHead(200, { "content-type": file.mediaType, "content-length": String(file.bytes.length), "content-disposition": `attachment; filename="${file.name}"`,
      "x-content-sha256": file.sha256, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(Buffer.from(file.bytes)); return true;
  } catch {
    if (!res.headersSent) return reply(req, res, 503, { error: "bank_files_unavailable" }, "Bank files unavailable", "Bank files are not available right now.");
    res.destroy(); return true;
  }
}
