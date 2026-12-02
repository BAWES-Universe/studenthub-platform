// Mutation checks execute sibling copies of the freshly built handler through
// the same loader hook as the gateway acceptance test. Dist is never edited.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/jobs-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-job-application-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, test name prefix, assertion message, compiled needle, replacement]
const cases = [
  ["serve the first application", "JOBAPPDET_INHERITS selects", "JOBAPPDET_INHERITS selects the requested application",
    ".find((a) => a.applicationId === applicationId)", ".find(() => true)"],
  ["do not escape the note", "JOBAPPDET_SHOW the selected", "JOBAPPDET_SHOW escapes the applicant note",
    '${html(application.note)}</p>` : ""', '${application.note}</p>` : ""'],
  ["render a decision form", "JOBAPPDET_READONLY the detail", "JOBAPPDET_READONLY contains no form or control",
    "</dl>${note}<p><a class=\"text-link\"", "</dl>${note}<form method=\"post\" action=\"/reject\"></form><p><a class=\"text-link\""],
  ["include all applications in JSON", "JOBAPPDET_SHOW the selected", "JOBAPPDET_SHOW JSON has no applications list",
    "store: r.body.job.store }, application }", "store: r.body.job.store }, application, applications: r.body.applications }"],
  ["turn a thrown read into 404", "JOBAPPDET_UNAVAILABLE a failed", "JOBAPPDET_UNAVAILABLE a thrown staffJob is 503",
    'catch {\n        if (!res.headersSent)\n            wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });',
    'catch {\n        if (!res.headersSent)\n            wantsHtml ? errorPage(write, 404, back) : sendJson(res, { status: 404, body: { error: "not_found" } });'],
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
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on "${message}"\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} recruit job application detail mutants killed by their named assertions`);
