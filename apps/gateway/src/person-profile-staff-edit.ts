import type { SessionStore } from "@studenthub/login-contract";
import type { PersonProfileField, PersonProfileStaffEditResult, PersonProfileStaffView, PostgresPersonProfileStore } from "@studenthub/db/profile";
import type { PostgresStaffCivilExpiryStore, StaffCivilExpiryView } from "@studenthub/db/access";
import { kuwaitDate, validPersonBirthDate, validatePersonSelfEditValue, PERSON_PROFILE_MINIMUM_AGE, PERSON_SELF_EDIT_FIELDS, SHU372_RULES, type PersonSelfEditInvalidReason } from "@studenthub/profile";
import type { GatewayRoute, GatewayRouteContext } from "./routes/context.js";
import type { PeopleDirectoryPage } from "./people-directory.js";
import { personShell, wantsHtml } from "./web-ui.js";
import { FormTooLarge, readForm } from "./work/pages.js";
import { writeNotFound } from "./shell/error-pages.js";

/**
 * PD-31: staff update a candidate's profile fields.
 *
 * Legacy benchmark, BAWES-Universe/studenthub@55119d3: staff/modules/v1/controllers/CandidateController.php actionUpdate
 * (PATCH v1/candidates/<id>, the staffUpdate scenario of common/models/Candidate.php). Staff edit the same fields the
 * person edits on their own profile, with the same rules, one field per save. Email, civil ID, bank and photos are not
 * here: email belongs to sign-in, and civil ID, bank and documents have their own pages and reviews.
 *
 * GET  /workspace/people/<person>/profile              the person's fields as they see them (StudentHub's or imported)
 *                                                      and the staff edits kept
 * POST /workspace/people/<person>/profile/<field>      one field: value, and the baseline the form was read at
 * POST /workspace/people/<person>/profile/civilExpiry  PD-33: the civil ID expiry (a future date, or empty to clear),
 *                                                      at the civil ID version the form was read at
 *
 * PD-33 (legacy actionJobSearchStatus, actionUpdateCandidateCivilExpiry): job search status is one of the fields, and
 * "not looking" is refused while the person has a current or future work assignment. Email is ADAPT: it is the person's
 * sign-in, owned by Universe, so staff don't change it here (legacy actionUpdateCandidateEmail also ended the person's
 * sessions).
 *
 * Operator staff and admin only, through the People gate and again inside the store's transaction. Anyone else,
 * a bad id or no such person gets the unknown-path 404.
 */

type Store = Pick<PostgresPersonProfileStore, "staffRead" | "staffEdit" | "readOriginChoices">;
export interface PersonProfileStaffEditHttp {
  readonly sessions: Pick<SessionStore, "get">; readonly store: Store; readonly today?: () => string;
  /** PD-33: the civil ID expiry; without it the page has no expiry section and the expiry form is a 404. */
  readonly civilExpiry?: Pick<PostgresStaffCivilExpiryStore, "read" | "set">;
}
type NoticeField = PersonProfileField | "civilExpiry";
const CIVIL_EXPIRY = "civilExpiry";

const FIELDS: readonly PersonProfileField[] = PERSON_SELF_EDIT_FIELDS;
const LABEL: Readonly<Record<PersonProfileField, string>> = {
  displayName: "Name", arabicName: "Arabic name", objective: "Objective", intro: "Introduction", preferredTime: "Preferred working time",
  gender: "Gender", birthDate: "Birth date", drivingLicence: "Driving licence", jobSearchStatus: "Job search status", phone: "Phone",
  handle: "Profile handle", nationality: "Nationality", university: "University", kuwaitiMother: "Kuwaiti mother",
};
const CHOICES: Partial<Readonly<Record<PersonProfileField, readonly (readonly [string, string])[]>>> = {
  gender: [["male", "Male"], ["female", "Female"], ["other", "Other"]],
  drivingLicence: [["true", "Has a driving licence"], ["false", "No driving licence"]],
  jobSearchStatus: [["active", "Looking for work"], ["open_to_offers", "Open to offers"], ["not_looking", "Not looking"]],
  kuwaitiMother: [["true", "Yes"], ["false", "No"]],
};
const REASON: Readonly<Record<PersonSelfEditInvalidReason, string>> = {
  required: "This field can't be left empty.", length: "That is too long.", name: "Enter a first and last name, letters only.",
  arabic_name: "Enter the name in Arabic letters.", spacing: "Remove the extra spaces.", characters: "That value has characters this field doesn't take.",
  date: "Enter a real date.", future: "A birth date can't be in the future.", minimum_age: `The person must be at least ${PERSON_PROFILE_MINIMUM_AGE}.`,
  choice: "Pick one of the choices.", contact_unavailable: "Another person already uses that.",
};
const noticeLabel = (field: NoticeField) => field === CIVIL_EXPIRY ? "Civil ID expiry" : LABEL[field];
const DONE: Readonly<Record<string, string>> = { saved: "Saved. The change is listed under Staff changes below.", unchanged: "Nothing changed: the value was already that." };

