import type { IncomingMessage } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import type { PersonMergeLink, PersonMerges, PostgresPersonMergeStore } from "@studenthub/db/access";
import type { GatewayRoute, GatewayRouteContext } from "./routes/context.js";
import { PERSON_ID, type PeopleDirectoryPage } from "./people-directory.js";
import { personShell, wantsHtml } from "./web-ui.js";
import { readForm } from "./work/pages.js";
import { writeNotFound } from "./shell/error-pages.js";

/**
 * A-02 slice 2: staff merge a duplicate person account into another, and restore it.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: staff/modules/v1/controllers/CandidateController.php actionMerge
 * (source and destination) and actionMarkNotDeleted; common/models/Candidate.php merge, softDelete and undoDelete.
 *
 * GET  /workspace/people/<person>/merge            the person's merges both ways, and the merge or restore form
 *      ?done=merged|restored&merge=<id>          the receipt of the operation that redirected here, shown only while
 *                                                that merge is still as the operation left it
 * POST /workspace/people/<person>/merge            merge this person into `destination` (a person id)
 * POST /workspace/people/<person>/merge/restore    undo this person's live merge `merge` (the one the page showed)
 *
 * Operator staff and admin only, through the People gate and again in the store (the access lane's pause decision).
 * Anyone else, a bad id or no such person gets the unknown-path 404.
 */

type Store = Pick<PostgresPersonMergeStore, "read" | "merge" | "restore">;
export interface PersonMergeHttp { readonly sessions: Pick<SessionStore, "get">; readonly store: Store }

const PAGE = /^\/workspace\/people\/([^/]+)\/merge$/, RESTORE = /^\/workspace\/people\/([^/]+)\/merge\/restore$/;
const FORM_LIMIT = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DONE = { merged: true, restored: true } as const;
type Done = keyof typeof DONE;

/**
 * The receipt for the operation that redirected here, tied to the merge it committed (`merge` in the query). It shows
 * only while that merge is still in the state the operation left it in. Once a later change has happened (restored
 * since, or merged again), the page says so and shows only the current state, never the old success.
 */
function receipt(merges: PersonMerges, done: Done, mergeId: string): { kind: "done"; text: string } {
  // Only the latest merge of this account can still be as an operation left it; an older one was followed by a later
  // change even when it shows the same state (restored, then merged and restored again).
  const record = merges.into[0]?.mergeId === mergeId ? merges.into[0] : undefined;
  const live = merges.into.some((m) => m.state === "live");
  if (done === "merged" && record?.state === "live") return { kind: "done", text: `Merged ${when(record.mergedAt)}. It is paused: it cannot sign in and companies do not see it.` };
  if (done === "restored" && record?.state === "undone" && !live) return { kind: "done", text: `Restored ${when(record.undoneAt!)}. It can sign in again, and its access is given back where it still can be.` };
  return { kind: "done", text: "The account has changed since then. Its current state is below." };
}
const REFUSED: Readonly<Record<string, readonly [400 | 409, string]>> = {
  same_person: [400, "An account cannot be merged into itself."],
  self_change: [409, "You cannot merge or restore your own account."],
  not_allowed: [409, "Only an admin can merge or restore a StudentHub staff account."],
  unknown_destination: [400, "No person has that ID. Copy it from the other person's page address."],
  destination_paused: [409, "That account is paused or merged itself. Merge into an active account."],
  source_is_destination: [409, "Other accounts are merged into this account. Restore them first."],
  source_assigned: [409, "This account has a current or future work assignment. End it before merging."],
  already_paused: [409, "This account is already paused or merged."],
  not_paused: [409, "This account is not merged."],
  busy: [409, "Another change to these accounts happened at the same moment. Try again."],
  stale_merge: [409, "This account was merged again since you opened this page. Check the merge below before restoring."],
  not_merged: [409, "This account is paused, but not by a merge. Resume it on its Access page."],
  unknown_person: [409, "This account no longer exists."],
};
const STATE: Readonly<Record<PersonMergeLink["state"], string>> = { live: "Merged", undone: "Restored", resumed: "Ended when access was resumed" };

