import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionStore } from "@studenthub/login-contract";
import {
  ProfileRecordError, isProfileRecordKind,
  type ProfileBackground, type ProfileRecord, type ProfileRecordKind, type ProfileRecords, type ReferenceType,
} from "@studenthub/profile-records";

const BODY_LIMIT = 16 * 1024;
const SESSION_COOKIE = "__Host-studenthub_session";

export interface ReferenceOption { readonly id: string; readonly name: string }

/** Everything the routes need. Built from validated runtime configuration, never from a request. */
export interface ProfileRecordsRuntime {
  readonly service: ProfileRecords;
  readonly sessions: SessionStore;
  /** Exact browser origin; cookie-authenticated writes must come from it. */
  readonly origin: string;
  /** Approved catalogue entries for the education form. */
  readonly options: (type: ReferenceType) => Promise<readonly ReferenceOption[]>;
  /**
   * Passes a school a candidate typed because it isn't listed to the operators' suggested entries (legacy onboarding
   * let a candidate create the university; here it waits for an operator to approve it). The education is saved first;
   * a suggestion that fails leaves it saved, with the typed name.
   */
  readonly suggestUniversity?: (personId: string, name: string) => Promise<void>;
}

function sessionCredential(request: IncomingMessage): string | undefined {
  const auth = request.headers.authorization;
  if (auth?.startsWith("Bearer ") && /^[A-Za-z0-9_-]{43}$/.test(auth.slice(7))) return auth.slice(7);
  for (const item of request.headers.cookie?.split(";") ?? []) {
    const [key, ...value] = item.trim().split("=");
    const candidate = value.join("=");
    if (key === SESSION_COOKIE && /^[A-Za-z0-9_-]{43}$/.test(candidate)) return candidate;
  }
  return undefined;
}

async function readBody(request: IncomingMessage, strict = false): Promise<string> {
  if (Number(request.headers["content-length"]) > BODY_LIMIT) { request.resume(); throw new ProfileRecordError("profile_record_too_large", 400); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > BODY_LIMIT) { request.resume(); throw new ProfileRecordError("profile_record_too_large", 400); }
    chunks.push(buffer);
  }
  const bytes = Buffer.concat(chunks);
  if (!strict) return bytes.toString("utf8");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new ProfileRecordError("invalid_profile_record", 400); }
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  if (!request.headers["content-type"]?.startsWith("application/json")) throw new ProfileRecordError("invalid_profile_record", 400);
  try { return JSON.parse(await readBody(request)) as unknown; }
  catch (error) { if (error instanceof ProfileRecordError) throw error; throw new ProfileRecordError("invalid_profile_record", 400); }
}

interface FormBody {
  readonly fields: Record<string, string>;
  readonly draft: Readonly<Record<string, string>>;
}

/** Keep raw strings only after the entire bounded, closed form has parsed successfully. */
async function formBody(request: IncomingMessage, allowed: readonly string[]): Promise<FormBody> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") throw new ProfileRecordError("invalid_profile_record", 400);
  const body = await readBody(request, true);
  const fields: Record<string, string> = {};
  const draft: Record<string, string> = {};
  const seen = new Set<string>();
  for (const pair of body.split("&")) {
    if (!pair) continue;
    const separator = pair.indexOf("=");
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent((separator < 0 ? pair : pair.slice(0, separator)).replace(/\+/g, " "));
      value = decodeURIComponent((separator < 0 ? "" : pair.slice(separator + 1)).replace(/\+/g, " "));
    } catch { throw new ProfileRecordError("invalid_profile_record", 400); }
    if (!allowed.includes(key) || seen.has(key)) throw new ProfileRecordError("invalid_profile_record", 400);
    seen.add(key);
    draft[key] = value;
    // Keep the existing service contract: whitespace-only controls are absent.
    if (value.trim() !== "") fields[key] = value;
  }
  return { fields, draft };
}

interface FormRecovery {
  readonly kind: ProfileRecordKind;
  readonly draft: Readonly<Record<string, string>>;
}

const VALIDATION_ERRORS: Readonly<Record<ProfileRecordKind, readonly string[]>> = {
  education: ["invalid_education_type", "invalid_institution", "invalid_institution_name", "invalid_university", "invalid_degree", "invalid_major", "invalid_custom_major", "invalid_graduation_year", "invalid_currently_studying"],
  experience: ["invalid_experience_title", "invalid_employer", "invalid_start_year", "invalid_end_year"],
  skill: ["invalid_skill"],
  link: ["invalid_link_title", "invalid_link_url"],
};

function recoverable(error: unknown, kind: ProfileRecordKind): error is ProfileRecordError {
  return error instanceof ProfileRecordError && (
    (error.status === 400 && VALIDATION_ERRORS[kind].includes(error.code)) ||
    (error.status === 409 && (error.code === "profile_record_limit" || (kind === "skill" && error.code === "duplicate_skill")))
  );
}

