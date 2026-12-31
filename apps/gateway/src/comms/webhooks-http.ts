import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebhookDeliveryRecord, WebhookEvent, WebhookInput, WebhookMethod, WebhookRecord, WebhookRefusal, WebhooksPage } from "../../../../packages/comms/src/webhooks.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * GET /communications/webhooks: the webhooks page (contract A-23, legacy staff WebhookController
 * list and view), for operator admins only. Everyone else gets the same not found, whatever the
 * method; legacy's list needed no sign-in at all. POST there (same origin only) creates, edits or
 * removes a webhook by its `action` field; an edit or removal carries the `version` its form was
 * made from, and if the webhook changed since, nothing is written and the page says so. `test`
 * queues a test call ("Test event") that the delivery job sends with its next run. Each webhook
 * shows its latest calls (outcome only, never the body) and the key its receiver checks
 * signatures with.
 */
export interface WebhooksHttpService {
  mayManage(viewer: string): Promise<boolean>;
  page(viewer: string): Promise<WebhooksPage | undefined>;
  create(viewer: string, input: WebhookInput): Promise<{ id: string } | { refused: WebhookRefusal } | undefined>;
  update(viewer: string, id: string, version: number, input: WebhookInput): Promise<true | { refused: WebhookRefusal } | undefined>;
  remove(viewer: string, id: string, version: number): Promise<true | { refused: WebhookRefusal } | undefined>;
  test(viewer: string, id: string): Promise<{ delivery: string } | { refused: WebhookRefusal } | undefined>;
}

export const WEBHOOKS_PATH = "/communications/webhooks";
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const REFUSAL: { readonly [K in WebhookRefusal]: string } = {
  invalid_event: "Choose an event from the list.",
  invalid_endpoint: "The endpoint must be an https:// address of at most 2048 characters, with no user name, password or # part, on a public host (not localhost or a private address).",
  invalid_method: "The method must be POST or PUT.",
  duplicate: "A live webhook already sends that event to that endpoint.",
  unknown: "That webhook no longer exists.",
  removed: "That webhook has been removed and cannot change.",
  stale: "Another admin changed this webhook after you opened the form. Nothing was saved; review it and try again.",
  not_sending: "Calls are not sent from this environment (no signing key is set), so a test call would never go out.",
};
const STATUS: { readonly [K in WebhookDeliveryRecord["status"]]: string } = { pending: "Queued", delivered: "Delivered", dead: "Given up" };
/** A call's last result in words. */
function result(r: string | null): string {
  if (r === null) return "Not tried yet";
  const http = /^http_(\d{3})$/.exec(r);
  if (http) return `HTTP ${http[1]}`;
  return ({ timeout: "No answer in 10 seconds", refused_address: "Refused: the host resolved to a private address", network: "Could not connect", webhook_removed: "The webhook was removed" } as Record<string, string>)[r] ?? r;
}

function notFound(req: IncomingMessage, res: ServerResponse): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, 404, pageDocument("Not found", `<main><h1>Not found</h1><p>The page could not be found.</p></main>`), { "cache-control": "no-store" }); return true; }
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ status: "not_found" })); return true;
}
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body)); return true;
}

function fields(page: WebhooksPage, values: { event?: string; endpoint?: string; method?: string }): string {
  const events = page.events.map((e: WebhookEvent) => `<option${e === values.event ? " selected" : ""}>${esc(e)}</option>`).join("");
  const methods = page.methods.map((m: WebhookMethod) => `<option${m === (values.method ?? "POST") ? " selected" : ""}>${m}</option>`).join("");
  return `<label>Event <select name="event" required>${values.event ? "" : `<option value="" selected disabled>Choose an event</option>`}${events}</select></label> `
    + `<label>Endpoint <input name="endpoint" type="url" maxlength="2048" pattern="https://.*" placeholder="https://" value="${esc(values.endpoint ?? "")}" required></label> `
    + `<label>Method <select name="method">${methods}</select></label>`;
}

