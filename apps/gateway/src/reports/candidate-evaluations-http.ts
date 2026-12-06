import type { IncomingMessage, ServerResponse } from "node:http";
import { EVALUATION_DEPARTMENTS, type EvaluationBankPage, type EvaluationQuestionInput, type EvaluationQuestionRecord, type EvaluationQuestionRefusal, type EvaluationQuestionWriteResult } from "../../../../packages/reports/src/candidate-evaluations.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";
import { candidateEvaluationPdf } from "../../../../packages/reports/src/candidate-evaluation-pdf.js";
import { EVALUATION_ANSWER_MAX, EVALUATION_QUESTIONS_MAX, type EvaluationDetail, type EvaluationFormPage, type EvaluationInput, type EvaluationRefusal, type PersonEvaluationsPage } from "../../../../packages/reports/src/candidate-evaluation-records.js";
import type { EvaluationReportChoice, EvaluationReportQuery, EvaluationReportRefusal, EvaluationReportsPage } from "../../../../packages/reports/src/candidate-evaluation-reports.js";

/**
 * GET /candidate-evaluations: the candidate evaluation question bank (contract A-30), for
 * StudentHub staff only, grouped by department in legacy's order. Everyone else gets the same not
 * found, whatever the method. Operator admins also get forms to add, edit and retire questions:
 * POST there (same origin only) with an `action` of create, update or retire. An edit or retire
 * carries the question's `version` from the form; if another admin changed the question since,
 * nothing is written and the answer is 409 with the question as it is now and the attempted text,
 * for the admin to review (never retried). Staff who only read get 405 for a POST.
 *
 * Staff also write evaluations: GET /candidate-evaluations/people/<person> lists a person's
 * evaluations with a department picker, and with `?department=N` the form for that department's
 * questions; POST there (same origin) saves it. GET /candidate-evaluations/evaluations/<id> shows
 * one, and GET /candidate-evaluations/evaluations/<id>/pdf downloads it as a PDF.
 *
 * Operator admins also get GET /candidate-evaluations/reports: every evaluation, newest first, 50 a
 * page, narrowed by `staff`, `person` and `department`. Everyone else gets the same not found.
 */
export interface CandidateEvaluationsHttpService {
  bank(viewer: string): Promise<EvaluationBankPage | undefined>;
  mayManage(viewer: string): Promise<boolean>;
  create(viewer: string, input: EvaluationQuestionInput): Promise<{ id: string } | { refused: EvaluationQuestionRefusal } | undefined>;
  update(viewer: string, id: string, version: string, input: EvaluationQuestionInput): Promise<EvaluationQuestionWriteResult | undefined>;
  retire(viewer: string, id: string, version: string): Promise<EvaluationQuestionWriteResult | undefined>;
  forPerson(viewer: string, personId: string): Promise<PersonEvaluationsPage | undefined>;
  form(viewer: string, personId: string, department: string): Promise<EvaluationFormPage | undefined>;
  evaluation(viewer: string, id: string): Promise<EvaluationDetail | undefined>;
  createEvaluation(viewer: string, personId: string, input: EvaluationInput): Promise<{ id: string } | { refused: EvaluationRefusal } | undefined>;
  reports(viewer: string, query: EvaluationReportQuery): Promise<EvaluationReportsPage | { refused: EvaluationReportRefusal } | undefined>;
}

export const CANDIDATE_EVALUATIONS_PATH = "/candidate-evaluations";
const PEOPLE = `${CANDIDATE_EVALUATIONS_PATH}/people/`, EVALUATIONS = `${CANDIDATE_EVALUATIONS_PATH}/evaluations/`, REPORTS = `${CANDIDATE_EVALUATIONS_PATH}/reports`, DEPARTMENTS = `${CANDIDATE_EVALUATIONS_PATH}/departments/`, QUESTIONS = `${CANDIDATE_EVALUATIONS_PATH}/questions/`;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const REFUSAL: { readonly [K in EvaluationQuestionRefusal]: string } = {
  invalid_question: "The question is required and must be at most 225 characters.",
  invalid_department: "Choose departments from the list, each once.",
  unknown: "That question no longer exists.",
  retired: "That question has been retired and cannot change.",
};