const FORM_FIELDS: Readonly<Record<ProfileRecordKind, readonly string[]>> = {
  education: ["educationType", "universityId", "institutionName", "degreeId", "majorId", "customMajor", "graduationYear", "currentlyStudying"],
  experience: ["title", "employer", "startYear", "endYear"],
  skill: ["name"],
  link: ["title", "url"],
};

function sameOrigin(request: IncomingMessage, origin: string): boolean {
  return request.headers.origin === origin && request.headers["sec-fetch-site"] !== "cross-site";
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function errorCode(error: unknown): { status: number; code: string } {
  if (error instanceof ProfileRecordError) return { status: error.status, code: error.code };
  return { status: 503, code: "profile_records_unavailable" };
}

/**
 * SHU-144 routes. JSON under /profile/records, a native-form page under /profile/background.
 * The owner is always the session's principal; no route accepts a principal, owner or person id.
 */
export async function handleProfileRecords(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ProfileRecordsRuntime | undefined,
  renderPage: (status: number, body: string, language?: BackgroundLanguage) => void,
  languageOf?: (personId: string) => Promise<BackgroundLanguage>,
): Promise<boolean> {
  const raw = request.url ?? "";
  const url = new URL(raw, "http://gateway.invalid");
  const json = url.pathname === "/profile/records" || url.pathname.startsWith("/profile/records/");
  const page = url.pathname === "/profile/background" || url.pathname.startsWith("/profile/background/");
  if (!json && !page) return false;
  const parts = url.pathname.split("/").filter(Boolean).slice(2);

  if (!runtime) {
    if (json) sendJson(response, 503, { error: "profile_records_unavailable" });
    else renderPage(503, unavailablePage());
    return true;
  }

  const credential = sessionCredential(request);
  let ownerId: string | undefined;
  try {
    ownerId = credential ? (await runtime.sessions.get(credential))?.personId : undefined;
  } catch {
    if (json) sendJson(response, 503, { error: "profile_records_unavailable" });
    else renderPage(503, unavailablePage());
    return true;
  }
  if (!ownerId) {
    if (json) sendJson(response, 401, { error: "unauthorized" });
    else renderPage(401, signedOutPage());
    return true;
  }
  // The page follows the person's own language choice; anything but `ar`, a missing reader or a failed read is English.
  // The JSON routes never read it.
  let language: BackgroundLanguage = "en";
  if (!json && languageOf) { try { language = await languageOf(ownerId) === "ar" ? "ar" : "en"; } catch { language = "en"; } }
  const t = COPY[language];
  const show = (status: number, body: string): void => language === "ar" ? renderPage(status, body, "ar") : renderPage(status, body);

  const write = request.method !== "GET";
  if (write && !sameOrigin(request, runtime.origin)) {
    if (json) sendJson(response, 403, { error: "forbidden" });
    else show(403, deniedPage(t));
    return true;
  }

  let recovery: FormRecovery | undefined;
  try {
    if (json) {
      await routeJson(request, response, runtime.service, ownerId, parts);
      return true;
    }
    if (request.method === "GET" && parts.length === 0) {
      const [background, universities, degrees, majors] = await Promise.all([
        runtime.service.background(ownerId),
        runtime.options("university").catch(() => []),
        runtime.options("degree").catch(() => []),
        runtime.options("major").catch(() => []),
      ]);
      show(200, backgroundPage(background, { universities, degrees, majors }, url.searchParams, undefined, language));
      return true;
    }
    if (request.method === "GET" && parts.length === 2 && isProfileRecordKind(parts[0])) {
      const kind = parts[0];
      const id = parts[1];
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        show(404, deniedPage(t));
        return true;
      }
      const background = await runtime.service.background(ownerId);
      const record = [...background[kind], ...background.removed.filter((item) => item.kind === kind)]
        .find((item) => item.id === id.toLowerCase());
      if (!record) {
        show(404, deniedPage(t));
        return true;
      }
      const options: Options = kind === "education" ? await Promise.all([
        runtime.options("university").catch(() => []),
        runtime.options("degree").catch(() => []),
        runtime.options("major").catch(() => []),
      ]).then(([universities, degrees, majors]) => ({ universities, degrees, majors }))
        : { universities: [], degrees: [], majors: [] };
      show(200, recordDetailPage(record, options, t));
      return true;
    }
    if (request.method === "POST" && parts.length === 1 && isProfileRecordKind(parts[0])) {
      const kind = parts[0];
      const parsed = await formBody(request, FORM_FIELDS[kind]);
      let created;
      try { created = await runtime.service.create(ownerId, kind, parsed.fields); }
      catch (error) {
        if (recoverable(error, kind)) recovery = { kind, draft: parsed.draft };
        throw error;
      }
      const education = created.kind === "education" ? created.fields as { readonly educationType?: string; readonly institutionName?: string } : undefined;
      if (education?.educationType === "custom_university" && education.institutionName && runtime.suggestUniversity) {
        try { await runtime.suggestUniversity(ownerId, education.institutionName); } catch { /* the education is saved; see suggestUniversity */ }
      }
      redirect(response, `?saved=${kind}#${kind}`);
      return true;
    }
    if (request.method === "POST" && parts.length === 3 && isProfileRecordKind(parts[0]) && (parts[2] === "remove" || parts[2] === "restore")) {
      await formBody(request, []);
      if (parts[2] === "remove") await runtime.service.remove(ownerId, parts[0], parts[1]);
      else await runtime.service.restore(ownerId, parts[0], parts[1]);
      redirect(response, `?${parts[2] === "remove" ? "removed" : "restored"}=${parts[0]}#${parts[0]}`);
      return true;
    }
    show(404, deniedPage(t));
  } catch (error) {
    const { status, code } = errorCode(error);
    if (json) { sendJson(response, status, { error: code }); return true; }
    if (recovery) {
      try {
        // Revalidate before reading and again after asynchronous reads, before disclosure.
        if (!credential || (await runtime.sessions.get(credential))?.personId !== ownerId) {
          renderPage(401, signedOutPage());
          return true;
        }
        const [background, universities, degrees, majors] = await Promise.all([
          runtime.service.background(ownerId), runtime.options("university"), runtime.options("degree"), runtime.options("major"),
        ]);
        if ((await runtime.sessions.get(credential))?.personId !== ownerId) {
          renderPage(401, signedOutPage());
          return true;
        }
        show(status, backgroundPage(background, { universities, degrees, majors }, new URLSearchParams({ error: code, on: recovery.kind }), recovery, language));
      } catch { show(503, unavailablePage(t)); }
    } else if (status === 400 || status === 409) {
      const kind = parts[0] && isProfileRecordKind(parts[0]) ? parts[0] : "education";
      redirect(response, `?error=${encodeURIComponent(code)}&on=${kind}#${kind}`);
    } else show(status === 404 ? 404 : 503, status === 404 ? deniedPage(t) : unavailablePage(t));
  }
  return true;
}

