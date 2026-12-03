import assert from "node:assert/strict";
import test from "node:test";
import { CandidateEvaluationReportsService, EVALUATION_REPORT_PAGE_SIZE, evaluationReportFilter, type CandidateEvaluationReportsStore } from "../src/index.js";

test("a filter is optional on each of staff, person and department; malformed ones are refused", () => {
  assert.deepEqual(evaluationReportFilter({}), { staff: null, person: null, department: null, page: 1 });
  assert.deepEqual(evaluationReportFilter({ staff: "", person: "", department: "", page: "" }), { staff: null, person: null, department: null, page: 1 });
  assert.deepEqual(evaluationReportFilter({ staff: "sara", person: "alia b", department: "3", page: "2" }), { staff: "sara", person: "alia b", department: 3, page: 2 });
  for (const staff of ["a/b", "x\n", "s".repeat(201)]) assert.deepEqual(evaluationReportFilter({ staff }), { refused: "invalid_staff" }, staff);
  assert.deepEqual(evaluationReportFilter({ person: "a/b" }), { refused: "invalid_person" });
  for (const department of ["0", "6", "01", "1.0", "x"]) assert.deepEqual(evaluationReportFilter({ department }), { refused: "invalid_department" }, department);
  for (const page of ["0", "-1", "01", "1.5", "100000", "x"]) assert.deepEqual(evaluationReportFilter({ page }), { refused: "invalid_page" }, page);
});

test("only operator admins read the list, nothing is read for anyone else, and pages are 50 rows", async () => {
  const calls: string[] = [];
  const store: CandidateEvaluationReportsStore = {
    async reports(filter, limit, offset) { calls.push(`reports ${JSON.stringify(filter)} ${limit} ${offset}`); return { total: 101, rows: [] }; },
    async reportChoices() { calls.push("choices"); return { staff: [{ id: "sara", name: "Sara" }], people: [] }; },
  };
  const service = new CandidateEvaluationReportsService(store, { isAdmin: async id => id === "admin" });
  assert.equal(await service.page("staff", {}), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await service.page("admin", { department: "9" }), { refused: "invalid_department" });
  assert.deepEqual(calls, [], "a refused filter reads nothing");
  const page = await service.page("admin", { staff: "sara", page: "3" });
  assert.equal(EVALUATION_REPORT_PAGE_SIZE, 50);
  assert.deepEqual(page && "filter" in page ? [page.filter, page.total, page.pageCount, page.staff] : page, [{ staff: "sara", person: null, department: null, page: 3 }, 101, 3, [{ id: "sara", name: "Sara" }]]);
  assert.deepEqual(calls.sort(), ["choices", 'reports {"staff":"sara","person":null,"department":null} 50 100']);
  const empty = new CandidateEvaluationReportsService({ async reports() { return { total: 0, rows: [] }; }, async reportChoices() { return { staff: [], people: [] }; } }, { isAdmin: async () => true });
  const none = await empty.page("admin", {});
  assert.equal(none && "pageCount" in none ? none.pageCount : 0, 1, "an empty list is one page");
});
