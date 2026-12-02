import type { IncomingMessage, ServerResponse } from "node:http";
import { EVALUATION_DEPARTMENTS, type EvaluationBankPage, type EvaluationQuestionInput, type EvaluationQuestionRefusal } from "../../../../packages/reports/src/candidate-evaluations.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * GET /candidate-evaluations: the candidate evaluation question bank (contract A-30), for
 * StudentHub staff only, grouped by department in legacy's order. Everyone else gets the same not
 * found, whatever the method. Operator admins also get forms to add, edit and retire questions:
 * POST there (same origin only) with an `action` of create, update or retire. Staff who only read
 * get 405 for a POST. Writing evaluations, the department reports and the PDF are later slices.
 */
export interface CandidateEvaluationsHttpService {
  bank(viewer: string): Promise<EvaluationBankPage | undefined>;
  mayManage(viewer: string): Promise<boolean>;
  create(viewer: string, input: EvaluationQuestionInput): Promise<{ id: string } | { refused: EvaluationQuestionRefusal } | undefined>;
  update(viewer: string, id: string, input: EvaluationQuestionInput): Promise<true | { refused: EvaluationQuestionRefusal } | undefined>;
  retire(viewer: string, id: string): Promise<true | { refused: EvaluationQuestionRefusal } | undefined>;
}

export const CANDIDATE_EVALUATIONS_PATH = "/candidate-evaluations";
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

function manageHtml(page: EvaluationBankPage): string {
  const rows = page.questions.map(q => `<li><details><summary>${esc(q.question)}</summary>`
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}"><input type="hidden" name="action" value="update"><input type="hidden" name="id" value="${esc(q.id)}">`
    + fields(q.question, q.departments) + ` <button type="submit">Save</button></form>`
    + `<form method="post" action="${CANDIDATE_EVALUATIONS_PATH}"><input type="hidden" name="action" value="retire"><input type="hidden" name="id" value="${esc(q.id)}"><button type="submit">Retire</button></form></details></li>`).join("");
  return `<h2>Manage questions</h2><p>Retiring a question takes it out of the bank; evaluations already written keep it.</p>`
    + (rows ? `<ul>${rows}</ul>` : "")
    + `<h3>New question</h3><form method="post" action="${CANDIDATE_EVALUATIONS_PATH}"><input type="hidden" name="action" value="create">`
    + fields("", []) + ` <button type="submit">Add</button></form>`;
}

function bankHtml(page: EvaluationBankPage, alert?: string): string {
  const departments = page.departments.map(d => `<section><h2>${esc(d.name)}</h2>`
    + (d.questions.length ? list(d.questions) : `<p>No questions for this department yet.</p>`) + `</section>`).join("");
  const unassigned = page.unassigned.length ? `<section><h2>Not asked in any department</h2>${list(page.unassigned)}</section>` : "";
  return `<main><h1>Candidate evaluations</h1><p>The questions staff answer when they evaluate a candidate, by department. `
    + `${page.questionCount} ${page.questionCount === 1 ? "question" : "questions"} in the bank.</p>`
    + (alert ? `<p role="alert">${esc(alert)}</p>` : "")
    + (page.questionCount ? departments + unassigned : `<p>No questions in the bank yet.</p>`)
    + (page.canManage ? manageHtml(page) : "") + `</main>`;
}

// The largest valid form: a 225-unit question of 3-byte characters, each byte percent-encoded (9 characters a unit), five departments, the id, action and keys.
const LIMIT = 4096;
interface Body { action: "create" | "update" | "retire"; id: string; input: EvaluationQuestionInput }
/** The POST body, or null when it is not a single well-formed urlencoded form of the known keys (only `department` may repeat). */
async function body(req: IncomingMessage): Promise<Body | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || Number(req.headers["content-length"]) > LIMIT) { req.resume(); return null; }
  req.setEncoding("utf8"); let raw = "";
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > LIMIT) return null; }
  const params = new URLSearchParams(raw), keys = [...params.keys()].filter(k => k !== "department");
  if (keys.some(k => k !== "action" && k !== "id" && k !== "question") || new Set(keys).size !== keys.length) return null;
  const action = params.get("action");
  if (action !== "create" && action !== "update" && action !== "retire") return null;
  return { action, id: params.get("id") ?? "", input: { question: params.get("question"), departments: params.getAll("department") } };
}

/** Handles the candidate evaluations path; false for any other path. `viewer` is the signed-in person, `origin` this gateway's for the POST same-origin check. */
export async function handleCandidateEvaluations(req: IncomingMessage, res: ServerResponse, service: CandidateEvaluationsHttpService | undefined, path: string,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>, origin?: string): Promise<boolean> {
  if (path !== CANDIDATE_EVALUATIONS_PATH) return false;
  const posting = req.method === "POST";
  if (!posting) req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone who is not staff gets the same not found, whatever the method.
  let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
  if (!service || !person || !allowed) { if (posting) req.resume(); return notFound(req, res); }
  if (posting) {
    let manager = false; try { manager = await service.mayManage(person); } catch { /* treated as read-only */ }
    if (!manager) { req.resume(); res.writeHead(405, { allow: "GET" }); res.end(); return true; }
    if (!req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") { req.resume(); return json(res, 403, { status: "forbidden" }); }
    const form = await body(req);
    if (!form) return json(res, 400, { status: "invalid", field: "form" });
    const result = form.action === "create" ? await service.create(person, form.input)
      : form.action === "update" ? await service.update(person, form.id, form.input)
      : await service.retire(person, form.id);
    if (result === undefined) return notFound(req, res);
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
