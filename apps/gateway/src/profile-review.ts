import type { AuthzStore } from "@studenthub/contracts";
import type { SessionStore } from "@studenthub/login-contract";
import type { PostgresProfileReviewStore, ProfileReviewPage } from "@studenthub/db/access";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import type { GatewayRoute, GatewayRouteContext } from "./routes/context.js";
import { personShell, wantsHtml } from "./web-ui.js";
import { writeNotFound } from "./shell/error-pages.js";

/**
 * PD-04: the admin profile review queue (legacy candidate.approved = 0).
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: admin/modules/v1/controllers/CandidateController.php
 * (actionSearch by=review&review=0, actionTotalToReview, actionApprove), the admin app's candidate-review-list page
 * and the Approve button on its candidate page; the staff app shows the same list without approving.
 *
 * GET  /workspace/profile-reviews                        the open queue, oldest first; ?q= legacy id or name, ?page=
 * POST /workspace/profile-reviews/<legacy id>/approve     approves one candidate; back to the list with a notice
 *
 * Operator staff and admin only (the store re-reads the grants in its transaction). Anyone else, a bad id or query
 * gets the unknown-path 404. Nothing is sent to the person: legacy approval sent no email either.
 */

type Store = Pick<PostgresProfileReviewStore, "page" | "approve">;
export interface ProfileReviewHttp { readonly sessions: Pick<SessionStore, "get">; readonly authz: Pick<AuthzStore, "listGrantsForPrincipal">; readonly store: Store }

const LIST = "/workspace/profile-reviews";
const APPROVE = /^\/workspace\/profile-reviews\/([1-9][0-9]{0,17})\/approve$/;
const DONE: Readonly<Record<string, string>> = { approved: "Profile approved. It has left the queue.", already: "That profile was already approved.", legacy: "That profile was approved in the old StudentHub, so it has left the queue." };

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const when = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuwait" }).format(new Date(iso))}`;
const sessionCookie = (value: string | undefined) => value?.split(";").map((x) => x.trim()).find((x) => x.startsWith("__Host-studenthub_session="))?.slice(26);

type Active = { orgId: string; role: "staff" | "admin" };
type Gate = { kind: "ok"; actorId: string; active: Active } | { kind: "status"; status: 401 | 404 };

/** The session's person and their operator staff or admin grant (the People gate); the store checks again. */
async function gate(service: ProfileReviewHttp | undefined, session: string | undefined): Promise<Gate> {
  if (!service) return { kind: "status", status: 404 };
  const actor = session ? await service.sessions.get(session) : undefined;
  if (!actor) return { kind: "status", status: 401 };
  const grant = (await service.authz.listGrantsForPrincipal(actor.personId))
    .find((g) => (g.role === "staff" || g.role === "admin") && g.scope === "subtree" && (DEFAULT_OPERATOR_ORG_IDS as readonly string[]).includes(g.orgId));
  return grant ? { kind: "ok", actorId: actor.personId, active: { orgId: grant.orgId, role: grant.role as Active["role"] } } : { kind: "status", status: 404 };
}

/** The list query: only q (1..100 characters) and page; anything else is null. */
export function parseProfileReviewQuery(params: URLSearchParams): { q?: string; page: number; done?: string } | null {
  const result: { q?: string; page: number; done?: string } = { page: 1 };
  for (const key of new Set(params.keys())) if (!["q", "page", "done"].includes(key) || params.getAll(key).length !== 1) return null;
  const q = params.get("q")?.trim();
  if (q) { if ([...q].length > 100) return null; result.q = q; }
  const page = params.get("page");
  if (page !== null) { if (!/^[1-9]\d{0,5}$/.test(page)) return null; result.page = Number(page); }
  const done = params.get("done");
  if (done !== null) { if (!Object.hasOwn(DONE, done)) return null; result.done = done; }
  return result;
}

