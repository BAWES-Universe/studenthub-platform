import type { IncomingMessage, ServerResponse } from "node:http";
import type { LegacyReviewRow, PostgresLegacyAccessReview } from "@studenthub/db/legacy-access-review";
import { mayOpenAccessAdmin, parsePeopleQuery, REASON_MAX, REASON_MIN, type AccessPerson } from "../../../../packages/access/src/index.js";
import { DISMISSAL_REASONS, type legacyReviewWrites } from "../../../../packages/access/src/legacy-access-review.js";
import {
  accessLayout, escapeHtml as e, legacyAccessEffect, readForm, ROLE_NAMES, SCOPE_NAMES, sessionCookie,
  type AccessPageWriter, type AccessPorts,
} from "./admin-access.js";
import { AUTHORIZE_PATH, handleLegacyAuthorize, type LegacyDecisionPorts } from "./legacy-access-authorize.js";

export interface LegacyReviewPorts {
  readonly reads: Pick<PostgresLegacyAccessReview, "list">;
  readonly writes?: ReturnType<typeof legacyReviewWrites>;
  /** The decision authorize page (migration 0416). Absent: the page is not answered. */
  readonly decisions?: LegacyDecisionPorts;
}

const queue = "/admin/access/legacy";
const history = queue + "/history";
const detail = /^\/admin\/access\/legacy\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const back = `<a class="text-link" href="${queue}">Back to open items</a>`;
const pageSize = 25;
const reasonText: Readonly<Record<string, string>> = {
  "access.unverified": "The original email was unverified.",
  "access.unnormalisable": "The original email couldn’t be matched.",
  "access.emailDuplicate": "Several records at this company share an email.",
  "access.staffOnlyPolicy": "This access needs staff approval.",
  "access.pointerOnly": "Only an older store link names this manager, not a manager account.",
  "access.offerExpired": "The invitation expired unclaimed after 30 days.",
  changed: "Original details changed", revoked: "Original access ended",
  group: "Matching records changed", policy: "Claim policy changed", expired: "Invitation expired",
};
const hidden = (name: string, value: string) => `<input type="hidden" name="${e(name)}" value="${e(value)}">`;
const personLabel = (p: AccessPerson) => [p.displayName, p.email, p.principalId].filter(Boolean).join(" · ");
const dismissalLabel = (code: string) => DISMISSAL_REASONS[code as keyof typeof DISMISSAL_REASONS] ?? code;

function description(row: LegacyReviewRow): string {
  const company = e(row.orgName) + (row.storeName === null ? "" : ` · ${e(row.storeName)}`);
  const scope = row.storeName === null ? SCOPE_NAMES[row.scope ?? ""] : SCOPE_NAMES.store;
  const role = row.role ? `${e(ROLE_NAMES[row.role] ?? row.role)} · ${e(scope ?? "")}` : "Waiting for approval of the access level";
  const issue = row.reason ? reasonText[row.reason] : "Offer for a verified email address";
  return `<h3>${company}</h3><p>${role}</p><p>${e(issue ?? "Needs review")}</p>`
    + (row.contactDisplay ? `<p>${e(row.contactDisplay)}</p>` : "");
}

const sourceRef = (row: LegacyReviewRow) => row.sourceRef ? `<p>Original record <code>${e(row.sourceRef)}</code></p>` : "";

function historyEntry(row: LegacyReviewRow): string {
  const fact = (label: string, text: string | null) => text ? `<dt>${label}</dt><dd>${e(text)}</dd>` : "";
  const reason = row.staffReason && !row.target ? dismissalLabel(row.staffReason) : row.staffReason;
  return `<li class="profile-card" id="record-${e(row.id)}">${description(row)}<dl class="org-facts">`
    + fact("Created", row.createdAt) + fact("Status", row.state)
    + fact("Withdrawn because", row.withdrawnReason ? reasonText[row.withdrawnReason] ?? row.withdrawnReason : null)
    + fact("Acted by", row.actor) + fact("Account", row.target) + fact("Reason", reason) + fact("Evidence", row.evidence)
    + `</dl>${row.replacedBy ? `<a class="text-link" href="#record-${e(row.replacedBy)}">See replacement</a>` : ""}</li>`;
}