const PAGE = /^\/workspace\/people\/([^/]+)\/profile$/;
const SAVE = /^\/workspace\/people\/([^/]+)\/profile\/([A-Za-z]+)$/;
/** The longest value (intro) plus its before value, each character up to 12 bytes form encoded. */
const FORM_LIMIT = SHU372_RULES.intro.maxLength * 2 * 12 + 1024;

const decoded = (segment: string) => { try { return decodeURIComponent(segment); } catch { return undefined; } };
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const when = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuwait" }).format(new Date(iso))} Kuwait time`;
const sessionCookie = (value: string | undefined) => value?.split(";").map((x) => x.trim()).find((x) => x.startsWith("__Host-studenthub_session="))?.slice(26);
const isField = (value: string): value is PersonProfileField => (FIELDS as readonly string[]).includes(value);

type Person = { principalId: string; name: string; active: { orgId: string; role: "staff" | "admin" } };
type Gate = { kind: "ok"; person: Person; actorId: string } | { kind: "status"; status: 401 | 404 | 503 };
/** Selectable choices (active only), plus the names of any saved ids shown (whatever their catalogue status). */
type Choices = { countries: readonly { id: string; label: string }[]; universities: readonly { id: string; label: string }[]; labels?: Readonly<Record<string, string>> };
/** A retired choice's name from the labels map, own keys only (a value such as "constructor" is not a label); else the value. */
const ownLabel = (options: Choices, value: string): string => options.labels && Object.hasOwn(options.labels, value) ? options.labels[value]! : value;

async function gate(people: PeopleDirectoryPage | undefined, service: PersonProfileStaffEditHttp | undefined, session: string | undefined, principalId: string | undefined): Promise<Gate> {
  if (!service || !people?.person || principalId === undefined) return { kind: "status", status: 404 };
  const result = await people.person(session, principalId);
  if (result.status !== 200) return { kind: "status", status: result.status };
  const actor = session ? await service.sessions.get(session) : undefined;
  if (!actor) return { kind: "status", status: 401 };
  const { person, active } = result.body;
  return { kind: "ok", actorId: actor.personId, person: { principalId: person.principalId, name: person.name ?? person.universeName ?? "Unnamed", active } };
}

async function choices(store: Store): Promise<Choices> {
  const read = await store.readOriginChoices();
  return { countries: read.countries.map((c) => ({ id: c.id, label: c.name })), universities: read.universities.map((u) => ({ id: u.id, label: u.name })) };
}

function shown(field: PersonProfileField, value: string | null, options: Choices): string {
  if (value === null) return "None";
  const fixed = CHOICES[field]?.find(([v]) => v === value)?.[1];
  if (fixed) return fixed;
  if (field === "nationality") return options.countries.find((c) => c.id === value)?.label ?? ownLabel(options, value);
  if (field === "university") return options.universities.find((u) => u.id === value)?.label ?? ownLabel(options, value);
  return value;
}

function input(field: PersonProfileField, value: string | null, options: Choices, held = false): string {
  const v = value ?? "", rule = SHU372_RULES[field];
  const select = (list: readonly (readonly [string, string])[]) => {
    // A value matching no choice (an imported label) is a disabled, selected placeholder: an untouched Save can't submit
    // the first choice or a clear; staff pick a choice or None.
    // A held value that matches no choice is a catalogue entry retired since it was saved: it shows by its name.
    const unmatched = value !== null && !list.some(([id]) => id === v);
    const placeholder = held ? `${shown(field, v, options)} (no longer offered): choose` : `${v} (imported): choose`;
    return `<select name="value"${unmatched ? " required" : ""}>${unmatched ? `<option value="" disabled selected>${esc(placeholder)}</option>` : ""}`
      + `${rule.allowClear || value === null ? `<option value=""${v === "" ? " selected" : ""}>${rule.allowClear ? "None" : "Choose"}</option>` : ""}`
      + list.map(([id, label]) => `<option value="${esc(id)}"${id === v ? " selected" : ""}>${esc(label)}</option>`).join("") + "</select>";
  };
  if (CHOICES[field]) return select(CHOICES[field]!);
  if (field === "nationality") return select(options.countries.map((c) => [c.id, c.label] as const));
  if (field === "university") return select(options.universities.map((u) => [u.id, u.label] as const));
  if (field === "birthDate") return `<input type="date" name="value" value="${esc(v)}"${rule.allowClear ? "" : " required"}>`;
  if (field === "intro") return `<textarea name="value" maxlength="${rule.maxLength}">${esc(v)}</textarea>`;
  return `<input name="value" maxlength="${rule.maxLength}" value="${esc(v)}"${rule.allowClear ? "" : " required"}${field === "phone" ? ' type="tel"' : ""}>`;
}

