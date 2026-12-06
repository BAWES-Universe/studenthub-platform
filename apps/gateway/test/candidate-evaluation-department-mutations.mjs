// SHU-860: each department-detail mutant is loaded as a sibling of the freshly built handler.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/candidate-evaluations-http.js", dist);
const suite = fileURLToPath(new URL("test/candidate-evaluation-department.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, its own assertion message, unique needle in the built module, replacement]
const cases = [
  ["serve the first department whatever code was asked", "EVALDEPT_INHERITS", "EVALDEPT_INHERITS selected requested code",
    "page?.departments.find(d => d.code === Number(code))", "page?.departments[0]"],
  ["add unassigned questions to the JSON body", "EVALDEPT_SHOW", "EVALDEPT_SHOW exact JSON body",
    '{ status: "ok", department });', '{ status: "ok", department, unassigned: page.unassigned });'],
  ["show admin management forms on the detail page", "EVALDEPT_READONLY", "EVALDEPT_READONLY no management controls",
    "departmentHtml(department)),", "departmentHtml(department) + manageHtml(page)),"],
  ["serve the detail to a signed-in non-staff person", "EVALDEPT_DENY", "EVALDEPT_DENY same status",
    "if (!service || !person || !allowed)\n            return notFound(req, res);\n        const page = await service.bank(person), department =", "if (!service || !person)\n            return notFound(req, res);\n        const page = await service.bank(person), department ="],
  ["answer an unknown code with the whole bank", "EVALDEPT_INHERITS", "EVALDEPT_INHERITS unknown code not found",
    "if (!department)\n            return notFound(req, res);", "if (!department)\n            return json(res, 200, { status: \"ok\", ...page });"],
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
console.log(`${cases.length}/${cases.length} candidate evaluation department mutants killed`);
