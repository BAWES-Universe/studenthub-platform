// Mutation checks for SHU-843. Mutants are sibling compiled modules loaded by
// the same real-handler tests; the built module itself is never overwritten.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/statistics-http.js", dist);
const suite = fileURLToPath(new URL("test/statistics-recruiter-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, its own assertion message, unique compiled needle, replacement]
const cases = [
  ["serve the first row", "RECRUITERDET_INHERITS", "RECRUITERDET_INHERITS missing member is not found",
    "const member = page.staff.find(row => row.principalId === principalId);", "const member = page.staff[0];"],
  ["do not escape the heading", "RECRUITERDET_SHOW", "RECRUITERDET_SHOW member heading is escaped",
    "return `<main class=\"profile-main\"><h1>${esc(member.name)}</h1>", "return `<main class=\"profile-main\"><h1>${member.name}</h1>"],
  ["leak totals in JSON", "RECRUITERDET_SHOW", "RECRUITERDET_SHOW JSON has only the member and range",
    "today: page.today, member });", "today: page.today, member, totals: page.totals });"],
  ["ignore the query range", "RECRUITERDET_INHERITS", "RECRUITERDET_INHERITS query range reaches recruiters unchanged",
    "const detailRange = rangeOf(req);\n        const page = detailRange && await service.recruiters(person, detailRange);",
    "const detailRange = { from: null, to: null };\n        const page = detailRange && await service.recruiters(person, detailRange);"],
  ["skip detail isStaff", "RECRUITERDET_DENY", "RECRUITERDET_DENY nonstaff detail is not found",
    "!person || !allowed ||", "!person || (!allowed && !recruiterDetail) ||"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in freshly built dist`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it dies by AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: the mutant loads`);
    console.log(`KILLED ${name}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${name}: dist remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} recruiter detail mutants killed`);
