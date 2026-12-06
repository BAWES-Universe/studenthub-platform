// Mutation checks execute sibling copies of the freshly built checklist HTTP
// module through the gateway module-swap hook. The compiled file is untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/checklist-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-checklist-step.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["serve the first step", "CHECKSTEP_INHERITS selects", "CHECKSTEP_INHERITS selects the asked item rather than the first item and lower-cases its id",
    "const selected = r.body.items.find((candidate) => candidate.itemId === itemId.toLowerCase());", "const selected = r.body.items[0];"],
  ["drop English name escaping", "CHECKSTEP_SHOW detail", "CHECKSTEP_SHOW renders escaped detail: <h1>Check &lt;visa&gt; &amp; passport",
    "<h1>${html(item.nameEn)}<span", "<h1>${item.nameEn}<span"],
  ["render an update form", "CHECKSTEP_READONLY detail", "CHECKSTEP_READONLY renders no form, field or mutation control",
    '<p><a class="text-link" href="/recruit/admin/checklist">Back to the checklist</a></p>', '<form action="/update"></form><p><a class="text-link" href="/recruit/admin/checklist">Back to the checklist</a></p>'],
  ["add items to JSON", "CHECKSTEP_SHOW detail", "CHECKSTEP_SHOW JSON contains only the unchanged item",
    "sendJson(res, { status: 200, body: { item: selected } });", "sendJson(res, { status: 200, body: { item: selected, items: r.body.items } });"],
  ["skip asked id lower-casing", "CHECKSTEP_INHERITS selects", "CHECKSTEP_INHERITS selects the asked item rather than the first item and lower-cases its id",
    "candidate.itemId === itemId.toLowerCase()", "candidate.itemId === itemId"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite], { encoding: "utf8", timeout: 60000 });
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
console.log(`${cases.length}/${cases.length} checklist step mutants killed by their named assertions`);
