import type { IncomingMessage } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { PersonDeletionRecord, PersonDeletions, PostgresPersonDeletionStore } from "@studenthub/db/access";
import type { GatewayRoute, GatewayRouteContext } from "./routes/context.js";
import type { PeopleDirectoryPage } from "./people-directory.js";
import { personShell, wantsHtml } from "./web-ui.js";
import { readForm } from "./work/pages.js";
import { writeNotFound } from "./shell/error-pages.js";

/**
 * PD-36: delete a candidate's account, and restore it.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: admin/modules/v1/controllers/CandidateController.php actionDelete
 * and actionRestore; staff CandidateController actionMarkNotDeleted. Resetting a password goes to sign-in (Universe), so
 * it is not here.
 *
 * GET  /workspace/people/<person>/delete            the person's deletions, and the delete or restore form
 *      ?done=deleted|restored&deletion=<id>          the receipt of the operation that redirected here, shown only
 *                                                    while that deletion is still as the operation left it
 * POST /workspace/people/<person>/delete            delete the account (confirm=yes)
 * POST /workspace/people/<person>/delete/restore    restore the live deletion `deletion` (the one the page showed)
 *
 * Operator staff and admin only, through the People gate and again in the store (the access lane's pause decision: a
 * StudentHub staff account only by an admin, never oneself). Anyone else, a bad id or no such person gets the
 * unknown-path 404.
 *
 * PD-29, the person's own account (legacy candidate AccountController actionDeleteProfile):
 * GET  /account/delete    sign in again, then the delete form
 * POST /account/delete    delete your own account (confirm=yes), only within five minutes of signing in again
 */

type Store = Pick<PostgresPersonDeletionStore, "read" | "delete" | "restore" | "selfDelete">;
export interface PersonDeletionHttp {
  readonly sessions: Pick<SessionStore, "get">; readonly store: Store;
  /** Seconds since the epoch, for the fresh sign-in check (tests). */
  readonly now?: () => number;
}

const PAGE = /^\/workspace\/people\/([^/]+)\/delete$/, RESTORE = /^\/workspace\/people\/([^/]+)\/delete\/restore$/;
const FORM_LIMIT = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DONE = { deleted: true, restored: true } as const;
type Done = keyof typeof DONE;

/**
 * The receipt for the operation that redirected here, tied to the deletion it committed (`deletion` in the query). It
 * is shown only while that deletion is still in the state the operation left it in; once a later change has happened
 * (restored since, or deleted again), the page says so and shows only the current state, never the old success.
 */
function receipt(view: PersonDeletions, done: Done, deletionId: string): { kind: "done"; text: string } {
  // Only the latest deletion of this account can still be as an operation left it; an older one was followed by a later
  // change even when it shows the same state (restored, then deleted and restored again).
  const record = view.deletions[0]?.deletionId === deletionId ? view.deletions[0] : undefined;
  const live = view.deletions.find((d) => d.state === "live");
  if (done === "deleted" && record?.state === "live") return { kind: "done", text: `Deleted ${when(record.deletedAt)}. It cannot sign in and companies do not see it. Its pay, work and documents are kept.` };
  if (done === "restored" && record?.state === "restored" && !live && !view.pausedOtherwise) return { kind: "done", text: `Restored ${when(record.restoredAt!)}. It can sign in again, and its access is given back where it still can be.` };
  return { kind: "done", text: "The account has changed since then. Its current state is below." };
}
const REFUSED: Readonly<Record<string, readonly [400 | 409, string]>> = {
  self_change: [409, "You cannot delete or restore your own account."],
  not_allowed: [409, "Only an admin can delete or restore a StudentHub staff account."],
  assigned: [409, "This account has a current or future work assignment. End it before deleting the account."],
  already_paused: [409, "This account is already paused, merged or deleted."],
  not_paused: [409, "This account is not deleted."],
  stale_deletion: [409, "This account was deleted again since you opened this page. Check below before restoring."],
  not_deleted: [409, "This account is paused, but not by a deletion. Resume it on its Access or Merge page."],
  unknown_person: [409, "This account no longer exists."],
};
const STATE: Readonly<Record<PersonDeletionRecord["state"], string>> = { live: "Deleted", restored: "Restored", resumed: "Ended when access was resumed" };

export const OWN_DELETE_PATH = "/account/delete";
const FRESH_SECONDS = 300, SKEW_SECONDS = 60;
const SIGNED_OUT_COOKIE = "__Host-studenthub_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
const DELETED_RECEIPT = `<main id="main" class="profile-ui"><div class="p-shell"><section class="p-main p-card p-stack" data-receipt="account-deleted">`
  + `<h1>Your StudentHub account is deleted</h1>`
  + `<p role="status">You are signed out of StudentHub everywhere. You can no longer sign in to StudentHub, and companies no longer see your profile.</p>`
  + `<p>Your Universe account is not changed.</p>`
  + `<p>Nothing is erased: your pay, work, documents and history stay in StudentHub, hidden from companies. If you change your mind, contact StudentHub and they can restore your account.</p>`
  + `<a class="p-button" href="/">StudentHub home</a></section></div></main>`;
