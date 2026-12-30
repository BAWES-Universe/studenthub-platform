import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { clientAddress, type AddressList } from "../../../../packages/access/src/index.js";
import { ID_CARD_BATCH_MAX, ID_CARD_PAGE_SIZE, ID_CARD_VIEWS } from "../../../../packages/reports/src/id-cards.js";
import { ID_CARD_VERIFY_PATH } from "../../../../packages/reports/src/id-card-verify.js";
import type { PublicPhoto } from "../../../../packages/reports/src/public-photo.js";
import type { IdCardAction, IdCardCheck, IdCardListRow, IdCardView, IdCardWriteResult, OwnIdCard } from "../../../../packages/reports/src/id-cards.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { handleCertificates, type CertificatesHttpService, type OwnPagesLanguage } from "./certificates-http.js";
import { handleCandidateStatistics, type CandidateStatisticsHttpService } from "./candidate-statistics-http.js";
import { handleStatistics, type StatisticsHttpService } from "./statistics-http.js";
import { handleCampaigns, type CampaignsHttpService } from "./campaigns-http.js";
import { handleWebhooks, type WebhooksHttpService } from "../comms/webhooks-http.js";
import { handleRevenue, type RevenueHttpService } from "./revenue-http.js";
import { handleCandidateEvaluations, type CandidateEvaluationsHttpService } from "./candidate-evaluations-http.js";

/**
 * S8 ID cards on the web.
 *
 * GET /workspace/id-cards is the staff page (legacy staff "Candidate ID cards"): who is
 * assigned and has no card, whose card has expired, and every card issued, with a name
 * search. POST issues or renews cards for the people ticked, all or nothing, each valid three
 * months from today. Only StudentHub staff see the page; anyone else, signed out included,
 * gets the same not found whatever the method.
 *
 * GET /profile/id-card is the person's own card: name, card number, company, store and the
 * date it is valid until, or a note that they have no card yet. GET /profile/id-card.pdf is
 * the same card to print. GET /workspace/id-cards/print?person=...&person=... is a batch of
 * cards as one PDF for staff (legacy's generate returned a zip of card images).
 *
 * GET /v/<token> is the public page behind the QR code on a printed card. Anyone may open it,
 * signed in or not. It shows only the name, photo (valid cards only, through a one-minute photo
 * link), company and whether the card is valid, never the
 * civil ID, phone or employee ID, and a link that was not signed by this server shows the same
 * not found as one for a card that does not exist. The page is not indexed or cached. Each
 * client address may open it and its photo PUBLIC_CHECK_LIMIT.max times a minute together; past that it gets a 429 with
 * Retry-After, before any card is looked up.
 */
export interface IdCardsHttpService {
  isStaff(principalId: string): Promise<boolean>;
  list(viewer: string, view: IdCardView, name: string | null, page: number): Promise<{ readonly rows: readonly IdCardListRow[]; readonly total: number; readonly today: string } | undefined>;
  write(viewer: string, action: IdCardAction, people: readonly string[]): Promise<IdCardWriteResult>;
  own(personId: string): Promise<(OwnIdCard & { readonly valid: boolean }) | undefined>;
  ownPdf(personId: string, origin?: string): Promise<Buffer | undefined>;
  staffPdf(viewer: string, people: readonly string[], origin?: string): Promise<{ readonly status: "ok"; readonly pdf: Buffer } | { readonly status: "refused"; readonly refusals: readonly { readonly personId: string; readonly code: "no_card" }[] } | { readonly status: "invalid" } | { readonly status: "not_found" }>;
  /** The public check behind the QR code; absent when no verification key is configured. */
  check?(token: string): Promise<IdCardCheck>;
  /** The holder's photo for a valid card's public page, rebuilt without metadata; null for every refusal. */
  publicPhoto?(token: string, key: string, clientHash: string): Promise<PublicPhoto | null>;
  /** S8 experience certificates, sharing this service's staff check. */
  certificates?: CertificatesHttpService;
  /** A person's own statistics (legacy candidate `Statistic` list). */
  candidateStatistics?: CandidateStatisticsHttpService;
  /** P-3 staff statistics, sharing this service's staff check. */
  statistics?: StatisticsHttpService;
  /** A-22 marketing campaigns, sharing this service's staff check. */
  campaigns?: CampaignsHttpService;
  /** A-23 webhooks, for operator admins. */
  webhooks?: WebhooksHttpService;
  /** A-31 revenue, for operator admins only. */
  revenue?: RevenueHttpService;
  /** A-30 candidate evaluation question bank, sharing this service's staff check. */
  candidateEvaluations?: CandidateEvaluationsHttpService;
  /** The per-address brake on the public check; absent means no limit (tests, no key). */
  publicLimit?: PublicCheckLimit;
}

