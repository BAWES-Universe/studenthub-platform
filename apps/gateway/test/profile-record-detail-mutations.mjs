// Mutants are sibling copies of the freshly built module and are loaded into
// the real gateway by the shared resolution hook. The dist file is read-only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/profile-records-http.js", dist);
const suite = fileURLToPath(new URL("test/profile-record-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve first record regardless of id", "RECORDDET_INHERITS", "RECORDDET_INHERITS requested id renders",
    "const record = [...background[kind], ...background.removed].find((candidate) => candidate.kind === kind && candidate.id === parts[1]);",
    "const record = [...background[kind], ...background.removed].find((candidate) => candidate.kind === kind);"],
  ["drop field escaping", "RECORDDET_SHOW", "RECORDDET_SHOW field text is escaped",
    "<dd>${escapeHtml(text)}</dd>", "<dd>${text}</dd>"],
  ["make record URL clickable", "RECORDDET_SHOW", "RECORDDET_SHOW URL stays text",
    'rows = `${detail("Title", fields.title)}${detail("Web address", fields.url)}`;',
    'rows = `${detail("Title", fields.title)}<div><dt>Web address</dt><dd><a href="${escapeHtml(String(fields.url))}">${escapeHtml(String(fields.url))}</a></dd></div>`;'],
  ["map background failure to 404", "RECORDDET_UNAVAILABLE", "RECORDDET_UNAVAILABLE thrown background is 503",
    "const background = await runtime.service.background(ownerId);\n            const record =",
    'const background = await runtime.service.background(ownerId).catch(() => { throw new ProfileRecordError("not_found", 404); });\n            const record ='],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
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
