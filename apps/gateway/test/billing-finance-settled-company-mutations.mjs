import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const handler = new URL("src/billing/finance-settled-http.js", dist);
const suite = fileURLToPath(new URL("test/billing-finance-settled-company.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first company's balances whatever orgId was asked", "SETTLEDCO_INHERITS", "SETTLEDCO_INHERITS absent balance is not found",
    "result.balances.filter((balance) => balance.orgId === orgId)", "result.balances.filter((balance) => true)"],
  ["drop the escape on the company name", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW renders <h1>Sultan &lt;&amp;&gt;</h1>",
    "`<main><h1>${esc(companyName)}</h1>", "`<main><h1>${companyName}</h1>"],
  ["link a deleted company", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW a deleted company has no invoice link",
    "const company = deleted ?", "const company = false ?"],
  ["add invoices to company JSON", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW JSON contains only the selected balance contract",
    "{ orgId, companyName, deleted, balances });", "{ orgId, companyName, deleted, balances, invoices: result.invoices });"],
  ["answer a thrown read as not found", "SETTLEDCO_UNAVAILABLE", "SETTLEDCO_UNAVAILABLE throw is 503",
    "return reply(req, res, 503, \"settled_unavailable\", \"Settled unavailable\", \"The settled view is not available right now.\");\n        res.destroy();",
    "return notFound(req, res);\n        res.destroy();"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.error, undefined, `${prefix}: runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

const original = await readFile(handler, "utf8");
for (const [item, prefix, message, from, to] of cases) {
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once`);
  const target = new URL(handler.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [handler.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${prefix}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(handler, "utf8"), original, `${item}: the dist file is byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} finance settled company mutants killed`);