function civilSection(base: string, civil: StaffCivilExpiryView | undefined): string {
  if (!civil) return "";
  const edits = civil.edits.map((e) => `<li>${esc(e.before ?? "None")} to ${esc(e.after ?? "None")}, by ${esc(e.editedByName ?? "Unknown")}, ${esc(when(e.editedAt))}</li>`).join("");
  const body = civil.kind === "none"
    ? '<p class="field-value">No civil ID is recorded for this person, so there is no expiry to set.</p>'
    : `<p class="field-value">${esc(civil.expiry ?? "None recorded")}</p><details><summary>Change civil ID expiry</summary><form method="post" action="${esc(`${base}/profile/${CIVIL_EXPIRY}`)}">`
      + `<input type="hidden" name="version" value="${esc(civil.version)}"><label>Civil ID expiry<input type="date" name="value" value="${esc(civil.expiry ?? "")}"></label>`
      + `<p class="field-meta">A date after today, or empty to clear it. The number and its review are not changed.</p><button type="submit">Save</button></form></details>`;
  return `<section aria-labelledby="civil-expiry"><h2 id="civil-expiry">Civil ID expiry</h2>${body}${edits ? `<ul class="civil-expiry-edits">${edits}</ul>` : ""}</section>`;
}

export function renderPersonProfileStaffEdit(ctx: GatewayRouteContext, person: Person, view: PersonProfileStaffView, options: Choices, notice?: { kind: "done" | "error"; text: string; field?: NoticeField; draft?: string }, civil?: StaffCivilExpiryView): string {
  const base = `/workspace/people/${encodeURIComponent(person.principalId)}`;
  options = { ...options, labels: view.labels ?? {} };
  const banner = notice ? `<section class="notice" role="${notice.kind === "error" ? "alert" : "status"}"><p>${notice.field ? `${esc(noticeLabel(notice.field))}: ` : ""}${esc(notice.text)}</p></section>` : "";
  const rows = FIELDS.map((f) => {
    const field = view.fields[f];
    // What the person sees: StudentHub's value (a held clear shows as cleared), else the imported legacy value.
    const effective = field.held ? field.value : field.imported?.value ?? null;
    const value = field.held
      ? (field.value === null ? `<p class="field-value" data-source="cleared">Cleared on StudentHub</p>` : `<p class="field-value" data-source="platform">${esc(shown(f, field.value, options))}</p>`)
      : field.imported
        ? `<p class="field-value" data-source="imported">${esc(shown(f, field.imported.value, options))}</p><p class="field-meta">Imported from the old StudentHub. Saving here replaces it; clearing hides it.</p>`
        : `<p class="field-value" data-source="none">Not recorded</p>`;
    // A refused save keeps what staff typed in the form; the value above stays what the person sees now.
    const draft = notice?.kind === "error" && notice.field === f ? notice.draft : undefined;
    return `<li class="profile-card" id="field-${f}"><h3>${esc(LABEL[f])}</h3>${value}`
      + `<details${draft !== undefined ? " open" : ""}><summary>Change ${esc(LABEL[f].toLowerCase())}</summary><form method="post" action="${esc(`${base}/profile/${f}`)}">`
      + `<input type="hidden" name="baseline" value="${esc(field.baseline)}">`
      + `<label>${esc(LABEL[f])}${input(f, draft ?? effective, options, draft === undefined && field.held)}</label>${draft !== undefined ? '<p class="field-meta">Your entry is kept below; the value above is the current one.</p>' : ""}<button type="submit">Save</button></form></details></li>`;
  }).join("");
  const edits = view.edits.map((e) => `<tr><td>${esc(LABEL[e.field] ?? e.field)}</td><td>${esc(shown(e.field, e.before, options))}${e.beforeSource === "imported" ? " (imported)" : ""}</td><td>${esc(e.after === null ? "Cleared" : shown(e.field, e.after, options))}</td><td>${esc(e.editedByName ?? "Unknown")}</td><td>${esc(when(e.editedAt))}</td></tr>`).join("");
  const main = `<div class="profile-heading"><h1>Edit profile for ${esc(person.name)}</h1></div>${banner}`
    + `<p class="field-meta">These are the values the person sees: StudentHub's, or the imported one from the old StudentHub where StudentHub holds none.</p>`
    + `<ol class="person-profile-fields">${rows}</ol>`
    + civilSection(base, civil)
    + `<section aria-labelledby="staff-changes"><h2 id="staff-changes">Staff changes</h2>${edits ? `<table><thead><tr><th>Field</th><th>Before</th><th>After</th><th>By</th><th>When</th></tr></thead><tbody>${edits}</tbody></table>` : '<p class="empty-contexts">No staff changes yet.</p>'}</section>`
    + `<p class="field-meta">Email is the person's sign-in and isn't changed here. Civil ID, bank details and documents have their own pages.</p><a class="text-link" href="${esc(base)}">Back to ${esc(person.name)}</a>`;
  return personShell(`Edit profile: ${person.name}`, { ...person.active, organizationName: "StudentHub" }, ctx.login!, main);
}