export interface PublicCheckLimit {
  /** Counts the request: undefined when it may go on, or the seconds to wait. */
  hit(req: IncomingMessage): number | undefined;
  /** The keyed hash of the request's client address (22 base64url characters), as recorded for a public photo read. */
  client(req: IncomingMessage): string;
}
export const PUBLIC_CHECK_LIMIT = Object.freeze({ max: 30, windowSeconds: 60, addresses: 10_000 });

/**
 * A fixed-window count per client address, kept in this gateway process. The address (the
 * rightmost untrusted forwarded hop behind a trusted proxy, as the abuse gate reads it) is held
 * only as an HMAC (under `key`, or one made at start), so neither the memory nor the photo read
 * record ever holds a raw address. At most
 * `addresses` windows are kept: expired ones are swept first, then the oldest are dropped. It is
 * a brake on walking or scraping the page, not a gate: each gateway process counts on its own.
 */
export function publicCheckLimit(options: { readonly trustedProxies: AddressList; readonly key?: Buffer; readonly max?: number; readonly windowSeconds?: number; readonly addresses?: number; readonly nowMs?: () => number }): PublicCheckLimit {
  const key = options.key ?? randomBytes(32), counts = new Map<string, { start: number; count: number }>();
  const max = options.max ?? PUBLIC_CHECK_LIMIT.max, windowMs = (options.windowSeconds ?? PUBLIC_CHECK_LIMIT.windowSeconds) * 1000, cap = options.addresses ?? PUBLIC_CHECK_LIMIT.addresses;
  const now = options.nowMs ?? Date.now;
  const client = (req: IncomingMessage) => createHmac("sha256", key).update(clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], options.trustedProxies) ?? "unknown").digest().subarray(0, 16).toString("base64url");
  return { client, hit(req) {
    const at = now(), id = client(req);
    let held = counts.get(id);
    if (!held || at - held.start >= windowMs) {
      if (held) counts.delete(id);
      if (counts.size >= cap) for (const [k, v] of counts) if (at - v.start >= windowMs) counts.delete(k);
      while (counts.size >= cap) counts.delete(counts.keys().next().value!);
      held = { start: at, count: 0 }; counts.set(id, held);
    }
    held.count += 1;
    return held.count > max ? Math.max(1, Math.ceil((held.start + windowMs - at) / 1000)) : undefined;
  } };
}

