import type { IncomingMessage } from "node:http";
import type { PostgresLegacyAccessDecisions } from "@studenthub/db/legacy-access-decisions";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { accessLayout, escapeHtml as e, readForm, sessionCookie, type AccessPorts } from "./admin-access.js";

// The legacy access decision authorize page (migration 0416, docs/parity/access/legacy-access-recorder-design.md).
// An operator member (an operator admin, or operator staff at subtree scope; migration 0420) who signed in within the
// last five minutes (OIDC max_age, the ID token's auth_time) names one
// decision exactly. The page issues a one-time token for it, shown once, which `m4 accessdecision` needs within ten
// minutes. Who records the decision is the principal of this fresh sign-in, never a typed id. Only an operator admin
// is offered the sign-off (D3), and never of their own access level decision: its recorder sees only why.

export const AUTHORIZE_PATH = "/admin/access/legacy/authorize";
export type LegacyDecisionPorts = Pick<PostgresLegacyAccessDecisions, "current" | "issue">;
const FRESH_SECONDS = 300;
const VALUES = { D1: ["recruiter/self", "org-owner/subtree"], D2: ["offer", "staffOnly"] } as const;
const VALUE_TEXT: Readonly<Record<string, string>> = {
  "recruiter/self": "Recruiter on their own company", "org-owner/subtree": "Owner of their company and its branches",
  offer: "A verified email may claim its offer", staffOnly: "Staff assign every imported access",
};
const DECISION_TEXT: Readonly<Record<string, string>> = {
  D1: "Access level for imported members (D1)", D2: "How imported access is claimed (D2)", D3: "Sign-off of the access level (D3)",
};
const refusalText: Readonly<Record<string, string>> = {
  decisionValue: "Check the form. The desk link must be a comment on desk issue #1293 (or, for an earlier decision, desk #393), and the Linear reference an issue id.",
  notOperator: "Only an operator administrator or operator staff member with a verified email can authorize a decision.",
  signerNotAdmin: "Only an operator administrator can sign off the access level.",
  noClaim: "Record how imported access is claimed (D2) before the sign-off.",
  claimChanged: "How imported access is claimed changed after this page was loaded. Check it again.",
  reauthStale: "Your sign-in is more than five minutes old. Sign in again, then authorize.",
  noTarget: "This database is not the import target, so nothing can be recorded here.",
  noMember: "There is no access level decision with that value to sign off.",
  memberChanged: "The access level decision changed after this page was loaded. Check it again.",
  signerIsRecorder: "You recorded this access level decision, so another operator must sign it off.",
};

const back = `<a class="text-link" href="/admin/access/legacy">Back to imported access</a>`;
const hidden = (name: string, value: string) => `<input type="hidden" name="${e(name)}" value="${e(value)}">`;
const links = `<label>Desk comment link<input type="url" name="deskUrl" required maxlength="200"></label>`
  + `<label>Linear issue<input name="linearId" required maxlength="64"></label>`;

export type AuthorizeOutcome = { status: number; body: string; noStore?: boolean } | undefined;

