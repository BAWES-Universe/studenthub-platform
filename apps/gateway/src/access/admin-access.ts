import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { LegacyOffer, PostgresLegacyAccessOffers } from "@studenthub/db/legacy-access-offers";
import type { SessionStore } from "@studenthub/login-contract";
import {
  GRANT_TOKEN_KEYS,
  mediaType,
  REASON_MAX,
  grantCatalogue,
  grantCatalogueView,
  effectiveAccess,
  mayManageOperatorReaders,
  mayManageStoreAccess,
  mayOpenAccessAdmin,
  mayPauseAccount,
  parseOperatorReaderChange,
  parseStoreGrant,
  parseGrantChange,
  parseGrantToken,
  parsePeopleQuery,
  parsePauseRequest,
  type AccountPause,
  type AccountSessionList,
  type AccountSessionsStore,
  type AccountPauseService,
  type AccountPauseStore,
  type PauseRefusal,
  type AccessGrantRow,
  type GrantChangeEffect,
  type EffectiveAbility,
  type EffectiveAccess,
  type AccessGrantService,
  type AccessEventRow,
  type AccessOrganization,
  type AccessPerson,
  type AccessReadStore,
  type GrantChangeRequest,
  type GrantOption,
  type GrantRefusal,
  type GrantToken,
  type GrantCatalogueView,
  type CatalogueCapability,
  type CatalogueGiver,
  type OwnAccessRow,
  type AccessStore,
  type AccessStoreReads,
  type StoreGrantRefusal,
  type StoreGrantRequest,
  type StoreGrantService,
  type OperatorReaderGrant,
  type OperatorReaderReads,
  type OperatorReaderRefusal,
  type OperatorReaderRequest,
  type OperatorReaderService,
} from "../../../../packages/access/src/index.js";

/**
 * Access lane A1: the admin Access pages and the person's own roles and offers.
 *
 * GET  /admin/access                      find a person (exact email or name prefix)
 * GET  /admin/access/catalogue           G-01: every role at every scope, who gives it, what it opens
 * GET  /admin/access/catalogue/{role}    G-01: one role at every scope
 * GET  /admin/access/people/{principalId} their grants, history, and the grant forms
 * POST /admin/access/preview              review one change, with a single-use token
 * POST /admin/access/confirm              apply it
 * POST /admin/access/store-preview        G-02: review giving or taking away store manager access
 * POST /admin/access/store-confirm        apply it
 * POST /admin/access/reader-preview       A-20: review giving or taking away read-only admin
 * POST /admin/access/reader-confirm       apply it
 * GET  /profile/access                    "Your access", for everyone signed in
 * POST /profile/access/accept             accept a matching offer
 * POST /profile/access/decline            decline a matching offer
 * GET  /account                           U-03: where the person is signed in, for everyone signed in
 * POST /account/sign-out-everywhere       U-03: end every StudentHub session of the person
 *
 * A caller without an operator admin or staff grant is not answered here at
 * all: the handler returns false and the gateway sends the same 404 it sends
 * for an unknown path, so the pages' existence is not revealed.
 */

export interface AccessPorts {
  readonly sessions: Pick<SessionStore, "get">;
  readonly reads: AccessReadStore;
  /** Only the sign-in session owns the response. No staff-view or target id is accepted. */
  readonly offers?: Pick<PostgresLegacyAccessOffers, "list" | "respond">;
  /** Absent when the signing key is not configured: the pages are read-only. */
  readonly writes?: AccessGrantService;
  readonly operatorOrgIds?: readonly string[];
  /** A6: pause and resume a person's access. Writes absent without the signing key. */
  readonly pauses?: { readonly reads: Pick<AccountPauseStore, "pause">; readonly writes?: AccountPauseService };
  /** A9: when StudentHub staff viewed the signed-in person's account, for their own Access page. */
  readonly views?: { viewedOn(principalId: string): Promise<readonly string[]> };
  /** G-02: store manager access on the person page. Writes absent without the signing key. */
  readonly stores?: { readonly reads: AccessStoreReads; readonly writes?: StoreGrantService };
  /** A-20: read-only admin on the person page. Writes absent without the signing key. */
  readonly readers?: { readonly reads: OperatorReaderReads; readonly writes?: OperatorReaderService };
  /** U-03: the person's own sessions. Absent: /account is not answered. */
  readonly account?: AccountSessionsStore;
}

export type AccessPageWriter = (status: number, title: string, body: string) => void;

const SESSION = "__Host-studenthub_session";
const BODY_LIMIT = 8192;
const PERSON = /^\/admin\/access\/people\/([^/]+)$/;
const PAUSE = /^\/admin\/access\/people\/([^/]+)\/(pause|resume)$/;
const AUDIT = /^\/admin\/access\/people\/([^/]+)\/audit$/;
const CATALOGUE_ROLE = /^\/admin\/access\/catalogue\/([^/]+)$/;
const ROLE_SLUG = /^[a-z][a-z-]{0,31}$/;

export const ROLE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  candidate: "Candidate", staff: "Staff", admin: "Administrator",
  "org-owner": "Organization owner", recruiter: "Recruiter", finance: "Finance", "store-manager": "Store manager",
  "operator-reader": "Read-only admin",
});
export const SCOPE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  self: "This organization only",
  subtree: "This organization and its sub-companies",
  store: "One store",
});

const REFUSAL_TEXT: Readonly<Record<GrantRefusal, string>> = Object.freeze({
  self_change: "You can’t change your own access. Ask another administrator.",
  unknown_person: "This person no longer exists.",
  unknown_organization: "This organization no longer exists or was deleted.",
  not_allowed: "You don’t have the right to give or take away this role here.",
  not_held: "This person doesn’t hold this role here any more.",
  last_admin: "This is the last administrator. Add another administrator first.",
  token_invalid: "This review doesn’t match the change. Start again from the person’s page.",
  token_expired: "This review expired after 15 minutes. Start again from the person’s page.",
  token_already_used: "This change was already confirmed.",
  state_changed: "This person’s access changed while you were reviewing. Review it again.",
});

const STORE_REFUSAL_TEXT: Readonly<Record<StoreGrantRefusal, string>> = Object.freeze({
  self_change: "You can’t change your own access. Ask another administrator.",
  unknown_person: "This person no longer exists.",
  unknown_store: "This store was removed, or its company was deleted.",
  not_allowed: "You don’t have the right to give or take away manager access to this store.",
  not_held: "This person doesn’t manage this store any more.",
  paused: "This person’s access is paused. Resume it before giving store manager access.",
  token_invalid: "This review doesn’t match the change. Start again from the person’s page.",
  token_expired: "This review expired after 15 minutes. Start again from the person’s page.",
  token_already_used: "This change was already confirmed.",
  state_changed: "This person’s store access changed while you were reviewing. Review it again.",
});
const STORE_REFUSAL_STATUS: Readonly<Record<StoreGrantRefusal, number>> = Object.freeze({
  self_change: 403, unknown_person: 404, unknown_store: 404, not_allowed: 403, not_held: 409, paused: 409,
  token_invalid: 409, token_expired: 409, token_already_used: 409, state_changed: 409,
});
const STORE_FIELDS = ["targetPrincipalId", "storeId", "action", "reason"] as const;

const READER_REFUSAL_TEXT: Readonly<Record<OperatorReaderRefusal, string>> = Object.freeze({
  self_change: "You can’t change your own access. Ask another administrator.",
  unknown_person: "This person no longer exists.",
  not_allowed: "Only StudentHub administrators give or take away read-only admin.",
  not_held: "This person isn’t a read-only admin any more.",
  paused: "This person’s access is paused. Resume it before giving read-only admin.",
  token_invalid: "This review doesn’t match the change. Start again from the person’s page.",
  token_expired: "This review expired after 15 minutes. Start again from the person’s page.",
  token_already_used: "This change was already confirmed.",
  state_changed: "This person’s read-only admin changed while you were reviewing. Review it again.",
});
const READER_REFUSAL_STATUS: Readonly<Record<OperatorReaderRefusal, number>> = Object.freeze({
  self_change: 403, unknown_person: 404, not_allowed: 403, not_held: 409, paused: 409,
  token_invalid: 409, token_expired: 409, token_already_used: 409, state_changed: 409,
});
const READER_FIELDS = ["targetPrincipalId", "action", "reason"] as const;

const REFUSAL_STATUS: Readonly<Record<GrantRefusal, number>> = Object.freeze({
  self_change: 403, unknown_person: 404, unknown_organization: 404, not_allowed: 403, not_held: 409,
  last_admin: 409, token_invalid: 409, token_expired: 409, token_already_used: 409, state_changed: 409,
});

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

export function sessionCookie(header: string | undefined): string | undefined {
  for (const item of header?.split(";") ?? []) {
    const [key, ...parts] = item.trim().split("=");
    const value = parts.join("=");
    if (key === SESSION && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return undefined;
}

export async function readForm(req: IncomingMessage): Promise<Record<string, string> | undefined> {
  if (mediaType(req.headers["content-type"]) !== "application/x-www-form-urlencoded" ||
    Number(req.headers["content-length"]) > BODY_LIMIT) {
    req.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > BODY_LIMIT) {
      req.resume();
      return undefined;
    }
    chunks.push(bytes);
  }
  // A null-prototype record, so a field named __proto__ is kept as a field (and so counted and refused) rather than dropped.
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of new URLSearchParams(Buffer.concat(chunks).toString("utf8"))) {
    if (Object.hasOwn(out, key)) return undefined;
    out[key] = value;
  }
  return out;
}