const OWN_REFUSED: Readonly<Record<string, string>> = {
  has_roles: "Your account also has work access in StudentHub (staff, a company or a store). Ask StudentHub to remove that access first, then delete your account.",
  assigned: "You have a current or future work assignment. Ask StudentHub to end it first, then delete your account.",
  already_paused: "Your account is paused or already deleted. Contact StudentHub.",
  reauth_stale: "Your sign-in is more than five minutes old. Sign in again, then delete your account.",
  unknown_person: "Your account no longer exists.",
};

const decoded = (segment: string) => { try { return decodeURIComponent(segment); } catch { return undefined; } };
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const when = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuwait" }).format(new Date(iso))} Kuwait time`;
const sessionCookie = (value: string | undefined) => value?.split(";").map((x) => x.trim()).find((x) => x.startsWith("__Host-studenthub_session="))?.slice(26);
const href = (principalId: string) => `/workspace/people/${encodeURIComponent(principalId)}`;

type Person = { principalId: string; name: string; active: { orgId: string; role: "staff" | "admin" } };
type Gate = { kind: "ok"; person: Person; actorId: string } | { kind: "status"; status: 401 | 404 | 503 };

async function gate(people: PeopleDirectoryPage | undefined, service: PersonDeletionHttp | undefined, session: string | undefined, principalId: string | undefined): Promise<Gate> {
  if (!service || !people?.person || principalId === undefined) return { kind: "status", status: 404 };
  const result = await people.person(session, principalId);
  if (result.status !== 200) return { kind: "status", status: result.status };
  const actor = session ? await service.sessions.get(session) : undefined;
  if (!actor) return { kind: "status", status: 401 };
  const { person, active } = result.body;
  return { kind: "ok", actorId: actor.personId, person: { principalId: person.principalId, name: person.name ?? person.universeName ?? "Unnamed", active } };
}

const line = (d: PersonDeletionRecord) => {
  const ended = d.state === "restored" ? `. Restored by ${esc(d.restoredByName ?? "Unknown")}, ${esc(when(d.restoredAt!))}` : "";
  const who = d.bySelf ? "the person themselves" : esc(d.deletedByName ?? "Unknown");
  return `<li data-state="${d.state}"><strong>${esc(STATE[d.state])}</strong> by ${who}, ${esc(when(d.deletedAt))}${ended}</li>`;
};

export function renderPersonDeletion(ctx: GatewayRouteContext, person: Person, view: PersonDeletions, notice?: { kind: "done" | "error"; text: string }): string {
  const base = href(person.principalId);
  const live = view.deletions.find((d) => d.state === "live");
  const banner = notice ? `<section class="notice" role="${notice.kind === "error" ? "alert" : "status"}"><p>${esc(notice.text)}</p></section>` : "";
  const action = live
    ? `<section aria-labelledby="restore"><h2 id="restore">This account is deleted</h2>`
      + `<p>It cannot sign in and companies do not see it. Its pay, work and documents are kept.</p>`
      + `<form method="post" action="${esc(`${base}/delete/restore`)}"><input type="hidden" name="deletion" value="${esc(live.deletionId)}"><button type="submit">Restore this account</button></form>`
      + `<p class="field-meta">Restoring lets it sign in again and gives back its access where that can still be given.</p></section>`
    : view.pausedOtherwise
      ? `<section aria-labelledby="paused"><h2 id="paused">This account is paused</h2><p>It is paused or merged, not deleted. Resume it on its <a href="${esc(`/admin/access/people/${encodeURIComponent(person.principalId)}`)}">Access</a> or <a href="${esc(`${base}/merge`)}">Merge</a> page.</p></section>`
      : `<form method="post" action="${esc(`${base}/delete`)}"><h2>Delete this account</h2>`
        + `<p class="field-meta">The account can no longer sign in, and companies no longer see it. Nothing is erased: its pay, work, documents and history are kept, and it can be restored here.</p>`
        + `<label><input type="checkbox" name="confirm" value="yes" required> Delete ${esc(person.name)}'s account</label>`
        + `<button type="submit">Delete account</button></form>`;
  const history = view.deletions.map(line);
  const main = `<div class="profile-heading"><h1>Delete or restore ${esc(person.name)}</h1></div>${banner}${action}`
    + `<section aria-labelledby="deletion-history"><h2 id="deletion-history">Deletions</h2>${history.length ? `<ul class="person-deletions">${history.join("")}</ul>` : '<p class="empty-contexts">No deletions.</p>'}</section>`
    + `<p class="field-meta">Password resets happen at sign-in, not here.</p><a class="text-link" href="${esc(base)}">Back to ${esc(person.name)}</a>`;
  return personShell(`Delete: ${person.name}`, { ...person.active, organizationName: "StudentHub" }, ctx.login!, main);
}