export function renderProfileReviews(ctx: GatewayRouteContext, active: Active, page: ProfileReviewPage, query: { q?: string }, notice?: { kind: "done" | "error"; text: string }): string {
  const rows = page.rows.map((r) => {
    const name = esc(r.name ?? "No name recorded");
    const who = r.principalId ? `<a href="/workspace/people/${esc(encodeURIComponent(r.principalId))}">${name}</a>` : name;
    return `<tr><th scope="row">${who}<span class="field-meta">Legacy candidate ${esc(r.legacyCandidateId)}${r.principalId ? "" : ". Not signed in to the new platform yet"}</span></th>`
      + `<td>${esc(when(r.queuedAt))}</td><td><form method="post" action="${LIST}/${esc(r.legacyCandidateId)}/approve"><button type="submit">Approve</button></form></td></tr>`;
  }).join("");
  const last = (page.page - 1) * page.pageSize + page.rows.length;
  const link = (target: number, label: string, rel: string) => `<a class="text-link" rel="${rel}" href="${LIST}?${esc(String(new URLSearchParams({ ...(query.q ? { q: query.q } : {}), page: String(target) })))}">${label}</a>`;
  const pager = [page.page > 1 ? link(page.page - 1, "← Previous", "prev") : "", last < page.total ? link(page.page + 1, "Next →", "next") : ""].join("");
  const banner = notice ? `<section class="notice" role="${notice.kind === "error" ? "alert" : "status"}"><p>${esc(notice.text)}</p></section>` : "";
  const table = page.rows.length
    ? `<div class="directory-table"><table><caption>Profiles to review ${page.total ? (page.page - 1) * page.pageSize + 1 : 0}–${last} of ${page.total}</caption><thead><tr><th>Candidate</th><th>Queued</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty-contexts" role="status">${page.total ? "There are no more profiles on this page." : query.q ? "No profiles to review match this search." : "No profiles are waiting for review."}</p>`;
  const main = `<div class="profile-heading"><h1>Profiles to review</h1><span class="badge" data-to-review="${page.total}">${page.total} waiting</span></div>${banner}`
    + `<form class="directory-filters" method="get" action="${LIST}" role="search"><label>Search by name or legacy id<input type="search" name="q" maxlength="100" value="${esc(query.q ?? "")}"></label><button class="sign-out" type="submit">Search</button></form>`
    + `${table}${pager ? `<nav class="pager" aria-label="Pages">${pager}</nav>` : ""}`
    + `<section class="next-note"><p>These candidates signed up to the old StudentHub with an email and password and were not approved there. People who sign in through Universe are approved from the start.</p><p>Approving sends nothing to the person. An approval is kept and cannot be undone here.</p></section>`
    + `<a class="text-link" href="/workspace/people">Back to People</a>`;
  return personShell("Profiles to review", { ...active, organizationName: "StudentHub" }, ctx.login!, main);
}

function status(ctx: GatewayRouteContext, code: 401 | 404 | 503): true {
  if (code === 404) writeNotFound(ctx.request, ctx.response);
  else ctx.writeHtml(ctx.response, code, ctx.renderError(code, ctx.login), {}, true);
  return true;
}

function sameOrigin(ctx: GatewayRouteContext): boolean {
  const origin = ctx.login?.web?.origin;
  return Boolean(origin) && ctx.request.headers.origin === origin && ctx.request.headers["sec-fetch-site"] !== "cross-site";
}

export const profileReviewRoute: GatewayRoute = { name: "profile-review", handle: async (ctx) => {
  const method = ctx.request.method, url = new URL(ctx.request.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  const list = (method === "GET" || method === "HEAD") && path === LIST;
  const post = method === "POST" ? APPROVE.exec(path) : null;
  if (!list && !post) return false;
  const service = ctx.login?.profileReview, session = sessionCookie(ctx.request.headers.cookie);
  if (list) {
    const query = parseProfileReviewQuery(url.searchParams);
    if (!query) return status(ctx, 404);
    const g = await gate(service, session);
    if (g.kind !== "ok") return status(ctx, g.status);
    let page: ProfileReviewPage | null;
    try { page = await service!.store.page(g.actorId, { ...(query.q ? { q: query.q } : {}), page: query.page }); } catch { return status(ctx, 503); }
    if (!page) return status(ctx, 404);
    if (!wantsHtml(ctx.request.headers.accept)) {
      ctx.response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });
      ctx.response.end(JSON.stringify(page));
      return true;
    }
    ctx.writeHtml(ctx.response, 200, renderProfileReviews(ctx, g.active, page, query, query.done ? { kind: "done", text: DONE[query.done]! } : undefined), {}, true);
    return true;
  }
  ctx.request.resume();
  // Same origin, checked before the session is read.
  if (!sameOrigin(ctx)) {
    ctx.writeHtml(ctx.response, 403, ctx.pageDocument("Profiles to review", "<main id=\"main\"><h1>Profiles to review</h1><p>This form must be sent from StudentHub itself.</p></main>"));
    return true;
  }
  if (url.search !== "") return status(ctx, 404);
  const g = await gate(service, session);
  if (g.kind !== "ok") return status(ctx, g.status);
  let result;
  try { result = await service!.store.approve(g.actorId, post![1]!); } catch { return status(ctx, 503); }
  if (result.kind === "not_found") return status(ctx, 404);
  ctx.response.writeHead(303, { location: `${LIST}?done=${result.kind === "approved" ? "approved" : result.kind === "approved_in_legacy" ? "legacy" : "already"}`, "cache-control": "no-store" });
  ctx.response.end();
  return true;
} };
