import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import { invitationView, isRecruitId, parseInvitationCreate, type InvitationRow, type InvitationStatus, type InvitationView } from "../../../../packages/recruit/src/index.js";
import { writeNotFound } from "../shell/error-pages.js";
import { BAD, NOT_FOUND, UNAUTHORIZED, decodeSegment, errorPage, html, storeText, readBody, redirect, sameOrigin, sendJson, sessionCookie, when, type RecruitPageWriter, type RecruitResult } from "./http-common.js";

// Recruit R4: invitations.
//   GET  /recruit/invitations                          the person's invitations (JSON or HTML)
//   POST /recruit/invitations/<id>/(seen|accept|decline)
//   GET  /recruit/staff/requests/<id>/invitations      a request's invitations for staff
//   POST /recruit/staff/requests/<id>/invitations      {personId}
//   POST /recruit/staff/invitations/<id>/withdraw
//   GET  /recruit/staff/matches                        open matches across open requests (matrix A-10), staff only

type AnswerResult = { kind: "done"; status: InvitationStatus; cardId: string | null } | { kind: "not_found" } | { kind: "refused"; status: InvitationStatus } | { kind: "request_not_open" } | { kind: "card_withdrawn" };
export interface RecruitInvitationsStore {
  invite(principalId: string, requestId: string, personId: string): Promise<{ kind: "invited"; invitationId: string } | { kind: "not_found" } | { kind: "request_not_open" } | { kind: "duplicate"; invitationId: string }>;
  answer(principalId: string, invitationId: string, to: "seen" | "accepted" | "declined"): Promise<AnswerResult>;
  withdraw(principalId: string, invitationId: string): Promise<AnswerResult>;
  mine(principalId: string): Promise<readonly InvitationRow[]>;
  /** `imported`: the request is legacy history (0462); it takes no invitation and none is withdrawn. */
  forRequest(principalId: string, requestId: string): Promise<{ readonly invitations: readonly { id: string; person_principal_id: string; person_name: string | null; status: InvitationStatus; created_at: string | Date; answered_at: string | Date | null }[]; readonly imported: boolean } | null>;
  /** Open suggestions and unanswered invitations on open requests, newest first; null when refused. */
  openMatches?(principalId: string): Promise<{ rows: readonly OpenMatchRow[]; more: boolean } | null>;
}
export interface OpenMatchRow { readonly kind: "suggested" | "invited"; readonly request_id: string; readonly person_principal_id: string; readonly person_name: string | null; readonly org_name: string; readonly store_name: string | null; readonly position_title: string; readonly status: string; readonly at: string | Date }
export interface OpenMatchView { readonly kind: "suggested" | "invited"; readonly requestId: string; readonly personId: string; readonly personName: string | null; readonly company: string; readonly store: string | null; readonly positionTitle: string; readonly status: string; readonly at: string }
export interface RequestInvitationView { readonly invitationId: string; readonly personId: string; readonly personName: string | null; readonly status: InvitationStatus; readonly invitedAt: string; readonly answeredAt: string | null }
export interface RecruitInvitations {
  mine(session: string | undefined): Promise<RecruitResult<{ invitations: readonly InvitationView[] }>>;
  one(session: string | undefined, invitationId: string): Promise<RecruitResult<{ invitation: InvitationView }>>;
  answer(session: string | undefined, invitationId: string, to: "seen" | "accepted" | "declined"): Promise<RecruitResult<{ invitationId: string; status: InvitationStatus; cardId: string | null }>>;
  forRequest(session: string | undefined, requestId: string): Promise<RecruitResult<{ requestId: string; invitations: readonly RequestInvitationView[]; imported?: true }>>;
  invite(session: string | undefined, requestId: string, body: unknown): Promise<RecruitResult<{ invitationId: string; created: boolean }>>;
  withdraw(session: string | undefined, invitationId: string): Promise<RecruitResult<{ invitationId: string; status: InvitationStatus }>>;
  /** Staff only (anyone else is not found): open matches across open requests. */
  matches(session: string | undefined): Promise<RecruitResult<{ matches: readonly OpenMatchView[]; more: boolean }> | { status: 503; body: { error: string } }>;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();
function answered(r: AnswerResult, invitationId: string): RecruitResult<{ invitationId: string; status: InvitationStatus; cardId: string | null }> {
  if (r.kind === "done") return { status: 200, body: { invitationId, status: r.status, cardId: r.cardId } };
  if (r.kind === "not_found") return NOT_FOUND;
  if (r.kind === "refused") return { status: 409, body: { error: "invitation_closed", status: r.status } };
  return { status: 409, body: { error: r.kind } };
}

export function createRecruitInvitations(p: { sessions: Pick<SessionStore, "get">; store: RecruitInvitationsStore }): RecruitInvitations {
  const principal = async (s: string | undefined) => (s ? (await p.sessions.get(s))?.personId : undefined);
  return {
    async mine(s) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      return { status: 200, body: { invitations: (await p.store.mine(id)).map(invitationView) } };
    },
    async one(s, invitationId) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!isRecruitId(invitationId)) return NOT_FOUND;
      const wanted = invitationId.toLowerCase();
      const row = (await p.store.mine(id)).find((candidate) => candidate.id === wanted);
      if (!row) return NOT_FOUND;
      return { status: 200, body: { invitation: invitationView(row) } };
    },
    async answer(s, invitationId, to) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!isRecruitId(invitationId)) return NOT_FOUND;
      return answered(await p.store.answer(id, invitationId.toLowerCase(), to), invitationId.toLowerCase());
    },
    async forRequest(s, requestId) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!isRecruitId(requestId)) return NOT_FOUND;
      const found = await p.store.forRequest(id, requestId.toLowerCase());
      if (!found) return NOT_FOUND;
      const invitations = found.invitations.map((r) => ({ invitationId: r.id, personId: r.person_principal_id, personName: r.person_name, status: r.status, invitedAt: iso(r.created_at), answeredAt: r.answered_at ? iso(r.answered_at) : null }));
      // `imported` appears only on an imported request: a native request keeps its shape.
      return { status: 200, body: { requestId: requestId.toLowerCase(), invitations, ...(found.imported ? { imported: true as const } : {}) } };
    },
    async invite(s, requestId, body) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!isRecruitId(requestId)) return NOT_FOUND;
      const fields = parseInvitationCreate(body);
      if (!fields) return BAD;
      const r = await p.store.invite(id, requestId.toLowerCase(), fields.personId);
      if (r.kind === "invited") return { status: 200, body: { invitationId: r.invitationId, created: true } };
      if (r.kind === "duplicate") return { status: 200, body: { invitationId: r.invitationId, created: false } };
      return r.kind === "not_found" ? NOT_FOUND : { status: 409, body: { error: r.kind } };
    },
    async matches(s) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!p.store.openMatches) return { status: 503, body: { error: "recruit_unavailable" } };
      const r = await p.store.openMatches(id);
      if (!r) return NOT_FOUND;
      return { status: 200, body: { more: r.more, matches: r.rows.map((m) => ({ kind: m.kind, requestId: m.request_id, personId: m.person_principal_id, personName: m.person_name, company: m.org_name, store: m.store_name, positionTitle: m.position_title, status: m.status, at: iso(m.at) })) } };
    },
    async withdraw(s, invitationId) {
      const id = await principal(s);
      if (!id) return UNAUTHORIZED;
      if (!isRecruitId(invitationId)) return NOT_FOUND;
      const r = answered(await p.store.withdraw(id, invitationId.toLowerCase()), invitationId.toLowerCase());
      return r.status === 200 ? { status: 200, body: { invitationId: r.body.invitationId, status: r.body.status } } : r;
    },
  };
}

