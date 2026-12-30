import type { IncomingMessage, ServerResponse } from "node:http";
import type { CertificateEntry } from "../../../../packages/reports/src/certificates.js";
import { longDate } from "../../../../packages/reports/src/id-card-pdf.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * S8 experience certificates on the web (legacy "Certificate of Appreciation").
 *
 * GET /profile/certificates lists the person's own store assignments with a PDF for each;
 * GET /profile/certificates/<assignment>.pdf is one of them. GET /workspace/certificates?person=<id>
 * is the same list for StudentHub staff, for anyone; GET /workspace/certificates/<assignment>.pdf
 * is one of those. Someone who is not staff gets the same not found on the staff paths whatever
 * they ask for, and a person gets the same not found for someone else's assignment as for one
 * that does not exist.
 */
export interface CertificatesHttpService {
  own(personId: string): Promise<{ readonly name: string | null; readonly rows: readonly CertificateEntry[] }>;
  staffList(viewer: string, personId: string): Promise<{ readonly name: string | null; readonly rows: readonly CertificateEntry[] } | undefined>;
  pdf(viewer: string, assignmentId: string): Promise<Buffer | undefined>;
}

export const OWN_CERTIFICATES_PATH = "/profile/certificates", STAFF_CERTIFICATES_PATH = "/workspace/certificates";
const OWN_PDF = /^\/profile\/certificates\/([0-9a-f-]{36})\.pdf$/, STAFF_PDF = /^\/workspace\/certificates\/([0-9a-f-]{36})\.pdf$/;
const STAFF_DETAIL = /^\/workspace\/certificates\/([^/]+)$/;
const OWN_DETAIL = /^\/profile\/certificates\/([^/]+)$/, ASSIGNMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The language of the person's own pages; staff pages stay English. */
export type OwnPagesLanguage = "en" | "ar";
const MONTHS_AR = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
/** A day as Arabic text: the day and year read left to right inside the Arabic sentence. */
export function longDateAr(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day); if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new RangeError("invalid day");
  return `\u2066${Number(m[3])}\u2069 ${MONTHS_AR[Number(m[2]) - 1]} \u2066${m[1]}\u2069`;
}
const OWN_COPY = {
  en: { title: "Your experience certificates", intro: "A certificate of appreciation for each store you worked at through StudentHub.",
    empty: "You have no store assignments yet. A certificate becomes available once you start working at a store.",
    detailTitle: "Experience certificate", company: "Company", store: "Store", from: "From", to: "To", certificate: "Certificate",
    stillWorking: "Still working", pdf: "Certificate (PDF)", view: "View certificate", today: "A certificate for work that is still going on is dated to today.",
    back: "Back to your experience certificates", notFound: "Not found", notFoundMessage: "The page could not be found.",
    unavailable: "Unavailable", unavailableMessage: "Your experience certificate is temporarily unavailable.", date: longDate },
  ar: { title: "شهادات الخبرة", intro: "شهادة تقدير عن كل متجر عملت فيه عن طريق StudentHub.",
    empty: "لا توجد لديك تعيينات في متاجر بعد. تتوفر الشهادة بمجرد أن تبدأ العمل في متجر.",
    detailTitle: "شهادة خبرة", company: "الشركة", store: "المتجر", from: "من", to: "إلى", certificate: "الشهادة",
    stillWorking: "لا يزال يعمل", pdf: "الشهادة (PDF)", view: "عرض الشهادة", today: "شهادة العمل الذي لا يزال مستمرًا تحمل تاريخ اليوم.",
    back: "العودة إلى شهادات الخبرة", notFound: "غير موجودة", notFoundMessage: "تعذّر العثور على الصفحة.",
    unavailable: "غير متاحة", unavailableMessage: "شهادة الخبرة غير متاحة مؤقتًا.", date: longDateAr },
} as const;
type OwnCopy = (typeof OWN_COPY)[OwnPagesLanguage];
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body)); return true;
}
function reply(req: IncomingMessage, res: ServerResponse, status: number, body: Record<string, unknown>, title: string, message: string, extra = "", language: OwnPagesLanguage = "en"): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, status, page(title, `<main class="profile-main"><h1>${esc(title)}</h1><p>${esc(message)}</p>${extra}</main>`, language), { "cache-control": "no-store" }); return true; }
  return json(res, status, body);
}
/** English pages keep the document exactly as before; Arabic ones use the Arabic document. */
const page = (title: string, body: string, language: OwnPagesLanguage) => language === "ar" ? pageDocument(title, body, "ar") : pageDocument(title, body);
const notFound = (req: IncomingMessage, res: ServerResponse, language: OwnPagesLanguage = "en") => reply(req, res, 404, { status: "not_found" }, OWN_COPY[language].notFound, OWN_COPY[language].notFoundMessage, "", language);
function pdf(res: ServerResponse, bytes: Buffer): true {
  res.writeHead(200, { "content-type": "application/pdf", "content-disposition": "attachment; filename=\"studenthub-experience-certificate.pdf\"", "content-length": String(bytes.length),
    "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(bytes); return true;
}

function listHtml(title: string, intro: string, list: { readonly name: string | null; readonly rows: readonly CertificateEntry[] }, pdfPath: (id: string) => string, empty: string,
  detailPath?: (id: string) => string, t: OwnCopy = OWN_COPY.en): string {
  const rows = list.rows.map(r => `<tr><td>${esc(r.company)}</td><td>${esc(r.store)}</td><td>${esc(t.date(r.startDate))}</td><td>${esc(r.ongoing ? t.stillWorking : t.date(r.until))}</td><td><a href="${esc(pdfPath(r.assignmentId))}">${t.pdf}</a>${detailPath ? ` <a href="${esc(detailPath(r.assignmentId))}">${t.view}</a>` : ""}</td></tr>`).join("");
  return `<main class="profile-main"><h1>${esc(title)}</h1><p>${esc(intro)}</p>${list.rows.length
    ? `<div class="directory-table"><table><thead><tr><th>${t.company}</th><th>${t.store}</th><th>${t.from}</th><th>${t.to}</th><th>${t.certificate}</th></tr></thead><tbody>${rows}</tbody></table></div><p>${t.today}</p>`
    : `<p>${esc(empty)}</p>`}</main>`;
}
const entryJson = (r: CertificateEntry) => ({ assignmentId: r.assignmentId, company: r.company, store: r.store, startDate: r.startDate, endDate: r.endDate, until: r.until, ongoing: r.ongoing });

function detailHtml(row: CertificateEntry, t: OwnCopy = OWN_COPY.en): string {
  return `<main class="profile-main"><h1>${t.detailTitle}</h1><dl><dt>${t.company}</dt><dd>${esc(row.company)}</dd><dt>${t.store}</dt><dd>${esc(row.store)}</dd><dt>${t.from}</dt><dd>${esc(t.date(row.startDate))}</dd><dt>${t.to}</dt><dd>${esc(row.ongoing ? t.stillWorking : t.date(row.until))}</dd></dl><p><a href="${esc(`${OWN_CERTIFICATES_PATH}/${row.assignmentId}.pdf`)}">${t.pdf}</a></p><p><a href="${OWN_CERTIFICATES_PATH}">${t.back}</a></p></main>`;
}

function staffDetailHtml(name: string | null, personId: string, row: CertificateEntry): string {
  const company = esc(row.company);
  return `<main class="profile-main"><h1>Experience certificate</h1><p>Certificate of appreciation for ${esc(name ?? "this person")}.</p><dl><dt>Company</dt><dd>${company}</dd><dt>Store</dt><dd>${esc(row.store)}</dd><dt>From</dt><dd>${esc(longDate(row.startDate))}</dd><dt>To</dt><dd>${esc(row.ongoing ? "Still working" : longDate(row.until))}</dd></dl><p><a href="${esc(`${STAFF_CERTIFICATES_PATH}/${row.assignmentId}.pdf`)}">Certificate (PDF)</a></p><p><a href="${esc(`${STAFF_CERTIFICATES_PATH}?person=${encodeURIComponent(personId)}`)}">Back to this person's experience certificates</a></p></main>`;
}

/** Handles the certificate paths; false for any other path. `viewer` is the signed-in person, if any. */
export async function handleCertificates(req: IncomingMessage, res: ServerResponse, service: CertificatesHttpService | undefined, path: string, viewer: () => Promise<string | undefined>,
  isStaff: (viewer: string) => Promise<boolean>, languageOf?: (personId: string) => Promise<OwnPagesLanguage>): Promise<boolean> {
  const own = path === OWN_CERTIFICATES_PATH, ownPdf = OWN_PDF.exec(path), ownDetail = path.endsWith(".pdf") ? null : OWN_DETAIL.exec(path), staff = path === STAFF_CERTIFICATES_PATH, staffPdf = STAFF_PDF.exec(path), staffDetail = path.endsWith(".pdf") ? null : STAFF_DETAIL.exec(path);
  if (!own && !ownPdf && !ownDetail && !staff && !staffPdf && !staffDetail) return false;
  req.resume();
  const person = service ? await viewer() : undefined;
  if (staff || staffPdf || staffDetail) {
    // Authorization first: everyone who is not staff gets the same not found, whatever the method.
    let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
    if (!service || !person || !allowed) return notFound(req, res);
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    if (staffPdf) { const bytes = await service.pdf(person, staffPdf[1]!); return bytes ? pdf(res, bytes) : notFound(req, res); }
    const params = new URL(req.url ?? "/", "http://gateway.invalid").searchParams;
    if (staffDetail && ([...params.keys()].some(k => k !== "person") || params.getAll("person").length !== 1)) return notFound(req, res);
    const target = params.get("person") ?? "";
    if (staffDetail && !ASSIGNMENT_ID.test(staffDetail[1]!)) return notFound(req, res);
    const list = target ? await service.staffList(person, target) : undefined;
    if (!list) return notFound(req, res);
    if (staffDetail) {
      const row = list.rows.find(r => r.assignmentId === staffDetail[1]!);
      if (!row) return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", name: list.name, row: entryJson(row) });
      writeHtml(res, 200, pageDocument("Experience certificate", staffDetailHtml(list.name, target, row)), { "cache-control": "no-store" });
      return true;
    }
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", name: list.name, rows: list.rows.map(entryJson) });
    writeHtml(res, 200, pageDocument("Experience certificates", listHtml("Experience certificates", `Certificates of appreciation for ${list.name ?? "this person"}, one for each store they worked at.`, list,
      id => `${STAFF_CERTIFICATES_PATH}/${id}.pdf`, "This person has no store assignments that have started.",
      id => `${STAFF_CERTIFICATES_PATH}/${id}?person=${encodeURIComponent(target)}`)), { "cache-control": "no-store" });
    return true;
  }
  if (!service) return notFound(req, res);
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  if (!person) return reply(req, res, 401, { status: "unauthenticated" }, "Sign in", "Sign in to download your certificates.", `<p><a href="/profile">Go to your profile</a></p>`);
  if (ownPdf) { const bytes = await service.pdf(person, ownPdf[1]!); return bytes ? pdf(res, bytes) : notFound(req, res); }
  // The person's own pages follow their language choice; anything but `ar`, a missing reader or a failed read is English.
  // JSON answers never read it.
  let language: OwnPagesLanguage = "en";
  if (languageOf && wantsHtml(req.headers.accept)) { try { language = await languageOf(person) === "ar" ? "ar" : "en"; } catch { language = "en"; } }
  const t = OWN_COPY[language];
  if (ownDetail) {
    const detailId = ownDetail[1]!;
    if (!ASSIGNMENT_ID.test(detailId)) return notFound(req, res, language);
    let list: Awaited<ReturnType<CertificatesHttpService["own"]>>;
    try { list = await service.own(person); } catch { return reply(req, res, 503, { status: "unavailable" }, t.unavailable, t.unavailableMessage, "", language); }
    const row = list.rows.find(r => r.assignmentId === detailId);
    if (!row) return notFound(req, res, language);
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", row: entryJson(row) });
    writeHtml(res, 200, page(t.detailTitle, detailHtml(row, t), language), { "cache-control": "no-store" });
    return true;
  }
  const list = await service.own(person);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", rows: list.rows.map(entryJson) });
  writeHtml(res, 200, page(t.title, listHtml(t.title, t.intro, list,
    id => `${OWN_CERTIFICATES_PATH}/${id}.pdf`, t.empty,
    id => `${OWN_CERTIFICATES_PATH}/${id}`, t), language), { "cache-control": "no-store" });
  return true;
}
