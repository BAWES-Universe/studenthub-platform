// Mutation checks for the campaign detail contract. Each mutant is a sibling of
// the freshly built module and is loaded through swap-module; dist is never edited.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/reports/campaigns-http.js", dist);
const suite = fileURLToPath(new URL("test/campaigns-campaign-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, named test, assertion message, needle in freshly built dist, replacement]
const cases = [
  ["serve the first campaign", "CAMPAIGNDET_INHERITS", "CAMPAIGNDET_INHERITS asked id is selected",
    "page.campaigns.find(candidate => candidate.id === id)", "page.campaigns.find(() => true)"],
  ["do not escape the heading", "CAMPAIGNDET_SHOW", "CAMPAIGNDET_SHOW heading is escaped",
    "`<main><h1>${esc(campaign.utmCampaign)}</h1><dl>${utm}`", "`<main><h1>${campaign.utmCampaign}</h1><dl>${utm}`"],
  ["render an edit form", "CAMPAIGNDET_READONLY", "CAMPAIGNDET_READONLY no edit form renders",
    "`<main><h1>${esc(campaign.utmCampaign)}</h1><dl>${utm}`", "`<main><h1>${esc(campaign.utmCampaign)}</h1><form></form><dl>${utm}`"],
  ["leak the campaigns list", "CAMPAIGNDET_SHOW", "CAMPAIGNDET_SHOW JSON has only the accepted keys",
    '{ status: "ok", day: page.day, clickDays: page.clickDays, campaign }', '{ status: "ok", day: page.day, clickDays: page.clickDays, campaign, campaigns: page.campaigns }'],
  ["skip isStaff for detail", "CAMPAIGNDET_DENY", "CAMPAIGNDET_DENY campaignsPage is not called",
    "if (!service || !person || !allowed) {", "if (!service || !person || (!allowed && detailSegment === undefined)) {"],
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

const original = await readFile(http, "utf8");
for (const [name, prefix, message, from, to] of cases) {
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in freshly built dist`);
  const target = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran the named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [http.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: dies by AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${name}: dist remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} campaign detail mutants killed`);
