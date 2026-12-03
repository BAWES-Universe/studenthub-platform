import assert from "node:assert/strict";
import test from "node:test";
import { EVALUATION_DEPARTMENTS, EvaluationBankService, evaluationBankPage } from "../src/index.js";

test("legacy's five departments, in its order and wording", () => {
  assert.deepEqual(EVALUATION_DEPARTMENTS.map(d => [d.code, d.name]), [[1, "Sales Associate"], [2, "IT"], [3, "Call Centre Agent"], [4, "Social Media"], [5, "Outdoor Sales Representative"]]);
});

test("a question shows under each department that asks it; one with no known department is kept apart", () => {
  const page = evaluationBankPage([
    { id: "a", question: "A", departments: [2, 4] }, { id: "b", question: "B", departments: [] }, { id: "c", question: "C", departments: [9] }, { id: "d", question: "D", departments: [4] },
  ]);
  assert.deepEqual(page.departments.map(d => d.questions.map(q => q.id)), [[], ["a"], [], ["a", "d"], []]);
  assert.deepEqual(page.unassigned.map(q => q.id), ["b", "c"]);
  assert.equal(page.questionCount, 4);
});

test("only staff read the bank, and nothing is read for anyone else", async () => {
  let reads = 0;
  const service = new EvaluationBankService({ async questions() { reads++; return [{ id: "a", question: "A", departments: [1] }]; } }, { isStaff: async id => id === "staff" });
  assert.equal(await service.page("alia"), undefined);
  assert.equal(reads, 0);
  assert.equal((await service.page("staff"))?.departments[0]?.questions[0]?.id, "a");
  assert.equal(reads, 1);
});
