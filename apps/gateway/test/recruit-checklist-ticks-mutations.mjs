import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import C3: an imported request's notes page shows the legacy steps its legacy notes ticked. Each mutant must die
// on its named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/checklist-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-checklist-http.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const PREFIX = "REC2B_HTTP_IMPORTED";

const cases = [
  ["drop the legacy ticked steps from the imported body", "an imported request lists the legacy steps its notes ticked", "legacySteps: (r.legacySteps ?? []).map(", "legacySteps: [].map("],
  ["show legacy ticks as native progress", "a legacy tick is never native progress",
    "checklist: imported ? progress.steps.filter((step) => step.done) : progress.steps", "checklist: imported ? [...progress.steps.filter((step) => step.done), ...(r.legacySteps ?? []).map((l) => ({ itemId: l.id, done: true }))] : progress.steps"],
  ["hide that the names are placeholders", "imported has shown as placeholders until their real names are approved", "<p>Legacy step names are shown as placeholders until their real names are approved.</p>", ""],
  ["drop how many notes ticked a step", "imported has ticked by 2 legacy notes", "ticked by ${l.ticks} legacy note", "ticked by 1 legacy note"],
  ["print a placeholder unescaped", "imported has Legacy step 0a1b &lt;x&gt;", "<li>✓ ${html(l.nameEn)}", "<li>✓ ${l.nameEn}"],
  ["drop the Arabic placeholder", 'imported has lang="ar">خطوة من النظام السابق 0a1b', '${l.nameAr ? ` <span dir="rtl" lang="ar">${html(l.nameAr)}</span>` : ""} · ticked', " · ticked"],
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
console.log(`${cases.length}/${cases.length} imported checklist tick mutants killed by their named assertions`);