const personName = (person: { displayName: string | null; principalId: string }): string =>
  person.displayName?.trim() || "Unnamed person";

const dateText = (value: string): string =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuwait" }).format(new Date(value));

const personHref = (principalId: string, extra: Record<string, string> = {}): string => {
  const query = new URLSearchParams(extra).toString();
  return `/admin/access/people/${encodeURIComponent(principalId)}${query ? `?${query}` : ""}`;
};

const brand = `<a class="brand" href="/" aria-label="StudentHub home"><span class="brand-mark" aria-hidden="true">s</span>studenthub<span class="brand-dot" aria-hidden="true">.</span></a>`;

export { layout as accessLayout };
function layout(main: string, current: "access" | "own" | "account", controls = true): string {
  const nav = current === "own"
    ? `<a class="nav-item" href="/profile">My profile</a><a class="nav-item active" href="/profile/access" aria-current="page">Your access</a><a class="nav-item" href="/account">Account</a><a class="nav-item" href="/workspace">Workspaces</a>`
    : current === "account"
    ? `<a class="nav-item" href="/profile">My profile</a><a class="nav-item" href="/profile/access">Your access</a><a class="nav-item active" href="/account" aria-current="page">Account</a><a class="nav-item" href="/workspace">Workspaces</a>`
    : `<a class="nav-item" href="/profile">My profile</a><a class="nav-item" href="/workspace">Workspaces</a><a class="nav-item" href="/workspace/people">People</a><a class="nav-item active" href="/admin/access" aria-current="page">Access</a>`;
  return `<header class="topbar">${brand}${controls ? `<form action="/logout" method="post"><button class="sign-out" type="submit">Sign out</button></form>` : ""}</header><div class="workspace"><aside class="sidebar"><div class="eyebrow">YOUR WORKSPACE</div><nav aria-label="Workspace">${nav}</nav></aside><main id="main" class="profile-main">${main}<footer class="profile-footer">StudentHub · Connected by Universe</footer></main></div>`;
}

// --- Rendering -----------------------------------------------------------------

const CAPABILITY_TEXT: Readonly<Record<CatalogueCapability, string>> = Object.freeze({
  access_pages: "Open the Access pages",
  review_registrations: "Review company sign-ups",
  pause_and_view_as: "Pause a person and view as them",
  pause_operator_roles: "Pause StudentHub staff and administrators",
  manage_ip_blocks: "Manage blocked addresses",
  operations_reports: "Operations reports",
  finance_reports: "Finance reports",
  give_operator_roles: "Give StudentHub roles",
  give_company_roles: "Give company roles",
  give_company_roles_below: "Give company roles in sub-companies",
  read_company_contacts: "See company contacts",
  change_company_contacts: "Change company contacts",
  manage_store_managers: "Manage store managers",
});
const GIVER_TEXT: Readonly<Record<CatalogueGiver, string>> = Object.freeze({
  operator_admins: "StudentHub administrators",
  operator_staff_and_admins: "StudentHub staff and administrators",
  not_on_access_pages: "Not given on the Access pages",
});

export function renderGrantCatalogue(view: GrantCatalogueView): string {
  const e = escapeHtml;
  const table = (place: "operator" | "company", caption: string) =>
    `<div class="directory-table"><table><caption>${caption}</caption><thead><tr><th>Role</th><th>Scope</th><th>Given by</th><th>Opens</th></tr></thead><tbody>${view.rows.filter((row) => row.place === place).map((row) =>
      `<tr><th scope="row">${e(ROLE_NAMES[row.role] ?? row.role)}</th><td>${e(SCOPE_NAMES[row.scope] ?? row.scope)}</td><td>${e(GIVER_TEXT[row.givenBy])}</td><td>${row.opens.length ? `<ul>${row.opens.map((capability) => `<li>${e(CAPABILITY_TEXT[capability])}</li>`).join("")}</ul>` : "Nothing on these pages"}</td></tr>`).join("")}</tbody></table></div>`;
  return layout(`<p><a class="text-link" href="/admin/access">← Access</a></p><div class="profile-heading"><div><div class="eyebrow">CATALOGUE VERSION ${view.version}</div><h1>Grant catalogue<span class="accent">.</span></h1><p>Every role at every scope: who can give it here, and what it opens. Each cell is worked out from the same rules the platform enforces.</p></div><span class="badge">Read-only</span></div><section><h2>Roles and scopes</h2><p>Roles: ${view.roles.map((role) => `<a class="text-link" href="/admin/access/catalogue/${encodeURIComponent(role)}">${e(ROLE_NAMES[role] ?? role)}</a>`).join(", ")}.</p><p>Scopes: ${view.scopes.map((scope) => e(SCOPE_NAMES[scope] ?? scope)).join("; ")}.</p></section><section><h2>On StudentHub</h2>${table("operator", "Roles on StudentHub itself")}</section><section><h2>On a company</h2>${table("company", "Roles on a company")}</section><section class="next-note"><p>Company owners can also invite their team from the company’s Team page. A role marked “Not given on the Access pages” is never offered here.</p></section>`, "access");
}

export function renderGrantRole(view: GrantCatalogueView, role: string): string {
  const e = escapeHtml;
  const rows = view.rows.filter((row) => row.role === role);
  const table = (place: "operator" | "company", caption: string) =>
    `<div class="directory-table"><table><caption>${e(caption)}</caption><thead><tr><th>Scope</th><th>Given by</th><th>Opens</th></tr></thead><tbody>${rows.filter((row) => row.place === place).map((row) =>
      `<tr><th scope="row">${e(SCOPE_NAMES[row.scope] ?? row.scope)}</th><td>${e(GIVER_TEXT[row.givenBy])}</td><td>${row.opens.length ? `<ul>${row.opens.map((capability) => `<li>${e(CAPABILITY_TEXT[capability])}</li>`).join("")}</ul>` : "Nothing on these pages"}</td></tr>`).join("")}</tbody></table></div>`;
  const name = ROLE_NAMES[role] ?? role;
  return layout(`<p><a class="text-link" href="/admin/access/catalogue">← Grant catalogue</a></p><div class="profile-heading"><div><div class="eyebrow">CATALOGUE VERSION ${e(String(view.version))}</div><h1>${e(name)}<span class="accent">.</span></h1><p>Every scope of this role: who can give it here, and what it opens.</p></div><span class="badge">Read-only</span></div><section><h2>On StudentHub</h2>${table("operator", `${name} on StudentHub itself`)}</section><section><h2>On a company</h2>${table("company", `${name} on a company`)}</section>`, "access", false);
}

export function renderAccessSearch(query: string, people: readonly AccessPerson[] | undefined, queueAvailable = false): string {
  const e = escapeHtml;
  const form = `<form class="directory-filters" method="get" action="/admin/access" role="search"><label>Email address or name<input type="search" name="q" minlength="3" maxlength="254" value="${e(query)}" required></label><button class="sign-out" type="submit">Find</button></form>`;
  const hint = `<p>Enter a full email address, or the first 3 or more letters of a name.</p>`;
  const results = people === undefined ? (query ? `<p class="empty-contexts" role="status">Enter a full email address or at least 3 letters of a name.</p>` : "")
    : people.length === 0 ? `<p class="empty-contexts" role="status">No one matches “${e(query)}”.</p>`
      : `<div class="directory-table"><table><caption>People (${people.length}${people.length === 25 ? ", first 25" : ""})</caption><thead><tr><th>Name</th><th>Email address</th></tr></thead><tbody>${people.map((person) =>
        `<tr><th scope="row"><a class="text-link" href="${e(personHref(person.principalId))}">${e(personName(person))}</a></th><td>${e(person.email ?? "Not recorded")}</td></tr>`).join("")}</tbody></table></div>`;
  return layout(`<div class="profile-heading"><h1>Access<span class="accent">.</span></h1></div><p>Find a person to see and change the roles they hold.</p>${form}${hint}${results}${queueAvailable ? '<p><a class="text-link" href="/admin/access/legacy">Review imported access →</a></p>' : ""}<p><a class="text-link" href="/admin/access/catalogue">See what each role opens →</a></p>`, "access");
}

export interface PersonPageModel {
  readonly person: AccessPerson;
  readonly grants: readonly AccessGrantRow[];
  readonly history: readonly AccessEventRow[];
  readonly orgQuery: string;
  readonly organizations: readonly (AccessOrganization & { readonly options: readonly GrantOption[] })[] | undefined;
  /** Catalogue per current grant's organization, to offer "Take away" only where allowed. */
  readonly revocable: ReadonlySet<string>;
  readonly writable: boolean;
  readonly isSelf: boolean;
  readonly done?: "granted" | "revoked" | "unchanged" | "paused" | "resumed" | "store-granted" | "store-revoked" | "reader-granted" | "reader-revoked";
  /** A6: the live pause, when the pause ports exist. */
  readonly pause?: AccountPause | null;
  /** A6: whether this caller may pause or resume this person. */
  readonly pausable?: boolean;
  /** A9: offer "View as this person". */
  readonly viewAs?: boolean;
  /** G-02: store manager access, when the store ports exist. */
  readonly stores?: PersonStoresModel;
  /** A-20: read-only admin, when the reader ports exist. */
  readonly readers?: PersonReaderModel;
}

export interface PersonReaderModel {
  /** Their live read-only admin, or null. */
  readonly held: OperatorReaderGrant | null;
  /** Whether this caller may give or take it away (operator admins only). */
  readonly manageable: boolean;
  readonly writable: boolean;
}

