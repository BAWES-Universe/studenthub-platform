import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { SessionStore } from "@studenthub/login-contract";
import {
  BANK_TRANSFER_TYPES, CatalogueError, CATALOGUE_TYPES, normalizeBankPaymentDetails, normalizeCatalogueInput, normalizeCurrencyDetails,
  type BankPaymentDetails, type CatalogueActor, type CatalogueItem, type CatalogueItemInput, type CatalogueSubmission, type CatalogueType, type CurrencyDetails,
} from "@studenthub/reference-catalogue";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import type { GatewayRouteContext } from "./routes/context.js";
import { writeNotFound } from "./shell/error-pages.js";

const LABELS: Readonly<Record<CatalogueType, string>> = {
  country: "Countries", currency: "Currencies", bank: "Banks", tag: "Tags", brand: "Brands", mall: "Malls",
  university: "Universities", major: "Majors", degree: "Degrees", "degree-group": "Degree groups", area: "Areas",
};

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function sessionCookie(value: string | undefined): string | undefined {
  for (const item of value?.split(";") ?? []) {
    const [key, ...parts] = item.trim().split("=");
    const candidate = parts.join("=");
    if (key === "__Host-studenthub_session" && /^[A-Za-z0-9_-]{43}$/.test(candidate)) return candidate;
  }
  return undefined;
}

function plain(ctx: GatewayRouteContext, status: 400 | 401 | 404): boolean {
  // Refused callers, unknown catalogues and unknown entries all get the gateway's unknown-path 404.
  if (status === 404) { writeNotFound(ctx.request, ctx.response); return true; }
  ctx.writeHtml(ctx.response, status, ctx.renderError(status, ctx.login));
  return true;
}

function unavailable(ctx: GatewayRouteContext): boolean {
  ctx.writeHtml(ctx.response, 503, ctx.pageDocument("Reference data unavailable", '<main id="main" class="error-page"><h1>Reference data unavailable</h1><p>Reference data is unavailable right now.</p></main>'));
  return true;
}

/**
 * A-07 writes: who is writing, and the key that signs each reviewed change. Without the key
 * (SAFE_WRITE_SIGNING_KEY, as for the other reviewed writes) the pages stay read-only.
 */
export interface ReferenceDataWrites { readonly sessions: Pick<SessionStore, "get">; readonly secret?: Buffer; readonly now?: () => Date }
type Signing = ReferenceDataWrites & { readonly secret: Buffer };

type Operator = { readonly role: "staff" | "admin"; readonly orgId: string };
type Action = "add" | "change" | "remove" | "details";
/** A bank's payment details or a currency's details, as the catalogue's own rule normalized them. */
type DetailsValues = Omit<BankPaymentDetails, "bankId" | "updatedAt"> | Omit<CurrencyDetails, "currencyId" | "updatedAt">;
type Change = { readonly action: Action; readonly id?: string; readonly input?: CatalogueItemInput; readonly details?: DetailsValues };
/**
 * What the review showed, signed by the server: confirm writes only this, only for the same person,
 * role, organization, session and catalogue, before it expires. seen is the version the write requires;
 * addId makes an add once-only.
 */