function status(ctx: GatewayRouteContext, code: 401 | 404 | 503): true {
  if (code === 404) writeNotFound(ctx.request, ctx.response);
  else ctx.writeHtml(ctx.response, code, ctx.renderError(code, ctx.login), {}, true);
  return true;
}

async function refuse(ctx: GatewayRouteContext, service: PersonDeletionHttp, g: Extract<Gate, { kind: "ok" }>, code: 400 | 409, message: string): Promise<true> {
  const view = await service.store.read(g.actorId, g.person.principalId);
  if (!view) return status(ctx, 404);
  ctx.writeHtml(ctx.response, code, renderPersonDeletion(ctx, g.person, view, { kind: "error", text: message }), {}, true);
  return true;
}

async function form(request: IncomingMessage, allowed: readonly string[]): Promise<Record<string, string> | undefined> {
  try { return await readForm(request, allowed, FORM_LIMIT); } catch { return undefined; }
}

export const personDeletionRoute: GatewayRoute = { name: "person-deletion", handle: async (ctx) => {
  const method = ctx.request.method, url = new URL(ctx.request.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  const page = method === "GET" || method === "HEAD" ? PAGE.exec(path) : null;
  const post = method === "POST" ? (RESTORE.exec(path) ?? PAGE.exec(path)) : null;
  if (!page && !post) return false;
  const service = ctx.login?.personDeletion, session = sessionCookie(ctx.request.headers.cookie);
  if (page) {
    const done = url.searchParams.get("done"), deletion = url.searchParams.get("deletion");
    const queryOk = url.search === "" || (url.searchParams.size === 2 && done !== null && Object.hasOwn(DONE, done) && deletion !== null && UUID.test(deletion));
    const g = queryOk ? await gate(ctx.login?.people, service, session, decoded(page[1]!)) : { kind: "status" as const, status: 404 as const };
    if (g.kind !== "ok") return status(ctx, g.status);
    const view = await service!.store.read(g.actorId, g.person.principalId);
    if (!view) return status(ctx, 404);
    if (!wantsHtml(ctx.request.headers.accept)) {
      ctx.response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });
      ctx.response.end(JSON.stringify({ person: { principalId: g.person.principalId, name: g.person.name }, ...view }));
      return true;
    }
    ctx.writeHtml(ctx.response, 200, renderPersonDeletion(ctx, g.person, view, done && deletion ? receipt(view, done as Done, deletion) : undefined), {}, true);
    return true;
  }
  // Same origin, checked before the session or the body is read.
  const origin = ctx.login?.web?.origin;
  if (!origin || ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site") {
    ctx.request.resume();
    ctx.writeHtml(ctx.response, 403, ctx.pageDocument("Delete", "<main id=\"main\"><h1>Delete</h1><p>This form must be sent from StudentHub itself.</p></main>"));
    return true;
  }
  if (url.search !== "") { ctx.request.resume(); return status(ctx, 404); }
  const g = await gate(ctx.login?.people, service, session, decoded(post![1]!));
  if (g.kind !== "ok") { ctx.request.resume(); return status(ctx, g.status); }
  const restore = RESTORE.test(path), person = g.person.principalId;
  const body = await form(ctx.request, restore ? ["deletion"] : ["confirm"]);
  if (restore ? !body || !UUID.test(body.deletion ?? "") : body?.confirm !== "yes") {
    return refuse(ctx, service!, g, 400, restore ? "Open this page again, then restore." : "Tick the box to confirm the deletion.");
  }
  const outcome = restore ? await service!.store.restore(g.actorId, person, body!.deletion!) : await service!.store.delete(g.actorId, person);
  if (outcome.kind === "deleted" || outcome.kind === "restored") {
    // The receipt names the deletion this operation committed, so a later visit can tell whether it still holds.
    const committed = outcome.kind === "deleted" ? outcome.deletionId : body!.deletion!;
    ctx.response.writeHead(303, { location: `${href(person)}/delete?done=${outcome.kind}&deletion=${encodeURIComponent(committed)}`, "cache-control": "no-store" });
    ctx.response.end();
    return true;
  }
  const [code, message] = REFUSED[outcome.reason] ?? [409, "This change could not be made."];
  return refuse(ctx, service!, g, code, message);
} };

type Fresh = { kind: "fresh"; personId: string; authTime: number } | { kind: "stale"; personId: string } | { kind: "ahead"; personId: string; wait: number };

