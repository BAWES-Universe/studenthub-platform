import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { FinanceTransferAction, FinanceTransferActionResult } from "@studenthub/db/billing";
import { sameOrigin, sessionCookie } from "../recruit/http-common.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { transferIdOf } from "./bank-results-http.js";
import { fieldsOf } from "./finance-generate-http.js";
import { FINANCE_TRANSFER_ACTION_LABEL, FINANCE_TRANSFERS_PATH } from "./finance-transfers-http.js";

/**
 * A-18 transfer actions (legacy staff and admin `TransferController` lock, cancel, payment sent, payment received,
 * unlock, and back to locked). POST /finance/transfers/<id>/actions with `action` and `from`, the status the page
 * showed, as a form or JSON. A form gets a 303 back to the transfer. The store decides access again on the writing
 * transaction; a transfer that isn't the viewer's, or that they may not take this step on, reads as not found.
 * A transfer that moved since the page was shown refuses and writes nothing, so a form sent twice takes one step.
 * Posts must come from the gateway origin.
 */
const STATUSES: ReadonlySet<string> = new Set(["draft", "locked", "payment_sent", "distributing", "complete", "cancelled"]);
const ACTIONS: ReadonlySet<string> = new Set(Object.keys(FINANCE_TRANSFER_ACTION_LABEL));
const ACTIONS_PATH = /^\/finance\/transfers\/([^/]+)\/actions$/;

export interface FinanceTransferActionsHttp {
  readonly origin: string | undefined;
  viewer(sessionId: string | undefined): Promise<string | undefined>;
  run(viewer: string, transferId: string, action: FinanceTransferAction, from: string): Promise<FinanceTransferActionResult>;
}
export function createFinanceTransferActionsHttp(ports: { sessions: Pick<SessionStore, "get">; origin: string | undefined;
  run: FinanceTransferActionsHttp["run"] }): FinanceTransferActionsHttp {
  return {
    origin: ports.origin || undefined,
    async viewer(sessionId) { return sessionId ? (await ports.sessions.get(sessionId))?.personId : undefined; },
    run: ports.run,
  };
}

const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, body: Record<string, unknown> & { error: string }, title: string, message: string, back?: string): true {
  if (wantsHtml(req.headers.accept)) {
    const link = back ? `<p><a href="${esc(back)}">Back to the transfer</a></p>` : "";
    writeHtml(res, status, pageDocument(title, `<main><h1>${esc(title)}</h1><p>${esc(message)}</p>${link}</main>`), { "cache-control": "no-store" }); return true;
  }
  return json(res, status, body);
}
const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, { error: "not_found" }, "Not found", "This page does not exist.");
async function body(req: IncomingMessage, limit = 1024): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > limit) { req.resume(); return undefined; }
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) { const b = Buffer.from(c); if ((n += b.length) > limit) { req.resume(); return undefined; } chunks.push(b); }
  return Buffer.concat(chunks).toString("utf8");
}

/** Handles POST /finance/transfers/<id>/actions; false for any other path. */
export async function handleFinanceTransferActions(req: IncomingMessage, res: ServerResponse, service: FinanceTransferActionsHttp | undefined): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const match = ACTIONS_PATH.exec(url.pathname);
  if (!match) return false;
  try {
    if (!service) { req.resume(); return reply(req, res, 503, { error: "transfer_actions_unavailable" }, "Unavailable", "Transfer actions are not available right now."); }
    if (url.search) { req.resume(); return notFound(req, res); }
    if (req.method !== "POST") { req.resume(); res.writeHead(405, { allow: "POST" }); res.end(); return true; }
    // A write is refused from any other origin before the session or the body is looked at.
    if (!service.origin || !sameOrigin(req, service.origin)) { req.resume(); return reply(req, res, 403, { error: "forbidden" }, "Not allowed", "This request was not sent from StudentHub."); }
    const viewer = await service.viewer(sessionCookie(req.headers.cookie));
    if (!viewer) { req.resume(); return reply(req, res, 401, { error: "unauthorized" }, "Sign in", "Sign in to change transfers."); }
    const id = transferIdOf(match[1]!);
    if (id === undefined) { req.resume(); return notFound(req, res); }
    const back = `${FINANCE_TRANSFERS_PATH}/${encodeURIComponent(id)}`;
    const form = fieldsOf(await body(req), req.headers["content-type"], ["action", "from"] as const);
    if (!form || !ACTIONS.has(form.action) || !STATUSES.has(form.from))
      return reply(req, res, 400, { error: "invalid_request" }, "Open the transfer first", "Open the transfer and choose the action there.", back);
    const result = await service.run(viewer, id, form.action as FinanceTransferAction, form.from);
    if (result.kind === "changed") {
      if (wantsHtml(req.headers.accept) || req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
        res.writeHead(303, { location: back, "cache-control": "no-store" }); res.end(); return true;
      }
      return json(res, 200, result);
    }
    switch (result.code) {
      case "not_found": return notFound(req, res);
      case "stale": return reply(req, res, 409, { error: "stale" }, "The transfer changed", "Someone changed this transfer since you opened it, so nothing was done. Open it again to see where it is now.", back);
      case "invalid_transition": return reply(req, res, 409, { error: "invalid_transition" }, "Not possible now", "This step isn't possible from the transfer's current status, so nothing was done.", back);
      case "unassigned_people": {
        const count = result.personIds?.length ?? 0;
        return reply(req, res, 409, { error: "unassigned_people", personIds: result.personIds ?? [] }, "Some people have left",
          `${count} ${count === 1 ? "person on this transfer no longer works" : "people on this transfer no longer work"} for this company, so it wasn't locked. Cancel this transfer and generate a new one without them.`, back);
      }
    }
  } catch {
    if (!res.headersSent) return reply(req, res, 503, { error: "transfer_actions_unavailable" }, "Unavailable", "Transfer actions are not available right now.");
    res.destroy(); return true;
  }
}
