import { EVALUATION_DEPARTMENTS } from "./candidate-evaluations.js";

/**
 * Candidate evaluations, slice 3 (contract A-30; legacy staff `evaluation-report-form`,
 * `evaluation-report-list/:id`, `evaluation-report-view`; `CandidateEvaluationController::actionCreate`,
 * `actionListReport`, `actionViewReport`). A staff member evaluates a candidate for one department
 * over a period: every live question that department asks gets a rating from 1 to 10 and a
 * written answer. The evaluation keeps each question's wording as it was asked.
 *
 * Changes from legacy, by the rule that legacy prod is the benchmark and best practice wins:
 * - Legacy saved whatever answers the form sent and looked up "the last evaluation" by time to
 *   attach them, so two staff saving at once could cross their answers. Here the evaluation and its
 *   answers are written in one transaction with the evaluation's own id.
 * - Legacy defaulted a missing rating to 1. Here every question needs a rating and an answer, and
 *   the answers must be exactly the department's live questions when the evaluation is saved; if
 *   the bank changed while the form was open, the staff member is asked to start again.
 * - Legacy did not record who wrote an evaluation in the save action. Here the writer is kept.
 * - The form carries each question's bank version (slice 2's `version`). A save is refused unless
 *   the department's live questions are exactly the ones on the form, each at the version shown, so
 *   an answer is never stored against wording the evaluator did not see.
 */

export interface EvaluationAnswerInput { readonly questionId: string; readonly version: string; readonly rating: string; readonly answer: string }
export interface EvaluationInput { readonly department: string; readonly startDate: string; readonly endDate: string; readonly answers: readonly EvaluationAnswerInput[] }
export interface EvaluationValues {
  readonly department: number; readonly startDate: string; readonly endDate: string;
  readonly answers: readonly { readonly questionId: string; readonly version: string; readonly rating: number; readonly answer: string }[];
}
export type EvaluationRefusal = "invalid_department" | "invalid_dates" | "invalid_rating" | "invalid_answer" | "duplicate_question" | "unknown_person" | "questions_changed" | "too_many_questions";
/** At most this many characters an answer: a full form of the most questions an evaluation holds stays inside the request limit. */
export const EVALUATION_ANSWER_MAX = 1000;
/** An evaluation holds at most this many answers (the answers table's position bound). */
export const EVALUATION_QUESTIONS_MAX = 200;

export interface EvaluationSummary {
  readonly id: string; readonly department: number; readonly startDate: string; readonly endDate: string;
  readonly staffName: string | null; readonly createdAt: string; readonly averageRating: string;
}
export interface EvaluationDetail extends EvaluationSummary {
  readonly personId: string; readonly personName: string | null;
  readonly answers: readonly { readonly question: string; readonly rating: number; readonly answer: string }[];
}
/** A question as the form shows it, with the bank version the save must still find. */
export interface EvaluationFormQuestion { readonly id: string; readonly question: string; readonly version: string }