export const personProfileStaffEditRoute: GatewayRoute = { name: "person-profile-staff-edit", handle: async (ctx) => {
  const method = ctx.request.method, url = new URL(ctx.request.url ?? "/", "http://gateway.invalid"), path = url.pathname;
  const page = method === "GET" || method === "HEAD" ? PAGE.exec(path) : null;
  const post = method === "POST" ? SAVE.exec(path) : null;
  if (!page && !post) return false;
  const service = ctx.login?.staffProfileEdit, session = sessionCookie(ctx.request.headers.cookie);
  if (page) {
    const done = url.searchParams.get("done"), field = url.searchParams.get("field");
    const queryOk = url.search === "" || (url.searchParams.size === 2 && done !== null && Object.hasOwn(DONE, done) && field !== null && (isField(field) || (field === CIVIL_EXPIRY && service?.civilExpiry !== undefined)));
    const g = queryOk ? await gate(ctx.login?.people, service, session, decoded(page[1]!)) : { kind: "status" as const, status: 404 as const };
    if (g.kind !== "ok") return status(ctx, g.status);
    const view = await service!.store.staffRead(g.actorId, g.person.principalId);
    if (!view) return status(ctx, 404);
    if (!wantsHtml(ctx.request.headers.accept)) {
      ctx.response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });
      ctx.response.end(JSON.stringify({ person: { principalId: g.person.principalId, name: g.person.name }, ...view }));
      return true;
    }
    const notice = done ? { kind: "done" as const, text: DONE[done]!, field: field as NoticeField } : undefined;
    const civil = await service!.civilExpiry?.read(g.actorId, g.person.principalId) ?? undefined;
    ctx.writeHtml(ctx.response, 200, renderPersonProfileStaffEdit(ctx, g.person, view, await choices(service!.store), notice, civil), {}, true);
    return true;
  }
  // Same origin, checked before the session or the body is read.
  if (!sameOrigin(ctx)) {
    ctx.request.resume();
    ctx.writeHtml(ctx.response, 403, ctx.pageDocument("Edit profile", "<main id=\"main\"><h1>Edit profile</h1><p>This form must be sent from StudentHub itself.</p></main>"));
    return true;
  }
  const principalId = decoded(post![1]!), field = post![2]!;
  const civilPost = field === CIVIL_EXPIRY && service?.civilExpiry !== undefined;
  if (url.search !== "" || (!isField(field) && !civilPost)) { ctx.request.resume(); return status(ctx, 404); }
  const g = await gate(ctx.login?.people, service, session, principalId);
  if (g.kind !== "ok") { ctx.request.resume(); return status(ctx, g.status); }
  if (civilPost) return saveCivilExpiry(ctx, service!, g);
  if (!isField(field)) return status(ctx, 404);
  let body: Record<string, string> | undefined;
  try { body = await readForm(ctx.request, ["value", "baseline"], FORM_LIMIT); }
  catch (error) { if (error instanceof FormTooLarge) return refuse(ctx, service!, g, 400, field, REASON.length); throw error; }
  if (!body || body.value === undefined || body.baseline === undefined || body.baseline.length === 0) return refuse(ctx, service!, g, 400, field, "Open the page again and retry.");
  const checked = validatePersonSelfEditValue(field, body.value, service!.today?.() ?? kuwaitDate(new Date()));
  if (!checked.ok) return refuse(ctx, service!, g, 400, field, REASON[checked.reason], body.value);
  const result: PersonProfileStaffEditResult = await service!.store.staffEdit(g.actorId, g.person.principalId, { field, value: checked.value, baseline: body.baseline });
  if (result.kind === "saved" || result.kind === "unchanged") {
    ctx.response.writeHead(303, { location: `/workspace/people/${encodeURIComponent(g.person.principalId)}/profile?done=${result.kind}&field=${field}`, "cache-control": "no-store" });
    ctx.response.end();
    return true;
  }
  if (result.kind === "stale") return refuse(ctx, service!, g, 409, field, "Someone changed this field meanwhile. Check the value below and try again.", body.value);
  if (result.kind === "taken") return refuse(ctx, service!, g, 409, field, REASON.contact_unavailable, body.value);
  if (result.kind === "assigned") return refuse(ctx, service!, g, 409, field, "This person has a current or future work assignment, so they can't be set to not looking. End the assignment first.", body.value);
  if (result.kind === "invalid") return refuse(ctx, service!, g, 400, field, field === "kuwaitiMother" ? "Kuwaiti mother applies only when the nationality isn't Kuwaiti." : REASON.choice, body.value);
  return status(ctx, 404);
} };