const STATUS_LABEL: Readonly<Record<InvitationStatus, string>> = { sent: "New", seen: "Seen", accepted: "Accepted", declined: "Declined", withdrawn: "Withdrawn" };
const TYPE_LABEL: Readonly<Record<string, string>> = { full_time: "Full time", part_time: "Part time" };
const PAY_LABEL: Readonly<Record<string, string>> = { hourly: "Hourly", fixed_price: "Fixed price", monthly_salary: "Monthly salary" };

export function renderInvitations(invitations: readonly InvitationView[]): string {
  return `<main id="main" class="profile-main"><h1>Invitations<span class="accent">.</span></h1>${invitations.length ? `<ol class="plain">${invitations.map(renderInvitationItem).join("")}</ol>` : "<p>You have no invitations yet.</p>"}<p><a class="text-link" href="/recruit/my-interviews">Your interviews</a> · <a class="text-link" href="/recruit/open-requests">Open positions</a></p></main>`;
}

function renderInvitationItem(v: InvitationView): string {
  const answer = v.canAnswer ? `<form method="post" action="/recruit/invitations/${html(v.invitationId)}/accept"><button class="button primary" type="submit">Accept</button></form> <form method="post" action="/recruit/invitations/${html(v.invitationId)}/decline"><button class="button" type="submit">Decline</button></form>${v.status === "sent" ? ` <form method="post" action="/recruit/invitations/${html(v.invitationId)}/seen"><button class="button" type="submit">Mark as seen</button></form>` : ""}` : "";
  const facts = [TYPE_LABEL[v.positionType] ?? v.positionType, v.period ? `${v.period.start} to ${v.period.end}` : null, v.location].filter((x): x is string => Boolean(x));
  const history = v.imported ? `<p class="muted">Imported from legacy StudentHub. This is read-only history.</p>` : "";
  return `<li><h2>${html(v.positionTitle)}</h2><p>${html(v.company)} · ${html(storeText(v.store))} · <span class="badge">${STATUS_LABEL[v.status]}</span></p>${history}<p>${facts.map(html).join(" · ")}</p><p>Pay: ${html(v.pay)}${v.payModel ? ` (${html(PAY_LABEL[v.payModel] ?? v.payModel)})` : ""}</p><p class="muted">Invited <time datetime="${html(v.invitedAt)}">${html(when(v.invitedAt))}</time></p>${answer}</li>`;
}