export interface CandidateEvaluationsStore {
  /** The person's name, or undefined when there is no such person. */
  person(personId: string): Promise<{ readonly name: string | null } | undefined>;
  forPerson(personId: string): Promise<readonly EvaluationSummary[]>;
  get(id: string): Promise<EvaluationDetail | undefined>;
  /** The department's live questions, in bank order, with their versions, for the form. */
  departmentQuestions(department: number): Promise<readonly EvaluationFormQuestion[]>;
  createEvaluation(personId: string, values: EvaluationValues, staff: string): Promise<{ id: string } | { refused: "unknown_person" | "questions_changed" }>;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[0-9]{1,20}$/;
export const isEvaluationId = (value: string) => UUID.test(value);
function isoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
/** Legacy's department codes as a number, or null. */
export function evaluationDepartment(raw: string | null | undefined): number | null {
  const code = typeof raw === "string" && /^[1-9]$/.test(raw) ? Number(raw) : NaN;
  return EVALUATION_DEPARTMENTS.some(d => d.code === code) ? code : null;
}

/** The values to store, or the first thing wrong: a known department, a valid period that does not end before it starts, and per answer the question's version, a rating 1..10 and 1..1000 characters of text. */
export function evaluationValues(input: EvaluationInput): EvaluationValues | { readonly refused: EvaluationRefusal } {
  const department = evaluationDepartment(input.department);
  if (department === null) return { refused: "invalid_department" };
  if (!isoDate(input.startDate) || !isoDate(input.endDate) || input.endDate < input.startDate) return { refused: "invalid_dates" };
  if (input.answers.length > EVALUATION_QUESTIONS_MAX) return { refused: "too_many_questions" };
  const answers: { questionId: string; version: string; rating: number; answer: string }[] = [];
  for (const a of input.answers) {
    if (!UUID.test(a.questionId) || !VERSION.test(a.version)) return { refused: "questions_changed" };
    if (answers.some(x => x.questionId === a.questionId.toLowerCase())) return { refused: "duplicate_question" };
    if (!/^(?:[1-9]|10)$/.test(a.rating)) return { refused: "invalid_rating" };
    // Browsers send a textarea's line breaks as CRLF but count each as one character against maxlength.
    const answer = a.answer.replace(/\r\n?/g, "\n").trim();
    if (!answer || answer.length > EVALUATION_ANSWER_MAX || CONTROL.test(answer)) return { refused: "invalid_answer" };
    answers.push({ questionId: a.questionId.toLowerCase(), version: a.version, rating: Number(a.rating), answer });
  }
  if (!answers.length) return { refused: "questions_changed" };
  return { department, startDate: input.startDate, endDate: input.endDate, answers };
}

export interface PersonEvaluationsPage { readonly personId: string; readonly personName: string | null; readonly evaluations: readonly EvaluationSummary[] }
export interface EvaluationFormPage { readonly personId: string; readonly personName: string | null; readonly department: number; readonly questions: readonly EvaluationFormQuestion[] }

export class CandidateEvaluationsService {
  readonly #store: CandidateEvaluationsStore; readonly #authority: { isStaff(principalId: string): Promise<boolean> };
  constructor(store: CandidateEvaluationsStore, authority: { isStaff(principalId: string): Promise<boolean> }) {
    this.#store = store; this.#authority = authority;
  }
  /** A person's evaluations, newest first, for StudentHub staff; undefined for anyone else or an unknown person. */
  async forPerson(viewer: string, personId: string): Promise<PersonEvaluationsPage | undefined> {
    if (!(await this.#authority.isStaff(viewer))) return undefined;
    const person = await this.#store.person(personId);
    if (!person) return undefined;
    return { personId, personName: person.name, evaluations: await this.#store.forPerson(personId) };
  }
  /** The form for one department: its live questions. Undefined for anyone but staff, or an unknown person or department. */
  async form(viewer: string, personId: string, department: string): Promise<EvaluationFormPage | undefined> {
    if (!(await this.#authority.isStaff(viewer))) return undefined;
    const code = evaluationDepartment(department);
    if (code === null) return undefined;
    const person = await this.#store.person(personId);
    if (!person) return undefined;
    return { personId, personName: person.name, department: code, questions: await this.#store.departmentQuestions(code) };
  }
  async get(viewer: string, id: string): Promise<EvaluationDetail | undefined> {
    if (!(await this.#authority.isStaff(viewer)) || !UUID.test(id)) return undefined;
    return this.#store.get(id.toLowerCase());
  }
  /** Saves an evaluation written by this staff member; undefined for anyone else, so nothing is written. */
  async create(viewer: string, personId: string, input: EvaluationInput): Promise<{ id: string } | { refused: EvaluationRefusal } | undefined> {
    if (!(await this.#authority.isStaff(viewer))) return undefined;
    const values = evaluationValues(input);
    return "refused" in values ? values : this.#store.createEvaluation(personId, values, viewer);
  }
}