function status(ctx: GatewayRouteContext, code: 401 | 404 | 503): true {
  if (code === 404) writeNotFound(ctx.request, ctx.response);
  else ctx.writeHtml(ctx.response, code, ctx.renderError(code, ctx.login), {}, true);
  return true;
}

/** The page again with a refusal: the value was invalid (400), or the field changed or the value is taken (409). */
async function refuse(ctx: GatewayRouteContext, service: PersonProfileStaffEditHttp, g: Extract<Gate, { kind: "ok" }>, code: 400 | 409, field: NoticeField, message: string, draft?: string): Promise<true> {
  const view = await service.store.staffRead(g.actorId, g.person.principalId);
  if (!view) return status(ctx, 404);
  const civil = await service.civilExpiry?.read(g.actorId, g.person.principalId) ?? undefined;
  ctx.writeHtml(ctx.response, code, renderPersonProfileStaffEdit(ctx, g.person, view, await choices(service.store), { kind: "error", text: message, field, ...(draft !== undefined ? { draft } : {}) }, civil), {}, true);
  return true;
}

/** PD-33: the civil ID expiry, at the version (revision and write time) the form was read at. */
async function saveCivilExpiry(ctx: GatewayRouteContext, service: PersonProfileStaffEditHttp, g: Extract<Gate, { kind: "ok" }>): Promise<true> {
  let body: Record<string, string> | undefined;
  try { body = await readForm(ctx.request, ["value", "version"], 1024); }
  catch (error) { if (error instanceof FormTooLarge) return refuse(ctx, service, g, 400, CIVIL_EXPIRY, REASON.length); throw error; }
  const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(body?.version ?? "") ? body!.version! : undefined;
  if (!body || body.value === undefined || version === undefined) return refuse(ctx, service, g, 400, CIVIL_EXPIRY, "Open the page again and retry.");
  if (body.value !== "" && !validPersonBirthDate(body.value)) return refuse(ctx, service, g, 400, CIVIL_EXPIRY, REASON.date);
  const result = await service.civilExpiry!.set(g.actorId, g.person.principalId, { expiry: body.value === "" ? null : body.value, expectedVersion: version });
  if (result.kind === "saved" || result.kind === "unchanged") {
    ctx.response.writeHead(303, { location: `/workspace/people/${encodeURIComponent(g.person.principalId)}/profile?done=${result.kind}&field=${CIVIL_EXPIRY}`, "cache-control": "no-store" });
    ctx.response.end();
    return true;
  }
  if (result.kind === "not_future") return refuse(ctx, service, g, 400, CIVIL_EXPIRY, "The expiry must be after today.");
  if (result.kind === "stale") return refuse(ctx, service, g, 409, CIVIL_EXPIRY, "The civil ID changed meanwhile. Check the expiry below and try again.");
  if (result.kind === "no_civil_id") return refuse(ctx, service, g, 409, CIVIL_EXPIRY, "No civil ID is recorded for this person.");
  return status(ctx, 404);
}

function sameOrigin(ctx: GatewayRouteContext): boolean {
  const origin = ctx.login?.web?.origin;
  return Boolean(origin) && ctx.request.headers.origin === origin && ctx.request.headers["sec-fetch-site"] !== "cross-site";
}