type Intent = {
  readonly v: 1; readonly actor: string; readonly role: Operator["role"]; readonly orgId: string; readonly session: string; readonly type: CatalogueType;
  readonly action: Action; readonly id?: string; readonly name?: string; readonly code?: string; readonly seen?: string; readonly addId?: string; readonly exp: number;
  /** For "details": the values to write, and the details' version the review showed (null when it showed none). */
  readonly details?: DetailsValues; readonly seenDetails?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORM_LIMIT = 8 * 1024;
const INTENT_TTL_MS = 15 * 60 * 1000;
const FIELDS: Readonly<Record<Exclude<Action, "details">, readonly string[]>> = { add: ["action", "name", "code"], change: ["action", "id", "name", "code"], remove: ["action", "id"] };
/** Only banks and currencies carry details; only an operator admin changes them (the catalogue's own write rule). */
type DetailsType = "bank" | "currency";
const DETAIL_FIELDS: Readonly<Record<DetailsType, readonly string[]>> = {
  bank: ["action", "id", "swift_code", "iban_bank_code", "abk_code", "transfer_type"],
  currency: ["action", "id", "symbol", "decimal_places"],
};
const TRANSFER_LABELS: Readonly<Record<BankPaymentDetails["transferType"], string>> = { local: "Local transfer", international: "International transfer", within_bank: "Within the bank" };
const DETAIL_ERRORS: Readonly<Record<string, string>> = {
  invalid_swift_code: "A SWIFT code is 8 or 11 letters and digits: 4 letters for the bank, 2 for the country, then 2 (or 5) letters or digits.",
  invalid_iban_bank_code: "An IBAN bank code is 4 letters or digits.",
  invalid_abk_code: "An ABK code is a whole number from 0 to 100.",
  invalid_transfer_type: "Choose a transfer type.",
  invalid_currency_symbol: "A symbol is 1 to 8 characters, without control characters.",
  invalid_currency_decimal_places: "Decimal places is a whole number from 0 to 4.",
};
const isDetailsType = (type: CatalogueType): type is DetailsType => type === "bank" || type === "currency";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/**
 * What a signature is for. Details reviews are signed for their own purpose, so a gateway that knows only
 * add, change and remove (and reads any other action as a removal) never accepts one.
 */
const CATALOGUE_PURPOSE = "reference-data-confirm-v1", DETAILS_PURPOSE = "reference-data-details-v1";
const purposeOf = (action: unknown) => action === "details" ? DETAILS_PURPOSE : CATALOGUE_PURPOSE;
const mac = (secret: Buffer, payload: string, purpose: string) => createHmac("sha256", secret).update(`${purpose}\0${payload}`).digest("base64url");

function sign(secret: Buffer, intent: Intent): string {
  const payload = Buffer.from(JSON.stringify(intent)).toString("base64url");
  return `${payload}.${mac(secret, payload, purposeOf(intent.action))}`;
}

/** The token's payload, parsed, only when its signature under `sign` (for the payload it claims) holds. */
function signedPayload<T>(token: string, sign: (payload: string, claimed: T) => string): T | undefined {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return undefined;
  let claimed: T;
  try { claimed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as T; } catch { return undefined; }
  if (typeof claimed !== "object" || claimed === null) return undefined;
  const expected = Buffer.from(sign(payload, claimed)), given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  return claimed;
}

/** The signed intent, only when the signature holds and it was issued to this caller for this catalogue and has not expired. */
function verify(writes: Signing, token: string, who: CatalogueActor, session: string, type: CatalogueType): Intent | undefined {
  // The signature must hold for the purpose the claimed action belongs to.
  const intent = signedPayload<Intent>(token, (payload, claimed) => mac(writes.secret, payload, purposeOf(claimed.action)));
  if (!intent) return undefined;
  const now = (writes.now?.() ?? new Date()).getTime();
  return intent.v === 1 && intent.actor === who.principalRef && intent.role === who.role && intent.orgId === who.orgId
    && intent.session === sha256(session) && intent.type === type && typeof intent.exp === "number" && intent.exp > now ? intent : undefined;
}

function page(ctx: GatewayRouteContext, status: number, title: string, main: string): boolean {
  ctx.writeHtml(ctx.response, status, ctx.pageDocument(title, `<main id="main" class="profile-main">${main}</main>`));
  return true;
}
const crumbs = (type: CatalogueType) => `<nav aria-label="Breadcrumb"><a href="/reference-data">Reference data</a> › <a href="/reference-data/${type}">${LABELS[type]}</a></nav>`;
const codeText = (code: string | undefined) => code === undefined ? "None" : escapeHtml(code);
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

/** The catalogue's own actor: the person's id is hashed, as the catalogue stores only an opaque reference. */
async function actor(writes: ReferenceDataWrites, session: string, operator: Operator): Promise<CatalogueActor | undefined> {
  const record = await writes.sessions.get(session);
  return record ? { principalRef: sha256(record.personId), orgId: operator.orgId, role: operator.role } : undefined;
}

async function form(ctx: GatewayRouteContext): Promise<URLSearchParams | undefined> {
  const type = ctx.request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") { ctx.request.resume(); return undefined; }
  // Bytes first, decoded once: a character split across chunks stays whole, and the limit counts real bytes.
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += part.length;
    if (size > FORM_LIMIT) { ctx.request.resume(); return undefined; }
    chunks.push(part);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** A preview's form: exact keys for the action, each once; the name and code are normalized by the catalogue's own rule. */
function parseChange(type: CatalogueType, params: URLSearchParams): Change | "invalid" | { error: string } {
  const action = params.get("action");
  if (action === "details") return isDetailsType(type) ? parseDetails(type, params) : "invalid";
  if (action !== "add" && action !== "change" && action !== "remove") return "invalid";
  const keys = [...params.keys()];
  if (keys.length !== new Set(keys).size || keys.some((key) => !FIELDS[action].includes(key))) return "invalid";
  if (action !== "add" && !UUID.test(params.get("id") ?? "")) return "invalid";
  const id = action === "add" ? undefined : params.get("id")!;
  if (action === "remove") return { action, id };
  const code = params.get("code")?.trim() ?? "";
  let input: CatalogueItemInput;
  try { input = normalizeCatalogueInput({ name: params.get("name") ?? "", ...(code ? { code } : {}) }); }
  catch (error) {
    if (error instanceof CatalogueError && error.code === "invalid_catalogue_code") return { error: "A code is 1 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit." };
    return { error: "A name is 1 to 160 characters, without control characters." };
  }
  return { action, ...(id ? { id } : {}), input };
}

/** A details preview's form: exact keys for the catalogue, each once; the values are normalized by the catalogue's own rule. */
function parseDetails(type: DetailsType, params: URLSearchParams): Change | "invalid" | { error: string } {
  const keys = [...params.keys()];
  if (keys.length !== DETAIL_FIELDS[type].length || new Set(keys).size !== keys.length || keys.some((key) => !DETAIL_FIELDS[type].includes(key))) return "invalid";
  const id = params.get("id")!;
  if (!UUID.test(id)) return "invalid";
  try {
    const details = type === "bank"
      ? normalizeBankPaymentDetails({ swiftCode: params.get("swift_code")!, ibanBankCode: params.get("iban_bank_code")!, abkCode: params.get("abk_code")!, transferType: params.get("transfer_type")! })
      : normalizeCurrencyDetails({ symbol: params.get("symbol")!, decimalPlaces: /^[0-9]{1,2}$/.test(params.get("decimal_places")!.trim()) ? Number(params.get("decimal_places")!.trim()) : params.get("decimal_places") });
    return { action: "details", id, details };
  } catch (error) {
    if (error instanceof CatalogueError && DETAIL_ERRORS[error.code]) return { error: DETAIL_ERRORS[error.code]! };
    return "invalid";
  }
}

/** The details an entry has now, or undefined when it has none. */
async function currentDetails(ctx: GatewayRouteContext, who: CatalogueActor, type: DetailsType, id: string): Promise<BankPaymentDetails | CurrencyDetails | undefined> {
  try { return type === "bank" ? await ctx.catalogue!.bankPaymentDetails(who, id) : await ctx.catalogue!.currencyDetails(who, id); }
  catch (error) {
    if (error instanceof CatalogueError && (error.code === "bank_payment_details_not_found" || error.code === "currency_details_not_found")) return undefined;
    throw error;
  }
}

/** The details as rows: label and shown value, in the form's order. */
function detailRows(type: DetailsType, details: DetailsValues | undefined): readonly (readonly [string, string])[] {
  if (type === "bank") {
    const bank = details as Omit<BankPaymentDetails, "bankId" | "updatedAt"> | undefined;
    return [["SWIFT code", bank ? escapeHtml(bank.swiftCode) : "Not set"], ["IBAN bank code", bank ? escapeHtml(bank.ibanBankCode) : "Not set"],
      ["ABK code", bank ? escapeHtml(bank.abkCode) : "Not set"], ["Transfer type", bank ? escapeHtml(TRANSFER_LABELS[bank.transferType]) : "Not set"]];
  }
  const currency = details as Omit<CurrencyDetails, "currencyId" | "updatedAt"> | undefined;
  return [["Symbol", currency ? escapeHtml(currency.symbol) : "Not set"], ["Decimal places", currency ? String(currency.decimalPlaces) : "Not set"]];
}
const detailsTitle = (type: DetailsType) => type === "bank" ? "Payment details" : "Currency details";
const valuesOf = (details: BankPaymentDetails | CurrencyDetails): DetailsValues => "bankId" in details
  ? { swiftCode: details.swiftCode, ibanBankCode: details.ibanBankCode, abkCode: details.abkCode, transferType: details.transferType }
  : { symbol: details.symbol, decimalPlaces: details.decimalPlaces };

/** The details section of an entry page, with the change form for an operator admin on an active entry when writes are wired. */
function detailsSection(type: DetailsType, item: CatalogueItem, details: BankPaymentDetails | CurrencyDetails | undefined, editable: boolean): string {
  const shown = `<dl>${detailRows(type, details && valuesOf(details)).map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join("")}${details ? `<dt>Details updated</dt><dd>${escapeHtml(details.updatedAt)}</dd>` : ""}</dl>`;
  if (!editable) return `<section aria-labelledby="details-title"><h2 id="details-title">${detailsTitle(type)}</h2>${shown}</section>`;
  const value = (text: string | undefined) => text === undefined ? "" : ` value="${escapeHtml(text)}"`;
  const bank = details && "bankId" in details ? details : undefined, currency = details && "currencyId" in details ? details : undefined;
  const fields = type === "bank"
    ? `<label>SWIFT code <input name="swift_code" maxlength="11" required${value(bank?.swiftCode)}></label><label>IBAN bank code <input name="iban_bank_code" maxlength="4" required${value(bank?.ibanBankCode)}></label><label>ABK code <input name="abk_code" maxlength="3" inputmode="numeric" required${value(bank?.abkCode)}></label><label>Transfer type <select name="transfer_type" required>${bank ? "" : '<option value="" selected>Choose</option>'}${BANK_TRANSFER_TYPES.map((kind) => `<option value="${kind}"${bank?.transferType === kind ? " selected" : ""}>${TRANSFER_LABELS[kind]}</option>`).join("")}</select></label>`
    : `<label>Symbol <input name="symbol" required${value(currency?.symbol)}></label><label>Decimal places <input name="decimal_places" maxlength="1" inputmode="numeric" required${value(currency === undefined ? undefined : String(currency.decimalPlaces))}></label>`;
  return `<section aria-labelledby="details-title"><h2 id="details-title">${detailsTitle(type)}</h2>${shown}<form method="post" action="/reference-data/${type}/preview">${hidden("action", "details")}${hidden("id", item.id)}${fields}<button class="button" type="submit">Review ${detailsTitle(type).toLowerCase()}</button></form></section>`;
}

/**
 * Candidate suggestions (universities, as in legacy onboarding; majors are accepted by the catalogue too): operator staff
 * and admins list the pending ones and approve or reject each through review and confirm. Approving adds the entry to
 * the catalogue; a decision is made once, by whoever confirms first.
 */
const SUBMISSION_LABELS: Readonly<Record<CatalogueSubmission["type"], string>> = { university: "University", major: "Major" };
type Decision = "approved" | "rejected";
type ModerationIntent = {
  readonly v: 1; readonly kind: "moderate"; readonly actor: string; readonly role: Operator["role"]; readonly orgId: string; readonly session: string;
  readonly id: string; readonly decision: Decision; readonly exp: number;
};
const moderationMac = (secret: Buffer, payload: string) => createHmac("sha256", secret).update(`reference-data-moderate-v1\0${payload}`).digest("base64url");
const submissionsCrumbs = '<nav aria-label="Breadcrumb"><a href="/reference-data">Reference data</a> › <a href="/reference-data/submissions">Suggested entries</a></nav>';

function verifyModeration(writes: Signing, token: string, who: CatalogueActor, session: string): ModerationIntent | undefined {
  const intent = signedPayload<ModerationIntent>(token, (payload) => moderationMac(writes.secret, payload));
  if (!intent) return undefined;
  const now = (writes.now?.() ?? new Date()).getTime();
  // The same binding as a catalogue review: this person, role, organization and session.
  return intent.v === 1 && intent.kind === "moderate" && who.principalRef === intent.actor && who.role === intent.role && who.orgId === intent.orgId
    && sha256(session) === intent.session && UUID.test(intent.id) && (intent.decision === "approved" || intent.decision === "rejected")
    && typeof intent.exp === "number" && now < intent.exp ? intent : undefined;
}

/** /reference-data/submissions, its preview and its confirm, for an operator the page already let in. */
async function handleSubmissions(ctx: GatewayRouteContext, url: URL, step: "preview" | "confirm" | undefined, writes: Signing | undefined, session: string, operator: Operator): Promise<boolean> {
  if (step) {
    if (url.search !== "") { ctx.request.resume(); return plain(ctx, 400); }
    if (!ctx.catalogue || !writes) { ctx.request.resume(); return unavailable(ctx); }
    try {
      const params = await form(ctx);
      const invalid = () => page(ctx, 400, "Suggested entries", `${submissionsCrumbs}<h1>Nothing was changed</h1><p>The form was not as expected. Start again from the list.</p>`);
      const who = await actor(writes, session, operator);
      if (step === "preview") {
        const keys = params ? [...params.keys()] : [];
        const decision = params?.get("decision"), id = params?.get("id") ?? "";
        if (keys.length !== 2 || !keys.includes("decision") || !keys.includes("id") || (decision !== "approved" && decision !== "rejected") || !UUID.test(id)) return invalid();
        if (!who) return plain(ctx, 401);
        const submission = await ctx.catalogue.submission(who, id);
        if (!submission) return plain(ctx, 404);
        if (submission.status !== "pending") return decided(ctx);
        const intent: ModerationIntent = { v: 1, kind: "moderate", actor: who.principalRef, role: operator.role, orgId: operator.orgId, session: sha256(session), id, decision, exp: (writes.now?.() ?? new Date()).getTime() + INTENT_TTL_MS };
        const payload = Buffer.from(JSON.stringify(intent)).toString("base64url");
        const what = SUBMISSION_LABELS[submission.type].toLowerCase();
        const summary = decision === "approved"
          ? `<p>Approve <strong>${escapeHtml(submission.name)}</strong>. It is added to ${LABELS[submission.type]} and offered from then on.</p>`
          : `<p>Reject <strong>${escapeHtml(submission.name)}</strong>. No ${what} is added.</p>`;
        return page(ctx, 200, "Review: Suggested entries", `${submissionsCrumbs}<h1>Review the decision</h1>${summary}<form method="post" action="/reference-data/submissions/confirm">${hidden("intent", `${payload}.${moderationMac(writes.secret, payload)}`)}<button class="button primary" type="submit">Confirm</button></form><a class="text-link" href="/reference-data/submissions">Cancel</a>`);
      }
      const token = params ? confirmToken(params) : undefined;
      if (!token) return invalid();
      if (!who) return plain(ctx, 401);
      const intent = verifyModeration(writes, token, who, session);
      if (!intent) return page(ctx, 400, "Suggested entries", `${submissionsCrumbs}<h1>Nothing was changed</h1><p>This review has expired or was not made by you here. Review the decision again.</p>`);
      try { await ctx.catalogue.moderate(who, intent.id, intent.decision); }
      catch (error) {
        if (!(error instanceof CatalogueError)) throw error;
        if (error.code === "catalogue_submission_not_pending") return decided(ctx);
        if (error.status === 409) return page(ctx, 409, "Suggested entries", `${submissionsCrumbs}<h1>Nothing was changed</h1><p>The catalogue already has an entry with that name. Reject the suggestion instead.</p>`);
        throw error;
      }
      ctx.response.writeHead(303, { location: "/reference-data/submissions", "cache-control": "no-store" });
      ctx.response.end();
      return true;
    } catch {
      if (!ctx.response.headersSent) return unavailable(ctx);
      ctx.response.destroy();
      return true;
    }
  }
  // The queue takes one query key, a non-empty cursor, as the catalogue lists do.
  const queryKeys = [...url.searchParams.keys()], [cursor] = url.searchParams.getAll("cursor");
  if (queryKeys.length > 1 || queryKeys.some((key) => key !== "cursor") || (queryKeys.length === 1 && !cursor)) return plain(ctx, 400);
  if (!ctx.catalogue) return unavailable(ctx);
  try {
    // Listing is open to every operator the page lets in; the reader's reference is not recorded.
    const reader: CatalogueActor = { principalRef: sha256(session), orgId: operator.orgId, role: operator.role };
    const list = await ctx.catalogue.submissions(reader, { status: "pending", cursor, pageSize: 50 });
    const decide = (item: CatalogueSubmission, decision: Decision, label: string) => `<form method="post" action="/reference-data/submissions/preview">${hidden("decision", decision)}${hidden("id", item.id)}<button class="button" type="submit">${label}</button></form>`;
    const rows = list.items.map((item) => `<tr><th scope="row">${escapeHtml(item.name)}</th><td>${SUBMISSION_LABELS[item.type]}</td><td>${escapeHtml(item.submittedAt)}</td>${writes ? `<td>${decide(item, "approved", "Review approval")}${decide(item, "rejected", "Review rejection")}</td>` : ""}</tr>`).join("");
    const listing = rows ? `<table><thead><tr><th>Name</th><th>Catalogue</th><th>Suggested</th>${writes ? "<th>Decision</th>" : ""}</tr></thead><tbody>${rows}</tbody></table>` : "<p>No suggestions are waiting.</p>";
    const next = list.nextCursor ? `<p><a href="/reference-data/submissions?cursor=${encodeURIComponent(list.nextCursor)}">Next page</a></p>` : "";
    return page(ctx, 200, "Suggested entries", `<nav aria-label="Breadcrumb"><a href="/reference-data">Reference data</a></nav><h1>Suggested entries</h1><p>Candidates suggest universities that aren't listed. Approve one to add it to the list.</p>${listing}${next}`);
  } catch (error) {
    if (error instanceof CatalogueError && error.code === "invalid_cursor") return plain(ctx, 400);
    return unavailable(ctx);
  }
}

function decided(ctx: GatewayRouteContext): boolean {
  return page(ctx, 409, "Suggested entries", `${submissionsCrumbs}<h1>Nothing was changed</h1><p>This suggestion was already decided.</p>`);
}

/** A confirm's form is the signed intent alone. */
function confirmToken(params: URLSearchParams): string | undefined {
  const keys = [...params.keys()];
  return keys.length === 1 && keys[0] === "intent" && params.get("intent") ? params.get("intent")! : undefined;
}

async function activeItem(ctx: GatewayRouteContext, type: CatalogueType, id: string): Promise<CatalogueItem | undefined> {
  const found = await ctx.catalogue!.resolveHistorical(type, id);
  return found && found.status === "active" && found.type === type ? found : undefined;
}

async function review(ctx: GatewayRouteContext, type: CatalogueType, change: Change, writes: Signing, who: CatalogueActor, session: string): Promise<boolean> {
  const current = change.id ? await activeItem(ctx, type, change.id) : undefined;
  if (change.id && !current) return plain(ctx, 404);
  if (change.action === "details") return reviewDetails(ctx, type as DetailsType, change, writes, who, session, current!);
  const row = (label: string, before: string | undefined, after: string) =>
    `<tr><th scope="row">${label}</th><td>${before ?? "—"}</td><td>${after}</td></tr>`;
  const summary = change.action === "add"
    ? `<p>Add this entry to ${LABELS[type]}.</p><table><thead><tr><th>Field</th><th>Now</th><th>After</th></tr></thead><tbody>${row("Name", undefined, escapeHtml(change.input!.name))}${row("Code", undefined, codeText(change.input!.code))}</tbody></table>`
    : change.action === "change"
      ? `<p>Change this entry in ${LABELS[type]}.</p><table><thead><tr><th>Field</th><th>Now</th><th>After</th></tr></thead><tbody>${row("Name", escapeHtml(current!.name), escapeHtml(change.input!.name))}${row("Code", codeText(current!.code), codeText(change.input!.code))}</tbody></table>`
      : `<p>Remove <strong>${escapeHtml(current!.name)}</strong> (code ${codeText(current!.code)}) from ${LABELS[type]}. Records that already use it keep it; it is no longer offered.</p>`;
  return page(ctx, 200, `Review: ${LABELS[type]}`, `${crumbs(type)}<h1>Review the change</h1>${summary}<form method="post" action="/reference-data/${type}/confirm">${hidden("intent", sign(writes.secret, intentFor(writes, type, change, who, session, current)))}<button class="button primary" type="submit">Confirm</button></form><a class="text-link" href="/reference-data/${type}${change.id ? `/${change.id}` : ""}">Cancel</a>`);
}

async function reviewDetails(ctx: GatewayRouteContext, type: DetailsType, change: Change, writes: Signing, who: CatalogueActor, session: string, item: CatalogueItem): Promise<boolean> {
  const before = await currentDetails(ctx, who, type, item.id);
  const now = detailRows(type, before && valuesOf(before)), after = detailRows(type, change.details);
  const rows = now.map(([label, value], index) => `<tr><th scope="row">${label}</th><td>${value}</td><td>${after[index]![1]}</td></tr>`).join("");
  const intent: Intent = { ...intentFor(writes, type, change, who, session, item), details: change.details!, seenDetails: before?.updatedAt ?? null };
  return page(ctx, 200, `Review: ${LABELS[type]}`, `${crumbs(type)}<h1>Review the change</h1><p>Change the ${detailsTitle(type).toLowerCase()} of <strong>${escapeHtml(item.name)}</strong>.</p><table><thead><tr><th>Field</th><th>Now</th><th>After</th></tr></thead><tbody>${rows}</tbody></table><form method="post" action="/reference-data/${type}/confirm">${hidden("intent", sign(writes.secret, intent))}<button class="button primary" type="submit">Confirm</button></form><a class="text-link" href="/reference-data/${type}/${item.id}">Cancel</a>`);
}

function intentFor(writes: Signing, type: CatalogueType, change: Change, who: CatalogueActor, session: string, current: CatalogueItem | undefined): Intent {
  return {
    v: 1, actor: who.principalRef, role: who.role as Operator["role"], orgId: who.orgId, session: sha256(session), type, action: change.action,
    ...(change.id ? { id: change.id } : {}), ...(change.input ? { name: change.input.name, ...(change.input.code === undefined ? {} : { code: change.input.code }) } : {}),
    ...(current ? { seen: current.updatedAt } : {}), ...(change.action === "add" ? { addId: randomUUID() } : {}),
    exp: (writes.now?.() ?? new Date()).getTime() + INTENT_TTL_MS,
  };
}

/** Writes exactly the signed intent; the version it was reviewed at is enforced inside the catalogue's write. */
async function commit(ctx: GatewayRouteContext, type: CatalogueType, intent: Intent, who: CatalogueActor): Promise<boolean> {
  const changed = () => page(ctx, 409, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>The entry changed while you were reviewing. Look at it again before you change it.</p>`);
  const input = { name: intent.name, ...(intent.code === undefined ? {} : { code: intent.code }) };
  try {
    if (intent.action === "details") {
      if (!isDetailsType(type) || !intent.details || intent.seenDetails === undefined) return changed();
      const options = { expectedUpdatedAt: intent.seenDetails };
      if (type === "bank") await ctx.catalogue!.setBankPaymentDetails(who, intent.id!, intent.details, options);
      else await ctx.catalogue!.setCurrencyDetails(who, intent.id!, intent.details, options);
    } else if (intent.action === "add") await ctx.catalogue!.create(who, type, input, { id: intent.addId! });
    else if (intent.action === "change") await ctx.catalogue!.update(who, type, intent.id!, input, { expectedUpdatedAt: intent.seen! });
    else if (intent.action === "remove") await ctx.catalogue!.remove(who, type, intent.id!, { expectedUpdatedAt: intent.seen! });
    // Never read an action this page does not know as a removal.
    else return page(ctx, 400, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>The form was not as expected. Start again from the list.</p>`);
  } catch (error) {
    if (!(error instanceof CatalogueError)) throw error;
    if (error.code === "catalogue_item_changed" || error.status === 404) return changed();
    if (error.status === 403) return page(ctx, 403, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>Only an operator admin can change these details.</p>`);
    if (error.status !== 409) throw error;
    // The same reviewed add confirmed again: it was already written once, so nothing more is written.
    if (intent.action === "add" && await ctx.catalogue!.resolveHistorical(type, intent.addId!)) return done(ctx, type, intent);
    return page(ctx, 409, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>${LABELS[type]} already has an entry with that name.</p>`);
  }
  return done(ctx, type, intent);
}

function done(ctx: GatewayRouteContext, type: CatalogueType, change: Intent): boolean {
  ctx.response.writeHead(303, { location: change.action === "change" || change.action === "details" ? `/reference-data/${type}/${change.id}` : `/reference-data/${type}`, "cache-control": "no-store" });
  ctx.response.end();
  return true;
}

export async function handleReferenceDataPage(ctx: GatewayRouteContext): Promise<boolean> {
  if (!ctx.login?.navigation) return false;
  const url = new URL(ctx.request.url ?? "/", "http://gateway.invalid");
  const match = /^\/reference-data(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (!match) return false;
  const method = ctx.request.method, step = match[1] !== undefined && (match[2] === "preview" || match[2] === "confirm") ? match[2] : undefined;
  if (step ? method !== "POST" : method !== "GET" && method !== "HEAD") return false;
  const wired = ctx.login.referenceData;
  const writes: Signing | undefined = wired?.secret ? { ...wired, secret: wired.secret } : undefined;
  // A refusal before the form is read still drains it, so the answer reaches the client.
  const refuse = (answer: () => boolean) => { ctx.request.resume(); return answer(); };
  if (step) {
    // Same origin, before the session or the body is read.
    const origin = ctx.login.web?.origin;
    if (!origin || ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site")
      return refuse(() => page(ctx, 403, "Reference data", "<h1>Nothing was changed</h1><p>Reference data must be changed from StudentHub itself.</p>"));
  }

  const session = sessionCookie(ctx.request.headers.cookie);
  let navigation;
  try { navigation = await ctx.login.navigation.open(session, new URLSearchParams()); }
  catch { return refuse(() => unavailable(ctx)); }
  if (navigation.status === 401) return refuse(() => plain(ctx, 401));
  if (navigation.status !== 200) return refuse(() => navigation.status === 503 ? unavailable(ctx) : plain(ctx, 404));
  const contexts = navigation.body.contexts.filter((context) =>
    (context.role === "staff" || context.role === "admin") && DEFAULT_OPERATOR_ORG_IDS.includes(context.orgId));
  // Admin wins when the person holds both; the catalogue records the role that wrote.
  const chosen = contexts.find((context) => context.role === "admin") ?? contexts[0];
  if (!chosen) return refuse(() => plain(ctx, 404));
  const operator: Operator = { role: chosen.role as Operator["role"], orgId: chosen.orgId };

  const rawType = match[1];
  const id = match[2];
  if (rawType === "submissions") {
    if (id !== undefined && !step) return refuse(() => plain(ctx, 404));
    return handleSubmissions(ctx, url, step, writes, session!, operator);
  }
  const type = CATALOGUE_TYPES.find((candidate) => candidate === rawType);
  if (rawType !== undefined && !type) return refuse(() => plain(ctx, 404));
  if (type === undefined) {
    if (url.searchParams.size !== 0) return plain(ctx, 400);
    if (!ctx.catalogue) return unavailable(ctx);
    const links = CATALOGUE_TYPES.map((catalogue) => `<li><a href="/reference-data/${catalogue}">${LABELS[catalogue]}</a></li>`).join("");
    ctx.writeHtml(ctx.response, 200, ctx.pageDocument("Reference data", `<main id="main" class="profile-main"><h1>Reference data</h1><ul>${links}</ul><p><a href="/reference-data/submissions">Suggested entries</a></p></main>`));
    return true;
  }

  if (step) {
    if (url.search !== "") return refuse(() => plain(ctx, 400));
    if (!ctx.catalogue || !writes) return refuse(() => unavailable(ctx));
    try {
      const params = await form(ctx);
      const invalid = () => page(ctx, 400, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>The form was not as expected. Start again from the list.</p>`);
      if (step === "preview") {
        const change = params ? parseChange(type, params) : "invalid";
        if (change === "invalid") return invalid();
        if ("error" in change) return page(ctx, 400, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>${escapeHtml(change.error)}</p>`);
        if (change.action === "details" && operator.role !== "admin") return page(ctx, 403, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>Only an operator admin can change these details.</p>`);
        const who = await actor(writes, session!, operator);
        if (!who) return plain(ctx, 401);
        return await review(ctx, type, change, writes, who, session!);
      }
      const token = params ? confirmToken(params) : undefined;
      if (!token) return invalid();
      const who = await actor(writes, session!, operator);
      if (!who) return plain(ctx, 401);
      const intent = verify(writes, token, who, session!, type);
      if (!intent) return page(ctx, 400, LABELS[type], `${crumbs(type)}<h1>Nothing was changed</h1><p>This review has expired or was not made by you here. Review the change again.</p>`);
      return await commit(ctx, type, intent, who);
    } catch {
      if (!ctx.response.headersSent) return unavailable(ctx);
      ctx.response.destroy();
      return true;
    }
  }

  if (id !== undefined) {
    if (url.searchParams.size !== 0) return plain(ctx, 400);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return plain(ctx, 404);
    if (!ctx.catalogue) return unavailable(ctx);
    try {
      const item = await ctx.catalogue.resolveHistorical(type, id);
      if (!item) return plain(ctx, 404);
      const removed = item.status === "deleted";
      const escapedName = escapeHtml(String(item.name));
      // Change and remove forms, for an active entry when writes are wired.
      const forms = !removed && writes
        ? `<form method="post" action="/reference-data/${type}/preview">${hidden("action", "change")}${hidden("id", item.id)}<label>Name <input name="name" maxlength="160" required value="${escapedName}"></label><label>Code <input name="code" maxlength="32" value="${escapeHtml(item.code ?? "")}"></label><button class="button" type="submit">Review change</button></form>`
          + `<form method="post" action="/reference-data/${type}/preview">${hidden("action", "remove")}${hidden("id", item.id)}<button class="button" type="submit">Review removal</button></form>`
        : "";
      let section = "";
      if (isDetailsType(type)) {
        // Reading details is open to every operator the page lets in; the reader's reference is not recorded.
        const reader: CatalogueActor = { principalRef: sha256(session!), orgId: operator.orgId, role: operator.role };
        section = detailsSection(type, item, await currentDetails(ctx, reader, type, item.id), !removed && !!writes && operator.role === "admin");
      }
      const details = `<dl><dt>Code</dt><dd>${escapeHtml(item.code ?? "None")}</dd><dt>State</dt><dd>${removed ? "Removed" : "Active"}</dd><dt>Created</dt><dd>${escapeHtml(item.createdAt)}</dd><dt>Updated</dt><dd>${escapeHtml(item.updatedAt)}</dd>${removed ? `<dt>Removed</dt><dd>${escapeHtml(item.deletedAt)}</dd>` : ""}</dl>`;
      ctx.writeHtml(ctx.response, 200, ctx.pageDocument(item.name, `<main id="main" class="profile-main"><nav aria-label="Breadcrumb"><a href="/reference-data">Reference data</a></nav><p><a href="/reference-data/${type}">Back to ${LABELS[type]}</a></p><h1>${escapedName}</h1>${details}${section}${forms}</main>`));
    } catch (error) {
      if (error instanceof CatalogueError && error.code === "invalid_catalogue_id") return plain(ctx, 404);
      return unavailable(ctx);
    }
    return true;
  }

  const cursors = url.searchParams.getAll("cursor");
  if (url.searchParams.size > 1 || [...url.searchParams.keys()].some((key) => key !== "cursor") || cursors.length > 1 || (cursors.length === 1 && !cursors[0])) return plain(ctx, 400);
  if (!ctx.catalogue) return unavailable(ctx);
  try {
    const list = await ctx.catalogue.list(type, { cursor: cursors[0], pageSize: 50 });
    const rows = list.items.map((item) => `<tr><th scope="row"><a href="/reference-data/${type}/${item.id}">${escapeHtml(item.name)}</a></th><td>${escapeHtml(item.code ?? "None")}</td></tr>`).join("");
    const listing = rows ? `<table><thead><tr><th>Name</th><th>Code</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No entries yet.</p>";
    const next = list.nextCursor ? `<p><a href="/reference-data/${type}?cursor=${encodeURIComponent(list.nextCursor)}">Next page</a></p>` : "";
    const add = writes ? `<form method="post" action="/reference-data/${type}/preview">${hidden("action", "add")}<label>Name <input name="name" maxlength="160" required></label><label>Code <input name="code" maxlength="32"></label><button class="button" type="submit">Review new entry</button></form>` : "";
    const label = LABELS[type];
    ctx.writeHtml(ctx.response, 200, ctx.pageDocument(label, `<main id="main" class="profile-main"><nav aria-label="Breadcrumb"><a href="/reference-data">Reference data</a></nav><h1>${label}</h1>${listing}${next}${add}</main>`));
  } catch (error) {
    if (error instanceof CatalogueError && error.code === "invalid_cursor") return plain(ctx, 400);
    return unavailable(ctx);
  }
  return true;
}
