import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import R7: imported jobs and applications on the job pages. Each mutant must die on its named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/jobs-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-jobs-http.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const PREFIX = "REC7_HTTP_IMPORTED";

const cases = [
  ["name legacy's update a decision in JSON", "imported application JSON names legacy's update, never a decision",
    "legacyUpdatedAt: a.decided_at ? iso(a.decided_at) : null } : { decidedAt", "decidedAt: a.decided_at ? iso(a.decided_at) : null } : { decidedAt"],
  ["offer the edit form on an imported job", "no <h2>Edit</h2> on an imported job", '${imported ? "" : `<h2>Edit</h2>', '${false ? "" : `<h2>Edit</h2>'],
  ["offer a decision on an imported application", 'no /reject" on an imported job', '${!imported && a.status !== "rejected"', '${a.status !== "rejected"'],
  ["label legacy's update as a decision", "an imported application shows legacy's update, never a decision", '"Last updated in legacy" : "Decided"', '"Decided" : "Decided"'],
  ["drop legacy's own status label", "Active in legacy · history", '1: "Active in legacy · history"', '1: "Active"'],
  ["show an imported job by its stored status", "Active in legacy · history", 'v.imported ? LEGACY_JOB[v.legacyStatus ?? -1] ?? "Legacy history" : STATUS[v.status]', 'false ? "" : STATUS[v.status]'],
  ["mix legacy history into native staff lists", "a native status list asks for native jobs only", 'const history = source === "legacy";', "const history = null;", "REC7_HTTP_HISTORY_LIST"],
  ["filter legacy history by its stored status", "?source=legacy&status=closed", "|| (source !== null && status !== null))", ")", "REC7_HTTP_HISTORY_LIST"],
  ["hide that the history view is history", "the history view reads as history", "${history ? `<h2>Legacy history</h2>${IMPORTED}` : \"\"}", "", "REC7_HTTP_HISTORY_LIST"],
  ["drop the link to legacy history", "the history view is linked from the jobs page", ' · <a class="text-link" href="/recruit/staff/jobs?source=legacy">Legacy history</a>', "", "REC7_HTTP_HISTORY_LIST"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(swaps, prefix) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [item, message, from, to, prefix = PREFIX] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run({}, prefix);
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run({ [http.href]: target.href }, prefix);
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${item}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${item}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|"|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on "${message}"\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} imported job mutants killed by their named assertions`);