function row(page: WebhooksPage, w: WebhookRecord): string {
  const who = (name: string | null, at: string) => `${esc(at)}${name ? ` by ${esc(name)}` : ""}`;
  const cells = `<td>${esc(w.event)}</td><td><code>${esc(w.endpoint)}</code></td><td>${w.method}</td>`
    + `<td>${who(w.createdBy, w.createdAt)}${w.legacyId !== null ? ` <small>(from legacy)</small>` : ""}</td><td>${who(w.updatedBy, w.updatedAt)}</td>`;
  const calls = page.deliveries[w.id] ?? [];
  const log = calls.length ? `<details><summary>Latest calls (${calls.length})</summary><table><thead><tr><th scope="col">Queued</th><th scope="col">Event</th><th scope="col">Status</th>`
    + `<th scope="col">Attempts</th><th scope="col">Last result</th><th scope="col">Next try</th></tr></thead><tbody>`
    + calls.map(d => `<tr><td>${esc(d.queuedAt)}</td><td>${esc(d.event)}${d.test ? " <small>(test)</small>" : ""}</td><td>${STATUS[d.status]}</td>`
      + `<td>${d.attempts} of ${page.maxAttempts}</td><td>${esc(result(d.lastResult))}${d.lastAttemptAt ? ` <small>at ${esc(d.lastAttemptAt)}</small>` : ""}</td><td>${d.nextAttemptAt ? esc(d.nextAttemptAt) : "<small>—</small>"}</td></tr>`).join("")
    + `</tbody></table></details>` : "<small>No calls yet</small>";
  if (w.removed) return `<tr class="removed">${cells}<td><small>Removed</small> ${log}</td></tr>`;
  const hidden = `<input type="hidden" name="id" value="${esc(w.id)}"><input type="hidden" name="version" value="${w.version}">`;
  const key = page.signingKeys[w.id];
  return `<tr>${cells}<td>${log}<details><summary>Edit</summary>`
    + `<form method="post" action="${WEBHOOKS_PATH}"><input type="hidden" name="action" value="update">${hidden}${fields(page, w)} <button type="submit">Save</button></form>`
    + `<form method="post" action="${WEBHOOKS_PATH}"><input type="hidden" name="action" value="remove">${hidden}<button type="submit">Remove</button></form>`
    + `</details>`
    + (key ? `<details><summary>Signing key</summary><p>Give this key to the receiver. Each call carries <code>X-StudentHub-Timestamp</code> and <code>X-StudentHub-Signature: v1=</code> `
      + `the hex HMAC-SHA256 of the timestamp, a dot and the body, under this key (base64url): <code>${esc(key)}</code></p></details>` : "")
    + (page.sending ? `<form method="post" action="${WEBHOOKS_PATH}"><input type="hidden" name="action" value="test"><input type="hidden" name="id" value="${esc(w.id)}"><button type="submit">Send a test call</button></form>` : "")
    + `</td></tr>`;
}

/** The page. Each table sits in the shared `directory-table` box, which scrolls sideways on a narrow screen rather than breaking words mid-word. */
function webhooksHtml(page: WebhooksPage, alert?: string): string {
  const live = page.webhooks.filter(w => !w.removed), removed = page.webhooks.filter(w => w.removed);
  const head = `<thead><tr><th scope="col">Event</th><th scope="col">Endpoint</th><th scope="col">Method</th><th scope="col">Created</th><th scope="col">Last changed</th><th scope="col"></th></tr></thead>`;
  return `<main class="profile-main"><h1>Webhooks</h1><p>StudentHub calls the endpoint with JSON, signed with the webhook's key. For now only test calls are sent: StudentHub's events do not call webhooks yet. `
    + `A call that gets no 2xx answer is tried again after 1 minute, 5 minutes, 30 minutes and 2 hours, then given up. Changing or removing a webhook stops its queued calls, except calls the delivery job has already picked up for its current run (being sent or waiting their turn, up to about 40 seconds), which still go to the endpoint they were queued for.</p>`
    + (page.sending ? "" : `<p role="status">Calls are not sent from this environment: no signing key is set. They stay queued.</p>`)
    + (alert ? `<p role="alert">${esc(alert)}</p>` : "")
    + (live.length ? `<div class="directory-table"><table>${head}<tbody>${live.map(w => row(page, w)).join("")}</tbody></table></div>` : `<p>No webhooks yet.</p>`)
    + `<h2>New webhook</h2><form method="post" action="${WEBHOOKS_PATH}"><input type="hidden" name="action" value="create">${fields(page, {})} <button type="submit">Create</button></form>`
    + (removed.length ? `<h2>Removed</h2><div class="directory-table"><table>${head}<tbody>${removed.map(w => row(page, w)).join("")}</tbody></table></div>` : "")
    + `</main>`;
}

