import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const handler = new URL("../../../dist/apps/gateway/src/billing/finance-transfers-http.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/billing-finance-transfer-line-detail.test.js", import.meta.url));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first line whatever id was asked", "FINLINEDET_INHERITS", "FINLINEDET_INHERITS serves the line id that was asked", "const line = result.lines.find((candidate) => candidate.lineId === lineId);", "const line = result.lines[0];"],
  ["drop person name escaping", "FINLINEDET_SHOW", "FINLINEDET_SHOW renders <h1>Amal &lt;Synthetic&gt;</h1>", "<main><h1>${esc(line.personName)}</h1>", "<main><h1>${line.personName}</h1>"],
  ["show company amount as salary", "FINLINEDET_SHOW", "FINLINEDET_SHOW renders <dd>K&lt;W 10.000</dd>", "${esc(line.candidateTotal)}</dd>", "${esc(line.companyTotal)}</dd>"],
  ["include all lines in JSON", "FINLINEDET_SHOW", "FINLINEDET_SHOW JSON has only transfer identity and the unchanged selected line", "}, line });", "}, line, lines: result.lines });"],
  ["answer a thrown read as not found", "FINLINEDET_UNAVAILABLE", "FINLINEDET_UNAVAILABLE thrown reads are 503", 'if (!res.headersSent)\n            return reply(req, res, 503, "transfers_unavailable"', 'if (!res.headersSent)\n            return reply(req, res, 404, "transfers_unavailable"'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap",
    `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.error, undefined, `${prefix}: runner executes`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(handler, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(handler)}`);
  const mutant = new URL(handler.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`);
    await writeFile(mutant, original.replace(from, to));
    const result = run(prefix, { [handler.href]: mutant.href });
    assert.notEqual(result.status, 0, `${name}: mutant survived\n${result.output}`);
    assert.match(result.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`);
    assert.match(result.output, /name: 'AssertionError'/, `${name}: dies by AssertionError\n${result.output}`);
    assert.match(result.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on its own assertion message\n${result.output}`);
    assert.doesNotMatch(result.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
    process.stdout.write(`KILLED ${name} -> ${message}\n`);
  } finally {
    await unlink(mutant).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(handler, "utf8"), original, `${name}: built handler remains byte-identical`);
  }
}
process.stdout.write(`${cases.length}/${cases.length} finance transfer line detail mutants killed\n`);