function notFound(req: IncomingMessage, res: ServerResponse): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, 404, pageDocument("Not found", `<main><h1>Not found</h1><p>The page could not be found.</p></main>`), { "cache-control": "no-store" }); return true; }
  return json(res, 404, { status: "not_found" });
}
/** A write must come from this gateway's own pages: an Origin header that matches, and not marked cross-site. */
function crossSite(req: IncomingMessage, origin: string | undefined): boolean {
  return !req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site";
}
function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body)); return true;
}

const list = (questions: readonly { question: string }[]) => `<ol>${questions.map(q => `<li>${esc(q.question)}</li>`).join("")}</ol>`;

function fields(question: string, departments: readonly number[]): string {
  return `<label>Question <input name="question" maxlength="225" required value="${esc(question)}"></label> <fieldset><legend>Departments</legend>`
    + EVALUATION_DEPARTMENTS.map(d => `<label><input type="checkbox" name="department" value="${d.code}"${departments.includes(d.code) ? " checked" : ""}> ${esc(d.name)}</label>`).join(" ")
    + `</fieldset>`;
}

const target = (action: string, q: EvaluationQuestionRecord) => `<input type="hidden" name="action" value="${action}"><input type="hidden" name="id" value="${esc(q.id)}"><input type="hidden" name="version" value="${esc(q.version)}">`;
function manageHtml(page: EvaluationBankPage): string {
  const rows = page.questions.map(q => `<li><details><summary>${esc(q.question)}</summary>`
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}">${target("update", q)}`
    + fields(q.question, q.departments) + ` <button type="submit">Save</button></form>`
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}">${target("retire", q)}<button type="submit">Retire</button></form></details></li>`).join("");
  return `<h2>Manage questions</h2><p>Retiring a question takes it out of the bank; evaluations already written keep it.</p>`
    + (rows ? `<ul>${rows}</ul>` : "")
    + `<h3>New question</h3><form method="post" action="${CANDIDATE_EVALUATIONS_PATH}"><input type="hidden" name="action" value="create">`
    + fields("", []) + ` <button type="submit">Add</button></form>`;
}

/** Another admin changed the question after this form was opened: show it as it is now, the attempted text beside it, and a fresh form. Nothing was written. */
function conflictHtml(current: EvaluationQuestionRecord, action: "update" | "retire", attempted: EvaluationQuestionInput): string {
  const names = (codes: readonly number[]) => codes.length ? codes.map(c => esc(EVALUATION_DEPARTMENTS.find(d => d.code === c)?.name ?? String(c))).join(", ") : "none";
  const tried = action === "retire" ? `<p>You asked to retire it.</p>`
    : `<p>Your text, not saved: <q>${esc(attempted.question ?? "")}</q> in departments: ${names((attempted.departments ?? []).map(Number).filter(Number.isInteger))}</p>`;
  return `<main><h1>Candidate evaluations</h1><p role="alert">Another admin changed this question after you opened the form. Nothing was saved; review it and try again.</p>`
    + `<h2>The question now</h2><p><q>${esc(current.question)}</q> in departments: ${names(current.departments)}</p>` + tried
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}">${target("update", current)}` + fields(current.question, current.departments) + ` <button type="submit">Save</button></form>`
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}">${target("retire", current)}<button type="submit">Retire</button></form>`
    + `<p><a href="${CANDIDATE_EVALUATIONS_PATH}">Back to the bank</a></p></main>`;
}