async function routeJson(request: IncomingMessage, response: ServerResponse, service: ProfileRecords, ownerId: string, parts: readonly string[]): Promise<void> {
  if (request.method === "GET" && parts.length === 0) return sendJson(response, 200, await service.background(ownerId));
  if (request.method === "PUT" && parts.length === 1 && parts[0] === "skill") {
    const body = await jsonBody(request);
    const keys = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length !== 1 || keys[0] !== "skills") throw new ProfileRecordError("invalid_profile_record", 400);
    return sendJson(response, 200, { skills: await service.replaceSkills(ownerId, (body as { skills: unknown }).skills) });
  }
  if (request.method === "POST" && parts.length === 1) return sendJson(response, 201, await service.create(ownerId, parts[0], await jsonBody(request)));
  if (request.method === "PATCH" && parts.length === 2) return sendJson(response, 200, await service.update(ownerId, parts[0], parts[1], await jsonBody(request)));
  if (request.method === "POST" && parts.length === 3 && parts[2] === "remove") return sendJson(response, 200, await service.remove(ownerId, parts[0], parts[1]));
  if (request.method === "POST" && parts.length === 3 && parts[2] === "restore") return sendJson(response, 200, await service.restore(ownerId, parts[0], parts[1]));
  sendJson(response, 404, { error: "not_found" });
}

function redirect(response: ServerResponse, query: string): void {
  response.writeHead(303, { location: `/profile/background${query}`, "cache-control": "no-store" });
  response.end();
}

// ---- HTML ---------------------------------------------------------------

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

export type BackgroundLanguage = "en" | "ar";

const KIND_TITLES_BY_LANGUAGE: Readonly<Record<BackgroundLanguage, Readonly<Record<ProfileRecordKind, string>>>> = {
  en: { education: "Education", experience: "Experience", skill: "Skills", link: "Links" },
  ar: { education: "التعليم", experience: "الخبرة", skill: "المهارات", link: "الروابط" },
};

const ERROR_TEXT: Readonly<Record<string, string>> = {
  invalid_education_type: "Choose what kind of study this is.",
  invalid_institution: "Pick a university from the list, or type the name of your school if it isn’t listed.",
  invalid_institution_name: "The school name is too long or has unusual characters.",
  invalid_university: "That university isn’t in the list any more. Please pick another.",
  invalid_degree: "That degree isn’t in the list any more. Please pick another.",
  invalid_major: "Pick a major from the list or type your own, not both.",
  invalid_custom_major: "The major is too long or has unusual characters.",
  invalid_currently_studying: "Choose whether you are studying here now.",
  invalid_graduation_year: "Enter a graduation year between 1950 and 2100.",
  invalid_experience_title: "Enter your role, up to 128 characters.",
  invalid_employer: "Enter the employer, up to 128 characters.",
  invalid_start_year: "Enter the year you started, between 1950 and 2100.",
  invalid_end_year: "The end year can’t be before the start year.",
  invalid_skill: "Enter a skill, up to 128 characters.",
  duplicate_skill: "You already have that skill.",
  invalid_link_title: "Give the link a title, up to 128 characters.",
  invalid_link_url: "Enter a full web address starting with https://",
  profile_record_limit: "You’ve reached the limit of 50 entries here. Remove one first.",
  profile_record_too_large: "That was too much text to save.",
};