function renderInvitation(v: InvitationView): string {
  return `<main id="main" class="profile-main"><h1>Invitation<span class="accent">.</span></h1><ol class="plain">${renderInvitationItem(v)}</ol><p><a class="text-link" href="/recruit/invitations">Back to your invitations</a></p></main>`;
}

export function renderRequestInvitations(requestId: string, invitations: readonly RequestInvitationView[], imported = false): string {
  const rows = invitations.map((v) => `<li><a class="text-link" href="/recruit/staff/requests/${html(requestId)}/invitations/${html(v.invitationId)}">${html(v.personName ?? "Unnamed person")}</a> · ${STATUS_LABEL[v.status]} · <time datetime="${html(v.invitedAt)}">${html(when(v.invitedAt))}</time>${!imported && (v.status === "sent" || v.status === "seen") ? ` <form method="post" action="/recruit/staff/invitations/${html(v.invitationId)}/withdraw"><input type="hidden" name="requestId" value="${html(requestId)}"><button class="button" type="submit">Withdraw</button></form>` : ""}</li>`).join("");
  const invite = imported ? `<p>Imported from legacy StudentHub. This is read-only history: no one is invited or withdrawn here.</p>`
    : `<h2>Invite someone</h2><form method="post" action="/recruit/staff/requests/${html(requestId)}/invitations"><p><label for="personId">Person</label> <input id="personId" name="personId" required maxlength="255"></p><button class="button primary" type="submit">Invite</button></form>`;
  return `<main id="main" class="profile-main"><h1>Invitations<span class="accent">.</span></h1>${rows ? `<ol>${rows}</ol>` : "<p>No one has been invited yet.</p>"}${invite}<p><a class="text-link" href="/recruit/staff/people">Find people</a> · <a class="text-link" href="/recruit/staff/requests/${html(requestId)}">Back to the pipeline</a></p></main>`;
}

