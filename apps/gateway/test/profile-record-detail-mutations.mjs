// Mutation checks for SHU-821. Mutants are sibling compiled modules loaded by
// the same real-server tests through helpers/swap-module.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/profile-records-http.js", dist);
const suite = fileURLToPath(new URL("test/profile-record-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first record whatever id was asked", "RECORDDET_INHERITS selects", "RECORDDET_INHERITS refused skill/", ".find((item) => item.id === parts[1])", ".find((_item) => true)"],
  ["drop escaping on a record field", "RECORDDET_SHOW each", "RECORDDET_SHOW record fields are escaped", "escapeHtml(String(value))", "String(value)"],
  ["render a link URL as an anchor", "RECORDDET_SHOW each", "RECORDDET_SHOW URL is text, not a link", 'return detailRow("Title", fields.title) + detailRow("Web address", fields.url);', 'return detailRow("Title", fields.title) + `<dt>Web address</dt><dd><a href="${escapeHtml(String(fields.url))}">${escapeHtml(String(fields.url))}</a></dd>`;'],
  ["map a thrown background read to 404", "RECORDDET_UNAVAILABLE detail", "RECORDDET_UNAVAILABLE thrown background is 503", 'else renderPage(status === 404 ? 404 : 503, status === 404 ? deniedPage() : unavailablePage());', 'else renderPage(404, deniedPage());'],
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite], { encoding: "utf8", timeout: 60000 });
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
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} profile record detail mutants killed`);