function listPage(rows: readonly LegacyReviewRow[], path: string, page: number): string {
  const start = (page - 1) * pageSize;
  const entries = rows.slice(start, start + pageSize).map((row) =>
    `<li class="profile-card">${description(row)}${sourceRef(row)}<p>${e(row.expired ? "expired, waiting for the next import" : row.state)} · ${e(row.createdAt)}</p>`
    + `<a class="text-link" href="${queue}/${e(row.id)}">${row.state === "open" ? "Review item" : "See history"}</a></li>`);
  const link = (n: number, text: string) => `<a class="text-link" href="${path}?page=${n}">${text}</a>`;
  return `<p>${path === history ? back : `<a class="text-link" href="${history}">See all records and decisions</a>`}</p>`
    + `<h2>${path === history ? "History" : "Open items"} (${rows.length})</h2>`
    + (entries.length ? `<ul>${entries.join("")}</ul>` : `<p role="status">No records to show.</p>`)
    + `<p>${page > 1 ? link(page - 1, "Previous") : ""} ${start + pageSize < rows.length ? link(page + 1, "Next") : ""}</p>`;
}

function actions(row: LegacyReviewRow, matches: readonly AccessPerson[] | undefined, writable: boolean): string {
  if (row.state !== "open") return "";
  if (row.expired) return `<p role="status">${e(refusal["access.offerExpired"]!)}</p>`;
  if (!writable) return `<p role="status">Changes are switched off. You can still read the history.</p>`;
  const search = `<form method="get" action="${queue}/${e(row.id)}"><label>Full email or start of name`
    + `<input type="search" name="q" minlength="3" maxlength="254" required></label><button class="sign-out">Find a person</button></form>`;
  const note = (key: string, label: string) => `<label>${label}<textarea name="${key}" minlength="${REASON_MIN}" maxlength="${REASON_MAX}" required></textarea></label>`;
  const start = `<form method="post" action="${queue}/preview">${hidden("id", row.id)}`;
  const assign = matches === undefined ? "" : !matches.length ? `<p role="status">No other accounts match. Try a different search.</p>`
    : `${start}${hidden("action", "assign")}<label>Give access to<select name="target" required><option value="">Choose an account</option>`
      + matches.map((p) => `<option value="${e(p.principalId)}">${e(personLabel(p))}</option>`).join("")
      + `</select></label>${note("evidence", "How did you verify this person?")}${note("reason", "Why should this person have access?")}`
      + `<button class="button primary" type="submit">Review assignment</button></form>`;
  const dismiss = row.kind === "offer" ? "" : `<h2>Dismiss without giving access</h2>${start}${hidden("action", "dismiss")}`
    + `<label>Reason<select name="reason" required><option value="">Choose a reason</option>`
    + Object.entries(DISMISSAL_REASONS).map(([code, label]) => `<option value="${code}">${e(label)}</option>`).join("")
    + `</select></label><button class="sign-out" type="submit">Review dismissal</button></form>`;
  if (!row.role) return dismiss;
  return `<h2>Assign to an existing account</h2><p>Check with the company who should have this access. Record how you checked, even if the email matches.</p>`
    + search + assign + dismiss;
}

const refusal: Readonly<Record<string, string>> = {
  "access.notSignedOff": "The access decisions are still pending. You can’t assign this yet.",
  "access.importNotAccepted": "The latest import is still awaiting acceptance.",
  "access.offerExpired": "This invitation expired unclaimed. The next import moves it to the staff queue, where you can assign it.",
  self_change: "Another staff member must review your own access.",
  unknown_person: "Find the person again. The account is no longer available.",
  paused: "This account is paused.",
  not_allowed: "You can’t make this change. Ask an administrator.",
  invalid_request: "Check the form and try again. Assignment needs both a reason and evidence.",
};