function renderRequestInvitation(requestId: string, invitation: RequestInvitationView, imported = false): string {
  const name = invitation.personName ?? "Unnamed person";
  const answeredAt = invitation.answeredAt ? `<p>Answered <time datetime="${html(invitation.answeredAt)}">${html(when(invitation.answeredAt))}</time></p>` : "";
  return `<main id="main" class="profile-main"><h1>${html(name)}</h1><p><span class="badge">${STATUS_LABEL[invitation.status]}</span></p><p>Invited <time datetime="${html(invitation.invitedAt)}">${html(when(invitation.invitedAt))}</time></p>${imported ? "<p>Imported from legacy StudentHub. This is read-only history.</p>" : ""}${answeredAt}<p><a class="text-link" href="/recruit/staff/requests/${html(requestId)}/invitations">Back to invitations</a></p></main>`;
}

const MATCH_LABEL: Readonly<Record<string, string>> = { suggested: "Suggested", sent: "Invited, not seen yet", seen: "Invited, seen" };

export function renderMatches(matches: readonly OpenMatchView[], more: boolean): string {
  const rows = matches.map((m) => `<tr><th scope="row"><a class="text-link" href="/recruit/requests/${html(m.requestId)}/people/${html(encodeURIComponent(m.personId))}">${html(m.personName ?? "Unnamed person")}</a></th>`
    + `<td><a class="text-link" href="/recruit/staff/requests/${html(m.requestId)}">${html(m.positionTitle)}</a><br>${html(m.company)} · ${html(storeText(m.store))}</td>`
    + `<td>${html(MATCH_LABEL[m.kind === "suggested" ? "suggested" : m.status] ?? m.status)}</td><td><time datetime="${html(m.at)}">${html(when(m.at))}</time></td></tr>`).join("");
  return `<main id="main" class="profile-main"><h1>Matches<span class="accent">.</span></h1><p>People suggested for or invited to open requests who haven't moved on yet, newest first.</p>`
    + (more ? `<p role="status">Only the ${matches.length} newest matches are shown.</p>` : "")
    + (rows ? `<table><thead><tr><th>Person</th><th>Request</th><th>Match</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No open matches.</p>")
    + `<p><a class="text-link" href="/recruit/staff/jobs">Jobs</a> · <a class="text-link" href="/recruit/staff/requests">Requests</a> · <a class="text-link" href="/recruit/staff/people">Find people</a></p></main>`;
}

const MATCHES = "/recruit/staff/matches";
const MINE = "/recruit/invitations";
const DETAIL = /^\/recruit\/invitations\/([^/]+)$/, ANSWER = /^\/recruit\/invitations\/([^/]+)\/(seen|accept|decline)$/, REQUEST = /^\/recruit\/staff\/requests\/([^/]+)\/invitations$/, REQUEST_DETAIL = /^\/recruit\/staff\/requests\/([^/]+)\/invitations\/([^/]+)$/, WITHDRAW = /^\/recruit\/staff\/invitations\/([^/]+)\/withdraw$/;
const TO = { seen: "seen", accept: "accepted", decline: "declined" } as const;

export async function handleRecruitInvitations(req: IncomingMessage, res: ServerResponse, s: RecruitInvitations | undefined, origin: string | undefined, write: RecruitPageWriter, wantsHtml: boolean): Promise<boolean> {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === MATCHES) return handleMatches(req, res, s, write, wantsHtml);
  const detail = DETAIL.exec(path), answer = ANSWER.exec(path), request = REQUEST.exec(path), requestDetail = REQUEST_DETAIL.exec(path), withdraw = WITHDRAW.exec(path);
  if (path !== MINE && !detail && !answer && !request && !requestDetail && !withdraw) return false;
  if (detail && req.method !== "GET" && req.method !== "HEAD") return false;
  if (requestDetail && req.method !== "GET") return false;
  const staffRequest = request ?? requestDetail;
  const back = staffRequest ? { href: `/recruit/staff/requests/${encodeURIComponent(decodeSegment(staffRequest))}`, label: "Back to the pipeline" } : { href: MINE, label: "Back to your invitations" };
  try {
    if (!s || !origin) { wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } }); return true; }
    const session = sessionCookie(req.headers.cookie);
    if (detail) {
      const r = await s.one(session, decodeSegment(detail));
      if (!wantsHtml) sendJson(res, r); else if (r.status === 200) write(200, "Invitation", renderInvitation(r.body.invitation)); else errorPage(write, r.status, back);
      return true;
    }
    if (requestDetail) {
      const invitationId = decodeSegment(requestDetail.slice(1) as unknown as RegExpExecArray);
      if (!isRecruitId(invitationId)) { wantsHtml ? errorPage(write, 404, back) : sendJson(res, NOT_FOUND); return true; }
      let r: Awaited<ReturnType<RecruitInvitations["forRequest"]>>;
      try { r = await s.forRequest(session, decodeSegment(requestDetail)); }
      catch { wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } }); return true; }
      if (r.status !== 200) { wantsHtml ? errorPage(write, r.status, back) : sendJson(res, r); return true; }
      const invitation = r.body.invitations.find((candidate) => candidate.invitationId === invitationId.toLowerCase());
      if (!invitation) { wantsHtml ? errorPage(write, 404, back) : sendJson(res, NOT_FOUND); return true; }
      const shown = { status: 200, body: { requestId: r.body.requestId, invitation } };
      if (!wantsHtml) sendJson(res, r.body.imported === true ? { status: 200, body: { ...shown.body, imported: true } } : shown);
      else write(200, invitation.personName ?? "Unnamed person", renderRequestInvitation(r.body.requestId, invitation, r.body.imported === true));
      return true;
    }
    if (req.method === "GET" && (path === MINE || request)) {
      if (path === MINE) {
        const r = await s.mine(session);
        if (!wantsHtml) sendJson(res, r); else if (r.status === 200) write(200, "Invitations", renderInvitations(r.body.invitations)); else errorPage(write, r.status, back);
      } else {
        const r = await s.forRequest(session, decodeSegment(request!));
        if (!wantsHtml) sendJson(res, r); else if (r.status === 200) write(200, "Invitations", renderRequestInvitations(r.body.requestId, r.body.invitations, r.body.imported === true)); else errorPage(write, r.status, back);
      }
      return true;
    }
    if (req.method !== "POST" || path === MINE) { sendJson(res, NOT_FOUND); return true; }
    if (!sameOrigin(req, origin)) { req.resume(); sendJson(res, { status: 403, body: { error: "origin_rejected" } }); return true; }
    const body = await readBody(req, 4096);
    if (!body) { sendJson(res, BAD); return true; }
    let r: RecruitResult<unknown>, location = MINE;
    if (answer) r = await s.answer(session, decodeSegment(answer), TO[answer[2] as keyof typeof TO]);
    else if (request) {
      const requestId = decodeSegment(request);
      r = await s.invite(session, requestId, body.value);
      location = `/recruit/staff/requests/${encodeURIComponent(requestId)}/invitations`;
    } else {
      const requestId = body.form ? (body.value as Record<string, string>).requestId : undefined;
      r = await s.withdraw(session, decodeSegment(withdraw!));
      location = isRecruitId(requestId) ? `/recruit/staff/requests/${requestId.toLowerCase()}/invitations` : "/recruit/staff/requests";
    }
    if (body.form) { if (r.status === 200) redirect(res, location); else errorPage(write, r.status, back); }
    else sendJson(res, r);
  } catch {
    if (!res.headersSent) wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });
    else res.destroy();
  }
  return true;
}

async function handleMatches(req: IncomingMessage, res: ServerResponse, s: RecruitInvitations | undefined, write: RecruitPageWriter, wantsHtml: boolean): Promise<boolean> {
  const back = { href: "/recruit/staff/jobs", label: "Back to jobs" };
  if (req.method !== "GET" && req.method !== "HEAD") { req.resume(); writeNotFound(req, res); return true; }
  try {
    const r = s ? await s.matches(sessionCookie(req.headers.cookie)) : { status: 503 as const, body: { error: "recruit_unavailable" } };
    // Anyone but staff gets the shared unknown-path answer, byte for byte.
    if (r.status === 404) writeNotFound(req, res);
    else if (!wantsHtml) sendJson(res, r);
    else if (r.status === 200) write(200, "Matches", renderMatches(r.body.matches, r.body.more));
    else errorPage(write, r.status, back);
  } catch {
    if (!res.headersSent) wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });
    else res.destroy();
  }
  return true;
}
