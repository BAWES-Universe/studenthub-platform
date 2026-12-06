import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import R6: the request interviews page's imported section. Each mutant must die on its named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/interviews-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-interviews-http.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const prefix = "REC6_HTTP_IMPORTED";

const cases = [
  ["show legacy 0 as a scheduled interview", "Requested by the company", '0: "Requested by the company"', '0: "Scheduled"'],
  ["drop the escape on an imported person's name", "Huda &lt;i&gt;",
    '<h3>${html(v.personName ?? "Unnamed person")} <span class="badge">${LEGACY_STATUS', '<h3>${v.personName ?? "Unnamed person"} <span class="badge">${LEGACY_STATUS'],
  ["show legacy's update as a close time", "Last updated in legacy 2024-03-06 09:00 (Kuwait)", '<p class="muted">Last updated in legacy ${', '<p class="muted">Cancelled at ${'],
  ["drop the imported section", "Imported from legacy StudentHub", '${b.imported ? renderImportedInterviews(b.imported) : ""}', '${""}'],
  ["give a native request an imported key", "a native request has no imported key",
    "...(r.imported ? { imported: r.imported.map(importedView) } : {})", "imported: (r.imported ?? []).map(importedView)"],
  ["drop legacy's update time from JSON", "imported JSON carries legacy's own status and times",
    "legacyUpdatedAt: row.legacy_updated_at === null ? null : isoOf(row.legacy_updated_at)", "legacyUpdatedAt: null"],
  ["emit legacy 0 as a scheduled interview in JSON", "imported JSON carries legacy's own status and times", '0: "requested", 1: "scheduled"', '0: "scheduled", 1: "scheduled"'],
  ["give history a native status", "imported JSON carries legacy's own status and times", "historicalStatus: HISTORICAL[row.legacy_status], legacyStatus", "historicalStatus: HISTORICAL[row.legacy_status], status: row.status, legacyStatus"],
  ["show a requested time as an appointment", "Time the company asked for, as recorded in legacy (unverified): 2024-03-05 13:00 (Kuwait)",
    '"Time the company asked for, as recorded in legacy (unverified)" :', '"Time recorded in legacy (unverified)" :'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [item, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run({});
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run({ [http.href]: target.href });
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
console.log(`${cases.length}/${cases.length} imported interview mutants killed by their named assertions`);
