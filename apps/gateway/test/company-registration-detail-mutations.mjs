import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = new URL("../../../dist/apps/gateway/src/access/company-registration.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/company-registration-detail.test.js", import.meta.url));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// [mutant, test prefix, assertion message, freshly-built dist needle, replacement]
const cases = [
  ["serve the first pending registration", "REGDET_INHERITS", "REGDET_INHERITS selects the requested id",
    "const registration = [...queue.pending, ...queue.decided].find((row) => row.id === review[1]);",
    "const registration = queue.pending[0] ?? queue.decided[0];"],
  ["drop company-name escaping", "REGDET_SHOW", "REGDET_SHOW escapes the company heading",
    '<h1>${e(row.companyName)}<span class="accent">', '<h1>${row.companyName}<span class="accent">'],
  ["render review controls", "REGDET_READONLY", "REGDET_READONLY has no review controls",
    '<dl><dt>Status</dt>', '<form><button>Approve</button><button>Reject</button><input name="reason"></form><dl><dt>Status</dt>'],
  ["serve a denied caller", "REGDET_DENY", "REGDET_DENY matches the unknown-path page of the queue",
    "if (!caller || !mayReviewRegistrations(await ports.reads.callerGrants(caller), ports.operatorOrgIds))\n        return false;",
    "if (!caller)\n        return false;"],
  ["map a failed detail read to 404", "REGDET_UNAVAILABLE", "REGDET_UNAVAILABLE answers 503",
    '}\n            catch {\n                return refuse("unavailable");\n            }',
    '}\n            catch {\n                return refuse("unknown_registration");\n            }'],
];

function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.error, undefined, `${prefix}: runner executes`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(source, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in freshly built dist`);
  const target = new URL(source.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: control ran the named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [source.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: dies by AssertionError`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on its own assertion message`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
    console.log(`KILLED ${name} -> ${prefix}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${name}: dist source remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} company registration detail mutants killed`);