const ERROR_TEXT_AR: Readonly<Record<string, string>> = {
  invalid_education_type: "اختر نوع هذه الدراسة.",
  invalid_institution: "اختر جامعة من القائمة، أو اكتب اسم جهتك التعليمية إن لم تكن مدرجة.",
  invalid_institution_name: "اسم الجهة التعليمية طويل جدًا أو يحتوي على أحرف غير معتادة.",
  invalid_university: "لم تعد هذه الجامعة في القائمة. يُرجى اختيار جامعة أخرى.",
  invalid_degree: "لم تعد هذه الدرجة العلمية في القائمة. يُرجى اختيار درجة أخرى.",
  invalid_major: "اختر تخصصًا من القائمة أو اكتب تخصصك، وليس الاثنين معًا.",
  invalid_custom_major: "التخصص طويل جدًا أو يحتوي على أحرف غير معتادة.",
  invalid_currently_studying: "حدّد ما إذا كنت تدرس هنا حاليًا.",
  invalid_graduation_year: "أدخل سنة تخرج بين 1950 و2100.",
  invalid_experience_title: "أدخل مسماك الوظيفي، بحد أقصى 128 حرفًا.",
  invalid_employer: "أدخل جهة العمل، بحد أقصى 128 حرفًا.",
  invalid_start_year: "أدخل سنة البدء، بين 1950 و2100.",
  invalid_end_year: "لا يمكن أن تكون سنة الانتهاء قبل سنة البدء.",
  invalid_skill: "أدخل مهارة، بحد أقصى 128 حرفًا.",
  duplicate_skill: "لديك هذه المهارة بالفعل.",
  invalid_link_title: "أعطِ الرابط عنوانًا، بحد أقصى 128 حرفًا.",
  invalid_link_url: "أدخل عنوان موقع كاملًا يبدأ بـ https://",
  profile_record_limit: "وصلت إلى الحد الأقصى وهو 50 إدخالًا هنا. أزل أحدها أولًا.",
  profile_record_too_large: "النص أطول من أن يُحفظ.",
};