function ownPage(ctx: GatewayRouteContext, status: number, body: string): true {
  ctx.writeHtml(ctx.response, status, ctx.pageDocument("Delete your account", `<main id="main" class="profile-ui"><div class="p-shell"><section class="p-main p-card p-stack">`
    + `<a href="/account">Back to Account</a><h1>Delete your account</h1>${body}</section></div></main>`), {}, true);
  return true;
}

function ownBody(origin: string | undefined, fresh: Fresh, error?: string): string {
  const alert = error ? `<p class="error" role="alert">${esc(error)}</p>` : "";
  const what = `<p>Deleting your account signs you out everywhere. You can no longer sign in to StudentHub, and companies no longer see your profile. `
    + `Your Universe account is not changed.</p><p>Nothing is erased: your pay, work, documents and history stay in StudentHub, hidden from companies, so your account can be restored. `
    + `If you change your mind, contact StudentHub and they can restore your account.</p>`;
  if (fresh.kind === "ahead") return `${alert}${what}<p role="status">Your sign-in is a few seconds ahead of StudentHub's clock. Wait ${fresh.wait} seconds, then reload this page.</p>`;
  if (fresh.kind === "stale") {
    const again = origin ? `<a class="p-button p-primary" href="${esc(`/login/universe?${new URLSearchParams({ return_to: origin + OWN_DELETE_PATH, fresh: "1" })}`)}">Sign in again</a>` : "";
    return `${alert}${what}<p>To make sure it is you, deleting your account needs a sign-in from the last five minutes.</p>${again}`;
  }
  return `${alert}${what}<form class="p-stack" method="post" action="${OWN_DELETE_PATH}"><label><input type="checkbox" name="confirm" value="yes" required> Delete my StudentHub account</label>`
    + `<div class="p-actions"><button class="p-button p-primary" type="submit">Delete my account</button><a class="p-button" href="/account">Cancel</a></div></form>`;
}

async function freshness(service: PersonDeletionHttp, session: string | undefined, now: number): Promise<Fresh | undefined> {
  const record = session ? await service.sessions.get(session) : undefined;
  if (!record) return undefined;
  const at = (record as { authTime?: unknown }).authTime;
  if (typeof at !== "number" || !Number.isFinite(at) || now - at > FRESH_SECONDS || at > now + SKEW_SECONDS) return { kind: "stale", personId: record.personId };
  if (at > now) return { kind: "ahead", personId: record.personId, wait: Math.ceil(at - now) };
  return { kind: "fresh", personId: record.personId, authTime: at };
}

/** PD-29: GET and POST /account/delete, for the signed-in person only, never by an id in the request. */
export const ownAccountDeletionRoute: GatewayRoute = { name: "own-account-deletion", handle: async (ctx) => {
  const method = ctx.request.method, url = new URL(ctx.request.url ?? "/", "http://gateway.invalid");
  if (url.pathname !== OWN_DELETE_PATH || (method !== "GET" && method !== "HEAD" && method !== "POST")) return false;
  const service = ctx.login?.personDeletion;
  if (!service || url.search !== "") { ctx.request.resume(); return status(ctx, 404); }
  const origin = ctx.login?.web?.origin;
  if (method === "POST" && (!origin || ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site")) {
    ctx.request.resume();
    return ownPage(ctx, 403, "<p>This form must be sent from StudentHub itself. Nothing changed.</p>");
  }
  const session = sessionCookie(ctx.request.headers.cookie);
  const fresh = await freshness(service, session, service.now?.() ?? Date.now() / 1000);
  if (!fresh) { ctx.request.resume(); return status(ctx, 401); }
  if (method !== "POST") return ownPage(ctx, 200, ownBody(origin, fresh));
  if (fresh.kind !== "fresh") { ctx.request.resume(); return ownPage(ctx, fresh.kind === "ahead" ? 409 : 403, ownBody(origin, fresh)); }
  const body = await form(ctx.request, ["confirm"]);
  if (body?.confirm !== "yes") return ownPage(ctx, 400, ownBody(origin, fresh, "Tick the box to confirm."));
  const outcome = await service.store.selfDelete(fresh.personId, fresh.authTime);
  if (outcome.kind === "deleted") {
    // The receipt is this response itself, written only after the deletion committed, with the session cookie cleared.
    // Nothing else shows it: not a visit, not a refusal, not the ordinary sign-out page.
    ctx.writeHtml(ctx.response, 200, ctx.pageDocument("Account deleted", DELETED_RECEIPT), { "set-cookie": SIGNED_OUT_COOKIE, "cache-control": "no-store" });
    return true;
  }
  const again: Fresh = outcome.reason === "reauth_stale" ? { kind: "stale", personId: fresh.personId } : fresh;
  return ownPage(ctx, 409, ownBody(origin, again, OWN_REFUSED[outcome.reason] ?? "Your account could not be deleted. Contact StudentHub."));
} };