export const ID_CARDS_PATH = "/workspace/id-cards", OWN_ID_CARD_PATH = "/profile/id-card", PRINT_PATH = "/workspace/id-cards/print", OWN_PDF_PATH = "/profile/id-card.pdf";
const LIMIT = 16384;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const cookie = (v: string | undefined) => v?.split(";").map(x => x.trim()).find(x => x.startsWith("__Host-studenthub_session="))?.slice(26);
const VIEW_LABELS: Record<IdCardView, string> = { needs: "Need a card", expired: "Expired", issued: "All cards" };
const REFUSALS: Record<string, string> = { unknown_person: "is not a StudentHub account", not_assigned: "is not assigned to a store", no_card: "has no card to renew" };

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, body: Record<string, unknown>, title: string, message: string, extra = ""): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, pageDocument(title, `<main class="profile-main"><h1>${esc(title)}</h1><p>${esc(message)}</p>${extra}</main>`), { "cache-control": "no-store" }); return true; }
  return json(res, status, body);
}
function pdf(res: ServerResponse, bytes: Buffer, fileName: string): true {
  res.writeHead(200, { "content-type": "application/pdf", "content-disposition": "attachment; filename=\"" + fileName + "\"", "content-length": String(bytes.length),
    "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(bytes); return true;
}
const PUBLIC_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" } as const;
const REASONS = { expired: ["This card has expired.", "انتهت صلاحية هذه البطاقة."], not_assigned: ["The holder no longer works through StudentHub.", "حامل البطاقة لم يعد يعمل عن طريق StudentHub."] } as const;

/** The public verification page. Same not found for a bad link, a forged one and a missing card. */
async function verifyPage(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService | undefined, path: string): Promise<true> {
  req.resume();
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET", ...PUBLIC_HEADERS }); res.end(); return true; }
  const wait = service?.publicLimit?.hit(req);
  if (wait !== undefined) {
    const headers = { "retry-after": String(wait), ...PUBLIC_HEADERS };
    if (!wantsHtml(req.headers.accept)) { res.writeHead(429, { "content-type": "application/json", "x-content-type-options": "nosniff", ...headers }); res.end(JSON.stringify({ status: "rate_limited" })); return true; }
    writeHtml(res, 429, pageDocument("Please slow down", `<main class="profile-main"><h1>Please slow down</h1><p>Too many card checks from this address. Try again in a minute.</p><p lang="ar" dir="rtl">عدد كبير من عمليات التحقق من هذا العنوان. حاول مرة أخرى بعد دقيقة.</p></main>`), headers);
    return true;
  }
  const photoPath = /^\/v\/([^/]{1,80})\/photo$/.exec(path);
  if (photoPath) return photoReply(req, res, service, photoPath[1]!);
  const result: IdCardCheck = service?.check && path.length <= 80 ? await service.check(path.slice(ID_CARD_VERIFY_PATH.length)).catch(() => ({ status: "unknown" as const })) : { status: "unknown" };
  const html = wantsHtml(req.headers.accept);
  if (result.status === "unknown") {
    if (!html) { res.writeHead(404, { "content-type": "application/json", "x-content-type-options": "nosniff", ...PUBLIC_HEADERS }); res.end(JSON.stringify({ status: "not_found" })); return true; }
    writeHtml(res, 404, pageDocument("Card not found", `<main class="profile-main"><h1>Card not found</h1><p>This link does not match a StudentHub ID card.</p><p lang="ar" dir="rtl">هذا الرابط لا يطابق أي بطاقة من StudentHub.</p></main>`), PUBLIC_HEADERS);
    return true;
  }
  const photo = result.photoKey ? `${path}/photo?k=${encodeURIComponent(result.photoKey)}` : null;
  const body = { status: "ok", name: result.name, company: result.company, validUntil: result.validUntil, valid: result.valid, reason: result.reason, photo };
  if (!html) { res.writeHead(200, { "content-type": "application/json", "x-content-type-options": "nosniff", ...PUBLIC_HEADERS }); res.end(JSON.stringify(body)); return true; }
  const verdict = result.valid ? `<p role="status"><strong>Valid ID card</strong> · <span lang="ar" dir="rtl">بطاقة سارية</span></p>`
    : `<p role="alert"><strong>Not valid</strong> · <span lang="ar" dir="rtl">غير سارية</span></p><p>${REASONS[result.reason!][0]}</p><p lang="ar" dir="rtl">${REASONS[result.reason!][1]}</p>`;
  const rows: [string, string, string][] = [["Name", "الاسم", result.name ?? "Not set"], ["Company", "الشركة", result.company ?? "Not assigned"], ["Valid until", "صالحة حتى", result.validUntil]];
  const img = photo ? `<p><img src="${esc(photo)}" alt="Photo of the card holder · صورة حامل البطاقة" width="160" height="160" style="object-fit:cover;border-radius:50%"></p>` : "";
  writeHtml(res, 200, pageDocument("StudentHub ID card", `<main class="profile-main"><h1>StudentHub ID card</h1>${verdict}${img}<dl>${rows.map(([en, ar, v]) => `<dt>${en} · <span lang="ar" dir="rtl">${ar}</span></dt><dd>${esc(v)}</dd>`).join("")}</dl></main>`), PUBLIC_HEADERS);
  return true;
}

/**
 * GET /v/<token>/photo?k=<photo key>: the holder's photo for a valid card's page. Every refusal
 * (no key configured, unknown, forged or revoked card, stale key, no photo, a failed read) is the
 * same empty 404. The photo is rebuilt without metadata and is never cached or framed elsewhere.
 */
async function photoReply(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService | undefined, token: string): Promise<true> {
  const key = new URL(req.url ?? "/", "http://gateway.invalid").searchParams.get("k") ?? "";
  const photo = service?.publicPhoto && service.publicLimit && key.length <= 40
    ? await service.publicPhoto(token, key, service.publicLimit.client(req)).catch(() => null) : null;
  if (!photo) { res.writeHead(404, { "content-length": "0", "x-content-type-options": "nosniff", ...PUBLIC_HEADERS }); res.end(); return true; }
  res.writeHead(200, { "content-type": photo.mime, "content-length": String(photo.bytes.length), "content-disposition": "inline", "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin", "content-security-policy": "default-src 'none'; sandbox", ...PUBLIC_HEADERS });
  res.end(photo.bytes); return true;
}

const notFound = (req: IncomingMessage, res: ServerResponse) => reply(req, res, 404, { status: "not_found" }, "Not found", "The page could not be found.");

/** The form body: `action` once and `person` once per person ticked, nothing else. */
async function form(req: IncomingMessage): Promise<{ action: string; people: string[] } | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || Number(req.headers["content-length"]) > LIMIT) { req.resume(); return null; }
  req.setEncoding("utf8"); let raw = "";
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > LIMIT) return null; }
  const params = new URLSearchParams(raw), actions = params.getAll("action");
  if ([...params.keys()].some(k => k !== "action" && k !== "person") || actions.length !== 1) return null;
  return { action: actions[0]!, people: params.getAll("person") };
}

