import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/certificates-http.js", dist);
const suite = fileURLToPath(new URL("test/certificates-staff-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first row", "STAFFCERT_INHERITS", "STAFFCERT_INHERITS another assignment is not selected", "list.rows.find(r => r.assignmentId === staffDetail[1])", "list.rows[0]"],
  ["drop company escaping", "STAFFCERT_SHOW", "STAFFCERT_SHOW company is escaped", 'function staffDetailHtml(name, personId, row) {\n    return `<main><h1>Experience certificate</h1><p>Certificate of appreciation for ${esc(name ?? "this person")}.</p><dl><dt>Company</dt><dd>${esc(row.company)}', 'function staffDetailHtml(name, personId, row) {\n    return `<main><h1>Experience certificate</h1><p>Certificate of appreciation for ${esc(name ?? "this person")}.</p><dl><dt>Company</dt><dd>${row.company}'],
  ["add rows to detail JSON", "STAFFCERT_SHOW", "STAFFCERT_SHOW JSON has only name and the selected row", '{ status: "ok", name: list.name, row: entryJson(row) }', '{ status: "ok", name: list.name, row: entryJson(row), rows: list.rows.map(entryJson) }'],
  ["skip staff authorization", "STAFFCERT_DENY", "STAFFCERT_DENY refused caller is not served", "if (!service || !person || !allowed)", "if (!service || !person)"],
  ["accept repeated person", "STAFFCERT_INHERITS", "STAFFCERT_INHERITS malformed ids and queries do not read staffList", 'params.getAll("person").length !== 1', 'params.getAll("person").length < 1'],
];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr };
}
for (const [item, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8"); assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {}); assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an assertion\n${mutant.output}`); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on its own assertion\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`); console.log(`KILLED ${item}`);
  } finally { await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(http, "utf8"), original, `${item}: dist remains byte-identical`); }
}
console.log(`${cases.length}/${cases.length} certificate staff detail mutants killed`);