function renderReaderSection(model: PersonPageModel): string {
  const e = escapeHtml;
  const readers = model.readers;
  if (!readers) return "";
  const { person } = model;
  const form = (action: "grant" | "revoke", label: string) =>
    `<form method="post" action="/admin/access/reader-preview"><input type="hidden" name="action" value="${action}"><input type="hidden" name="targetPrincipalId" value="${e(person.principalId)}">${reasonField(`reader-${action}-reason`)}<button class="sign-out" type="submit">${e(label)}</button></form>`;
  const status = readers.held
    ? `<p role="status"><strong>${e(personName(person))} is a read-only admin</strong>, given by ${e(personName(readers.held.grantedBy))} on ${e(dateText(readers.held.grantedAt))}.</p>`
    : `<p class="empty-contexts" role="status">${e(personName(person))} is not a read-only admin.</p>`;
  const change = !readers.writable ? `<p class="sidebar-note">Changes are unavailable right now.</p>`
    : model.isSelf || !readers.manageable ? ""
      : readers.held ? form("revoke", "Review taking it away")
        : model.pause ? "<p>Their access is paused, so nothing can be given now.</p>"
          : form("grant", "Review giving read-only admin");
  return `<section><h2>Read-only admin</h2><p>Read-only admin adds no role and changes nothing by itself. Each read-only page is opened to it separately. Only StudentHub administrators give it.</p>${status}${change}</section>`;
}

export interface PersonStoresModel {
  /** The stores they manage now; `manageable` when this caller may take it away. */
  readonly held: readonly (AccessStore & { readonly manageable: boolean })[];
  readonly query: string;
  /** Search results, when a store name was searched; `manageable` when this caller may give it. */
  readonly found: readonly (AccessStore & { readonly manageable: boolean })[] | undefined;
  readonly writable: boolean;
}

function renderStoreSection(model: PersonPageModel): string {
  const e = escapeHtml;
  const stores = model.stores;
  if (!stores) return "";
  const { person } = model;
  const changes = stores.writable && !model.isSelf;
  const form = (store: AccessStore, action: "grant" | "revoke", id: string, label: string) =>
    `<form method="post" action="/admin/access/store-preview"><input type="hidden" name="action" value="${action}"><input type="hidden" name="targetPrincipalId" value="${e(person.principalId)}"><input type="hidden" name="storeId" value="${e(store.storeId)}">${reasonField(id)}<button class="sign-out" type="submit">${e(label)}</button></form>`;
  const held = stores.held.length === 0
    ? `<p class="empty-contexts" role="status">${e(personName(person))} manages no store.</p>`
    : `<div class="directory-table"><table><caption>Stores they manage</caption><thead><tr><th>Store</th><th>Company</th>${changes ? "<th>Change</th>" : ""}</tr></thead><tbody>${stores.held.map((store, index) =>
      `<tr><th scope="row">${e(store.name)}</th><td>${e(store.orgName)}</td>${changes ? `<td>${store.manageable ? form(store, "revoke", `store-revoke-reason-${index}`, "Review taking it away") : "—"}</td>` : ""}</tr>`).join("")}</tbody></table></div>`;
  const search = `<form class="directory-filters" method="get" action="${e(personHref(person.principalId))}" role="search"><label>Store name<input type="search" name="store" minlength="1" maxlength="200" value="${e(stores.query)}" required></label><button class="sign-out" type="submit">Find store</button></form>`;
  const found = stores.found === undefined ? ""
    : stores.found.length === 0 ? `<p class="empty-contexts" role="status">No store matches “${e(stores.query)}”.</p>`
      : `<ul class="context-list">${stores.found.map((store, index) => `<li class="profile-card"><strong>${e(store.name)}</strong><p>${e(store.orgName)}</p>${
        !store.manageable ? "<p>You can’t give manager access to this store.</p>"
          : stores.held.some((item) => item.storeId === store.storeId) ? "<p>They already manage this store.</p>"
            : model.pause ? "<p>Their access is paused, so nothing can be given now.</p>"
              : form(store, "grant", `store-grant-reason-${index}`, "Review giving manager access")}</li>`).join("")}</ul>`;
  const give = !stores.writable ? `<p class="sidebar-note">Changes are unavailable right now.</p>`
    : model.isSelf ? "" : `${search}${found}`;
  return `<section><h2>Store manager access</h2><p>A store manager sees one store, never a sibling store or the rest of the company. It adds no role.</p>${held}${give}</section>`;
}

const PAUSE_REFUSAL_TEXT: Readonly<Record<PauseRefusal, string>> = Object.freeze({
  self_change: "You can’t pause your own access. Ask another administrator.",
  unknown_person: "This person no longer exists.",
  not_allowed: "You don’t have the right to pause or resume this person’s access.",
  already_paused: "This person’s access is already paused.",
  not_paused: "This person’s access isn’t paused.",
});
const PAUSE_REFUSAL_STATUS: Readonly<Record<PauseRefusal, number>> = Object.freeze({
  self_change: 403, unknown_person: 404, not_allowed: 403, already_paused: 409, not_paused: 409,
});

function renderPauseSection(model: PersonPageModel): string {
  const e = escapeHtml;
  if (model.pause === undefined) return "";
  const { person, pause } = model;
  const action = pause ? "resume" : "pause";
  const form = model.pausable && !model.isSelf
    ? `<form method="post" action="${e(`/admin/access/people/${encodeURIComponent(person.principalId)}/${action}`)}"><input type="hidden" name="targetPrincipalId" value="${e(person.principalId)}"><input type="hidden" name="action" value="${action}"><label for="pause-reason">Reason (shown to administrators only)</label><textarea id="pause-reason" name="reason" minlength="3" maxlength="${REASON_MAX}" required></textarea><button class="sign-out" type="submit">${pause ? "Resume access" : "Pause access"}</button></form>`
    : "";
  const status = pause
    ? `<p><strong>Access paused</strong> on ${e(dateText(pause.pausedAt))} by ${e(personName(pause.pausedBy))}: ${e(pause.reason)}</p><p>${pause.grants.length + pause.storeGrants.length} role${pause.grants.length + pause.storeGrants.length === 1 ? "" : "s"} will be given back on resume, except at a deleted company or a removed store.</p>`
    : `<p>Pausing takes every role away, signs ${e(personName(person))} out everywhere on their next request, and refuses sign-in until access is resumed. Their profile is hidden from companies while paused.</p>`;
  const view = model.viewAs ? `<p><a class="text-link" href="${e(`/admin/access/people/${encodeURIComponent(person.principalId)}/view`)}">View as ${e(personName(person))}, read-only</a></p>` : "";
  return `<section><h2>Account</h2>${status}${form}${view}</section>`;
}

const reasonField = (id: string): string =>
  `<label for="${id}">Reason (shown to StudentHub administrators and authorized staff; not shown on Your access page)</label><textarea id="${id}" name="reason" minlength="3" maxlength="${REASON_MAX}" required></textarea>`;

