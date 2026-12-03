import { evaluationDepartment, type EvaluationSummary } from "./candidate-evaluation-records.js";

/**
 * Candidate evaluations, slice 4 (contract A-30; legacy admin `candidate-evaluation-report-list`,
 * `CandidateEvaluationController::actionListCandidateReport`): every evaluation written, newest
 * first, for operator admins (legacy's admin app), narrowed by the staff member who wrote it, the
 * person evaluated and the department, each optional, as legacy's three filters were.
 *
 * Changes from legacy: the filters offer only staff and people who have evaluations, by name,
 * rather than raw ids; a malformed filter is refused rather than silently ignored; pages hold
 * 50 rows and say how many there are in all.
 */

export const EVALUATION_REPORT_PAGE_SIZE = 50;
export interface EvaluationReportQuery { readonly staff?: string | null; readonly person?: string | null; readonly department?: string | null; readonly page?: string | null }
export interface EvaluationReportFilter { readonly staff: string | null; readonly person: string | null; readonly department: number | null; readonly page: number }
export type EvaluationReportRefusal = "invalid_staff" | "invalid_person" | "invalid_department" | "invalid_page";

export interface EvaluationReportRow extends EvaluationSummary { readonly personId: string; readonly personName: string | null }
export interface EvaluationReportChoice { readonly id: string; readonly name: string | null }
export interface EvaluationReportsPage {
  readonly filter: EvaluationReportFilter;
  /** Evaluations matching the filter, across all pages. */
  readonly total: number; readonly pageCount: number;
  readonly rows: readonly EvaluationReportRow[];
  /** Who can be chosen in the filters: staff who wrote an evaluation, people who have one; by name, then id. */
  readonly staff: readonly EvaluationReportChoice[]; readonly people: readonly EvaluationReportChoice[];
}

export interface CandidateEvaluationReportsStore {
  reports(filter: Omit<EvaluationReportFilter, "page">, limit: number, offset: number): Promise<{ readonly total: number; readonly rows: readonly EvaluationReportRow[] }>;
  reportChoices(): Promise<{ readonly staff: readonly EvaluationReportChoice[]; readonly people: readonly EvaluationReportChoice[] }>;
}

// A principal id as it appears in a link: printable, no slash, bounded.
const PRINCIPAL = /^[^\u0000-\u001f\u007f/]{1,200}$/;
/** The filter to apply, or the first thing wrong. An absent or empty filter means "any". */
export function evaluationReportFilter(query: EvaluationReportQuery): EvaluationReportFilter | { readonly refused: EvaluationReportRefusal } {
  const given = (v: string | null | undefined) => (v === undefined || v === null || v === "" ? null : v);
  const staff = given(query.staff), person = given(query.person), rawDepartment = given(query.department), rawPage = given(query.page);
  if (staff !== null && !PRINCIPAL.test(staff)) return { refused: "invalid_staff" };
  if (person !== null && !PRINCIPAL.test(person)) return { refused: "invalid_person" };
  const department = rawDepartment === null ? null : evaluationDepartment(rawDepartment);
  if (rawDepartment !== null && department === null) return { refused: "invalid_department" };
  if (rawPage !== null && !/^[1-9][0-9]{0,4}$/.test(rawPage)) return { refused: "invalid_page" };
  return { staff, person, department, page: rawPage === null ? 1 : Number(rawPage) };
}

export class CandidateEvaluationReportsService {
  readonly #store: CandidateEvaluationReportsStore; readonly #authority: { isAdmin(principalId: string): Promise<boolean> };
  constructor(store: CandidateEvaluationReportsStore, authority: { isAdmin(principalId: string): Promise<boolean> }) {
    this.#store = store; this.#authority = authority;
  }
  /** The reports list for operator admins; undefined for anyone else, so nothing is read. */
  async page(viewer: string, query: EvaluationReportQuery): Promise<EvaluationReportsPage | { readonly refused: EvaluationReportRefusal } | undefined> {
    if (!(await this.#authority.isAdmin(viewer))) return undefined;
    const filter = evaluationReportFilter(query);
    if ("refused" in filter) return filter;
    const { page, ...where } = filter;
    const [found, choices] = await Promise.all([this.#store.reports(where, EVALUATION_REPORT_PAGE_SIZE, (page - 1) * EVALUATION_REPORT_PAGE_SIZE), this.#store.reportChoices()]);
    return { filter, total: found.total, pageCount: Math.max(1, Math.ceil(found.total / EVALUATION_REPORT_PAGE_SIZE)), rows: found.rows, ...choices };
  }
}
