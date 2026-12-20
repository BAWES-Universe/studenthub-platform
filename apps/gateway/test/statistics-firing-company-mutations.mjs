import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/statistics-http.js", dist);
const suite = fileURLToPath(new URL("test/statistics-firing-company.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve first company", "FIRINGDET_INHERITS", "FIRINGDET_INHERITS missing company is not found", "const company = map?.companies.find(row => row.orgId === orgId);", "const company = map?.companies[0];"],
  ["drop heading escape", "FIRINGDET_SHOW", "FIRINGDET_SHOW company heading is escaped", "return `<main class=\"profile-main\"><h1>${esc(company.name)}</h1>", "return `<main class=\"profile-main\"><h1>${company.name}</h1>"],
  ["leak companies", "FIRINGDET_SHOW", "FIRINGDET_SHOW JSON has only the selected company and map dates", "months: map.months, company });", "months: map.months, company, companies: map.companies });"],
  ["render spike form", "FIRINGDET_READONLY", "FIRINGDET_READONLY detail renders no spike email form or control", "pageDocument(company.name, firingCompanyHtml(map, company))", "pageDocument(company.name, firingsHtml(map))"],
  ["skip detail isStaff", "FIRINGDET_DENY", "FIRINGDET_DENY nonstaff detail is not found", "!person || !allowed ||", "!person || (!allowed && !firingDetail) ||"],
];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr };
}
for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in freshly built dist`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {}); assert.equal(control.status, 0, `${name}: control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`));
    await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`));
    assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`)); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/);
    console.log(`KILLED ${name}`);
  } finally { await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(http, "utf8"), original); }
}
console.log(`${cases.length}/${cases.length} firing company mutants killed`);