const COPY = {
  en: {
    kinds: KIND_TITLES_BY_LANGUAGE.en, errors: ERROR_TEXT, arrow: "→", isolate: (name: string) => name,
    errorFallback: "That couldn’t be saved. Please check the details and try again.",
    saved: "Saved.", removedMessage: "Removed. You can restore it below.", restoredMessage: "Restored.",
    remove: "Remove", restore: "Restore", submitted: "Submitted choice (not in the current list): ",
    notStudying: "Not studying", listedUniversity: "Listed university", abroad: "Abroad", studyingNow: "Studying now",
    graduated: (year: string) => `Graduated ${year}`, at: (title: string, employer: string) => `${title} at ${employer}`,
    span: (start: string, end: string | undefined) => `${start} – ${end === undefined ? "now" : end}`,
    studyStandard: "A university in the list", studyCustom: "A school that isn’t listed", studyAbroad: "Studying abroad",
    typeOfStudy: "Type of study", chooseType: "Choose a type of study", university: "University", chooseUniversity: "Choose a university",
    schoolName: "School name (if it isn’t listed)", degree: "Degree", noDegree: "No degree selected", major: "Major", chooseMajor: "Choose a major",
    customMajor: "Major (if it isn’t listed)", graduationYear: "Graduation year", studyingHere: "I’m studying here now",
    studyingTrueFalse: "Studying now (enter true or false)", yes: "Yes", no: "No",
    role: "Role", employer: "Employer", startYear: "Start year", endYear: "End year", endYearHint: "End year (leave blank if you still work there)", present: "Present",
    skill: "Skill", title: "Title", webAddress: "Web address",
    created: "Created", updated: "Updated", removedAt: "Removed", state: "State", active: "Active", removedState: "Removed",
    recordHeading: (kind: string) => `${kind} record`, backTo: (kind: string) => `Back to ${kind.toLowerCase()}`,
    add: { skill: "a skill", link: "a link", education: "education", experience: "experience" } as Readonly<Record<ProfileRecordKind, string>>,
    addPrefix: "Add ", save: "Save", recentlyRemoved: "Recently removed",
    eyebrow: "YOUR PROFILE", heading: "Education and experience",
    intro: "Add where you study, where you’ve worked, your skills and links. Only you can see and change these.",
    empty: { education: "No education added yet.", experience: "No experience added yet.", skill: "No skills added yet.", link: "No links added yet." } as Readonly<Record<ProfileRecordKind, string>>,
    signOut: "Sign out", workspaceEyebrow: "YOUR WORKSPACE", workspaceNav: "Workspace", myProfile: "My profile", workspaces: "Workspaces",
    sidebarNote: "One Universe account.<br>Your StudentHub space.", footer: "StudentHub · Connected by Universe",
    back: "Back", account: "STUDENTHUB ACCOUNT", notCompleted: "We couldn’t complete that request.",
    nothingChanged: "Nothing was changed. Go back and try again.",
    checkEntries: "Return to education and experience to check your entries before trying again.", tryAgain: "Try again",
    backToStudentHub: "Back to StudentHub",
  },
  ar: {
    kinds: KIND_TITLES_BY_LANGUAGE.ar, errors: ERROR_TEXT_AR, arrow: "←", isolate: (name: string) => `\u2068${name}\u2069`,
    errorFallback: "تعذّر الحفظ. يُرجى مراجعة التفاصيل والمحاولة مرة أخرى.",
    saved: "تم الحفظ.", removedMessage: "أُزيل. يمكنك استعادته أدناه.", restoredMessage: "تمت الاستعادة.",
    remove: "إزالة", restore: "استعادة", submitted: "الاختيار المرسل (غير موجود في القائمة الحالية): ",
    notStudying: "لا أدرس حاليًا", listedUniversity: "جامعة من القائمة", abroad: "في الخارج", studyingNow: "أدرس حاليًا",
    graduated: (year: string) => `تخرّجت عام \u2066${year}\u2069`, at: (title: string, employer: string) => `\u2068${title}\u2069 لدى \u2068${employer}\u2069`,
    span: (start: string, end: string | undefined) => `\u2066${start}\u2069 – ${end === undefined ? "حتى الآن" : `\u2066${end}\u2069`}`,
    studyStandard: "جامعة من القائمة", studyCustom: "جهة تعليمية غير مدرجة", studyAbroad: "الدراسة في الخارج",
    typeOfStudy: "نوع الدراسة", chooseType: "اختر نوع الدراسة", university: "الجامعة", chooseUniversity: "اختر جامعة",
    schoolName: "اسم الجهة التعليمية (إن لم تكن مدرجة)", degree: "الدرجة العلمية", noDegree: "لم تُختر درجة علمية", major: "التخصص", chooseMajor: "اختر تخصصًا",
    customMajor: "التخصص (إن لم يكن مدرجًا)", graduationYear: "سنة التخرج", studyingHere: "أدرس هنا حاليًا",
    studyingTrueFalse: "أدرس حاليًا (أدخل true أو false)", yes: "نعم", no: "لا",
    role: "المسمى الوظيفي", employer: "جهة العمل", startYear: "سنة البدء", endYear: "سنة الانتهاء", endYearHint: "سنة الانتهاء (اتركها فارغة إن كنت لا تزال تعمل هناك)", present: "حتى الآن",
    skill: "المهارة", title: "العنوان", webAddress: "عنوان الموقع",
    created: "أُنشئ", updated: "حُدّث", removedAt: "أُزيل", state: "الحالة", active: "فعّال", removedState: "مُزال",
    recordHeading: (kind: string) => `سجل ${kind}`, backTo: (kind: string) => `العودة إلى ${kind}`,
    add: { skill: "مهارة", link: "رابط", education: "تعليم", experience: "خبرة" } as Readonly<Record<ProfileRecordKind, string>>,
    addPrefix: "إضافة ", save: "حفظ", recentlyRemoved: "أُزيلت مؤخرًا",
    eyebrow: "ملفك الشخصي", heading: "التعليم والخبرة",
    intro: "أضف مكان دراستك، والأماكن التي عملت فيها، ومهاراتك وروابطك. أنت وحدك من يمكنه رؤيتها وتغييرها.",
    empty: { education: "لم تُضف أي تعليم بعد.", experience: "لم تُضف أي خبرة بعد.", skill: "لم تُضف أي مهارات بعد.", link: "لم تُضف أي روابط بعد." } as Readonly<Record<ProfileRecordKind, string>>,
    signOut: "تسجيل الخروج", workspaceEyebrow: "مساحة عملك", workspaceNav: "مساحة العمل", myProfile: "ملفي الشخصي", workspaces: "مساحات العمل",
    sidebarNote: "حساب Universe واحد.<br>مساحتك في StudentHub.", footer: "StudentHub · متصل عبر Universe",
    back: "رجوع", account: "حساب STUDENTHUB", notCompleted: "تعذّر إكمال هذا الطلب.",
    nothingChanged: "لم يتغيّر شيء. ارجع وحاول مرة أخرى.",
    checkEntries: "ارجع إلى التعليم والخبرة لمراجعة إدخالاتك قبل المحاولة مرة أخرى.", tryAgain: "المحاولة مرة أخرى",
    backToStudentHub: "العودة إلى StudentHub",
  },
} as const;
type Copy = (typeof COPY)[BackgroundLanguage];
/** The page title for the document, in the page's language. */
export const BACKGROUND_TITLE: Readonly<Record<BackgroundLanguage, string>> = { en: "Education and experience", ar: "التعليم والخبرة" };

const brand = `<a class="brand" href="/" aria-label="StudentHub home"><span class="brand-mark" aria-hidden="true">s</span>studenthub<span class="brand-dot" aria-hidden="true">.</span></a>`;

