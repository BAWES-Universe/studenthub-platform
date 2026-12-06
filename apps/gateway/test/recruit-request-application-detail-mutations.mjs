// Mutation checks execute sibling copies of the freshly built HTTP module via
// the shared swap hook. The compiled source is read-only throughout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/request-applications-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-request-application-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, its own assertion message, dist needle, replacement]
const cases = [
  ["serve the first application", "REQAPPDET_INHERITS selects in memory", "REQAPPDET_INHERITS returns only the application selected from that request",
    "const found = r.body.applications.find((candidate) => candidate.applicationId === applicationId.toLowerCase());", "const found = r.body.applications[0];"],
  ["do not escape the person's name", "REQAPPDET_SHOW the detail page", "REQAPPDET_SHOW escapes the person's name",
    '${html(name)}<span class="accent">', '${name}<span class="accent">'],
  ["render decision forms", "REQAPPDET_READONLY detail is read-only", "REQAPPDET_READONLY has no form even for a decider",
    'return `<main id="main" class="profile-main"><h1>${html(name)}', 'return `<main id="main" class="profile-main"><form></form><h1>${html(name)}'],
  ["leak canDecide in JSON", "REQAPPDET_SHOW the detail page", "REQAPPDET_SHOW JSON has only requestId and the unchanged application",
    "body: { requestId: r.body.requestId, application: found }", "body: { requestId: r.body.requestId, application: found, canDecide: r.body.canDecide }"],
  ["turn thrown reads into 404", "REQAPPDET_UNAVAILABLE detail uses", "REQAPPDET_UNAVAILABLE thrown JSON matches applicants 503",
    'catch {\n        if (!res.headersSent)\n            wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });', 'catch {\n        if (!res.headersSent)\n            wantsHtml ? errorPage(write, 404, back) : sendJson(res, { status: 404, body: { error: "not_found" } });'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

const original = await readFile(http, "utf8");
for (const [item, prefix, message, from, to] of cases) {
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
    assert.match(mutant.output, new RegExp(`error: (?:[\"']|\\|-\\r?\\n\\s+)${escape(message)}`), `${item}: it dies on "${message}"\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} request application detail mutants killed by their named assertions`);
