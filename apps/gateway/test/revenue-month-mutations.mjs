// Mutation checks for SHU-850. Mutants are sibling modules of the freshly
// built file and are loaded through helpers/swap-module.mjs; dist is untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/revenue-http.js", dist);
const suite = fileURLToPath(new URL("test/revenue-month.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [item, named test, assertion message, needle in freshly built dist, replacement]
const cases = [
  ["serve the first monthly row", "REVENUEMONTH_INHERITS selects", "REVENUEMONTH_INHERITS selects both the asked currency and month",
    "const row = page?.monthly.find(r => r.currency === currency && r.month === month);", "const row = page?.monthly[0];"],
  ["ignore the currency", "REVENUEMONTH_INHERITS selects", "REVENUEMONTH_INHERITS selects both the asked currency and month",
    "const row = page?.monthly.find(r => r.currency === currency && r.month === month);", "const row = page?.monthly.find(r => r.month === month);"],
  ["drop the back link", "REVENUEMONTH_SHOW returns", "REVENUEMONTH_SHOW detail page links back to revenue",
    '+ `<p><a href="${REVENUE_PATH}">Back to revenue</a></p></main>`;', '+ `</main>`;'],
  ["leak reconciliation in JSON", "REVENUEMONTH_SHOW returns", "REVENUEMONTH_SHOW JSON has only status, day and the unchanged row",
    'JSON.stringify({ status: "ok", day: page.day, month: row })', 'JSON.stringify({ status: "ok", day: page.day, month: row, reconciliation: page.reconciliation })'],
  ["skip detail authorization", "REVENUEMONTH_DENY every", "REVENUEMONTH_DENY never calls page",
    "if (!service || !person || !allowed)\n        return notFound(req, res);", "if (!detail && (!service || !person || !allowed))\n        return notFound(req, res);"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite],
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
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: dist remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} revenue month mutants killed`);