function listPage(view: IdCardView, name: string | null, page: number, list: { readonly rows: readonly IdCardListRow[]; readonly total: number; readonly today: string }, notice = ""): string {
  const query = (v: IdCardView, p = 1) => `${ID_CARDS_PATH}?view=${v}${name ? `&name=${encodeURIComponent(name)}` : ""}${p > 1 ? `&page=${p}` : ""}`;
  const tabs = ID_CARD_VIEWS.map(v => v === view ? `<strong>${VIEW_LABELS[v]}</strong>` : `<a href="${esc(query(v))}">${VIEW_LABELS[v]}</a>`).join(" · ");
  const search = `<form method="get" action="${ID_CARDS_PATH}"><input type="hidden" name="view" value="${view}"><label>Name <input type="search" name="name" maxlength="100" value="${esc(name ?? "")}"></label><button type="submit">Search</button></form>`;
  const rows = list.rows.map(r => `<tr><td><input type="checkbox" name="person" value="${esc(r.personId)}" aria-label="Select ${esc(r.name ?? r.personId)}"></td><td>${esc(r.name ?? "No name")}</td><td>${esc(r.employeeId ?? "")}</td><td>${esc(r.placement ? `${r.placement.company}, ${r.placement.store}` : "Not assigned")}</td><td>${r.cardNumber === null ? "No card" : `${r.cardNumber} <a href="${PRINT_PATH}?person=${esc(encodeURIComponent(r.personId))}">PDF</a>`}</td><td>${esc(r.expiresOn ? `${r.expiresOn}${r.expiresOn < list.today ? " (expired)" : ""}` : "")}</td></tr>`).join("");
  // Re-issue (legacy "generate" on someone who has a card) keeps the card number and starts a new three months, like renew, but is recorded as a re-issue.
  const action = view === "needs" ? `<button type="submit" name="action" value="issue">Issue cards</button>`
    : `<button type="submit" name="action" value="renew">Renew cards</button> <button type="submit" name="action" value="issue">Re-issue cards</button>`;
  const pages = Math.max(1, Math.ceil(list.total / ID_CARD_PAGE_SIZE));
  const nav = `${page > 1 ? `<a href="${esc(query(view, page - 1))}">Previous</a> ` : ""}${page < pages ? `<a href="${esc(query(view, page + 1))}">Next</a>` : ""}`;
  const table = list.total ? `<form method="post" action="${ID_CARDS_PATH}"><div class="directory-table"><table><thead><tr><th>Select</th><th>Name</th><th>Employee ID</th><th>Company and store</th><th>Card</th><th>Valid until</th></tr></thead><tbody>${rows}</tbody></table></div><p>Up to ${ID_CARD_BATCH_MAX} at a time. Each card is valid for three months from today.</p>${action}</form><p>${nav}</p>`
    : `<p>${view === "needs" ? "Everyone assigned to a store has a card." : view === "expired" ? "No assigned person has an expired card." : "No cards have been issued yet."}</p>`;
  return `<main class="profile-main"><h1>ID cards</h1>${notice}<p>${tabs}</p>${search}<p>${list.total} ${list.total === 1 ? "person" : "people"}.</p>${table}</main>`;
}