const decoded = (segment: string) => { try { return decodeURIComponent(segment); } catch { return undefined; } };
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const when = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuwait" }).format(new Date(iso))} Kuwait time`;
const sessionCookie = (value: string | undefined) => value?.split(";").map((x) => x.trim()).find((x) => x.startsWith("__Host-studenthub_session="))?.slice(26);
const href = (principalId: string) => `/workspace/people/${encodeURIComponent(principalId)}`;

type Person = { principalId: string; name: string; active: { orgId: string; role: "staff" | "admin" } };
type Gate = { kind: "ok"; person: Person; actorId: string } | { kind: "status"; status: 401 | 404 | 503 };

async function gate(people: PeopleDirectoryPage | undefined, service: PersonMergeHttp | undefined, session: string | undefined, principalId: string | undefined): Promise<Gate> {
  if (!service || !people?.person || principalId === undefined) return { kind: "status", status: 404 };
  const result = await people.person(session, principalId);
  if (result.status !== 200) return { kind: "status", status: result.status };
  const actor = session ? await service.sessions.get(session) : undefined;
  if (!actor) return { kind: "status", status: 401 };
  const { person, active } = result.body;
  return { kind: "ok", actorId: actor.personId, person: { principalId: person.principalId, name: person.name ?? person.universeName ?? "Unnamed", active } };
}

const line = (m: PersonMergeLink, direction: "into" | "from") => {
  const other = `<a href="${esc(href(m.principalId))}">${esc(m.name ?? "Unnamed")}</a>`;
  const ended = m.state === "undone" ? `. Restored by ${esc(m.undoneByName ?? "Unknown")}, ${esc(when(m.undoneAt!))}` : "";
  return `<li data-state="${m.state}"><strong>${esc(STATE[m.state])}</strong>: ${direction === "into" ? `this account into ${other}` : `${other} into this account`}, by ${esc(m.mergedByName ?? "Unknown")}, ${esc(when(m.mergedAt))}${ended}</li>`;
};

export function renderPersonMerge(ctx: GatewayRouteContext, person: Person, merges: PersonMerges, notice?: { kind: "done" | "error"; text: string }): string {
  const base = href(person.principalId);
  const live = merges.into.find((m) => m.state === "live");
  const banner = notice ? `<section class="notice" role="${notice.kind === "error" ? "alert" : "status"}"><p>${esc(notice.text)}</p></section>` : "";
  const action = live
    ? `<section aria-labelledby="restore"><h2 id="restore">Merged into <a href="${esc(href(live.principalId))}">${esc(live.name ?? "Unnamed")}</a></h2>`
      + `<p>This account is paused: it cannot sign in and companies do not see it. Its pay and work history stay on this account.</p>`
      + `<form method="post" action="${esc(`${base}/merge/restore`)}"><input type="hidden" name="merge" value="${esc(live.mergeId)}"><button type="submit">Restore this account</button></form>`
      + `<p class="field-meta">Restoring lets it sign in again and gives back its access where that can still be given.</p></section>`
    : `<form method="post" action="${esc(`${base}/merge`)}"><h2>Merge this account into another</h2>`
      + `<label>The other person's ID<input name="destination" required maxlength="128" pattern="[A-Za-z0-9][A-Za-z0-9._:\\-]{0,127}" autocomplete="off"></label>`
      + `<p class="field-meta">Use the ID at the end of the other person's page address. This account is then paused: it cannot sign in and companies do not see it. Its pay and work history are not moved; each account links to the other.</p>`
      + `<button type="submit">Merge this account</button></form>`;
  const history = [...merges.into.map((m) => line(m, "into")), ...merges.from.map((m) => line(m, "from"))];
  const main = `<div class="profile-heading"><h1>Merge or restore ${esc(person.name)}</h1></div>${banner}${action}`
    + `<section aria-labelledby="merge-history"><h2 id="merge-history">Merges</h2>${history.length ? `<ul class="person-merges">${history.join("")}</ul>` : '<p class="empty-contexts">No merges.</p>'}</section>`
    + `<a class="text-link" href="${esc(base)}">Back to ${esc(person.name)}</a>`;
  return personShell(`Merge: ${person.name}`, { ...person.active, organizationName: "StudentHub" }, ctx.login!, main);
}

function status(ctx: GatewayRouteContext, code: 401 | 404 | 503): true {
  if (code === 404) writeNotFound(ctx.request, ctx.response);
  else ctx.writeHtml(ctx.response, code, ctx.renderError(code, ctx.login), {}, true);
  return true;
}

