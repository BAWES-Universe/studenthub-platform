// Mutation checks for integration detail. Mutants are sibling compiled modules
// loaded in place of the real module; the compiled file itself is never changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const page = new URL("src/platform/integrations-page.js", dist);
const suite = fileURLToPath(new URL("test/platform-integration-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, test prefix, assertion message, needle in freshly built dist, replacement]
const cases = [
  ["serve first integration", "INTEGRATIONDET_INHERITS selects", "INTEGRATIONDET_INHERITS selects the asked id",
    "view.integrations.find(entry => entry.id === detailId)", "view.integrations[0]"],
  ["unescaped heading", "INTEGRATIONDET_SHOW a served", "INTEGRATIONDET_SHOW escapes the heading name",
    "<h1>${e(integration.name)}</h1>", "<h1>${integration.name}</h1>"],
  ["JSON includes counts", "INTEGRATIONDET_SHOW a served", "INTEGRATIONDET_SHOW JSON has only status and the unchanged integration",
    'JSON.stringify({ status: "ok", integration })', 'JSON.stringify({ status: "ok", integration, counts: view.counts })'],
  ["drop pending warning", "INTEGRATIONDET_SHOW a served", "INTEGRATIONDET_SHOW includes the pending warning",
    'integration.disposition === "pending"', 'integration.disposition === "pending-never"'],
  ["own unknown-id page", "INTEGRATIONDET_INHERITS selects", "INTEGRATIONDET_INHERITS /platform/integrations/INT-999 text/html is unknown",
    "if (detailId !== undefined && !integration)\n        return false;", 'if (detailId !== undefined && !integration) { response.writeHead(404, { "content-type": "text/plain" }); response.end("integration not found"); return true; }'],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(page, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in freshly built dist`);
  const target = new URL(page.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [page.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: the mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(page, "utf8"), original, `${name}: the compiled file is byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} integration detail mutants killed by their named assertions`);
