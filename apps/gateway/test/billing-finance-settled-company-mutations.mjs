// Company settled detail mutation checks. Mutants are sibling modules of the
// freshly built handler and are loaded by the swap hook; dist is never edited.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const handler = new URL("../../../dist/apps/gateway/src/billing/finance-settled-http.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/billing-finance-settled-company.test.js", import.meta.url));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, test prefix, assertion message, needle, replacement]
const cases = [
  ["serve the first company", "SETTLEDCO_INHERITS", "SETTLEDCO_INHERITS only the asked company's balances are served",
    "result.balances.filter((balance) => balance.orgId === orgId)", "[result.balances[0]]"],
  ["show an unescaped company name", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW company name is escaped",
    "`<main><h1>${esc(companyName)}</h1><p>${company}</p>`", "`<main><h1>${companyName}</h1><p>${company}</p>`"],
  ["link a deleted company", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW deleted company has no invoice link",
    "const company = deleted ?", "const company = false ?"],
  ["leak invoices in JSON", "SETTLEDCO_SHOW", "SETTLEDCO_SHOW JSON contains only the company balance contract",
    "{ orgId, companyName, deleted, balances });", "{ orgId, companyName, deleted, balances, invoices: result.invoices });"],
  ["answer a thrown read as not found", "SETTLEDCO_UNAVAILABLE", "SETTLEDCO_UNAVAILABLE a thrown settled read is 503",
    'catch {\n        if (!res.headersSent)\n            return reply(req, res, 503, "settled_unavailable", "Settled unavailable", "The settled view is not available right now.");',
    'catch {\n        if (!res.headersSent)\n            return notFound(req, res);'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.error, undefined, `${prefix}: runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(handler, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(handler)}`);
  const mutant = new URL(handler.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: control ran the named test`);
    await writeFile(mutant, original.replace(from, to));
    const result = run(prefix, { [handler.href]: mutant.href });
    assert.notEqual(result.status, 0, `${name}: mutant survived\n${result.output}`);
    assert.match(result.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: named test fails`);
    assert.match(result.output, /name: 'AssertionError'/, `${name}: dies by AssertionError\n${result.output}`);
    assert.match(result.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on its own assertion message\n${result.output}`);
    assert.doesNotMatch(result.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(mutant).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(handler, "utf8"), original, `${name}: dist remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} finance settled company mutants killed`);