function bankHtml(page: EvaluationBankPage, alert?: string): string {
  const departments = page.departments.map(d => `<section><h2>${esc(d.name)}</h2>`
    + (d.questions.length > EVALUATION_QUESTIONS_MAX ? `<p role="alert">${d.questions.length} questions: an evaluation holds at most ${EVALUATION_QUESTIONS_MAX}, so staff cannot evaluate this department until some are retired or moved.</p>` : "")
    + (d.questions.length ? list(d.questions) : `<p>No questions for this department yet.</p>`)
    + `<p><a href="${DEPARTMENTS}${d.code}">Open ${esc(d.name)}</a></p></section>`).join("");
  const unassigned = page.unassigned.length ? `<section><h2>Not asked in any department</h2>${list(page.unassigned)}</section>` : "";
  const seen = new Set<string>(), questionLinks = [...page.departments.flatMap(d => d.questions), ...page.unassigned]
    .filter(q => !seen.has(q.id) && Boolean(seen.add(q.id)))
    .map(q => `<li><a href="${QUESTIONS}${esc(q.id)}">${esc(q.question)}</a></li>`).join("");
  return `<main><h1>Candidate evaluations</h1><p>The questions staff answer when they evaluate a candidate, by department. `
    + `${page.questionCount} ${page.questionCount === 1 ? "question" : "questions"} in the bank.</p>`
    + (alert ? `<p role="alert">${esc(alert)}</p>` : "")
    + (page.questionCount ? departments + unassigned : `<p>No questions in the bank yet.</p>`)
    + (page.canManage ? `<p><a href="${REPORTS}">All evaluations written</a></p>` + manageHtml(page) : "")
    + (questionLinks ? `<nav aria-label="Question pages"><h2>Open a question</h2><ul>${questionLinks}</ul></nav>` : "") + `</main>`;
}

function departmentHtml(department: EvaluationBankPage["departments"][number]): string {
  const count = `${department.questions.length} ${department.questions.length === 1 ? "question" : "questions"}`;
  const alert = department.questions.length > EVALUATION_QUESTIONS_MAX
    ? `<p role="alert">${count}: an evaluation holds at most ${EVALUATION_QUESTIONS_MAX}, so staff cannot evaluate this department until some are retired or moved.</p>` : "";
  return `<main><h1>${esc(department.name)}</h1><p>${count}</p>` + alert
    + (department.questions.length ? list(department.questions) : `<p>${esc("No questions for this department yet.")}</p>`)
    + `<p><a href="${CANDIDATE_EVALUATIONS_PATH}">Back to the bank</a></p></main>`;
}

function questionHtml(question: { readonly question: string }, departments: readonly { readonly code: number; readonly name: string }[]): string {
  const askedBy = departments.length
    ? `<ul>${departments.map(d => `<li><a href="${DEPARTMENTS}${d.code}">${esc(d.name)}</a></li>`).join("")}</ul>`
    : `<p>Not asked in any department</p>`;
  return `<main><h1>${esc(question.question)}</h1><h2>Departments</h2>${askedBy}`
    + `<p><a href="${CANDIDATE_EVALUATIONS_PATH}">Back to the bank</a></p></main>`;
}

// The largest valid form: a 225-unit question of 3-byte characters, each byte percent-encoded (9 characters a unit), five departments, the id, action and keys.
const LIMIT = 4096;
interface Body { action: "create" | "update" | "retire"; id: string; version: string; input: EvaluationQuestionInput }
/** The POST body, or null when it is not a single well-formed urlencoded form of the known keys (only `department` may repeat). */
async function body(req: IncomingMessage): Promise<Body | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || Number(req.headers["content-length"]) > LIMIT) { req.resume(); return null; }
  // An oversized body without a length (chunked) is read to its end and dropped, so it gets the 400 rather than a reset connection.
  req.setEncoding("utf8"); let raw = "", over = false;
  for await (const chunk of req) { if (over) continue; raw += chunk; if (Buffer.byteLength(raw) > LIMIT) { over = true; raw = ""; } }
  if (over) return null;
  const params = new URLSearchParams(raw), keys = [...params.keys()].filter(k => k !== "department");
  if (keys.some(k => k !== "action" && k !== "id" && k !== "version" && k !== "question") || new Set(keys).size !== keys.length) return null;
  const action = params.get("action");
  if (action !== "create" && action !== "update" && action !== "retire") return null;
  return { action, id: params.get("id") ?? "", version: params.get("version") ?? "", input: { question: params.get("question"), departments: params.getAll("department") } };
}