export function renderPersonAccess(model: PersonPageModel): string {
  const e = escapeHtml;
  const { person } = model;
  const notice = model.done === "granted" ? "The role was given." : model.done === "revoked" ? "The role was taken away." : model.done === "unchanged" ? "Nothing changed: the person already held this."
    : model.done === "paused" ? "Access was paused." : model.done === "resumed" ? "Access was resumed."
      : model.done === "store-granted" ? "Store manager access was given." : model.done === "store-revoked" ? "Store manager access was taken away."
        : model.done === "reader-granted" ? "Read-only admin was given." : model.done === "reader-revoked" ? "Read-only admin was taken away." : "";
  const grantRows = model.grants.length === 0
    ? `<p class="empty-contexts" role="status">${e(personName(person))} holds no roles.</p>`
    : `<div class="directory-table"><table><caption>Roles held</caption><thead><tr><th>Organization</th><th>Role</th><th>Scope</th><th>Given by</th><th>When</th><th>Reason</th>${model.writable && !model.isSelf ? "<th>Change</th>" : ""}</tr></thead><tbody>${model.grants.map((grant, index) => {
      const key = `${grant.orgId}\u0000${grant.role}`;
      const revoke = model.writable && !model.isSelf && model.revocable.has(key)
        ? `<td><form method="post" action="/admin/access/preview"><input type="hidden" name="action" value="revoke"><input type="hidden" name="targetPrincipalId" value="${e(person.principalId)}"><input type="hidden" name="orgId" value="${e(grant.orgId)}"><input type="hidden" name="role" value="${e(grant.role)}"><input type="hidden" name="scope" value="${e(grant.scope)}">${reasonField(`revoke-reason-${index}`)}<button class="sign-out" type="submit">Review taking it away</button></form></td>`
        : model.writable && !model.isSelf ? "<td>—</td>" : "";
      return `<tr><th scope="row">${e(grant.orgName)}</th><td>${e(ROLE_NAMES[grant.role] ?? grant.role)}</td><td>${e(SCOPE_NAMES[grant.scope] ?? grant.scope)}</td><td>${grant.grantedBy ? e(personName(grant.grantedBy)) : "Unknown"}</td><td>${grant.grantedAt ? e(dateText(grant.grantedAt)) : "Unknown"}</td><td>${grant.reason ? e(grant.reason) : "Not recorded"}</td>${revoke}</tr>`;
    }).join("")}</tbody></table></div>`;
  const orgSearch = `<form class="directory-filters" method="get" action="${e(personHref(person.principalId))}" role="search"><label>Organization name<input type="search" name="org" minlength="1" maxlength="200" value="${e(model.orgQuery)}" required></label><button class="sign-out" type="submit">Find organization</button></form>`;
  const orgResults = model.organizations === undefined ? ""
    : model.organizations.length === 0 ? `<p class="empty-contexts" role="status">No organization matches “${e(model.orgQuery)}”.</p>`
      : `<ul class="context-list">${model.organizations.map((org, index) => org.options.length === 0
        ? `<li class="profile-card"><strong>${e(org.name)}</strong><p>You can’t give roles here.</p></li>`
        : `<li class="profile-card"><form method="post" action="/admin/access/preview"><fieldset><legend>${e(org.name)}</legend><input type="hidden" name="action" value="grant"><input type="hidden" name="targetPrincipalId" value="${e(person.principalId)}"><input type="hidden" name="orgId" value="${e(org.orgId)}"><label for="grant-role-${index}">Role</label><select id="grant-role-${index}" name="role">${org.options.map((option) => `<option value="${e(option.role)}">${e(ROLE_NAMES[option.role] ?? option.role)}</option>`).join("")}</select><label for="grant-scope-${index}">Scope</label><select id="grant-scope-${index}" name="scope">${(org.options[0]?.scopes ?? []).map((scope) => `<option value="${e(scope)}">${e(SCOPE_NAMES[scope] ?? scope)}</option>`).join("")}</select>${reasonField(`grant-reason-${index}`)}<button class="sign-out" type="submit">Review giving this role</button></fieldset></form></li>`).join("")}</ul>`;
  const give = !model.writable ? `<p class="sidebar-note">Changes are unavailable right now.</p>`
    : model.isSelf ? `<p>You can’t change your own access. Ask another administrator.</p>`
      : `${orgSearch}${orgResults}`;
  const history = model.history.length === 0 ? `<p class="empty-contexts">No changes recorded on this page yet.</p>`
    : `<div class="directory-table"><table><caption>Changes (latest ${model.history.length})</caption><thead><tr><th>When</th><th>Change</th><th>Organization</th><th>Role</th><th>Scope</th><th>By</th><th>Reason</th></tr></thead><tbody>${model.history.map((event) =>
      `<tr><td>${e(dateText(event.occurredAt))}</td><td>${event.action === "grant" ? "Given" : "Taken away"}</td><td>${e(event.orgName)}</td><td>${e(ROLE_NAMES[event.role] ?? event.role)}</td><td>${e(event.role === "operator-reader" ? "Read only" : event.storeName === undefined ? SCOPE_NAMES[event.scope] ?? event.scope : `Store: ${event.storeName}`)}</td><td>${e(personName(event.actor))}</td><td>${e(event.reason)}</td></tr>`).join("")}</tbody></table></div>`;
  return layout(`<p><a class="text-link" href="/admin/access">← Find another person</a></p><div class="profile-heading"><h1>${e(personName(person))}<span class="accent">.</span></h1></div><p>${e(person.email ?? "No email address recorded")}</p>${notice ? `<section class="notice context-notice" role="status"><strong>${e(notice)}</strong></section>` : ""}${renderPauseSection(model)}<section><h2>Roles</h2>${grantRows}<p><a class="text-link" href="${e(`/admin/access/people/${encodeURIComponent(person.principalId)}/audit`)}">What their access does now →</a></p></section><section><h2>Give a role</h2>${give}</section>${renderStoreSection(model)}${renderReaderSection(model)}<section><h2>History</h2>${history}</section>`, "access");
}

function renderGrantEffect(name: string, orgName: string, effect: GrantChangeEffect): string {
  const e = escapeHtml;
  const list = (items: readonly CatalogueCapability[]) => `<ul>${items.map((capability) => `<li>${e(CAPABILITY_TEXT[capability])}</li>`).join("")}</ul>`;
  const gained = effect.gained.length ? `<p>${e(name)} will be able to:</p>${list(effect.gained)}` : "";
  const lost = effect.lost.length ? `<p>${e(name)} will no longer be able to:</p>${list(effect.lost)}` : "";
  const gainedBelow = effect.gainedBelow.length ? `<p>In the companies below ${e(orgName)}, ${e(name)} will be able to:</p>${list(effect.gainedBelow)}` : "";
  const lostBelow = effect.lostBelow.length ? `<p>In the companies below ${e(orgName)}, ${e(name)} will no longer be able to:</p>${list(effect.lostBelow)}` : "";
  // The companies below are asked as one company directly below with no roles of
  // its own: this is the scope's reach, not a list of the real sub-companies.
  const belowNote = gainedBelow || lostBelow
    ? `<p class="sidebar-note">“Companies below” shows what this role’s scope reaches. In a particular sub-company, another role ${e(name)} holds there may still give the same.</p>`
    : "";
  const none = gained || lost || gainedBelow || lostBelow ? "" : `<p>Nothing in the <a class="text-link" href="/admin/access/catalogue">grant catalogue</a> changes for ${e(name)}: their other roles already decide it.</p>`;
  return `<section class="grant-effect"><h2>What changes for them</h2>${gained}${lost}${gainedBelow}${lostBelow}${belowNote}${none}</section>`;
}

export function renderGrantAudit(input: {
  readonly person: AccessPerson;
  readonly access: EffectiveAccess;
  readonly names: ReadonlyMap<string, string>;
  readonly pause: AccountPause | null;
  readonly grantCount: number;
}): string {
  const e = escapeHtml;
  const name = personName(input.person);
  const back = personHref(input.person.principalId);
  const source = (grant: { readonly orgId: string; readonly role: string; readonly scope: string }) =>
    `${ROLE_NAMES[grant.role] ?? grant.role} on ${input.names.get(grant.orgId) ?? grant.orgId}, ${(SCOPE_NAMES[grant.scope] ?? grant.scope).toLowerCase()}`;
  const paused = input.pause
    ? `<section class="notice context-notice" role="status"><strong>Access paused</strong> on ${e(dateText(input.pause.pausedAt))} by ${e(personName(input.pause.pausedBy))}. While access is paused, their requests are signed out and nothing below applies.</section>`
    : "";
  const nothing = `<p class="empty-contexts">Nothing in the <a class="text-link" href="/admin/access/catalogue">grant catalogue</a>.</p>`;
  const table = (caption: string, abilities: readonly EffectiveAbility[]) => abilities.length === 0 ? nothing
    : `<div class="directory-table"><table><caption>${e(caption)}</caption><thead><tr><th>Ability</th><th>Because of</th></tr></thead><tbody>${abilities.map((ability) =>
      `<tr><th scope="row">${e(CAPABILITY_TEXT[ability.capability])}</th><td>${ability.from.length ? `<ul>${ability.from.map((grant) => `<li>${e(source(grant))}</li>`).join("")}</ul>` : "Their roles together"}</td></tr>`).join("")}</tbody></table></div>`;
  const operators = input.access.places.filter((place) => place.operator).length;
  const everywhere = `<section><h2>Everywhere on StudentHub</h2><p>These do not depend on an organization.</p>${table("Everywhere on StudentHub", input.access.global)}</section>`;
  const sections = input.access.places.map((place) => {
    const orgName = input.names.get(place.orgId) ?? (operators > 1 ? place.orgId : "StudentHub");
    const title = place.operator ? `On ${orgName} itself` : `On ${orgName}`;
    const below = place.below.length === 0 ? "" : `<h3>In the companies below ${e(orgName)}</h3>${table(`In the companies below ${orgName}`, place.below)}`;
    return `<section><h2>${e(title)}</h2>${table(title, place.here)}${below}</section>`;
  }).join("");
  const belowNote = input.access.places.some((place) => place.below.length > 0)
    ? `<p class="sidebar-note">“Companies below” is asked of a company directly below with no roles of its own: it shows what each role’s scope reaches. In a particular company, another role ${e(name)} holds there may give more.</p>`
    : "";
  const none = input.grantCount === 0 && !input.pause ? `<p class="empty-contexts" role="status">${e(name)} holds no roles, so nothing below is open to them.</p>` : "";
  return layout(`<p><a class="text-link" href="${e(back)}">← ${e(name)}</a></p><div class="profile-heading"><div><div class="eyebrow">GRANT AUDIT</div><h1>What ${e(name)}’s access does now<span class="accent">.</span></h1><p>This is what their roles opened when this page was read. Roles are read again on every request, so a change made since then is not shown here. Each ability names the roles that give it.</p></div><span class="badge">Read-only</span></div>${paused}${none}${everywhere}${sections}${belowNote}<p><a class="text-link" href="${e(back)}">See their roles and the history of changes</a></p>`, "access");
}

