import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/statistics-http.js", dist);
const suite = fileURLToPath(new URL("test/statistics-firing-company.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first company", "FIRINGDET_INHERITS", "FIRINGDET_INHERITS selects the asked orgId",
    ".find(row => row.orgId === orgId);", "[0];"],
  ["do not escape the heading", "FIRINGDET_SHOW", "FIRINGDET_SHOW the company heading is escaped",
    "<main><h1>${esc(company.name)}</h1>", "<main><h1>${company.name}</h1>"],
  ["include all companies in JSON", "FIRINGDET_SHOW", "FIRINGDET_SHOW JSON has only the detail projection",
    "months: map.months, company });", "months: map.months, company, companies: map.companies });"],
  ["put the spike form on detail", "FIRINGDET_READONLY", "FIRINGDET_READONLY detail has no form or control",
    "<main><h1>${esc(company.name)}</h1>", "<main><h1>${esc(company.name)}</h1><form><button name=\"email\">email</button></form>"],
  ["skip staff on detail", "FIRINGDET_DENY", "FIRINGDET_DENY non-staff cannot open detail",
    "allowed = await isStaff(person);", "allowed = firingDetail || await isStaff(person);"],
];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}
for (const [item, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on its own assertion\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} firing company mutants killed`);