async function staffPage(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService, viewer: string, origin: string | undefined): Promise<true> {
  if (req.method === "POST") {
    if (!req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") { req.resume(); return reply(req, res, 403, { status: "forbidden" }, "Not saved", "We could not verify this request."); }
    const body = await form(req);
    const action = body?.action === "issue" || body?.action === "renew" ? body.action : undefined;
    if (!body || !action) return reply(req, res, 400, { status: "invalid" }, "Not saved", "The request was not valid.");
    if (body.people.length === 0) return reply(req, res, 400, { status: "invalid", field: "person" }, "Not saved", "Tick at least one person.", `<p><a href="${ID_CARDS_PATH}">Back to ID cards</a></p>`);
    const result = await service.write(viewer, action, body.people);
    if (result.status === "not_found") return notFound(req, res);
    if (result.status === "invalid") return reply(req, res, 400, { status: "invalid" }, "Not saved", `Tick between 1 and ${ID_CARD_BATCH_MAX} people, each once.`, `<p><a href="${ID_CARDS_PATH}">Back to ID cards</a></p>`);
    if (result.status === "refused") {
      if (!wantsHtml(req.headers.accept)) return json(res, 409, { status: "refused", refusals: result.refusals });
      const items = result.refusals.map(r => `<li>${esc(r.personId)} ${esc(REFUSALS[r.code] ?? r.code)}</li>`).join("");
      writeHtml(res, 409, pageDocument("Not saved", `<main class="profile-main"><h1>Not saved</h1><p>No card was ${action === "issue" ? "issued" : "renewed"}, because:</p><ul>${items}</ul><p><a href="${ID_CARDS_PATH}">Back to ID cards</a></p></main>`), { "cache-control": "no-store" });
      return true;
    }
    const print = `${PRINT_PATH}?${new URLSearchParams(body.people.map(p => ["person", p])).toString()}`;
    return reply(req, res, 200, { status: "ok", action, count: result.count, expiresOn: result.expiresOn }, "Saved",
      `${result.count} ${result.count === 1 ? "card" : "cards"} ${action === "issue" ? "issued" : "renewed"}, valid until ${result.expiresOn}.`,
      `<p><a href="${esc(print)}">Download ${result.count === 1 ? "the card" : "these cards"} to print (PDF)</a></p><p><a href="${ID_CARDS_PATH}?view=issued">See all cards</a></p>`);
  }
  if (req.method !== "GET") { req.resume(); res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
  req.resume();
  const url = new URL(req.url ?? "/", "http://gateway.invalid"), rawView = url.searchParams.get("view") ?? "needs", rawPage = url.searchParams.get("page"), rawName = url.searchParams.get("name");
  const view = (ID_CARD_VIEWS as readonly string[]).includes(rawView) ? rawView as IdCardView : undefined;
  const page = rawPage === null ? 1 : /^[1-9][0-9]{0,5}$/.test(rawPage) ? Number(rawPage) : 0;
  if (!view || !page || (rawName !== null && rawName.length > 100)) return reply(req, res, 400, { status: "invalid" }, "Not shown", "The list could not be shown.");
  const name = rawName?.trim() || null, list = await service.list(viewer, view, name, page);
  if (!list) return notFound(req, res);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", view, page, total: list.total, today: list.today, rows: list.rows });
  writeHtml(res, 200, pageDocument("ID cards", listPage(view, name, page, list)), { "cache-control": "no-store" });
  return true;
}

async function printCards(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService, viewer: string, origin: string | undefined): Promise<true> {
  req.resume();
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  const params = new URL(req.url ?? "/", "http://gateway.invalid").searchParams;
  if ([...params.keys()].some(k => k !== "person")) return reply(req, res, 400, { status: "invalid" }, "Not shown", "The cards could not be printed.");
  const result = await service.staffPdf(viewer, params.getAll("person"), origin);
  if (result.status === "not_found") return notFound(req, res);
  if (result.status === "invalid") return reply(req, res, 400, { status: "invalid" }, "Not shown", `Choose between 1 and ${ID_CARD_BATCH_MAX} people, each once.`);
  if (result.status === "refused") {
    if (!wantsHtml(req.headers.accept)) return json(res, 409, { status: "refused", refusals: result.refusals });
    return reply(req, res, 409, { status: "refused" }, "Not printed", "Some of these people have no card yet.", `<ul>${result.refusals.map(r => `<li>${esc(r.personId)}</li>`).join("")}</ul><p><a href="${ID_CARDS_PATH}">Back to ID cards</a></p>`);
  }
  return pdf(res, result.pdf, "id-cards.pdf");
}

async function ownPdf(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService, person: string | undefined, origin: string | undefined): Promise<true> {
  req.resume();
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  if (!person) return reply(req, res, 401, { status: "unauthenticated" }, "Sign in", "Sign in to download your ID card.", `<p><a href="/profile">Go to your profile</a></p>`);
  const bytes = await service.ownPdf(person, origin);
  if (!bytes) return notFound(req, res);
  return pdf(res, bytes, "studenthub-id-card.pdf");
}

const OWN_CARD_COPY = {
  en: { title: "Your ID card", none: "You do not have a StudentHub ID card yet. StudentHub staff issue one when you are assigned to a store.",
    name: "Name", notSet: "Not set", arabicName: "Arabic name", cardNumber: "Card number", employeeId: "Employee ID", company: "Company", store: "Store",
    notAssigned: "Not assigned", validUntil: "Valid until", valid: "This card is valid.",
    expired: (day: string) => `This card expired on ${day}. Ask StudentHub staff to renew it.`, download: "Download to print (PDF)", ltr: (v: string) => v },
  ar: { title: "بطاقتك التعريفية", none: "ليست لديك بطاقة تعريفية من StudentHub بعد. يصدرها فريق StudentHub عند تعيينك في متجر.",
    name: "الاسم", notSet: "غير محدد", arabicName: "الاسم بالعربية", cardNumber: "رقم البطاقة", employeeId: "الرقم الوظيفي", company: "الشركة", store: "المتجر",
    notAssigned: "غير معيّن", validUntil: "صالحة حتى", valid: "هذه البطاقة صالحة.",
    expired: (day: string) => `انتهت صلاحية هذه البطاقة في ${day}. اطلب من فريق StudentHub تجديدها.`, download: "تنزيل للطباعة (PDF)", ltr: (v: string) => `\u2066${v}\u2069` },
} as const;

async function ownPage(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService, person: string | undefined, languageOf?: (personId: string) => Promise<OwnPagesLanguage>): Promise<true> {
  req.resume();
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  if (!person) return reply(req, res, 401, { status: "unauthenticated" }, "Sign in", "Sign in to see your ID card.", `<p><a href="/profile">Go to your profile</a></p>`);
  const card = await service.own(person);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, card ? { status: "ok", card: { ...card, issuedAt: card.issuedAt.toISOString() } } : { status: "none" });
  // The page follows the person's language choice; anything but `ar`, a missing reader or a failed read is English.
  let language: OwnPagesLanguage = "en";
  if (languageOf) { try { language = await languageOf(person) === "ar" ? "ar" : "en"; } catch { language = "en"; } }
  const t = OWN_CARD_COPY[language], page = (body: string) => language === "ar" ? pageDocument(t.title, body, "ar") : pageDocument(t.title, body);
  if (!card) { writeHtml(res, 200, page(`<main class="profile-main"><h1>${t.title}</h1><p>${t.none}</p></main>`), { "cache-control": "no-store" }); return true; }
  const rows: [string, string][] = [[t.name, card.name ?? t.notSet], ...(card.arabicName ? [[t.arabicName, card.arabicName] as [string, string]] : []), [t.cardNumber, String(card.cardNumber)],
    ...(card.employeeId ? [[t.employeeId, card.employeeId] as [string, string]] : []), [t.company, card.placement?.company ?? t.notAssigned], [t.store, card.placement?.store ?? t.notAssigned], [t.validUntil, card.expiresOn]];
  const status = card.valid ? `<p>${t.valid}</p>` : `<p role="alert">${t.expired(t.ltr(esc(card.expiresOn)))}</p>`;
  writeHtml(res, 200, page(`<main class="profile-main"><h1>${t.title}</h1>${status}<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${k === t.validUntil ? t.ltr(esc(v)) : esc(v)}</dd>`).join("")}</dl><p><a class="button" href="${OWN_PDF_PATH}">${t.download}</a></p></main>`), { "cache-control": "no-store" });
  return true;
}

export async function handleIdCards(req: IncomingMessage, res: ServerResponse, service: IdCardsHttpService | undefined, origin: string | undefined,
  authorize: (session: string) => Promise<string | undefined>, languageOf?: (personId: string) => Promise<OwnPagesLanguage>): Promise<boolean> {
  const path = new URL(req.url ?? "/", "http://gateway.invalid").pathname;
  // The public check needs no session, so none is read.
  if (path.startsWith(ID_CARD_VERIFY_PATH)) return verifyPage(req, res, service, path);
  const signedIn = async () => { const s = cookie(req.headers.cookie); return s ? authorize(s).catch(() => undefined) : undefined; };
  if (await handleCertificates(req, res, service?.certificates, path, signedIn, viewer => service!.isStaff(viewer), languageOf)) return true;
  if (await handleCandidateStatistics(req, res, service?.candidateStatistics, path, signedIn, languageOf)) return true;
  if (await handleStatistics(req, res, service?.statistics, path, signedIn, viewer => service!.isStaff(viewer), origin)) return true;
  if (await handleCampaigns(req, res, service?.campaigns, path, signedIn, viewer => service!.isStaff(viewer), origin)) return true;
  if (await handleWebhooks(req, res, service?.webhooks, path, signedIn, viewer => service!.isStaff(viewer), origin)) return true;
  if (await handleRevenue(req, res, service?.revenue, path, signedIn, viewer => service!.isStaff(viewer))) return true;
  if (await handleCandidateEvaluations(req, res, service?.candidateEvaluations, path, signedIn, viewer => service!.isStaff(viewer), origin)) return true;
  if (path !== ID_CARDS_PATH && path !== PRINT_PATH && path !== OWN_ID_CARD_PATH && path !== OWN_PDF_PATH) return false;
  const session = cookie(req.headers.cookie), viewer = service && session ? await authorize(session).catch(() => undefined) : undefined;
  if (path === OWN_ID_CARD_PATH || path === OWN_PDF_PATH) { if (!service) { req.resume(); return notFound(req, res); } return path === OWN_PDF_PATH ? ownPdf(req, res, service, viewer, origin) : ownPage(req, res, service, viewer, languageOf); }
  // Authorization comes first, so every caller who is not staff gets the same not found whatever the method.
  let staff = false; if (viewer) try { staff = await service!.isStaff(viewer); } catch { /* treated as not staff */ }
  if (!viewer || !staff) { req.resume(); return notFound(req, res); }
  return path === PRINT_PATH ? printCards(req, res, service!, viewer, origin) : staffPage(req, res, service!, viewer, origin);
}