export function renderGrantReview(input: {
  readonly person: AccessPerson;
  readonly orgName: string;
  readonly request: GrantChangeRequest;
  readonly result: { readonly kind: "unchanged" } | { readonly kind: "change"; readonly before: string | null; readonly after: string | null; readonly token: GrantToken };
  /** G-02: what the change opens or closes for the person, their other roles counted. */
  readonly effect?: GrantChangeEffect;
}): string {
  const e = escapeHtml;
  const { request, person } = input;
  const back = personHref(person.principalId);
  const facts = `<dl class="profile-fields"><div><dt>Person</dt><dd>${e(personName(person))}</dd></div><div><dt>Organization</dt><dd>${e(input.orgName)}</dd></div><div><dt>Role</dt><dd>${e(ROLE_NAMES[request.role] ?? request.role)}</dd></div><div><dt>Scope</dt><dd>${e(SCOPE_NAMES[input.result.kind === "change" && request.action === "revoke" ? input.result.before ?? request.scope : request.scope] ?? request.scope)}</dd></div><div><dt>Reason</dt><dd>${e(request.reason)}</dd></div></dl>`;
  if (input.result.kind === "unchanged") {
    return layout(`<div class="profile-heading"><h1>Nothing to change<span class="accent">.</span></h1></div><p>${e(personName(person))} already holds this role at this scope or wider.</p>${facts}<a class="button primary" href="${e(back)}">Back to ${e(personName(person))}</a>`, "access");
  }
  const { token } = input.result;
  const hidden = [
    ...(["targetPrincipalId", "orgId", "role", "scope", "action", "reason"] as const).map((key) => [key, request[key]] as const),
    ...GRANT_TOKEN_KEYS.map((key) => [`token.${key}`, token[key]] as const),
  ].map(([key, value]) => `<input type="hidden" name="${e(key)}" value="${e(value)}">`).join("");
  const verb = request.action === "grant"
    ? input.result.before === null ? "Give this role" : "Widen this role to the sub-companies"
    : "Take this role away";
  return layout(`<div class="profile-heading"><h1>Review: ${e(verb.toLowerCase())}<span class="accent">.</span></h1></div><p>The change applies on ${e(personName(person))}’s next request. Confirm within 15 minutes.</p>${facts}${input.effect ? renderGrantEffect(personName(person), input.orgName, input.effect) : ""}<form method="post" action="/admin/access/confirm">${hidden}<button class="button primary" type="submit">${e(verb)}</button></form><a class="text-link" href="${e(back)}">Cancel</a>`, "access");
}

export function renderStoreGrantReview(input: {
  readonly person: AccessPerson;
  readonly store: AccessStore;
  readonly request: StoreGrantRequest;
  readonly result: { readonly kind: "unchanged" } | { readonly kind: "change"; readonly token: GrantToken };
}): string {
  const e = escapeHtml;
  const { request, person, store } = input;
  const name = personName(person);
  const back = personHref(person.principalId);
  const facts = `<dl class="profile-fields"><div><dt>Person</dt><dd>${e(name)}</dd></div><div><dt>Store</dt><dd>${e(store.name)}</dd></div><div><dt>Company</dt><dd>${e(store.orgName)}</dd></div><div><dt>Access</dt><dd>Store manager, this store only</dd></div><div><dt>Reason</dt><dd>${e(request.reason)}</dd></div></dl>`;
  if (input.result.kind === "unchanged") {
    return layout(`<div class="profile-heading"><h1>Nothing to change<span class="accent">.</span></h1></div><p>${e(name)} already manages this store.</p>${facts}<a class="button primary" href="${e(back)}">Back to ${e(name)}</a>`, "access");
  }
  const { token } = input.result;
  const hidden = [
    ...STORE_FIELDS.map((key) => [key, request[key]] as const),
    ...GRANT_TOKEN_KEYS.map((key) => [`token.${key}`, token[key]] as const),
  ].map(([key, value]) => `<input type="hidden" name="${e(key)}" value="${e(value)}">`).join("");
  const verb = request.action === "grant" ? "Give store manager access" : "Take store manager access away";
  const effect = request.action === "grant"
    ? `This gives ${e(name)} store manager access to ${e(store.name)}. It covers this store only. Their other access is not changed.`
    : `This takes away ${e(name)}’s store manager access to ${e(store.name)}. Access they have through a role at ${e(store.orgName)} is not changed.`;
  return layout(`<div class="profile-heading"><h1>Review: ${e(verb.toLowerCase())}<span class="accent">.</span></h1></div><p>Nothing changes until you confirm. Confirm within 15 minutes.</p>${facts}<section class="grant-effect"><h2>What changes for them</h2><p>${effect}</p></section><form method="post" action="/admin/access/store-confirm">${hidden}<button class="button primary" type="submit">${e(verb)}</button></form><a class="text-link" href="${e(back)}">Cancel</a>`, "access");
}

export function renderStoreGrantRefusal(reason: StoreGrantRefusal | "invalid_request" | "unavailable", back: string): string {
  const text = reason === "invalid_request" ? "Some details were missing or not valid. The reason must be 3 to 500 characters."
    : reason === "unavailable" ? "Access changes are unavailable right now. Please try again in a moment."
      : STORE_REFUSAL_TEXT[reason];
  return layout(`<div class="error-page"><h1>Nothing was changed.</h1><p>${escapeHtml(text)}</p><a class="button primary" href="${escapeHtml(back)}">Back</a></div>`, "access");
}

export function renderOperatorReaderReview(input: {
  readonly person: AccessPerson;
  readonly request: OperatorReaderRequest;
  readonly result: { readonly kind: "unchanged" } | { readonly kind: "change"; readonly token: GrantToken };
}): string {
  const e = escapeHtml;
  const { request, person } = input;
  const name = personName(person);
  const back = personHref(person.principalId);
  const facts = `<dl class="profile-fields"><div><dt>Person</dt><dd>${e(name)}</dd></div><div><dt>Access</dt><dd>Read-only admin</dd></div><div><dt>Reason</dt><dd>${e(request.reason)}</dd></div></dl>`;
  if (input.result.kind === "unchanged") {
    return layout(`<div class="profile-heading"><h1>Nothing to change<span class="accent">.</span></h1></div><p>${e(name)} is already a read-only admin.</p>${facts}<a class="button primary" href="${e(back)}">Back to ${e(name)}</a>`, "access");
  }
  const { token } = input.result;
  const hidden = [
    ...READER_FIELDS.map((key) => [key, request[key]] as const),
    ...GRANT_TOKEN_KEYS.map((key) => [`token.${key}`, token[key]] as const),
  ].map(([key, value]) => `<input type="hidden" name="${e(key)}" value="${e(value)}">`).join("");
  const verb = request.action === "grant" ? "Give read-only admin" : "Take read-only admin away";
  const effect = request.action === "grant"
    ? `This makes ${e(name)} a read-only admin. It adds no role and lets them change nothing. Read-only pages open to it only where StudentHub has turned that page on. Their other access is not changed.`
    : `This takes away ${e(name)}’s read-only admin. Their roles and other access are not changed.`;
  return layout(`<div class="profile-heading"><h1>Review: ${e(verb.toLowerCase())}<span class="accent">.</span></h1></div><p>Nothing changes until you confirm. Confirm within 15 minutes.</p>${facts}<section class="grant-effect"><h2>What changes for them</h2><p>${effect}</p></section><form method="post" action="/admin/access/reader-confirm">${hidden}<button class="button primary" type="submit">${e(verb)}</button></form><a class="text-link" href="${e(back)}">Cancel</a>`, "access");
}

export function renderOperatorReaderRefusal(reason: OperatorReaderRefusal | "invalid_request" | "unavailable", back: string): string {
  const text = reason === "invalid_request" ? "Some details were missing or not valid. The reason must be 3 to 500 characters."
    : reason === "unavailable" ? "Access changes are unavailable right now. Please try again in a moment."
      : READER_REFUSAL_TEXT[reason];
  return layout(`<div class="error-page"><h1>Nothing was changed.</h1><p>${escapeHtml(text)}</p><a class="button primary" href="${escapeHtml(back)}">Back</a></div>`, "access");
}

/** A confirm whose outcome is unknown: the change may or may not have been made. */
export function renderUnconfirmed(back: string): string {
  return layout(`<div class="error-page"><h1>We couldn’t confirm the change.</h1><p>The change may or may not have been made. Check this person’s roles and history before you start a new review.</p><a class="button primary" href="${escapeHtml(back)}">Check their access</a></div>`, "access");
}

export function renderAccessRefusal(reason: GrantRefusal | "invalid_request" | "unavailable", back: string): string {
  const text = reason === "invalid_request" ? "Some details were missing or not valid. The reason must be 3 to 500 characters."
    : reason === "unavailable" ? "Access changes are unavailable right now. Please try again in a moment."
      : REFUSAL_TEXT[reason];
  return layout(`<div class="error-page"><h1>Nothing was changed.</h1><p>${escapeHtml(text)}</p><a class="button primary" href="${escapeHtml(back)}">Back</a></div>`, "access");
}

export function renderPauseRefusal(reason: PauseRefusal | "invalid_request" | "unavailable", back: string): string {
  const text = reason === "invalid_request" ? "Some details were missing or not valid. The reason must be 3 to 500 characters."
    : reason === "unavailable" ? "Access changes are unavailable right now. Please try again in a moment."
      : PAUSE_REFUSAL_TEXT[reason];
  return layout(`<div class="error-page"><h1>Nothing was changed.</h1><p>${escapeHtml(text)}</p><a class="button primary" href="${escapeHtml(back)}">Back</a></div>`, "access");
}

/** Keep the sensitive work and document permissions visible before either grant path. */
export function legacyAccessEffect(role: string | null): string {
  const access = role === "store-manager"
    ? "Store managers can see candidates at this store only."
    : role === "org-owner"
    ? "Owners can manage the team, contacts and stores at this company and its sub-companies."
    : role === "recruiter"
    ? "Recruiters can review applications and interviews for this company only."
    : null;
  if (!access) return "";
  return access + " Where enabled, this role also lets the person approve or reject hours and view documents for candidates linked to hiring requests. These can include civil ID images before placement.";
}

