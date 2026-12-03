import assert from "node:assert/strict";
import test from "node:test";
import { CandidateEvaluationsService, EVALUATION_ANSWER_MAX, EVALUATION_QUESTIONS_MAX, evaluationValues, type CandidateEvaluationsStore } from "../src/index.js";

const Q = "00000000-0000-4000-8000-000000000001", R = "00000000-0000-4000-8000-000000000002";
const ok = { department: "2", startDate: "2026-11-01", endDate: "2026-11-01", answers: [{ questionId: Q, version: "7", rating: "10", answer: "  Good\r\nwork " }] };

test("an evaluation needs a known department, a real period that does not end before it starts, and per question a 1-10 rating and an answer", () => {
  assert.deepEqual(evaluationValues(ok), { department: 2, startDate: "2026-11-01", endDate: "2026-11-01", answers: [{ questionId: Q, version: "7", rating: 10, answer: "Good\nwork" }] });
  assert.deepEqual(evaluationValues({ ...ok, department: "6" }), { refused: "invalid_department" });
  assert.deepEqual(evaluationValues({ ...ok, department: "" }), { refused: "invalid_department" });
  for (const [startDate, endDate] of [["2026-11-02", "2026-11-01"], ["2026-02-30", "2026-03-01"], ["", "2026-11-01"], ["0000-01-01", "2026-11-01"]]) {
    assert.deepEqual(evaluationValues({ ...ok, startDate: startDate!, endDate: endDate! }), { refused: "invalid_dates" }, `${startDate} ${endDate}`);
  }
  for (const rating of ["0", "11", "", "5.5", "01"]) assert.deepEqual(evaluationValues({ ...ok, answers: [{ questionId: Q, version: "7", rating, answer: "x" }] }), { refused: "invalid_rating" }, rating);
  for (const answer of ["", "   ", "x".repeat(EVALUATION_ANSWER_MAX + 1), "bell\u0007"]) assert.deepEqual(evaluationValues({ ...ok, answers: [{ questionId: Q, version: "7", rating: "5", answer }] }), { refused: "invalid_answer" });
  assert.equal(EVALUATION_ANSWER_MAX, 1000);
  const longest = evaluationValues({ ...ok, answers: [{ questionId: Q, version: "7", rating: "5", answer: "line\r\n".repeat(190) }] });
  assert.ok("answers" in longest, "a line break sent as CRLF counts once, as the browser counted it");
  for (const version of ["", "x", "1.5", "1".repeat(21)]) assert.deepEqual(evaluationValues({ ...ok, answers: [{ questionId: Q, version, rating: "5", answer: "x" }] }), { refused: "questions_changed" }, `version ${version}`);
  const many = Array.from({ length: EVALUATION_QUESTIONS_MAX + 1 }, (_, i) => ({ questionId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, version: "1", rating: "5", answer: "x" }));
  assert.deepEqual(evaluationValues({ ...ok, answers: many }), { refused: "too_many_questions" });
  assert.ok("answers" in evaluationValues({ ...ok, answers: many.slice(1) }), "the most an evaluation holds");
  assert.deepEqual(evaluationValues({ ...ok, answers: [] }), { refused: "questions_changed" });
  assert.deepEqual(evaluationValues({ ...ok, answers: [{ questionId: "q1", version: "7", rating: "5", answer: "x" }] }), { refused: "questions_changed" });
  assert.deepEqual(evaluationValues({ ...ok, answers: [{ questionId: Q, version: "7", rating: "5", answer: "x" }, { questionId: Q.toUpperCase(), version: "7", rating: "5", answer: "y" }] }), { refused: "duplicate_question" });
  assert.equal((evaluationValues({ ...ok, answers: [{ questionId: Q, version: "7", rating: "5", answer: "x" }, { questionId: R, version: "8", rating: "1", answer: "y" }] }) as unknown as { answers: unknown[] }).answers.length, 2);
});

test("only staff read or write evaluations, and nothing is read or written for anyone else", async () => {
  const calls: string[] = [];
  const store: CandidateEvaluationsStore = {
    async person(id) { calls.push(`person ${id}`); return id === "alia" ? { name: "Alia" } : undefined; },
    async forPerson(id) { calls.push(`list ${id}`); return []; },
    async get(id) { calls.push(`get ${id}`); return undefined; },
    async departmentQuestions(d) { calls.push(`questions ${d}`); return []; },
    async createEvaluation(id, v, staff) { calls.push(`create ${id} ${v.department} ${staff}`); return { id: "e" }; },
  };
  const service = new CandidateEvaluationsService(store, { isStaff: async id => id === "staff" });
  assert.equal(await service.forPerson("alia", "alia"), undefined);
  assert.equal(await service.form("alia", "alia", "1"), undefined);
  assert.equal(await service.get("alia", Q), undefined);
  assert.equal(await service.create("alia", "alia", ok), undefined);
  assert.deepEqual(calls, []);
  assert.equal(await service.form("staff", "alia", "9"), undefined, "unknown department reads nothing");
  assert.equal(await service.get("staff", "not-an-id"), undefined, "bad id reads nothing");
  assert.deepEqual(await service.create("staff", "alia", { ...ok, department: "9" }), { refused: "invalid_department" });
  assert.deepEqual(calls, []);
  assert.equal(await service.forPerson("staff", "nobody"), undefined, "unknown person");
  assert.deepEqual(await service.forPerson("staff", "alia"), { personId: "alia", personName: "Alia", evaluations: [] });
  assert.deepEqual(await service.create("staff", "alia", ok), { id: "e" });
  assert.equal(await service.get("staff", Q.toUpperCase()), undefined);
  assert.deepEqual(calls, ["person nobody", "person alia", "list alia", "create alia 2 staff", `get ${Q}`]);
});