/** Only this route receives the review port. It never handles /profile/access. */
export async function handleLegacyReview(req: IncomingMessage, res: ServerResponse, access: AccessPorts | undefined,
  ports: LegacyReviewPorts | undefined, origin: string | undefined, write: AccessPageWriter): Promise<boolean> {
  if (!ports || !access) return false;
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const path = url.pathname;
  const id = detail.exec(path)?.[1];
  const authorize = path === AUTHORIZE_PATH;
  const confirm = path === queue + "/confirm";
  const post = req.method === "POST" && (confirm || path === queue + "/preview") && !url.search;
  if (!authorize && !post && (req.method !== "GET" || (!id && path !== queue && path !== history))) return false;
  const session = sessionCookie(req.headers.cookie);
  const caller = session && (await access.sessions.get(session))?.personId;
  if (!caller || !mayOpenAccessAdmin(await access.reads.callerGrants(caller), access.operatorOrgIds)) return false;
  if (authorize) {
    try {
      const page = await handleLegacyAuthorize(req, access, ports.decisions, origin, caller);
      if (!page) return false;
      write(page.status, "Authorize an access decision", page.body);
    } catch {
      write(503, "Authorize an access decision", accessLayout(`<h1>Authorize an access decision</h1><p>We couldn’t authorize the decision. Please try again.</p>`, "access"));
    }
    return true;
  }
  const show = (code: number, body: string) => {
    write(code, "Imported access", accessLayout(`<h1>Imported access</h1>${body}`, "access"));
    return true;
  };
  try {
    if (!post) {
      const param = id ? "q" : "page";
      if ([...url.searchParams.keys()].some((name) => name !== param) || url.searchParams.getAll(param).length > 1) return false;
      const rows = await ports.reads.list(caller, id, path === history);
      if (!rows) return false;
      if (!id) {
        const page = url.searchParams.get("page") ?? "1";
        if (!/^[1-9]\d{0,7}$/.test(page)) return false;
        return show(200, listPage(rows, path, Number(page)));
      }
      const row = rows.find((item) => item.id === id);
      if (!row) return false;
      const query = parsePeopleQuery(url.searchParams.get("q") ?? "");
      const matches = query && row.role && row.state === "open" && !row.expired && ports.writes
        ? (await access.reads.findPeople(query)).filter((p) => p.principalId !== caller) : undefined;
      return show(200, `<p>${back}</p>${description(row)}${sourceRef(row)}${actions(row, matches, !!ports.writes)}`
        + `<h2>History</h2><ol>${rows.map(historyEntry).join("")}</ol>`);
    }

    if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
      req.resume();
      return show(403, `<p>Start the review from the Access page.</p>${back}`);
    }
    const form = await readForm(req);
    if (!form) return show(400, `<p>Check the form and try again.</p>${back}`);
    if (!ports.writes) return show(503, `<p>Changes are switched off.</p>${back}`);
    const outcome = await ports.writes(caller, form, confirm);
    if (outcome.kind === "refused") {
      if (outcome.reason === "notFound") return false;
      const code = outcome.reason === "invalid_request" ? 400 : outcome.reason === "not_allowed" ? 403 : 409;
      return show(code, `<p>${e(refusal[outcome.reason] ?? "This review is no longer valid. Start a fresh review.")}</p>${back}`);
    }
    if (outcome.kind === "applied") {
      res.writeHead(303, { location: `${queue}/${encodeURIComponent(form.id!)}`, "cache-control": "no-store" });
      res.end();
      return true;
    }
    const { request, token, row } = outcome;
    const person = request.action === "assign" ? await access.reads.person(request.target) : null;
    if (request.action === "assign" && !person) return false;
    const choices = person ? `<p>Give access to <strong>${e(personLabel(person))}</strong>.</p>`
      + `<dl><dt>Evidence</dt><dd>${e(request.evidence)}</dd><dt>Reason</dt><dd>${e(request.reason)}</dd></dl>`
      : `<p>Dismiss without giving access. ${e(dismissalLabel(request.reason))}</p>`;
    const values = { id: request.id, action: request.action, reason: request.reason,
      ...(person ? { target: request.target, evidence: request.evidence } : {}), ...token };
    return show(200, `<h2>Check this change</h2>${description(row)}${sourceRef(row)}${choices}`
      + (person ? `<p>${legacyAccessEffect(row.role)}</p>` : "")
      + `<form method="post" action="${queue}/confirm">${Object.entries(values).map(([name, value]) => hidden(name, value)).join("")}`
      + `<button class="button primary" type="submit">Confirm ${person ? "assignment" : "dismissal"}</button></form><p>${back}</p>`);
  } catch {
    return show(503, `<p>${confirm ? "We couldn’t confirm the change. Check the history before trying again." : "We couldn’t load the review. Please try again."}</p>${back}`);
  }
}
