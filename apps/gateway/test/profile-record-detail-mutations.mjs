import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = new URL("../../../dist/apps/gateway/src/profile-records-http.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/profile-record-detail.test.js", import.meta.url));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve first record", "RECORDDET_INHERITS selects", "RECORDDET_INHERITS requested record", ".find((item) => item.id === id.toLowerCase());", ".find(() => true);"],
  ["drop field escaping", "RECORDDET_SHOW renders", "RECORDDET_SHOW field escaped", "escapeHtml(String(value))", "String(value)"],
  ["make URL a link", "RECORDDET_SHOW renders", "RECORDDET_SHOW URL is not a link", 'fields = detailRow("Title", f.title) + detailRow("Web address", f.url);', 'fields = detailRow("Title", f.title) + `<a href="${escapeHtml(String(f.url))}">${escapeHtml(String(f.url))}</a>`;'],
  ["print degree id", "RECORDDET_SHOW renders", "RECORDDET_SHOW no raw catalogue id", 'const degree = nameOf(options.degrees, typeof f.degreeId === "string" ? f.degreeId : undefined);', "const degree = f.degreeId;"],
  ["background failure as 404", "RECORDDET_UNAVAILABLE failures", "RECORDDET_UNAVAILABLE thrown background is 503", "status === 404 ? 404 : 503", "404"],
];
const escape = (text) => [...text].map((character) => ".*+?^$()[]{}|\\\\".includes(character) ? `\\${character}` : character).join("");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}
for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(source, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in ${fileURLToPath(source)}`);
  const target = new URL(source.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: control ran named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [source.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: dies by assertion`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on its assertion\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${name}: dist file unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} profile record detail mutants killed`);
