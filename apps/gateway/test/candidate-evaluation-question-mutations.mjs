// SHU-872: each question-detail mutant is loaded as a sibling of the freshly built handler.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/candidate-evaluations-http.js", dist);
const suite = fileURLToPath(new URL("test/candidate-evaluation-question.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, its own assertion message, unique needle in the built module, replacement]
const cases = [
  ["serve the first question whatever id was asked", "EVALQ_INHERITS", "EVALQ_INHERITS selected requested id",
    "].find(q => q.id === id);", "][0];"],
  ["drop the escape on the question heading", "EVALQ_SHOW", "EVALQ_SHOW escaped question heading",
    "return `<main><h1>${esc(question.question)}</h1>", "return `<main><h1>${question.question}</h1>"],
  ["show admin management forms on the detail page", "EVALQ_READONLY", "EVALQ_READONLY no management controls",
    "questionHtml(question, departments)),", "questionHtml(question, departments) + manageHtml(page)),"],
  ["serve the detail to a signed-in non-staff person", "EVALQ_DENY", "EVALQ_DENY same status",
    "if (!(service && person && allowed))\n            return notFound(req, res);", "if (!(service && person))\n            return notFound(req, res);"],
  ["leave unassigned questions out of lookup", "EVALQ_INHERITS", "EVALQ_INHERITS unassigned question found",
    "[...page?.departments.flatMap(d => d.questions) ?? [], ...page?.unassigned ?? []]", "[...page?.departments.flatMap(d => d.questions) ?? []]"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [item, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in freshly built dist`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${item}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${item}: control ran named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${item}: named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: dies by AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: dies on ${message}\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: compiled file unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} candidate evaluation question mutants killed`);