function shell(main: string, t: Copy = COPY.en): string {
  return `<header class="topbar">${brand}<form action="/logout" method="post"><button class="sign-out" type="submit">${t.signOut} <span aria-hidden="true">↗</span></button></form></header><div class="workspace"><aside class="sidebar"><div class="eyebrow">${t.workspaceEyebrow}</div><nav aria-label="${t.workspaceNav}"><a class="nav-item" href="/profile">${t.myProfile}</a><a class="nav-item active" href="/profile/background" aria-current="page">${t.heading}</a><a class="nav-item" href="/workspace">${t.workspaces}</a></nav><p class="sidebar-note">${t.sidebarNote}</p></aside><main id="main" class="profile-main">${main}<footer class="profile-footer">${t.footer}</footer></main></div>`;
}

function message(params: URLSearchParams, kind: ProfileRecordKind, t: Copy): string {
  const error = params.get("error");
  if (error && params.get("on") === kind) {
    return `<p class="form-message error" role="alert">${escapeHtml(t.errors[error] ?? t.errorFallback)}</p>`;
  }
  if (params.get("saved") === kind) return `<p class="form-message" role="status">${t.saved}</p>`;
  if (params.get("removed") === kind) return `<p class="form-message" role="status">${t.removedMessage}</p>`;
  if (params.get("restored") === kind) return `<p class="form-message" role="status">${t.restoredMessage}</p>`;
  return "";
}

function removeButton(record: ProfileRecord, t: Copy): string {
  return `<form method="post" action="/profile/background/${record.kind}/${record.id}/remove"><button class="link-button" type="submit">${t.remove}</button></form>`;
}

function select(name: string, label: string, options: readonly ReferenceOption[], blank: string, value: string | undefined, required: boolean, t: Copy): string {
  const missing = value !== undefined && value !== "" && !options.some((option) => option.id === value);
  return `<label>${label}<select name="${name}"${required ? " required" : ""}><option value=""${value === "" ? " selected" : ""}>${blank}</option>${missing ? `<option value="${escapeHtml(value)}" selected>${t.submitted}${escapeHtml(value)}</option>` : ""}${options.map((o) => `<option value="${escapeHtml(o.id)}"${o.id === value ? " selected" : ""}>${escapeHtml(o.name)}</option>`).join("")}</select></label>`;
}

function nameOf(options: readonly ReferenceOption[], id: string | undefined): string | undefined {
  return id === undefined ? undefined : options.find((o) => o.id === id)?.name;
}

interface Options { readonly universities: readonly ReferenceOption[]; readonly degrees: readonly ReferenceOption[]; readonly majors: readonly ReferenceOption[] }

function describe(record: ProfileRecord, options: Options, t: Copy): { title: string; detail: string } {
  const f = record.fields as unknown as Record<string, unknown>;
  switch (record.kind) {
    case "education": {
      const school = (f.institutionName as string | undefined) ?? nameOf(options.universities, f.universityId as string | undefined)
        ?? (f.educationType === "not_studying" ? t.notStudying : t.listedUniversity);
      const major = (f.customMajor as string | undefined) ?? nameOf(options.majors, f.majorId as string | undefined);
      const degree = nameOf(options.degrees, f.degreeId as string | undefined);
      const when = f.currentlyStudying ? t.studyingNow : f.graduationYear ? t.graduated(String(f.graduationYear)) : "";
      // In Arabic, each name is its own first-strong isolate, so two Latin names do not merge into one left-to-right run.
      return { title: school, detail: [degree && t.isolate(degree), major && t.isolate(major), f.educationType === "studying_abroad" ? t.abroad : undefined, when].filter(Boolean).join(" · ") };
    }
    case "experience":
      return { title: t.at(String(f.title), String(f.employer)), detail: t.span(String(f.startYear), f.endYear === undefined ? undefined : String(f.endYear)) };
    case "skill":
      return { title: String(f.name), detail: "" };
    case "link":
      return { title: String(f.title), detail: String(f.url) };
  }
}