/** Handles the candidate evaluations path; false for any other path. `viewer` is the signed-in person, `origin` this gateway's for the POST same-origin check. */
export async function handleCandidateEvaluations(req: IncomingMessage, res: ServerResponse, service: CandidateEvaluationsHttpService | undefined, path: string,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>, origin?: string): Promise<boolean> {
  if (path === REPORTS) return handleReports(req, res, service, viewer, isStaff);
  if (path.startsWith(QUESTIONS)) {
    const raw = path.slice(QUESTIONS.length);
    if (raw.includes("/") || req.method !== "GET") return false;
    req.resume();
    let id = "";
    try { id = decodeURIComponent(raw); } catch { return notFound(req, res); }
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id) || (req.url ?? "").includes("?")) return notFound(req, res);
    const person = service ? await viewer() : undefined;
    let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
    if (!(service && person && allowed)) return notFound(req, res);
    const page = await service.bank(person);
    const question = [...page?.departments.flatMap(d => d.questions) ?? [], ...page?.unassigned ?? []].find(q => q.id === id);
    if (!page || !question) return notFound(req, res);
    const departments = page.departments.filter(d => d.questions.some(q => q.id === id)).map(({ code, name }) => ({ code, name }));
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", question, departments });
    writeHtml(res, 200, pageDocument(question.question, questionHtml(question, departments)), { "cache-control": "no-store" });
    return true;
  }
  if (path.startsWith(DEPARTMENTS)) {
    const raw = path.slice(DEPARTMENTS.length);
    if (raw.includes("/") || req.method !== "GET") return false;
    req.resume();
    let code = "";
    try { code = decodeURIComponent(raw); } catch { return notFound(req, res); }
    if (!/^[1-9][0-9]{0,2}$/.test(code) || (req.url ?? "").includes("?")) return notFound(req, res);
    const person = service ? await viewer() : undefined;
    let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
    if (!service || !person || !allowed) return notFound(req, res);
    const page = await service.bank(person), department = page?.departments.find(d => d.code === Number(code));
    if (!department) return notFound(req, res);
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", department });
    writeHtml(res, 200, pageDocument(department.name, departmentHtml(department)), { "cache-control": "no-store" });
    return true;
  }
  if (path !== CANDIDATE_EVALUATIONS_PATH) {
    if (!path.startsWith(PEOPLE) && !path.startsWith(EVALUATIONS)) return false;
    return handleRecords(req, res, service, path, viewer, isStaff, origin);
  }
  const posting = req.method === "POST";
  if (!posting) req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone who is not staff gets the same not found, whatever the method.
  let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
  if (!service || !person || !allowed) { if (posting) req.resume(); return notFound(req, res); }
  if (posting) {
    let manager = false; try { manager = await service.mayManage(person); } catch { /* treated as read-only */ }
    if (!manager) { req.resume(); res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    if (crossSite(req, origin)) { req.resume(); return json(res, 403, { status: "forbidden" }); }
    const form = await body(req);
    if (!form) return json(res, 400, { status: "invalid", field: "form" });
    const result = form.action === "create" ? await service.create(person, form.input)
      : form.action === "update" ? await service.update(person, form.id, form.version, form.input)
      : await service.retire(person, form.id, form.version);
    if (result === undefined) return notFound(req, res);
    if (typeof result === "object" && "conflict" in result) {
      const attempted = form.action === "update" ? { question: form.input.question ?? "", departments: form.input.departments ?? [] } : null;
      if (!wantsHtml(req.headers.accept)) return json(res, 409, { status: "conflict", current: result.conflict, attempted });
      writeHtml(res, 409, pageDocument("Candidate evaluations", conflictHtml(result.conflict, form.action === "retire" ? "retire" : "update", form.input)), { "cache-control": "no-store" });
      return true;
    }
    if (typeof result === "object" && "refused" in result) {
      if (!wantsHtml(req.headers.accept)) return json(res, 400, { status: "invalid", field: result.refused });
      const page = await service.bank(person);
      if (!page) return notFound(req, res);
      writeHtml(res, 400, pageDocument("Candidate evaluations", bankHtml(page, REFUSAL[result.refused])), { "cache-control": "no-store" });
      return true;
    }
    if (wantsHtml(req.headers.accept)) { res.writeHead(303, { location: CANDIDATE_EVALUATIONS_PATH, "cache-control": "no-store" }); res.end(); return true; }
    return json(res, form.action === "create" ? 201 : 200, form.action === "create" ? { status: "ok", ...(result as { id: string }) } : { status: "ok" });
  }
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
  const page = await service.bank(person);
  if (!page) return notFound(req, res);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", ...page });
  writeHtml(res, 200, pageDocument("Candidate evaluations", bankHtml(page)), { "cache-control": "no-store" });
  return true;
}

