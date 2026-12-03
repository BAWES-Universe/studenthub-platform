import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-30 slice 4: each mutant of the evaluation reports list dies on its own named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url), page = new URL("src/reports/candidate-evaluations-http.js", dist);
const suite = fileURLToPath(new URL("test/candidate-evaluation-reports-http.test.js", dist)), hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  [page, "show the list to staff", "EVALREPORT_HIDDEN", "EVALREPORT_HIDDEN s-staff POST", "allowed = await isStaff(person) && await service.mayManage(person);", "allowed = await isStaff(person);"],
  [page, "accept unknown query keys", "EVALREPORT_REFUSE", "EVALREPORT_REFUSE sort=name", 'const malformed = keys.some(k => k !== "staff" && k !== "person" && k !== "department" && k !== "page") ||', "const malformed ="],
  [page, "drop the person escaping", "EVALREPORT_LIST", "EVALREPORT_LIST row", '<td><a href="${personPath(e.personId)}">${nameOf(e.personName)}</a></td>', '<td><a href="${personPath(e.personId)}">${e.personName}</a></td>'],
  [page, "lose the department in page links", "EVALREPORT_PAGES", "EVALREPORT_PAGES links", 'q.set("department", String(filter.department));', ";"],
  [page, "always say evaluations", "EVALREPORT_FILTER", "EVALREPORT_FILTER singular", 'page.total === 1 ? "evaluation"', 'false ? "evaluation"'],
  [page, "hide the pager", "EVALREPORT_PAGES", "EVALREPORT_PAGES links", "const pager = page.pageCount > 1 ?", "const pager = false ?"],
  [page, "show the reports link to staff", "EVALREPORT_HIDDEN", "EVALREPORT_HIDDEN no link for staff", '(page.canManage ? `<p><a href="${REPORTS}">All evaluations written</a></p>` + manageHtml(page) : "")', '(`<p><a href="${REPORTS}">All evaluations written</a></p>` + (page.canManage ? manageHtml(page) : ""))'],
  [page, "keep no filter selected", "EVALREPORT_FILTER", "EVALREPORT_FILTER selected", '${c.id === chosen ? " selected" : ""}', ""],
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) { const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`; const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 }); assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr }; }
for (const [file, name, prefix, message, from, to] of cases) { const original = await readFile(file, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`); const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`)); try { const control = run(prefix, {}); assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`); await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [file.href]: target.href }); assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`); assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${mutant.output}`); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/); } finally { await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`); } console.log(`KILLED ${name}`); }
console.log(`${cases.length}/${cases.length} candidate evaluation reports mutants killed`);