function detailRow(label: string, value: unknown): string {
  if (value === undefined || value === "") return "";
  return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value))}</dd>`;
}

function recordDetailPage(record: ProfileRecord, options: Options, t: Copy = COPY.en): string {
  const f = record.fields as unknown as Record<string, unknown>;
  let fields: string;
  switch (record.kind) {
    case "education": {
      const university = f.universityId === undefined ? undefined
        : nameOf(options.universities, f.universityId as string) ?? t.listedUniversity;
      const degree = nameOf(options.degrees, typeof f.degreeId === "string" ? f.degreeId : undefined);
      const major = nameOf(options.majors, f.majorId as string | undefined);
      const studyType = f.educationType === "standard" ? t.studyStandard
        : f.educationType === "custom_university" ? t.studyCustom
          : f.educationType === "studying_abroad" ? t.studyAbroad : t.notStudying;
      fields = detailRow(t.typeOfStudy, studyType) + detailRow(t.university, university)
        + detailRow(t.schoolName, f.institutionName) + detailRow(t.degree, degree)
        + detailRow(t.major, major) + detailRow(t.customMajor, f.customMajor)
        + detailRow(t.graduationYear, f.graduationYear) + detailRow(t.studyingNow, f.currentlyStudying ? t.yes : t.no);
      break;
    }
    case "experience":
      fields = detailRow(t.role, f.title) + detailRow(t.employer, f.employer)
        + detailRow(t.startYear, f.startYear) + detailRow(t.endYear, f.endYear ?? t.present);
      break;
    case "skill":
      fields = detailRow(t.skill, f.name);
      break;
    case "link":
      fields = detailRow(t.title, f.title) + detailRow(t.webAddress, f.url);
      break;
  }
  const dates = detailRow(t.created, record.createdAt) + detailRow(t.updated, record.updatedAt)
    + detailRow(t.removedAt, record.deletedAt);
  return shell(`<div class="profile-heading"><div><div class="eyebrow">${t.kinds[record.kind]}</div><h1>${t.recordHeading(t.kinds[record.kind])}<span class="accent">.</span></h1></div></div><section class="record-section"><dl>${fields}${detailRow(t.state, record.status === "active" ? t.active : t.removedState)}${dates}</dl><a class="button" href="/profile/background#${record.kind}">${t.backTo(t.kinds[record.kind])}</a></section>`, t);
}

function list(records: readonly ProfileRecord[], options: Options, empty: string, t: Copy): string {
  if (records.length === 0) return `<p class="empty-records">${empty}</p>`;
  return `<ul class="record-list">${records.map((record) => {
    const { title, detail } = describe(record, options, t);
    const body = record.kind === "link"
      ? `<a href="${escapeHtml(detail)}" rel="noopener noreferrer nofollow" target="_blank">${escapeHtml(title)}</a><small>${escapeHtml(detail)}</small>`
      : `<strong>${escapeHtml(title)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}`;
    return `<li><div>${body}</div>${removeButton(record, t)}</li>`;
  }).join("")}</ul>`;
}

function section(kind: ProfileRecordKind, records: readonly ProfileRecord[], options: Options, params: URLSearchParams, form: string, t: Copy): string {
  return `<section class="record-section" id="${kind}" aria-labelledby="${kind}-title"><h2 id="${kind}-title">${t.kinds[kind]}</h2>${message(params, kind, t)}${list(records, options, t.empty[kind], t)}<details class="record-add"${params.get("on") === kind ? " open" : ""}><summary>${t.addPrefix}${t.add[kind]}</summary><form class="record-form" method="post" action="/profile/background/${kind}">${form}<button class="button primary" type="submit">${t.save} <span aria-hidden="true">${t.arrow}</span></button></form></details></section>`;
}

export function backgroundPage(background: ProfileBackground, options: Options, params: URLSearchParams = new URLSearchParams(), recovery?: FormRecovery, language: BackgroundLanguage = "en"): string {
  const t = COPY[language];
  const draft = (kind: ProfileRecordKind): Readonly<Record<string, string>> => recovery?.kind === kind ? recovery.draft : {};
  const value = (kind: ProfileRecordKind, name: string): string => Object.hasOwn(draft(kind), name) ? ` value="${escapeHtml(draft(kind)[name]!)}"` : "";
  const education = draft("education");
  const listed = options.universities.length > 0;
  const studyTypes = [
    ...(listed || education.educationType === "standard" ? [{ id: "standard", name: t.studyStandard }] : []),
    { id: "custom_university", name: t.studyCustom }, { id: "studying_abroad", name: t.studyAbroad }, { id: "not_studying", name: t.notStudying },
  ];
  const studyType = recovery?.kind === "education"
    ? select("educationType", t.typeOfStudy, studyTypes, t.chooseType, education.educationType ?? "", true, t)
    : `<label>${t.typeOfStudy}<select name="educationType" required>${studyTypes.map((o) => `<option value="${o.id}">${o.name}</option>`).join("")}</select></label>`;
  const studying = education.currentlyStudying;
  const checkbox = studying === undefined || studying === "true" || studying === "on"
    ? `<label class="check"><input type="checkbox" name="currentlyStudying" value="${studying ?? "true"}"${studying === undefined ? "" : " checked"}> ${t.studyingHere}</label>`
    : `<label>${t.studyingTrueFalse}<input name="currentlyStudying"${value("education", "currentlyStudying")}></label>`;
  const educationForm = `${studyType}${listed || Object.hasOwn(education, "universityId") ? select("universityId", t.university, options.universities, t.chooseUniversity, education.universityId, false, t) : ""}<label>${t.schoolName}<input name="institutionName"${value("education", "institutionName")} maxlength="160"></label>${options.degrees.length || Object.hasOwn(education, "degreeId") ? select("degreeId", t.degree, options.degrees, t.noDegree, education.degreeId, false, t) : ""}${options.majors.length || Object.hasOwn(education, "majorId") ? select("majorId", t.major, options.majors, t.chooseMajor, education.majorId, false, t) : ""}<label>${t.customMajor}<input name="customMajor"${value("education", "customMajor")} maxlength="128"></label><label>${t.graduationYear}<input name="graduationYear"${value("education", "graduationYear")} inputmode="numeric" pattern="[0-9]{4}" maxlength="4"></label>${checkbox}`;
  const experienceForm = `<label>${t.role}<input name="title"${value("experience", "title")} maxlength="128" required></label><label>${t.employer}<input name="employer"${value("experience", "employer")} maxlength="128" required></label><label>${t.startYear}<input name="startYear"${value("experience", "startYear")} inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></label><label>${t.endYearHint}<input name="endYear"${value("experience", "endYear")} inputmode="numeric" pattern="[0-9]{4}" maxlength="4"></label>`;
  const skillForm = `<label>${t.skill}<input name="name"${value("skill", "name")} maxlength="128" required></label>`;
  const linkForm = `<label>${t.title}<input name="title"${value("link", "title")} maxlength="128" required></label><label>${t.webAddress}<input name="url"${value("link", "url")} type="url" maxlength="2048" placeholder="https://" required></label>`;
  const removed = background.removed.length === 0 ? "" : `<section class="record-section" id="removed" aria-labelledby="removed-title"><h2 id="removed-title">${t.recentlyRemoved}</h2><ul class="record-list">${background.removed.map((record) => {
    const { title } = describe(record, options, t);
    return `<li><div><strong>${escapeHtml(title)}</strong><small>${t.kinds[record.kind]}</small></div><form method="post" action="/profile/background/${record.kind}/${record.id}/restore"><button class="link-button" type="submit">${t.restore}</button></form></li>`;
  }).join("")}</ul></section>`;
  return shell(`<div class="profile-heading"><div><div class="eyebrow">${t.eyebrow}</div><h1>${t.heading}<span class="accent">.</span></h1><p>${t.intro}</p></div></div>${section("education", background.education, options, params, educationForm, t)}${section("experience", background.experience, options, params, experienceForm, t)}${section("skill", background.skill, options, params, skillForm, t)}${section("link", background.link, options, params, linkForm, t)}${removed}`, t);
}

function signedOutPage(): string {
  return `<header class="topbar">${brand}<a class="text-link" href="/">Back to StudentHub</a></header><main id="main" class="error-page"><div class="eyebrow">STUDENTHUB ACCOUNT</div><h1>Let’s get you signed in.</h1><p>Sign in to add your education and experience.</p><a class="button primary" href="/">Sign in <span aria-hidden="true">→</span></a></main>`;
}

function deniedPage(t: Copy = COPY.en): string {
  return `<header class="topbar">${brand}<a class="text-link" href="/profile/background">${t.back}</a></header><main id="main" class="error-page"><div class="eyebrow">${t.account}</div><h1>${t.notCompleted}</h1><p>${t.nothingChanged}</p><a class="button primary" href="/profile/background">${t.heading} <span aria-hidden="true">${t.arrow}</span></a></main>`;
}

function unavailablePage(t: Copy = COPY.en): string {
  return `<header class="topbar">${brand}<a class="text-link" href="/">${t.backToStudentHub}</a></header><main id="main" class="error-page"><div class="eyebrow">${t.account}</div><h1>${t.notCompleted}</h1><p>${t.checkEntries}</p><a class="button primary" href="/profile/background">${t.tryAgain} <span aria-hidden="true">${t.arrow}</span></a></main>`;
}

export const PROFILE_RECORDS_CSS = `
.record-section{background:white;border:1px solid var(--border);border-radius:1rem;padding:1.75rem 2rem;margin-bottom:1.5rem}.record-section h2{font-size:1.25rem;letter-spacing:-.02em;margin-bottom:1rem}.record-list{list-style:none;margin:0 0 1rem;padding:0}.record-list li{display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.9rem 0;border-bottom:1px solid var(--border)}.record-list li:last-child{border-bottom:0}.record-list strong,.record-list a{display:block;font-weight:600;overflow-wrap:anywhere}.record-list small{display:block;color:var(--muted);font-size:.85rem;margin-top:.15rem;overflow-wrap:anywhere}.empty-records{margin-bottom:1rem}.link-button{border:0;background:none;color:#1d46b8;font-weight:600;cursor:pointer;padding:.5rem;min-height:2.75rem;white-space:nowrap;overflow-wrap:normal}.record-list li>div{min-width:0}.record-list li>form{flex-shrink:0}.record-add summary{cursor:pointer;font-weight:650;color:#1d46b8;padding:.5rem 0;min-height:2.75rem}.record-form{display:grid;gap:1rem;margin-top:.75rem;max-width:32rem}.record-form label{display:grid;gap:.35rem;font-size:.9rem;color:var(--muted)}.record-form input,.record-form select{font:inherit;color:#172433;border:1px solid #c8d2e1;border-radius:.55rem;padding:.7rem .8rem;min-height:2.75rem;background:white}.record-form .check{display:flex;align-items:center;gap:.6rem}.record-form .check input{min-height:auto;width:1.1rem;height:1.1rem}.record-form .button{border:0;cursor:pointer;justify-content:space-between}.form-message{margin-bottom:1rem;padding:.75rem 1rem;border-radius:.55rem;background:#eef6ee;color:#1f5130}.form-message.error{background:#fdf0ec;color:#8a2d12}
@media(max-width:480px){.record-section{padding:1.25rem}.record-list li{align-items:flex-start}}
`;