// ---- Evaluations (slice 3) ----

const EVALUATION_REFUSAL: { readonly [K in EvaluationRefusal]: string } = {
  invalid_department: "Choose a department from the list.",
  invalid_dates: "Enter a start and end date; the period cannot end before it starts.",
  invalid_rating: "Rate every question from 1 to 10.",
  invalid_answer: `Answer every question, in at most ${EVALUATION_ANSWER_MAX.toLocaleString("en")} characters.`,
  duplicate_question: "Each question can be answered once.",
  unknown_person: "That person no longer exists.",
  questions_changed: "The department's questions changed while the form was open. Start the evaluation again.",
  too_many_questions: `An evaluation holds at most ${EVALUATION_QUESTIONS_MAX} questions; retire some of this department's questions first.`,
};
const departmentName = (code: number) => EVALUATION_DEPARTMENTS.find(d => d.code === code)?.name ?? "Unknown department";
const personPath = (personId: string) => `${PEOPLE}${encodeURIComponent(personId)}`;
const nameOf = (name: string | null) => esc(name ?? "Unnamed person");

function personHtml(page: PersonEvaluationsPage, form?: EvaluationFormPage, alert?: string): string {
  const rows = page.evaluations.map(e => `<tr><th scope="row"><a href="${EVALUATIONS}${esc(e.id)}">${esc(departmentName(e.department))}</a></th>`
    + `<td>${esc(e.startDate)} to ${esc(e.endDate)}</td><td>${esc(e.averageRating)}</td><td>${e.staffName === null ? "<small>Unknown</small>" : esc(e.staffName)}</td><td>${esc(e.createdAt)}</td></tr>`).join("");
  const list = rows ? `<table><thead><tr><th scope="col">Department</th><th scope="col">Period</th><th scope="col">Average rating</th><th scope="col">Written by</th><th scope="col">Written (Kuwait time)</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p>No evaluations yet.</p>`;
  const picker = `<form method="get" action="${personPath(page.personId)}"><label>Department <select name="department">`
    + EVALUATION_DEPARTMENTS.map(d => `<option value="${d.code}"${form?.department === d.code ? " selected" : ""}>${esc(d.name)}</option>`).join("")
    + `</select></label> <button type="submit">Start an evaluation</button></form>`;
  return `<main><h1>Evaluations of ${nameOf(page.personName)}</h1>` + (alert ? `<p role="alert">${esc(alert)}</p>` : "") + list
    + `<h2>New evaluation</h2>` + picker + (form ? formHtml(form) : "") + `<p><a href="${CANDIDATE_EVALUATIONS_PATH}">Question bank</a></p></main>`;
}

