/**
 * Candidate evaluations (contract A-30; legacy admin `can-eval-ques-list`, staff
 * `evaluation-report-*`, `CandidateEvaluationController.php` in admin and staff). Admins keep a
 * bank of questions, each asked in one or more departments; staff evaluate a candidate for one
 * department over a period, rating each question with a written answer, and download it as a PDF.
 *
 * Slice 1 is the bank, read-only, for StudentHub staff. Managing the bank, writing evaluations,
 * the department reports and the PDF are later slices.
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

/** A live question in the bank and the department codes that ask it, ascending. */
export interface EvaluationQuestionRecord { readonly id: string; readonly question: string; readonly departments: readonly number[] }
export interface EvaluationBankStore { questions(): Promise<readonly EvaluationQuestionRecord[]> }

export interface EvaluationBankDepartment { readonly code: number; readonly name: string; readonly questions: readonly { readonly id: string; readonly question: string }[] }
export interface EvaluationBankPage {
  readonly departments: readonly EvaluationBankDepartment[];
  /** Live questions no department asks yet: legacy kept these too, and they show so they are not lost. */
  readonly unassigned: readonly { readonly id: string; readonly question: string }[];
  readonly questionCount: number;
}

/** Groups the bank by department, in legacy's department order; a question asked in two departments shows under both. */
export function evaluationBankPage(questions: readonly EvaluationQuestionRecord[]): EvaluationBankPage {
  const known = new Set<number>(EVALUATION_DEPARTMENTS.map(d => d.code));
  const departments = EVALUATION_DEPARTMENTS.map(d => ({ code: d.code, name: d.name,
    questions: questions.filter(q => q.departments.includes(d.code)).map(q => ({ id: q.id, question: q.question })) }));
  const unassigned = questions.filter(q => !q.departments.some(c => known.has(c))).map(q => ({ id: q.id, question: q.question }));
  return { departments, unassigned, questionCount: questions.length };
}

export class EvaluationBankService {
  readonly #store: EvaluationBankStore; readonly #authority: { isStaff(principalId: string): Promise<boolean> };
  constructor(store: EvaluationBankStore, authority: { isStaff(principalId: string): Promise<boolean> }) {
    this.#store = store; this.#authority = authority;
  }
  /** The bank for StudentHub staff; undefined for anyone else, before anything is read. */
  async page(viewer: string): Promise<EvaluationBankPage | undefined> {
    if (!(await this.#authority.isStaff(viewer))) return undefined;
    return evaluationBankPage(await this.#store.questions());
  }
}
