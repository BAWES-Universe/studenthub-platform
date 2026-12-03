import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationBankPage } from "../../../../packages/reports/src/candidate-evaluations.js";
import { pageDocument, wantsHtml, writeHtml } from "../web-ui.js";

/**
 * GET /candidate-evaluations: the candidate evaluation question bank (contract A-30, slice 1),
 * read-only, for StudentHub staff only, grouped by department in legacy's order. Everyone else
 * gets the same not found, whatever the method. Managing the bank, writing evaluations, the
 * department reports and the PDF are later slices.
 */
export interface CandidateEvaluationsHttpService { bank(viewer: string): Promise<EvaluationBankPage | undefined> }

export const CANDIDATE_EVALUATIONS_PATH = "/candidate-evaluations";
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function notFound(req: IncomingMessage, res: ServerResponse): true {
  if (wantsHtml(req.headers.accept)) { writeHtml(res, 404, pageDocument("Not found", `<main><h1>Not found</h1><p>The page could not be found.</p></main>`), { "cache-control": "no-store" }); return true; }
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ status: "not_found" })); return true;
}

const list = (questions: readonly { question: string }[]) => `<ol>${questions.map(q => `<li>${esc(q.question)}</li>`).join("")}</ol>`;

function bankHtml(page: EvaluationBankPage): string {
  const departments = page.departments.map(d => `<section><h2>${esc(d.name)}</h2>`
    + (d.questions.length ? list(d.questions) : `<p>No questions for this department yet.</p>`) + `</section>`).join("");
  const unassigned = page.unassigned.length ? `<section><h2>Not asked in any department</h2>${list(page.unassigned)}</section>` : "";
  return `<main><h1>Candidate evaluations</h1><p>The questions staff answer when they evaluate a candidate, by department. `
    + `${page.questionCount} ${page.questionCount === 1 ? "question" : "questions"} in the bank.</p>`
    + (page.questionCount ? departments + unassigned : `<p>No questions in the bank yet.</p>`) + `</main>`;
}

/** Handles the candidate evaluations path; false for any other path. `viewer` is the signed-in person. */
export async function handleCandidateEvaluations(req: IncomingMessage, res: ServerResponse, service: CandidateEvaluationsHttpService | undefined, path: string,
  viewer: () => Promise<string | undefined>, isStaff: (viewer: string) => Promise<boolean>): Promise<boolean> {
  if (path !== CANDIDATE_EVALUATIONS_PATH) return false;
  req.resume();
  const person = service ? await viewer() : undefined;
  // Authorization first: everyone who is not staff gets the same not found, whatever the method.
  let allowed = false; if (person) try { allowed = await isStaff(person); } catch { /* treated as not staff */ }
  if (!service || !person || !allowed) return notFound(req, res);
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(); return true; }
  const page = await service.bank(person);
  if (!page) return notFound(req, res);
  if (!wantsHtml(req.headers.accept)) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify({ status: "ok", ...page })); return true;
  }
  writeHtml(res, 200, pageDocument("Candidate evaluations", bankHtml(page)), { "cache-control": "no-store" });
  return true;
}
