// Mutation checks for the company transfer-line detail. Mutants are sibling
// compiled modules loaded through the shared resolution hook; dist is never overwritten.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/billing/invoices-http.js", dist);
const suite = fileURLToPath(new URL("test/billing-company-transfer-line-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [description, named test, assertion message, compiled needle, replacement]
const cases = [
  ["serve the first line regardless of id", "ORGLINEDET_INHERITS", "ORGLINEDET_INHERITS one transfer read selects the requested line",
    "result.lines.find(candidate => candidate.lineId === lineId)", "result.lines[0]"],
  ["do not escape the store", "ORGLINEDET_SHOW", "ORGLINEDET_SHOW every text value is escaped",
    "${esc(line.storeName)}", "${line.storeName}"],
  ["show an unpaid line as paid", "ORGLINEDET_SHOW", "ORGLINEDET_SHOW page contains Not paid yet",
    'line.paid ? "Paid" : "Not paid yet"', 'true ? "Paid" : "Not paid yet"'],
  ["include all transfer lines in JSON", "ORGLINEDET_SHOW", "ORGLINEDET_SHOW JSON has only its transfer identity and unchanged selected line",
    "}, line });", "}, line, lines: result.lines });"],
  ["turn a thrown transfer read into not found", "ORGLINEDET_UNAVAILABLE", "ORGLINEDET_UNAVAILABLE thrown transfer is unavailable, not not-found",
    "await service.transfer(viewer, orgId, transferId);", "await service.transfer(viewer, orgId, transferId).catch(() => null);"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap",
    `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [description, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${description}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${description}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${description}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${description}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${description}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${description}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${description}: it dies on its own assertion\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${description}: the mutant loads`);
    console.log(`KILLED ${description} -> ${message}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${description}: compiled file is byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} company transfer-line detail mutants killed`);