/** The page, or undefined when this request is not for it (or the caller may not open the access admin pages). */
export async function handleLegacyAuthorize(req: IncomingMessage, access: AccessPorts, decisions: LegacyDecisionPorts | undefined,
  origin: string | undefined, caller: string, now: () => number = () => Math.floor(Date.now() / 1000)): Promise<AuthorizeOutcome> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  if (url.pathname !== AUTHORIZE_PATH || url.search || !decisions || (req.method !== "GET" && req.method !== "POST")) return undefined;
  const session = await access.sessions.get(sessionCookie(req.headers.cookie) ?? "");
  const at = session?.authTime;
  const fresh = session?.personId === caller && typeof at === "number" && at <= now() + 60 && now() - at <= FRESH_SECONDS;
  const show = (status: number, body: string, noStore = true) => ({ status, body: accessLayout(`<h1>Authorize an access decision</h1>${body}<p>${back}</p>`, "access"), noStore });
  const again = origin ? `<a class="button primary" href="${e(`/login/universe?${new URLSearchParams({ return_to: origin + AUTHORIZE_PATH, fresh: "1" })}`)}">Sign in again</a>` : "";
  if (!fresh || typeof at !== "number") {
    if (req.method === "POST") req.resume();
    return show(req.method === "POST" ? 403 : 200,
      `<p>Recording a decision needs a sign-in from the last five minutes, so StudentHub knows it is you.</p><p>${again}</p>`);
  }
  // A sign-in stamped up to a minute ahead of this server's clock is clock skew, not a stale sign-in. The database
  // accepts no future auth_time, so offer no form until the clock catches up: a short wait, never "sign in again".
  if (at > now()) {
    if (req.method === "POST") req.resume();
    return show(req.method === "POST" ? 409 : 200,
      `<p role="status">Your sign-in is a few seconds ahead of StudentHub's clock. Wait ${at - now()} seconds, then reload this page.</p>`);
  }
  // The operator organization this caller is a member of (an admin grant first, else a staff grant at subtree scope):
  // the request is bound to it, and the importer runs with it (M4_OPERATOR_ORG_ID), so the authorization and the run
  // name the same organization. None: no form is offered. Only an admin is offered the sign-off.
  const operatorOrgIds = access.operatorOrgIds ?? DEFAULT_OPERATOR_ORG_IDS;
  const callerGrants = await access.reads.callerGrants(caller);
  const adminOrgId = callerGrants.find((g) => g.role === "admin" && operatorOrgIds.includes(g.orgId))?.orgId;
  const operatorOrgId = adminOrgId
    ?? callerGrants.find((g) => g.role === "staff" && g.scope === "subtree" && operatorOrgIds.includes(g.orgId))?.orgId;
  if (req.method === "GET") {
    // No operator organization to bind to: the same refusal as a POST, before any form, so no unusable Authorize is offered.
    if (!operatorOrgId) return show(403, `<p>${e(refusalText.notOperator!)}</p>`);
    const current = await decisions.current();
    const latest = (key: string) => current.find((d) => d.decision === key);
    const facts = current.length ? `<ul>${current.map((d) => `<li>${e(DECISION_TEXT[d.decision] ?? d.decision)}: ${e(VALUE_TEXT[d.value] ?? d.value)}`
      + ` · recorded ${e(d.recordedAt)}${d.recordedBy ? ` by <code>${e(d.recordedBy)}</code>` : ""}</li>`).join("")}</ul>` : `<p role="status">No decision is recorded yet.</p>`;
    const form = (decision: "D1" | "D2") => `<form method="post" action="${AUTHORIZE_PATH}"><h2>${e(DECISION_TEXT[decision]!)}</h2>${hidden("decision", decision)}`
      + `<label>Value<select name="value" required>${VALUES[decision].map((v) => `<option value="${v}">${e(VALUE_TEXT[v]!)}</option>`).join("")}</select></label>`
      + `${links}<button class="button primary" type="submit">Authorize</button></form>`;
    const member = latest("D1"), claim = latest("D2");
    const signoff = !member ? ""
      : !adminOrgId ? `<h2>${e(DECISION_TEXT.D3!)}</h2><p role="status">${e(refusalText.signerNotAdmin!)}</p>`
      : !claim ? `<h2>${e(DECISION_TEXT.D3!)}</h2><p role="status">${e(refusalText.noClaim!)}</p>`
      // The recorder of the displayed D1 is never offered its sign-off: the explanation only, no action that is refused.
      // The issuer still refuses signerIsRecorder on a POST, and the database trigger refuses the row.
      : member.recordedBy === caller ? `<h2>${e(DECISION_TEXT.D3!)}</h2><p role="status">${e(refusalText.signerIsRecorder!)}</p>`
      : `<form method="post" action="${AUTHORIZE_PATH}"><h2>${e(DECISION_TEXT.D3!)}</h2>`
      + `<p>Sign off: ${e(VALUE_TEXT[member.value] ?? member.value)}, recorded ${e(member.recordedAt)}, with ${e(VALUE_TEXT[claim.value] ?? claim.value)}`
      + ` (recorded ${e(claim.recordedAt)}). Another operator must sign it off.</p>`
      + `${hidden("decision", "D3")}${hidden("value", member.value)}${hidden("memberRevision", member.revision)}${hidden("claimRevision", claim.revision)}${links}`
      + `<button class="button primary" type="submit">Authorize sign-off</button></form>`;
    return show(200, `<h2>Recorded decisions</h2>${facts}${form("D1")}${form("D2")}${signoff}`);
  }
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    return show(403, `<p>Start from this page.</p>`);
  }
  const form = await readForm(req);
  const known = ["decision", "value", "deskUrl", "linearId", "memberRevision", "claimRevision"];
  if (!form || Object.keys(form).some((k) => !known.includes(k)) || !form.decision || !form.value || !form.deskUrl || !form.linearId) {
    return show(400, `<p>${e(refusalText.decisionValue!)}</p>`);
  }
  if (!operatorOrgId) return show(403, `<p>${e(refusalText.notOperator!)}</p>`);
  const outcome = await decisions.issue({ principalId: caller, authTime: at, operatorOrgId, decision: form.decision, value: form.value,
    deskUrl: form.deskUrl, linearId: form.linearId, ...(form.memberRevision !== undefined ? { memberRevision: form.memberRevision } : {}),
    ...(form.claimRevision !== undefined ? { claimRevision: form.claimRevision } : {}) });
  if (outcome.kind === "refused") {
    const status = outcome.code === "decisionValue" ? 400 : outcome.code === "notOperator" || outcome.code === "signerNotAdmin" || outcome.code === "reauthStale" ? 403 : 409;
    return show(status, `<p>${e(refusalText[outcome.code] ?? "This authorization was refused.")}</p>${outcome.code === "reauthStale" ? `<p>${again}</p>` : ""}`);
  }
  const lines = [["M4_OPERATOR_ORG_ID", operatorOrgId], ["M4_ACCESS_DECISION", form.decision], ["M4_ACCESS_VALUE", form.value], ["M4_ACCESS_DESK_URL", form.deskUrl],
    ["M4_ACCESS_LINEAR_ID", form.linearId], ["M4_ACCESS_AUTHORIZATION", outcome.token]].map(([k, v]) => `${k}=${v}`).join("\n");
  return show(200, `<p role="status">Authorized: ${e(DECISION_TEXT[form.decision] ?? form.decision)}, ${e(VALUE_TEXT[form.value] ?? form.value)}.</p>`
    + `<p>Run <code>tools/legacy-import/m4 accessdecision</code> on the import target within 10 minutes with these settings. The token works once and is not shown again.</p>`
    + `<pre>${e(lines)}</pre>`);
}
