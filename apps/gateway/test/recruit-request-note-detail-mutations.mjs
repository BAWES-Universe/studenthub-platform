// Mutation checks execute sibling copies of the freshly built checklist HTTP
// module through the same module-swap hook as the gateway's other mutation
// suites. The compiled file itself is never changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/checklist-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-request-note-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["serve the first note", "REQNOTEDET_INHERITS selects", "REQNOTEDET_INHERITS selects the asked note rather than the first note",
    "const selected = r.body.notes.find((candidate) => candidate.noteId === noteId.toLowerCase());", "const selected = r.body.notes[0];"],
  ["drop note text escaping", "REQNOTEDET_SHOW detail", "REQNOTEDET_SHOW renders escaped detail: Talked &lt;script&gt;&amp;",
    "${html(note.text)}</p>", "${note.text}</p>"],
  ["render a remove form", "REQNOTEDET_READONLY detail", "REQNOTEDET_READONLY renders no form or mutation control",
    "<p><a class=\"text-link\" href=\"/recruit/staff/requests/${html(body.requestId)}/notes\">Back to the request notes</a></p>", "<form action=\"/remove\"></form><p><a class=\"text-link\" href=\"/recruit/staff/requests/${html(body.requestId)}/notes\">Back to the request notes</a></p>"],
  ["add checklist to JSON", "REQNOTEDET_SHOW detail", "REQNOTEDET_SHOW JSON contains only requestId, title and unchanged note",
    "const detail = { requestId: r.body.requestId, title: r.body.title, note: selected };", "const detail = { requestId: r.body.requestId, title: r.body.title, note: selected, checklist: r.body.checklist };"],
  ["turn thrown reads into 404", "REQNOTEDET_UNAVAILABLE thrown", "REQNOTEDET_UNAVAILABLE a thrown notes read is 503",
    "if (!res.headersSent)\n            wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: \"recruit_unavailable\" } });", "if (!res.headersSent)\n            wantsHtml ? errorPage(write, 404, back) : sendJson(res, { status: 404, body: { error: \"not_found\" } });"],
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
console.log(`${cases.length}/${cases.length} request note detail mutants killed by their named assertions`);