function formHtml(form: EvaluationFormPage): string {
  if (!form.questions.length) return `<p>${esc(departmentName(form.department))} has no questions yet, so it cannot be evaluated.</p>`;
  if (form.questions.length > EVALUATION_QUESTIONS_MAX) return `<p role="alert">${esc(departmentName(form.department))} asks ${form.questions.length} questions, more than the ${EVALUATION_QUESTIONS_MAX} an evaluation holds, so it cannot be evaluated yet. `
    + `An operator admin needs to retire some of its questions, or take them out of this department, in the <a href="${CANDIDATE_EVALUATIONS_PATH}">question bank</a>.</p>`;
  const questions = form.questions.map((q, i) => `<fieldset><legend>${i + 1}. ${esc(q.question)}</legend>`
    + `<input type="hidden" name="version:${esc(q.id)}" value="${esc(q.version)}">`
    + `<label>Rating (1 to 10) <input type="number" name="rating:${esc(q.id)}" min="1" max="10" required></label> `
    + `<label>Answer <textarea name="answer:${esc(q.id)}" maxlength="${EVALUATION_ANSWER_MAX}" required></textarea></label></fieldset>`).join("");
  return `<form method="post" action="${personPath(form.personId)}"><h3>${esc(departmentName(form.department))}</h3>`
    + `<input type="hidden" name="department" value="${form.department}">`
    + `<label>From <input type="date" name="startDate" required></label> <label>To <input type="date" name="endDate" required></label>`
    + questions + `<button type="submit">Save evaluation</button></form>`;
}

function evaluationHtml(e: EvaluationDetail): string {
  const answers = e.answers.map(a => `<tr><th scope="row">${esc(a.question)}</th><td>${a.rating}</td><td>${esc(a.answer).replace(/\n/g, "<br>")}</td></tr>`).join("");
  return `<main><h1>Evaluation of ${nameOf(e.personName)}</h1><dl><dt>Department</dt><dd>${esc(departmentName(e.department))}</dd>`
    + `<dt>Period</dt><dd>${esc(e.startDate)} to ${esc(e.endDate)}</dd><dt>Average rating</dt><dd>${esc(e.averageRating)}</dd>`
    + `<dt>Written by</dt><dd>${e.staffName === null ? "Unknown" : esc(e.staffName)}</dd><dt>Written (Kuwait time)</dt><dd>${esc(e.createdAt)}</dd></dl>`
    + `<table><thead><tr><th scope="col">Question</th><th scope="col">Rating</th><th scope="col">Answer</th></tr></thead><tbody>${answers}</tbody></table>`
    + `<p><a href="${EVALUATIONS}${esc(e.id)}/pdf">Download as PDF</a></p>`
    + `<p><a href="${personPath(e.personId)}">All evaluations of this person</a></p></main>`;
}

// The largest form a browser sends: the most questions an evaluation holds, each answer at its
// length limit in 3-byte characters, every byte percent-encoded (9 characters a UTF-16 unit), plus
// each question's three keys, its rating and version, and the department and dates.
const EVALUATION_LIMIT = EVALUATION_QUESTIONS_MAX * (EVALUATION_ANSWER_MAX * 9 + 3 * 46 + 2 + 20) + 1024;
const ANSWER_KEY = /^(rating|answer|version):([0-9a-f-]{36})$/i;
/** The POST body as an evaluation, or null when it is not a single well-formed urlencoded form of the known keys, each once. */
async function evaluationBody(req: IncomingMessage): Promise<EvaluationInput | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || Number(req.headers["content-length"]) > EVALUATION_LIMIT) { req.resume(); return null; }
  req.setEncoding("utf8"); let raw = "", size = 0, over = false;
  for await (const chunk of req) { if (over) continue; size += Buffer.byteLength(chunk); if (size > EVALUATION_LIMIT) { over = true; raw = ""; } else raw += chunk; }
  if (over) return null;
  const params = new URLSearchParams(raw), keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const answers = new Map<string, { rating: string; answer: string; version: string }>();
  for (const key of keys) {
    if (key === "department" || key === "startDate" || key === "endDate") continue;
    const m = ANSWER_KEY.exec(key);
    if (!m) return null;
    const entry = answers.get(m[2]!.toLowerCase()) ?? { rating: "", answer: "", version: "" };
    entry[m[1]!.toLowerCase() as "rating" | "answer" | "version"] = params.get(key)!;
    answers.set(m[2]!.toLowerCase(), entry);
  }
  return { department: params.get("department") ?? "", startDate: params.get("startDate") ?? "", endDate: params.get("endDate") ?? "",
    answers: [...answers].map(([questionId, a]) => ({ questionId, ...a })) };
}