/** The offer store supplies only open, current rows for this verified principal. */
function renderOffers(offers: readonly LegacyOffer[] | null | undefined): string {
  if (offers === undefined) return "";
  if (offers === null) return `<p role="status">We can’t check for new company access right now. Your existing access is unchanged.</p>`;
  const e = escapeHtml;
  const content = offers.length === 0 ? `<p role="status">There are no offers for you to review.</p>`
    : `<p>Only accept access you recognise. Declining an offer leaves your existing access unchanged.</p>`
      + offers.map((offer) => {
        const company = e(offer.orgName);
        const title = offer.storeName === null ? company : `${e(offer.storeName)} · ${company}`;
        const effect = legacyAccessEffect(offer.role);
        return `<article class="context-card"><h3>${title}</h3><p>${effect}</p>`
          + `<form method="post" action="/profile/access/accept"><input type="hidden" name="id" value="${e(offer.id)}">`
          + `<input type="hidden" name="version" value="${e(offer.version)}">`
          + `<button class="button primary" type="submit" aria-label="Accept access for ${title}">Accept</button> `
          + `<button class="sign-out" type="submit" formaction="/profile/access/decline" aria-label="Decline access for ${title}">Decline</button></form></article>`;
      }).join("");
  return `<section><h2>Access offers</h2>${content}</section>`;
}

async function respondToOffer(req: IncomingMessage, caller: string, offers: AccessPorts["offers"],
  action: "accept" | "decline", origin: string | undefined, write: AccessPageWriter): Promise<void> {
  const answer = (status: number, text: string) => write(status, "Your access", layout(
    `<h1>Your access</h1><p role="status">${escapeHtml(text)}</p><p><a class="text-link" href="/profile/access">Back to your access</a></p>`, "own"));
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    return answer(403, "Open Your access and try again.");
  }
  const form = await readForm(req);
  if (!form || Object.keys(form).length !== 2 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(form.id ?? "")
    || !/^[0-9a-f]{64}$/.test(form.version ?? "")) return answer(400, "Open Your access and try again.");
  if (!offers) return answer(503, "Responses are switched off right now.");
  let outcome: string;
  try {
    // A staff view never changes the session owner. No form field chooses an account.
    outcome = await offers.respond(caller, form.id!, action, form.version!);
  } catch {
    return answer(503, "We couldn’t confirm your response. Check Your access before trying again.");
  }
  switch (outcome) {
    case "accepted": return answer(200, "You accepted this offer.");
    case "alreadyAccepted": return answer(200, "You already accepted this offer.");
    case "declined": return answer(200, "You declined this offer. Your existing access is unchanged.");
    case "notFound": return answer(404, "This offer isn’t available.");
    case "access.notSignedOff":
    case "access.importNotAccepted": return answer(409, "We can’t process responses right now. Check back later.");
    default: return answer(503, "We couldn’t check this offer. Please try again later.");
  }
}

export function renderOwnAccess(rows: readonly OwnAccessRow[], extra = "", offers?: readonly LegacyOffer[] | null): string {
  const e = escapeHtml;
  const list = rows.length === 0
    ? `<p class="empty-contexts" role="status">You hold no staff or company roles. Your profile is yours whatever roles you hold.</p>`
    : `<div class="directory-table"><table><caption>Roles you hold</caption><thead><tr><th>Organization</th><th>Role</th><th>Scope</th></tr></thead><tbody>${rows.map((row) =>
      `<tr><th scope="row">${e(row.orgName)}</th><td>${e(ROLE_NAMES[row.role] ?? row.role)}</td><td>${e(SCOPE_NAMES[row.scope] ?? row.scope)}</td></tr>`).join("")}</tbody></table></div>`;
  return layout(`<div class="profile-heading"><h1>Your access<span class="accent">.</span></h1>${offers?.length ? "" : '<span class="badge">Read-only</span>'}</div><p>These are the roles you hold in StudentHub. An administrator or your company’s owner changes them.</p>${list}${renderOffers(offers)}${extra}`, "own");
}

const timeText = (value: string): string =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuwait" }).format(new Date(value));

/** U-03: where the person is signed in, and the sign-out-everywhere form. */
export function renderAccount(list: AccountSessionList, notice = "", person: AccessPerson | null = null): string {
  const e = escapeHtml;
  // Name and email are what Universe last sent at sign-in; they are changed in Universe, not here.
  const who = person
    ? `<section><h2>Signed in as</h2><dl class="profile-fields"><div><dt>Name</dt><dd>${e(personName(person))}</dd></div><div><dt>Email</dt><dd>${e(person.email ?? "Not given")}</dd></div></dl>`
      + `<p>Your name and email come from your Universe account, as it last sent them when you signed in. Change them in Universe.</p>`
      + `<p><a class="text-link" href="/profile/access">Your roles in StudentHub →</a></p></section>`
    : "";
  const sessions = list.sessions;
  const rows = sessions.map((item) =>
    `<tr><th scope="row">${item.current ? "This browser" : "Another browser or device"}</th><td>${item.signedInAt ? e(timeText(item.signedInAt)) : "Not recorded"}</td><td>${e(timeText(item.expiresAt))}</td></tr>`).join("");
  // The real number of live sessions, not the capped list: it is what signing out everywhere ends.
  const others = Math.max(0, list.live - (sessions.some((item) => item.current) ? 1 : 0));
  const capped = list.live > sessions.length
    ? `<p>Showing the latest ${sessions.length} of your ${list.live} sign-ins. Signing out everywhere ends all ${list.live}.</p>` : "";
  const summary = others === 0
    ? `<p role="status">You are signed in to StudentHub only in this browser.</p>`
    : `<p role="status">You are signed in to StudentHub in this browser and ${others} other${others === 1 ? "" : "s"}.</p>`;
  return layout(`<div class="profile-heading"><h1>Account<span class="accent">.</span></h1></div>${notice}${who}`
    + `<section><h2>Where you are signed in</h2>${summary}<div class="directory-table"><table><caption>Your StudentHub sign-ins (Kuwait time)</caption><thead><tr><th scope="col">Where</th><th scope="col">Signed in</th><th scope="col">Ends by itself</th></tr></thead><tbody>${rows}</tbody></table></div>${capped}</section>`
    + `<section><h2>Sign out everywhere</h2><p>This signs you out of StudentHub in every browser and device, this one included. Your Universe sign-in is not changed; sign in again to come back.</p>`
    + `<form action="/account/sign-out-everywhere" method="post"><button type="submit">Sign out everywhere</button></form></section>`
    // PD-29: deleting your own account, after signing in again (person-deletion.ts).
    + `<section><h2>Delete your account</h2><p>You can no longer sign in to StudentHub, and companies no longer see your profile. Your Universe account is not changed.</p>`
    + `<p><a class="text-link" href="/account/delete">Delete my account →</a></p></section>`, "account");
}

// --- Request handling ---------------------------------------------------------

const refusalStatus = (reason: GrantRefusal | "invalid_request" | "unavailable"): number =>
  reason === "invalid_request" ? 400 : reason === "unavailable" ? 503 : REFUSAL_STATUS[reason];

/**
 * Answers the Access paths. Returns false (so the gateway's unknown-path 404
 * answers) for a signed-out visitor, a caller without an operator admin or
 * staff grant, an unknown method, and an unknown person id.
 */