async function refuse(ctx: GatewayRouteContext, service: PersonMergeHttp, g: Extract<Gate, { kind: "ok" }>, code: 400 | 409, message: string): Promise<true> {
  const merges = await service.store.read(g.actorId, g.person.principalId);
  if (!merges) return status(ctx, 404);
  ctx.writeHtml(ctx.response, code, renderPersonMerge(ctx, g.person, merges, { kind: "error", text: message }), {}, true);
  return true;
}

async function form(request: IncomingMessage, allowed: readonly string[]): Promise<Record<string, string> | undefined> {
  try { return await readForm(request, allowed, FORM_LIMIT); } catch { return undefined; }
}

export const personMergeRoute: GatewayRoute = { name: "person-merge", handle: async (ctx) => {
  const method = ctx.request.method, url = new URL(ctx.request.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  const page = method === "GET" || method === "HEAD" ? PAGE.exec(path) : null;
  const post = method === "POST" ? (RESTORE.exec(path) ?? PAGE.exec(path)) : null;
  if (!page && !post) return false;
  const service = ctx.login?.personMerge, session = sessionCookie(ctx.request.headers.cookie);
  if (page) {
    const done = url.searchParams.get("done"), merge = url.searchParams.get("merge");
    const queryOk = url.search === "" || (url.searchParams.size === 2 && done !== null && Object.hasOwn(DONE, done) && merge !== null && UUID.test(merge));
    const g = queryOk ? await gate(ctx.login?.people, service, session, decoded(page[1]!)) : { kind: "status" as const, status: 404 as const };
    if (g.kind !== "ok") return status(ctx, g.status);
    const merges = await service!.store.read(g.actorId, g.person.principalId);
    if (!merges) return status(ctx, 404);
    if (!wantsHtml(ctx.request.headers.accept)) {
      ctx.response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });
      ctx.response.end(JSON.stringify({ person: { principalId: g.person.principalId, name: g.person.name }, ...merges }));
      return true;
    }
    ctx.writeHtml(ctx.response, 200, renderPersonMerge(ctx, g.person, merges, done && merge ? receipt(merges, done as Done, merge) : undefined), {}, true);
    return true;
  }
  // Same origin, checked before the session or the body is read.
  const origin = ctx.login?.web?.origin;
  if (!origin || ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site") {
    ctx.request.resume();
    ctx.writeHtml(ctx.response, 403, ctx.pageDocument("Merge", "<main id=\"main\"><h1>Merge</h1><p>This form must be sent from StudentHub itself.</p></main>"));
    return true;
  }
  if (url.search !== "") { ctx.request.resume(); return status(ctx, 404); }
  const g = await gate(ctx.login?.people, service, session, decoded(post![1]!));
  if (g.kind !== "ok") { ctx.request.resume(); return status(ctx, g.status); }
  const restore = RESTORE.test(path), source = g.person.principalId;
  const body = await form(ctx.request, restore ? ["merge"] : ["destination"]);
  if (!body || (restore && !UUID.test(body.merge ?? ""))) return refuse(ctx, service!, g, 400, restore ? "Open this page again, then restore." : "Enter the other person's ID.");
  const result = restore ? await service!.store.restore(g.actorId, source, body.merge!) : (() => {
    const destination = body.destination?.trim();
    return destination && PERSON_ID.test(destination) ? service!.store.merge(g.actorId, source, destination) : undefined;
  })();
  const outcome = await result;
  if (!outcome) return refuse(ctx, service!, g, 400, "Enter the other person's ID.");
  if (outcome.kind === "merged" || outcome.kind === "restored") {
    // The receipt names the merge this operation committed, so a later visit can tell whether it still holds.
    const committed = outcome.kind === "merged" ? outcome.mergeId : body.merge!;
    ctx.response.writeHead(303, { location: `${href(source)}/merge?done=${outcome.kind}&merge=${encodeURIComponent(committed)}`, "cache-control": "no-store" });
    ctx.response.end();
    return true;
  }
  const [code, message] = REFUSED[outcome.reason] ?? [409, "This change could not be made."];
  return refuse(ctx, service!, g, code, message);
} };