async function handleRecords(req: IncomingMessage, res: ServerResponse, service: CandidateEvaluationsHttpService | undefined, path: string,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>, origin?: string): Promise<true> {
  const posting = req.method === "POST";
  if (!posting) req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone who is not staff gets the same not found, whatever the method or path.
  let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
  let rest = path.startsWith(PEOPLE) ? path.slice(PEOPLE.length) : path.slice(EVALUATIONS.length);
  const asPdf = path.startsWith(EVALUATIONS) && rest.endsWith("/pdf");
  if (asPdf) rest = rest.slice(0, -"/pdf".length);
  let id: string | null = null; try { id = decodeURIComponent(rest); } catch { /* malformed: not found */ }
  if (!service || !person || !allowed || !id || id.includes("/") || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) { if (posting) req.resume(); return notFound(req, res); }
  if (path.startsWith(EVALUATIONS)) {
    if (posting) req.resume();
    if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    const e = await service.evaluation(person, id);
    if (!e) return notFound(req, res);
    if (asPdf) {
      const bytes = candidateEvaluationPdf(e);
      res.writeHead(200, { "content-type": "application/pdf", "content-disposition": `attachment; filename="candidate-evaluation-${e.id}.pdf"`, "content-length": String(bytes.length),
        "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      res.end(bytes); return true;
    }
    if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", evaluation: e });
    writeHtml(res, 200, pageDocument("Candidate evaluation", evaluationHtml(e)), { "cache-control": "no-store" });
    return true;
  }
  if (posting) {
    if (crossSite(req, origin)) { req.resume(); return json(res, 403, { status: "forbidden" }); }
    const form = await evaluationBody(req);
    if (!form) return json(res, 400, { status: "invalid", field: "form" });
    const result = await service.createEvaluation(person, id, form);
    if (result === undefined) return notFound(req, res);
    if ("refused" in result) {
      if (result.refused === "unknown_person") return notFound(req, res);
      if (!wantsHtml(req.headers.accept)) return json(res, 400, { status: "invalid", field: result.refused });
      const page = await service.forPerson(person, id);
      if (!page) return notFound(req, res);
      const again = await service.form(person, id, form.department);
      writeHtml(res, 400, pageDocument("Candidate evaluations", personHtml(page, again, EVALUATION_REFUSAL[result.refused])), { "cache-control": "no-store" });
      return true;
    }
    if (wantsHtml(req.headers.accept)) { res.writeHead(303, { location: `${EVALUATIONS}${result.id}`, "cache-control": "no-store" }); res.end(); return true; }
    return json(res, 201, { status: "ok", id: result.id });
  }
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET, POST" }); res.end(); return true; }
  const page = await service.forPerson(person, id);
  if (!page) return notFound(req, res);
  const department = new URL(req.url ?? "/", "http://gateway.invalid").searchParams.get("department");
  const form = department === null ? undefined : await service.form(person, id, department);
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", ...page, ...(form ? { form } : {}) });
  writeHtml(res, 200, pageDocument("Candidate evaluations", personHtml(page, form)), { "cache-control": "no-store" });
  return true;
}

// ---- Reports list (slice 4) ----

const REPORT_REFUSAL: { readonly [K in EvaluationReportRefusal]: string } = {
  invalid_staff: "Choose a staff member from the list.",
  invalid_person: "Choose a person from the list.",
  invalid_department: "Choose a department from the list.",
  invalid_page: "That page does not exist.",
};

function reportsLink(filter: EvaluationReportsPage["filter"], page: number): string {
  const q = new URLSearchParams();
  if (filter.staff !== null) q.set("staff", filter.staff);
  if (filter.person !== null) q.set("person", filter.person);
  if (filter.department !== null) q.set("department", String(filter.department));
  if (page > 1) q.set("page", String(page));
  const text = q.toString();
  return esc(text ? `${REPORTS}?${text}` : REPORTS);
}

function choiceSelect(label: string, name: string, choices: readonly EvaluationReportChoice[], chosen: string | null, anyone: string): string {
  return `<label>${label} <select name="${name}"><option value="">${anyone}</option>`
    + choices.map(c => `<option value="${esc(c.id)}"${c.id === chosen ? " selected" : ""}>${nameOf(c.name)}</option>`).join("") + `</select></label>`;
}

function reportsHtml(page: EvaluationReportsPage): string {
  const f = page.filter;
  const filters = `<form method="get" action="${REPORTS}">`
    + choiceSelect("Written by", "staff", page.staff, f.staff, "Any staff member") + " "
    + choiceSelect("Person", "person", page.people, f.person, "Anyone") + " "
    + `<label>Department <select name="department"><option value="">Any department</option>`
    + EVALUATION_DEPARTMENTS.map(d => `<option value="${d.code}"${f.department === d.code ? " selected" : ""}>${esc(d.name)}</option>`).join("")
    + `</select></label> <button type="submit">Show</button></form>`;
  const rows = page.rows.map(e => `<tr><th scope="row"><a href="${EVALUATIONS}${esc(e.id)}">${esc(departmentName(e.department))}</a></th>`
    + `<td><a href="${personPath(e.personId)}">${nameOf(e.personName)}</a></td><td>${esc(e.startDate)} to ${esc(e.endDate)}</td><td>${esc(e.averageRating)}</td>`
    + `<td>${e.staffName === null ? "<small>Unknown</small>" : esc(e.staffName)}</td><td>${esc(e.createdAt)}</td></tr>`).join("");
  const table = rows ? `<table><thead><tr><th scope="col">Department</th><th scope="col">Person</th><th scope="col">Period</th><th scope="col">Average rating</th><th scope="col">Written by</th><th scope="col">Written (Kuwait time)</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p>${page.total ? "No evaluations on this page." : "No evaluations match."}</p>`;
  const pager = page.pageCount > 1 ? `<nav aria-label="Pages"><p>Page ${f.page} of ${page.pageCount}.`
    + (f.page > 1 ? ` <a rel="prev" href="${reportsLink(f, f.page - 1)}">Newer</a>` : "")
    + (f.page < page.pageCount ? ` <a rel="next" href="${reportsLink(f, f.page + 1)}">Older</a>` : "") + `</p></nav>` : "";
  return `<main><h1>Candidate evaluations written</h1>` + filters
    + `<p>${page.total} ${page.total === 1 ? "evaluation" : "evaluations"}.</p>` + table + pager
    + `<p><a href="${CANDIDATE_EVALUATIONS_PATH}">Question bank</a></p></main>`;
}

async function handleReports(req: IncomingMessage, res: ServerResponse, service: CandidateEvaluationsHttpService | undefined,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>): Promise<true> {
  req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone but operator admins gets the same not found, whatever the method or query.
  let allowed = false; if (person && service) try { allowed = await isStaff(person) && await service.mayManage(person); } catch { /* treated as not allowed */ }
  if (!service || !person || !allowed) return notFound(req, res);
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  const params = new URL(req.url ?? "/", "http://gateway.invalid").searchParams, keys = [...params.keys()];
  const malformed = keys.some(k => k !== "staff" && k !== "person" && k !== "department" && k !== "page") || new Set(keys).size !== keys.length;
  const page = malformed ? { refused: "form" as const }
    : await service.reports(person, { staff: params.get("staff"), person: params.get("person"), department: params.get("department"), page: params.get("page") });
  if (!page) return notFound(req, res);
  if ("refused" in page) {
    if (!wantsHtml(req.headers.accept)) return json(res, 400, { status: "invalid", field: page.refused });
    const alert = page.refused === "form" ? "Use the filters on this page." : REPORT_REFUSAL[page.refused];
    writeHtml(res, 400, pageDocument("Candidate evaluations written", `<main><h1>Candidate evaluations written</h1><p role="alert">${esc(alert)}</p><p><a href="${REPORTS}">All evaluations written</a></p></main>`), { "cache-control": "no-store" });
    return true;
  }
  if (!wantsHtml(req.headers.accept)) return json(res, 200, { status: "ok", ...page });
  writeHtml(res, 200, pageDocument("Candidate evaluations written", reportsHtml(page)), { "cache-control": "no-store" });
  return true;
}
