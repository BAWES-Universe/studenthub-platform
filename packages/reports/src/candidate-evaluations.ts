/**
 * Candidate evaluations (contract A-30; legacy admin `can-eval-ques-list`, staff
 * `evaluation-report-*`, `CandidateEvaluationController.php` in admin and staff). Admins keep a
 * bank of questions, each asked in one or more departments; staff evaluate a candidate for one
 * department over a period, rating each question with a written answer, and download it as a PDF.
 *
 * StudentHub staff read the bank; operator admins (legacy's admin app) add, edit, assign and
 * retire its questions. Writing evaluations, the department reports and the PDF are later slices.
 */

/** Legacy's fixed department list (`CandidateEvalDeptQues::getDepartmentDetail`), in its order. */
export const EVALUATION_DEPARTMENTS = [
  { code: 1, name: "Sales Associate" },
  { code: 2, name: "IT" },
  { code: 3, name: "Call Centre Agent" },
  { code: 4, name: "Social Media" },
  { code: 5, name: "Outdoor Sales Representative" },
] as const;
export type EvaluationDepartmentCode = typeof EVALUATION_DEPARTMENTS[number]["code"];

/**
 * A live question in the bank and the department codes that ask it, ascending. `version` changes on
 * every edit; an edit or retire must name the version its form showed, so a stale form never
 * overwrites or retires a question another admin has just changed.
 */
export interface EvaluationQuestionRecord { readonly id: string; readonly question: string; readonly departments: readonly number[]; readonly version: string }

/** What an admin submits for a question: its wording and the departments that ask it (none is allowed, as in legacy). */
export interface EvaluationQuestionInput { readonly question?: string | null; readonly departments?: readonly string[] | null }
export interface EvaluationQuestionValues { readonly question: string; readonly departments: readonly number[] }
export type EvaluationQuestionRefusal = "invalid_question" | "invalid_department" | "unknown" | "retired";
/** The form was opened on an older version: nothing was written; here is the question as it is now. */
export interface EvaluationQuestionConflict { readonly conflict: EvaluationQuestionRecord }
export type EvaluationQuestionWriteResult = true | { readonly refused: EvaluationQuestionRefusal } | EvaluationQuestionConflict;

export interface EvaluationBankStore {
  questions(): Promise<readonly EvaluationQuestionRecord[]>;
  create(values: EvaluationQuestionValues, actor: string): Promise<{ id: string }>;
  update(id: string, version: string, values: EvaluationQuestionValues): Promise<true | { refused: "unknown" | "retired" } | EvaluationQuestionConflict>;
  retire(id: string, version: string): Promise<true | { refused: "unknown" | "retired" } | EvaluationQuestionConflict>;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A version as the store serializes it: microseconds since the epoch, as digits. */
const VERSION = /^[0-9]{1,20}$/;
/** The values to store, or the first thing wrong. The wording is trimmed and 1 to 225 characters, as legacy; departments are legacy's codes, each once, ascending. */
export function evaluationQuestionValues(input: EvaluationQuestionInput): EvaluationQuestionValues | { readonly refused: EvaluationQuestionRefusal } {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question || question.length > 225 || CONTROL.test(question)) return { refused: "invalid_question" };
  const codes = new Set<number>(EVALUATION_DEPARTMENTS.map(d => d.code));
  const departments: number[] = [];
  for (const raw of input.departments ?? []) {
    const code = /^[1-9]$/.test(raw) ? Number(raw) : NaN;
    if (!codes.has(code) || departments.includes(code)) return { refused: "invalid_department" };
    departments.push(code);
  }
  return { question, departments: departments.sort((a, b) => a - b) };
}

export interface EvaluationBankDepartment { readonly code: number; readonly name: string; readonly questions: readonly { readonly id: string; readonly question: string }[] }
export interface EvaluationBankPage {
  readonly departments: readonly EvaluationBankDepartment[];
  /** Live questions no department asks yet: legacy kept these too, and they show so they are not lost. */
  readonly unassigned: readonly { readonly id: string; readonly question: string }[];
  readonly questionCount: number;
  /** Every live question with its departments, for the admin's edit forms; empty for staff who only read. */
  readonly questions: readonly EvaluationQuestionRecord[];
  /** Whether this viewer may add, edit and retire questions (operator admins). */
  readonly canManage: boolean;
}

/** Groups the bank by department, in legacy's department order; a question asked in two departments shows under both. */
export function evaluationBankPage(questions: readonly EvaluationQuestionRecord[], canManage = false): EvaluationBankPage {
  const known = new Set<number>(EVALUATION_DEPARTMENTS.map(d => d.code));
  const departments = EVALUATION_DEPARTMENTS.map(d => ({ code: d.code, name: d.name,
    questions: questions.filter(q => q.departments.includes(d.code)).map(q => ({ id: q.id, question: q.question })) }));
  const unassigned = questions.filter(q => !q.departments.some(c => known.has(c))).map(q => ({ id: q.id, question: q.question }));
  return { departments, unassigned, questionCount: questions.length, questions: canManage ? questions : [], canManage };
}

export interface EvaluationBankAuthority { isStaff(principalId: string): Promise<boolean>; isAdmin(principalId: string): Promise<boolean> }

export class EvaluationBankService {
  readonly #store: EvaluationBankStore; readonly #authority: EvaluationBankAuthority;
  constructor(store: EvaluationBankStore, authority: EvaluationBankAuthority) {
    this.#store = store; this.#authority = authority;
  }
  /** The bank for StudentHub staff; undefined for anyone else, before anything is read. */
  async page(viewer: string): Promise<EvaluationBankPage | undefined> {
    if (!(await this.#authority.isStaff(viewer))) return undefined;
    return evaluationBankPage(await this.#store.questions(), await this.#authority.isAdmin(viewer));
  }
  /** Whether the viewer may change the bank. */
  async mayManage(viewer: string): Promise<boolean> { return this.#authority.isAdmin(viewer); }
  /** Adds a question; undefined for anyone who is not an operator admin, so nothing is written. */
  async create(viewer: string, input: EvaluationQuestionInput): Promise<{ id: string } | { refused: EvaluationQuestionRefusal } | undefined> {
    if (!(await this.#authority.isAdmin(viewer))) return undefined;
    const values = evaluationQuestionValues(input);
    return "refused" in values ? values : this.#store.create(values, viewer);
  }
  /** Rewords a question and sets its departments; answers already given keep the wording they were asked with. */
  async update(viewer: string, id: string, version: string, input: EvaluationQuestionInput): Promise<EvaluationQuestionWriteResult | undefined> {
    if (!(await this.#authority.isAdmin(viewer))) return undefined;
    if (!UUID.test(id) || !VERSION.test(version)) return { refused: "unknown" };
    const values = evaluationQuestionValues(input);
    return "refused" in values ? values : this.#store.update(id, version, values);
  }
  /** Takes a question out of the bank; it stays for the answers that cite it. */
  async retire(viewer: string, id: string, version: string): Promise<EvaluationQuestionWriteResult | undefined> {
    if (!(await this.#authority.isAdmin(viewer))) return undefined;
    if (!UUID.test(id) || !VERSION.test(version)) return { refused: "unknown" };
    return this.#store.retire(id, version);
  }
}
