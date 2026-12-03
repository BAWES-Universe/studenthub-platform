import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const handler = new URL("src/mobile-compat/handler.js", dist);
const suite = fileURLToPath(new URL("test/mobile-compat.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["claim every path that starts with /v1", "MOBCOMPAT_SCOPE", "MOBCOMPAT_SCOPE /v10/auth/login is left to the rest of the gateway",
    "!pathname.startsWith(`${MOBILE_COMPAT_BASE}/`)", "!pathname.startsWith(MOBILE_COMPAT_BASE)"],
  ["serve a retired route as not yet built", "MOBCOMPAT_RETIRE", "MOBCOMPAT_RETIRE POST /auth/name-by-civil-id is gone",
    'if (best.route.disposition === "retire") {', 'if (best.route.disposition === "never") {'],
  ["match a path whatever the method", "MOBCOMPAT_NOTFOUND", "MOBCOMPAT_NOTFOUND POST /v1/auth/login is not found",
    "matches.filter(({ route }) => route.method === method)", "matches.filter(({ route }) => route.method === method || method !== \"OPTIONS\")"],
  ["let {id} win over a literal path", "MOBCOMPAT_DISPATCH", "MOBCOMPAT_DISPATCH a literal path wins over {id}",
    "specificity(b.route) - specificity(a.route)", "specificity(a.route) - specificity(b.route)"],
  ["accept a retired implementation", "MOBCOMPAT_IMPLS", "MOBCOMPAT_IMPLS a retired route is refused",
    'if (route.disposition === "retire")\n            throw new Error(`mobile compatibility: ${key} is retired`);', ""],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [item, prefix, message, from, to] of cases) {
  const original = await readFile(handler, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(handler)}`);
  const target = new URL(handler.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [handler.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on "${message}"\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(handler, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} mobile compatibility mutants killed by their named assertions`);
