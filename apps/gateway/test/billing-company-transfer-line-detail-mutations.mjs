// Mutation checks for SHU-828. Each mutant is a sibling of the freshly built
// compiled handler and is loaded by the real HTTP acceptance test through the
// shared module-resolution hook. The compiled handler itself is never changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/billing/invoices-http.js", dist);
const suite = fileURLToPath(new URL("test/billing-company-transfer-line-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, its own assertion message, exact needle in fresh dist, replacement]
const cases = [
  ["serve the first line", "ORGLINEDET_INHERITS selects", "ORGLINEDET_INHERITS the asked line is selected",
    ".find(candidate => candidate.lineId === lineId)", ".find(() => true)"],
  ["do not escape the store", "ORGLINEDET_SHOW a company", "ORGLINEDET_SHOW page includes Store &lt;North&gt;",
    "esc(line.storeName)", "line.storeName"],
  ["show an unpaid line as paid", "ORGLINEDET_SHOW a company", "ORGLINEDET_SHOW an unpaid line is not shown as paid",
    'line.paid ? "Paid" : "Not paid yet"', 'line.paid ? "Paid" : "Paid"'],
  ["add all lines to JSON", "ORGLINEDET_SHOW a company", "ORGLINEDET_SHOW JSON has only the transfer identity and unchanged selected line",
    "}, line });", "}, line, lines: result.lines });"],
  ["turn a thrown transfer read into 404", "ORGLINEDET_UNAVAILABLE transfer", "ORGLINEDET_UNAVAILABLE a thrown transfer read is 503 without leakage",
    "const result = await service.transfer(viewer, orgId, transferId);", "const result = await service.transfer(viewer, orgId, transferId).catch(() => null);"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [mutantName, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${mutantName}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${mutantName}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${mutantName}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${mutantName}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${mutantName}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${mutantName}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${mutantName}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${mutantName}: the mutant loads`);
    console.log(`KILLED ${mutantName} -> ${message}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${mutantName}: the compiled handler is byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} company transfer line detail mutants killed by their named assertions`);