export async function handleAccess(
  req: IncomingMessage,
  res: ServerResponse,
  ports: AccessPorts | undefined,
  origin: string | undefined,
  write: AccessPageWriter,
  queueAvailable = false,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const path = url.pathname;
  const offerAction = path === "/profile/access/accept" ? "accept" : path === "/profile/access/decline" ? "decline" : undefined;
  const isOwn = path === "/profile/access" || offerAction !== undefined;
  const isAccount = path === "/account" || path === "/account/sign-out-everywhere";
  if (isAccount) return handleAccount(req, res, ports, origin, write, path);
  const personMatch = PERSON.exec(path);
  const pauseMatch = PAUSE.exec(path);
  const auditMatch = AUDIT.exec(path);
  const catalogueRoleMatch = CATALOGUE_ROLE.exec(path);
  let catalogueRole: string | undefined;
  if (catalogueRoleMatch) {
    if (url.search !== "") return false;
    try { catalogueRole = decodeURIComponent(catalogueRoleMatch[1]!); } catch { return false; }
    if (!ROLE_SLUG.test(catalogueRole)) return false;
  }
  const isAdminPath = path === "/admin/access" || path === "/admin/access/catalogue" || catalogueRole !== undefined || path === "/admin/access/preview" || path === "/admin/access/confirm" || personMatch !== null
    || auditMatch !== null
    || ((path === "/admin/access/store-preview" || path === "/admin/access/store-confirm") && ports?.stores !== undefined)
    || ((path === "/admin/access/reader-preview" || path === "/admin/access/reader-confirm") && ports?.readers !== undefined)
    || (pauseMatch !== null && ports?.pauses !== undefined);
  if (!isOwn && !isAdminPath) return false;
  if (!ports) return false;
  const session = sessionCookie(req.headers.cookie);
  const caller = session ? (await ports.sessions.get(session))?.personId : undefined;
  if (!caller) return false;

  if (offerAction) {
    if (req.method !== "POST" || url.search !== "") return false;
    await respondToOffer(req, caller, ports.offers, offerAction, origin, write);
    return true;
  }
  if (isOwn) {
    if (req.method !== "GET") return false;
    const [own, viewed, offers] = await Promise.all([
      ports.reads.ownGrants(caller), ports.views ? ports.views.viewedOn(caller) : Promise.resolve([]),
      ports.offers?.list(caller).catch(() => null),
    ]);
    write(200, "Your access", renderOwnAccess(own, viewed.length ? `<section><h2>Staff views</h2><ul>${viewed.map((date) => `<li>StudentHub staff opened a view of your account on ${escapeHtml(date.slice(0, 10))}</li>`).join("")}</ul></section>` : "", offers));
    return true;
  }

  const callerGrants = await ports.reads.callerGrants(caller);
  if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds)) return false;

  if (path === "/admin/access/catalogue") {
    if (req.method !== "GET") return false;
    write(200, "Grant catalogue", renderGrantCatalogue(grantCatalogueView(ports.operatorOrgIds)));
    return true;
  }

  if (catalogueRole !== undefined) {
    if (req.method !== "GET") return false;
    const view = grantCatalogueView(ports.operatorOrgIds);
    if (!view.roles.some((role) => role === catalogueRole)) return false;
    write(200, ROLE_NAMES[catalogueRole] ?? catalogueRole, renderGrantRole(view, catalogueRole));
    return true;
  }

  if (path === "/admin/access") {
    if (req.method !== "GET") return false;
    const raw = url.searchParams.get("q") ?? "";
    const query = parsePeopleQuery(raw);
    write(200, "Access", renderAccessSearch(raw.trim(), query ? await ports.reads.findPeople(query) : undefined, queueAvailable));
    return true;
  }

  if (personMatch) {
    if (req.method !== "GET") return false;
    let principalId: string;
    try { principalId = decodeURIComponent(personMatch[1]!); } catch { return false; }
    if (principalId.includes("\u0000")) return false;
    const person = await ports.reads.person(principalId);
    if (!person) return false;
    const orgQuery = (url.searchParams.get("org") ?? "").trim().slice(0, 200);
    const storeQuery = (url.searchParams.get("store") ?? "").trim().slice(0, 200);
    const [grants, history, found, pause, storesHeld, storesFound, readerHeld] = await Promise.all([
      ports.reads.grants(principalId),
      ports.reads.history(principalId),
      orgQuery ? ports.reads.findOrganizations(orgQuery) : Promise.resolve(undefined),
      ports.pauses ? ports.pauses.reads.pause(principalId) : Promise.resolve(undefined),
      ports.stores ? ports.stores.reads.storeGrants(principalId) : Promise.resolve([]),
      ports.stores && storeQuery ? ports.stores.reads.findStores(storeQuery) : Promise.resolve(undefined),
      ports.readers ? ports.readers.reads.operatorReader(principalId) : Promise.resolve(null),
    ]);
    // Ancestors of the held grants' and the stores' companies, for the
    // "take away" and "give" offers: one batched read.
    const held = await ports.reads.organizations([...new Set([
      ...grants.map((grant) => grant.orgId), ...storesHeld.map((store) => store.orgId), ...(storesFound ?? []).map((store) => store.orgId),
    ])]);
    // The offer only: the confirm re-reads and re-decides under the locks.
    const manageable = (store: AccessStore) => {
      const org = held.find((item) => item.orgId === store.orgId);
      return org !== undefined && mayManageStoreAccess(callerGrants, org.orgId, org.ancestors);
    };
    const revocable = new Set<string>();
    for (const grant of grants) {
      const org = held.find((item) => item.orgId === grant.orgId);
      if (!org) continue;
      const options = grantCatalogue({ callerGrants, targetOrgId: org.orgId, targetAncestors: org.ancestors, ...(ports.operatorOrgIds ? { operatorOrgIds: ports.operatorOrgIds } : {}) });
      if (options.some((option) => option.role === grant.role && (option.scopes as readonly string[]).includes(grant.scope))) {
        revocable.add(`${grant.orgId}\u0000${grant.role}`);
      }
    }
    const done = url.searchParams.get("done");
    const doneKinds = ["granted", "revoked", "unchanged", "paused", "resumed", "store-granted", "store-revoked", "reader-granted", "reader-revoked"] as const;
    write(200, personName(person), renderPersonAccess({
      person, grants, history, orgQuery,
      organizations: found?.map((org) => ({ ...org, options: grantCatalogue({ callerGrants, targetOrgId: org.orgId, targetAncestors: org.ancestors, ...(ports.operatorOrgIds ? { operatorOrgIds: ports.operatorOrgIds } : {}) }) })),
      revocable,
      writable: ports.writes !== undefined,
      isSelf: principalId === caller,
      ...((doneKinds as readonly (string | null)[]).includes(done) ? { done: done as (typeof doneKinds)[number] } : {}),
      ...(ports.pauses ? {
        pause: pause ?? null,
        pausable: ports.pauses.writes !== undefined && mayPauseAccount(caller, principalId, callerGrants,
          pause ? pause.grants : grants, ports.operatorOrgIds),
        viewAs: ports.views !== undefined && mayPauseAccount(caller, principalId, callerGrants, pause ? pause.grants : grants, ports.operatorOrgIds),
      } : {}),
      ...(ports.stores ? {
        stores: {
          held: storesHeld.map((store) => ({ ...store, manageable: manageable(store) })),
          query: storeQuery,
          found: storesFound?.map((store) => ({ ...store, manageable: manageable(store) })),
          writable: ports.stores.writes !== undefined,
        },
      } : {}),
      ...(ports.readers ? {
        readers: {
          held: readerHeld,
          manageable: mayManageOperatorReaders(callerGrants, ports.operatorOrgIds),
          writable: ports.readers.writes !== undefined,
        },
      } : {}),
    }));
    return true;
  }

  if (auditMatch) {
    if (req.method !== "GET") return false;
    let principalId: string;
    try { principalId = decodeURIComponent(auditMatch[1]!); } catch { return false; }
    if (principalId.includes("\u0000")) return false;
    const person = await ports.reads.person(principalId);
    if (!person) return false;
    const [grants, pause] = await Promise.all([
      ports.reads.grants(principalId),
      ports.pauses ? ports.pauses.reads.pause(principalId) : Promise.resolve(undefined),
    ]);
    const organizations = await ports.reads.organizations([...new Set(grants.map((grant) => grant.orgId))]);
    const access = effectiveAccess({ held: grants, organizations, ...(ports.operatorOrgIds ? { operatorOrgIds: ports.operatorOrgIds } : {}) });
    const names = new Map(grants.map((grant) => [grant.orgId, grant.orgName] as const));
    write(200, `${personName(person)}: access now`, renderGrantAudit({ person, access, names, pause: pause ?? null, grantCount: grants.length }));
    return true;
  }

  if (pauseMatch && ports.pauses) {
    if (req.method !== "POST") return false;
    let principalId: string;
    try { principalId = decodeURIComponent(pauseMatch[1]!); } catch { return false; }
    const back = personHref(principalId);
    if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
      req.resume();
      write(403, "Access", renderPauseRefusal("invalid_request", back));
      return true;
    }
    const form = await readForm(req);
    const request = form && Object.keys(form).every((key) => key === "targetPrincipalId" || key === "action" || key === "reason")
      ? parsePauseRequest(form) : undefined;
    if (!request || request.targetPrincipalId !== principalId || request.action !== pauseMatch[2]) {
      write(400, "Access", renderPauseRefusal("invalid_request", back));
      return true;
    }
    if (!ports.pauses.writes) {
      write(503, "Access", renderPauseRefusal("unavailable", back));
      return true;
    }
    try {
      const outcome = await ports.pauses.writes.change(caller, request, `access_${randomUUID()}`);
      if (outcome.kind === "refused") {
        write(PAUSE_REFUSAL_STATUS[outcome.reason], "Access", renderPauseRefusal(outcome.reason, back));
        return true;
      }
      res.writeHead(303, { location: personHref(principalId, { done: outcome.kind }), "cache-control": "no-store" });
      res.end();
    } catch {
      // The write may have committed before the error: say so, don't claim nothing changed.
      if (!res.headersSent) write(503, "Access", renderUnconfirmed(back));
      else res.destroy();
    }
    return true;
  }

  if ((path === "/admin/access/store-preview" || path === "/admin/access/store-confirm") && ports.stores) {
    return handleStoreGrant(req, res, ports.stores, ports.reads, caller, origin, write, path);
  }

  if ((path === "/admin/access/reader-preview" || path === "/admin/access/reader-confirm") && ports.readers) {
    return handleOperatorReader(req, res, ports.readers, ports.reads, caller, origin, write, path);
  }

  // Writes: same-origin form posts to the two write paths only; any other
  // method or path is not handled, so the unknown-path 404 answers.
  if (req.method !== "POST" || (path !== "/admin/access/preview" && path !== "/admin/access/confirm")) return false;
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    write(403, "Access", renderAccessRefusal("invalid_request", "/admin/access"));
    return true;
  }
  const form = await readForm(req);
  const request = form ? parseGrantChange(form) : undefined;
  const back = request ? personHref(request.targetPrincipalId) : "/admin/access";
  if (!form || !request) {
    write(400, "Access", renderAccessRefusal("invalid_request", back));
    return true;
  }
  if (!ports.writes) {
    write(503, "Access", renderAccessRefusal("unavailable", back));
    return true;
  }
  try {
    if (path === "/admin/access/preview") {
      const allowed = new Set(["targetPrincipalId", "orgId", "role", "scope", "action", "reason"]);
      if (Object.keys(form).some((key) => !allowed.has(key))) {
        write(400, "Access", renderAccessRefusal("invalid_request", back));
        return true;
      }
      const result = await ports.writes.preview(caller, request);
      // An unknown person is the unknown-path 404, as on the person page.
      if (!result.ok && result.reason === "unknown_person") return false;
      if (!result.ok) {
        write(refusalStatus(result.reason), "Access", renderAccessRefusal(result.reason, back));
        return true;
      }
      const [person, org] = await Promise.all([ports.reads.person(request.targetPrincipalId), ports.reads.organization(request.orgId)]);
      if (!person) return false;
      if (!org) {
        write(404, "Access", renderAccessRefusal("unknown_organization", back));
        return true;
      }
      write(200, "Review access change", renderGrantReview({
        person, orgName: org.name, request,
        result: result.kind === "unchanged" ? { kind: "unchanged" } : result,
        // The effect comes from the snapshot that issued the token, never a second read.
        ...(result.kind === "change" && result.effect ? { effect: result.effect } : {}),
      }));
      return true;
    }
    const allowed = new Set(["targetPrincipalId", "orgId", "role", "scope", "action", "reason", ...GRANT_TOKEN_KEYS.map((key) => `token.${key}`)]);
    if (Object.keys(form).some((key) => !allowed.has(key))) {
      write(400, "Access", renderAccessRefusal("invalid_request", back));
      return true;
    }
    const token = parseGrantToken(Object.fromEntries(GRANT_TOKEN_KEYS.map((key) => [key, form[`token.${key}`]])));
    if (!token) {
      write(409, "Access", renderAccessRefusal("token_invalid", back));
      return true;
    }
    const outcome = await ports.writes.confirm(caller, request, token, `access_${randomUUID()}`);
    if (outcome.kind === "refused" && outcome.reason === "unknown_person") return false;
    if (outcome.kind === "refused") {
      write(refusalStatus(outcome.reason), "Access", renderAccessRefusal(outcome.reason, back));
      return true;
    }
    const done = outcome.kind === "unchanged" ? "unchanged" : outcome.after === null ? "revoked" : "granted";
    res.writeHead(303, { location: personHref(request.targetPrincipalId, { done }), "cache-control": "no-store" });
    res.end();
    return true;
  } catch {
    // A failed preview wrote nothing. A failed confirm may have committed
    // before the error reached us, so it never claims that nothing changed.
    if (!res.headersSent) write(503, "Access", path === "/admin/access/confirm" ? renderUnconfirmed(back) : renderAccessRefusal("unavailable", back));
    else res.destroy();
    return true;
  }
}

