import assert from "node:assert/strict";
import test from "node:test";
import { EVALUATION_DEPARTMENTS, EvaluationBankService, evaluationBankPage, evaluationQuestionValues, type EvaluationBankStore } from "../src/index.js";

test("legacy's five departments, in its order and wording", () => {
  assert.deepEqual(EVALUATION_DEPARTMENTS.map(d => [d.code, d.name]), [[1, "Sales Associate"], [2, "IT"], [3, "Call Centre Agent"], [4, "Social Media"], [5, "Outdoor Sales Representative"]]);
});

test("a question shows under each department that asks it; one with no known department is kept apart", () => {
  const page = evaluationBankPage([
    { id: "a", question: "A", departments: [2, 4], version: "1" }, { id: "b", question: "B", departments: [], version: "1" }, { id: "c", question: "C", departments: [9], version: "1" }, { id: "d", question: "D", departments: [4], version: "1" },
  ]);
  assert.deepEqual(page.departments.map(d => d.questions.map(q => q.id)), [[], ["a"], [], ["a", "d"], []]);
  assert.deepEqual(page.unassigned.map(q => q.id), ["b", "c"]);
  assert.equal(page.questionCount, 4);
});

function rig() {
  const calls: string[] = [];
  const store: EvaluationBankStore = {
    async questions() { calls.push("questions"); return [{ id: "a", question: "A", departments: [1], version: "1" }]; },
    async create(v, actor) { calls.push(`create ${JSON.stringify(v)} ${actor}`); return { id: "new" }; },
    async update(id, version, v) { calls.push(`update ${id}@${version} ${JSON.stringify(v)}`); return true; },
    async retire(id, version) { calls.push(`retire ${id}@${version}`); return true; },
  };
  const service = new EvaluationBankService(store, { isStaff: async id => id === "staff" || id === "admin", isAdmin: async id => id === "admin" });
  return { service, calls };
}
const UUID = "00000000-0000-4000-8000-000000000001";

test("only staff read the bank, and nothing is read for anyone else; only admins get the edit list", async () => {
  const { service, calls } = rig();
  assert.equal(await service.page("alia"), undefined);
  assert.deepEqual(calls, []);
  const staff = await service.page("staff");
  assert.equal(staff?.departments[0]?.questions[0]?.id, "a");
  assert.deepEqual([staff?.canManage, staff?.questions], [false, []]);
  const admin = await service.page("admin");
  assert.deepEqual([admin?.canManage, admin?.questions.map(q => q.id)], [true, ["a"]]);
});

test("a question is trimmed, 1 to 225 characters, with no control characters; departments are legacy's codes, each once, sorted", () => {
  assert.deepEqual(evaluationQuestionValues({ question: "  Greets customers ", departments: ["5", "1"] }), { question: "Greets customers", departments: [1, 5] });
  assert.deepEqual(evaluationQuestionValues({ question: "No department" }), { question: "No department", departments: [] });
  assert.deepEqual(evaluationQuestionValues({ question: "x".repeat(225) }), { question: "x".repeat(225), departments: [] });
  for (const question of ["", "   ", "x".repeat(226), "line\nbreak", null]) assert.deepEqual(evaluationQuestionValues({ question }), { refused: "invalid_question" }, String(question));
  for (const departments of [["0"], ["6"], ["1", "1"], ["01"], ["1.0"], [""]]) assert.deepEqual(evaluationQuestionValues({ question: "Q", departments }), { refused: "invalid_department" }, departments.join(","));
});

test("only operator admins change the bank; nothing is written for staff or on a bad id or bad values", async () => {
  const { service, calls } = rig();
  assert.equal(await service.create("staff", { question: "Q" }), undefined);
  assert.equal(await service.update("staff", UUID, "7", { question: "Q" }), undefined);
  assert.equal(await service.retire("staff", UUID, "7"), undefined);
  assert.deepEqual(await service.update("admin", "q1", "7", { question: "Q" }), { refused: "unknown" });
  assert.deepEqual(await service.retire("admin", "q1", "7"), { refused: "unknown" });
  for (const version of ["", "x", "1.5", "-1", "1".repeat(21)]) {
    assert.deepEqual(await service.update("admin", UUID, version, { question: "Q" }), { refused: "unknown" }, `version ${version}`);
    assert.deepEqual(await service.retire("admin", UUID, version), { refused: "unknown" }, `version ${version}`);
  }
  assert.deepEqual(await service.create("admin", { question: "" }), { refused: "invalid_question" });
  assert.deepEqual(calls, []);
  assert.deepEqual(await service.create("admin", { question: " Q ", departments: ["2"] }), { id: "new" });
  assert.equal(await service.update("admin", UUID, "7", { question: "R", departments: [] }), true);
  assert.equal(await service.retire("admin", UUID, "8"), true);
  assert.deepEqual(calls, ['create {"question":"Q","departments":[2]} admin', `update ${UUID}@7 {"question":"R","departments":[]}`, `retire ${UUID}@8`]);
  assert.equal(await service.mayManage("admin"), true);
  assert.equal(await service.mayManage("staff"), false);
});