// The largest valid form: a 2048-character endpoint of 3-byte characters, each byte percent-encoded (9 characters a unit), plus the other keys.
const LIMIT = 20480;
const KEYS = new Set<string>(["action", "id", "version", "event", "endpoint", "method"]);
interface Body { action: "create" | "update" | "remove" | "test"; id: string; version: number; input: WebhookInput }
/** The POST body, or null when it is not a single well-formed urlencoded form of the known keys. */
async function body(req: IncomingMessage): Promise<Body | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || Number(req.headers["content-length"]) > LIMIT) { req.resume(); return null; }
  req.setEncoding("utf8"); let raw = "";
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > LIMIT) return null; }
  const params = new URLSearchParams(raw), keys = [...params.keys()];
  if (keys.some(k => !KEYS.has(k)) || new Set(keys).size !== keys.length) return null;
  const action = params.get("action");
  if (action !== "create" && action !== "update" && action !== "remove" && action !== "test") return null;
  const versionText = params.get("version") ?? "";
  if ((action === "update" || action === "remove") && !/^[1-9]\d{0,9}$/.test(versionText)) return null;
  const input: WebhookInput = { event: params.get("event"), endpoint: params.get("endpoint"), method: params.get("method") };
  return { action, id: params.get("id") ?? "", version: action === "update" || action === "remove" ? Number(versionText) : 0, input };
}

/** Handles the webhooks path; false for any other path. `viewer` is the signed-in person, `origin` this gateway's for the POST same-origin check. */
export async function handleWebhooks(req: IncomingMessage, res: ServerResponse, service: WebhooksHttpService | undefined, path: string,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>, origin?: string): Promise<boolean> {
  if (path !== WEBHOOKS_PATH) return false;
  const posting = req.method === "POST";
  if (!posting) req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone but operator admins gets the same not found, whatever the method.
  let allowed = false; if (person && service) try { allowed = await isStaff(person) && await service.mayManage(person); } catch { /* treated as not allowed */ }
  if (!service || !person || !allowed) { if (posting) req.resume(); return notFound(req, res); }
  if (posting) {
    if (!req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") { req.resume(); return json(res, 403, { status: "forbidden" }); }
    const form = await body(req);
    if (!form) return json(res, 400, { status: "invalid", field: "form" });
    const result = form.action === "create" ? await service.create(person, form.input)
      : form.action === "update" ? await service.update(person, form.id, form.version, form.input)
      : form.action === "remove" ? await service.remove(person, form.id, form.version)
      : await service.test(person, form.id);
    if (result === undefined) return notFound(req, res);
    if (typeof result === "object" && "refused" in result) {
      // A stale form is a conflict: the webhook is shown as it is now, nothing was written.
      const status = result.refused === "stale" ? 409 : 400;
      if (!wantsHtml(req.headers.accept)) return json(res, status, { status: result.refused === "stale" ? "conflict" : "invalid", field: result.refused });
      const page = await service.page(person);
      if (!page) return notFound(req, res);
      writeHtml(res, status, pageDocument("Webhooks", webhooksHtml(page, REFUSAL[result.refused])), { "cache-control": "no-store" });
      return true;
    }
    if (wantsHtml(req.headers.accept)) { res.writeHead(303, { location: WEBHOOKS_PATH, "cache-control": "no-store" }); res.end(); return true; }
    return json(res, form.action === "create" || form.action === "test" ? 201 : 200, typeof result === "object" ? { status: "ok", ...result } : { status: "ok" });
  }
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
  const page = await service.page(person);
  if (!page) return notFound(req, res);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", ...page });
  writeHtml(res, 200, pageDocument("Webhooks", webhooksHtml(page)), { "cache-control": "no-store" });
  return true;
}