/**
 * G-02 store manager access: the same same-origin form post, preview with a
 * single-use token, and confirm as a role change. An unknown person is the
 * unknown-path 404, as on the person page.
 */
async function handleStoreGrant(req: IncomingMessage, res: ServerResponse,
  stores: NonNullable<AccessPorts["stores"]>, reads: AccessReadStore, caller: string, origin: string | undefined,
  write: AccessPageWriter, path: string): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    write(403, "Access", renderStoreGrantRefusal("invalid_request", "/admin/access"));
    return true;
  }
  const form = await readForm(req);
  const request = form ? parseStoreGrant(form) : undefined;
  const back = request ? personHref(request.targetPrincipalId) : "/admin/access";
  const preview = path === "/admin/access/store-preview";
  const allowed = new Set<string>([...STORE_FIELDS, ...(preview ? [] : GRANT_TOKEN_KEYS.map((key) => `token.${key}`))]);
  if (!form || !request || Object.keys(form).some((key) => !allowed.has(key))) {
    write(400, "Access", renderStoreGrantRefusal("invalid_request", back));
    return true;
  }
  if (!stores.writes) {
    write(503, "Access", renderStoreGrantRefusal("unavailable", back));
    return true;
  }
  try {
    if (preview) {
      const result = await stores.writes.preview(caller, request);
      if (!result.ok && result.reason === "unknown_person") return false;
      if (!result.ok) {
        write(STORE_REFUSAL_STATUS[result.reason], "Access", renderStoreGrantRefusal(result.reason, back));
        return true;
      }
      // The person's name only: the store and every fact the decision used
      // come from the snapshot that issued the token.
      const person = await reads.person(request.targetPrincipalId);
      if (!person) return false;
      write(200, "Review store access change", renderStoreGrantReview({
        person, store: result.store, request,
        result: result.kind === "unchanged" ? { kind: "unchanged" } : { kind: "change", token: result.token },
      }));
      return true;
    }
    const token = parseGrantToken(Object.fromEntries(GRANT_TOKEN_KEYS.map((key) => [key, form[`token.${key}`]])));
    if (!token) {
      write(409, "Access", renderStoreGrantRefusal("token_invalid", back));
      return true;
    }
    const outcome = await stores.writes.confirm(caller, request, token);
    if (outcome.kind === "refused" && outcome.reason === "unknown_person") return false;
    if (outcome.kind === "refused") {
      write(STORE_REFUSAL_STATUS[outcome.reason], "Access", renderStoreGrantRefusal(outcome.reason, back));
      return true;
    }
    const done = outcome.kind === "unchanged" ? "unchanged" : outcome.after ? "store-granted" : "store-revoked";
    res.writeHead(303, { location: personHref(request.targetPrincipalId, { done }), "cache-control": "no-store" });
    res.end();
    return true;
  } catch {
    if (!res.headersSent) write(503, "Access", preview ? renderStoreGrantRefusal("unavailable", back) : renderUnconfirmed(back));
    else res.destroy();
    return true;
  }
}

/**
 * A-20 read-only admin: the same same-origin form post, preview with a
 * single-use token, and confirm as a store change. An unknown person is the
 * unknown-path 404, as on the person page.
 */
async function handleOperatorReader(req: IncomingMessage, res: ServerResponse,
  readers: NonNullable<AccessPorts["readers"]>, reads: AccessReadStore, caller: string, origin: string | undefined,
  write: AccessPageWriter, path: string): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    write(403, "Access", renderOperatorReaderRefusal("invalid_request", "/admin/access"));
    return true;
  }
  const form = await readForm(req);
  const request = form ? parseOperatorReaderChange(form) : undefined;
  const back = request ? personHref(request.targetPrincipalId) : "/admin/access";
  const preview = path === "/admin/access/reader-preview";
  const allowed = new Set<string>([...READER_FIELDS, ...(preview ? [] : GRANT_TOKEN_KEYS.map((key) => `token.${key}`))]);
  if (!form || !request || !Object.keys(form).every((key) => allowed.has(key))) {
    write(400, "Access", renderOperatorReaderRefusal("invalid_request", back));
    return true;
  }
  if (!readers.writes) {
    write(503, "Access", renderOperatorReaderRefusal("unavailable", back));
    return true;
  }
  try {
    if (preview) {
      const result = await readers.writes.preview(caller, request);
      if (!result.ok && result.reason === "unknown_person") return false;
      if (!result.ok) {
        write(READER_REFUSAL_STATUS[result.reason], "Access", renderOperatorReaderRefusal(result.reason, back));
        return true;
      }
      const person = await reads.person(request.targetPrincipalId);
      if (!person) return false;
      write(200, "Review read-only admin change", renderOperatorReaderReview({
        person, request,
        result: result.kind === "unchanged" ? { kind: "unchanged" } : { kind: "change", token: result.token },
      }));
      return true;
    }
    const token = parseGrantToken(Object.fromEntries(GRANT_TOKEN_KEYS.map((key) => [key, form[`token.${key}`]])));
    if (!token) {
      write(409, "Access", renderOperatorReaderRefusal("token_invalid", back));
      return true;
    }
    const outcome = await readers.writes.confirm(caller, request, token);
    if (outcome.kind === "refused" && outcome.reason === "unknown_person") return false;
    if (outcome.kind === "refused") {
      write(READER_REFUSAL_STATUS[outcome.reason], "Access", renderOperatorReaderRefusal(outcome.reason, back));
      return true;
    }
    const done = outcome.kind === "unchanged" ? "unchanged" : outcome.after ? "reader-granted" : "reader-revoked";
    res.writeHead(303, { location: personHref(request.targetPrincipalId, { done }), "cache-control": "no-store" });
    res.end();
    return true;
  } catch {
    if (!res.headersSent) write(503, "Access", preview ? renderOperatorReaderRefusal("unavailable", back) : renderUnconfirmed(back));
    else res.destroy();
    return true;
  }
}

const SIGNED_OUT_COOKIE = "__Host-studenthub_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";

/**
 * U-03. Signed out, or without the port: not answered (the unknown-path 404).
 * GET /account lists the person's own sessions; POST /account/sign-out-everywhere,
 * a same-origin form post with no fields, ends all of them and clears the cookie.
 * Both go by the person the session belongs to, never by an id in the request.
 */
async function handleAccount(req: IncomingMessage, res: ServerResponse, ports: AccessPorts | undefined, origin: string | undefined,
  write: AccessPageWriter, path: string): Promise<boolean> {
  if (!ports?.account) return false;
  const session = sessionCookie(req.headers.cookie);
  const caller = session ? (await ports.sessions.get(session))?.personId : undefined;
  if (!session || !caller) return false;
  if (path === "/account") {
    if (req.method !== "GET") return false;
    const [list, person] = await Promise.all([ports.account.list(caller, session), ports.reads.person(caller)]);
    write(200, "Account", renderAccount(list, "", person));
    return true;
  }
  if (req.method !== "POST") return false;
  if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    req.resume();
    write(403, "Account", renderAccount(await ports.account.list(caller, session),
      `<p class="error" role="alert">That request did not come from this page. Nothing changed.</p>`));
    return true;
  }
  const form = await readForm(req);
  if (!form || Object.keys(form).length !== 0) {
    write(400, "Account", renderAccount(await ports.account.list(caller, session),
      `<p class="error" role="alert">That request was not understood. Nothing changed.</p>`));
    return true;
  }
  await ports.account.endAll(caller);
  res.writeHead(303, { location: "/signed-out", "set-cookie": SIGNED_OUT_COOKIE, "cache-control": "no-store" });
  res.end();
  return true;
}
