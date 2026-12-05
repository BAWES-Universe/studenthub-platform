// Mutation checks for SHU-796. Mutants are sibling modules of the freshly
// built dist file and are loaded through the shared resolution hook.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/pipeline-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-pipeline-card-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, test name, assertion message, needle in freshly built dist, replacement]
const cases = [
  ["serve the first card", "PIPECARD_INHERITS selects only the requested card from one authorized view", "PIPECARD_INHERITS the requested card is selected",
    ".find((candidate) => candidate.cardId === cardId.toLowerCase())", ".find(() => true)"],
  ["do not escape the person's name", "PIPECARD_SHOW the selected full-timer card renders as HTML and JSON", "PIPECARD_SHOW the person's name stays escaped",
    'const name = html(card.personName === null ? "Unnamed person" : card.personName);', 'const name = card.personName === null ? "Unnamed person" : card.personName;'],
  ["render a move form", "PIPECARD_READONLY the card detail has no forms or pipeline controls", "PIPECARD_READONLY no move forms render on detail",
    '<section><h2>History</h2><ol>${history}</ol></section>', '<form action="/move"><button>Move</button></form><section><h2>History</h2><ol>${history}</ol></section>'],
  ["drop the pipeline card link", "PIPECARD_LINK each pipeline card links to a detail page that opens", "PIPECARD_LINK each pipeline card links to its detail page",
    "</strong>${detail}${legacyLine(card)}${moves", "</strong>${legacyLine(card)}${moves"],
  ["link a card id the detail route refuses", "PIPECARD_LINK each pipeline card links to a detail page that opens", "PIPECARD_LINK no link for an id the detail route refuses",
    "const detail = isRecruitId(card.cardId) ?", "const detail = true ?"],
  ["turn a thrown view into 404", "PIPECARD_UNAVAILABLE detail reports view and configuration failures as unavailable", "PIPECARD_UNAVAILABLE a thrown view remains 503",
    'catch {\n        if (!res.headersSent)\n            wantsHtml ? pageError(503) : send({ status: 503, body: { error: "recruit_unavailable" } });\n        else\n            res.destroy();\n    }',
    'catch {\n        if (!res.headersSent)\n            wantsHtml ? pageError(404) : send({ status: 404, body: { error: "not_found" } });\n        else\n            res.destroy();\n    }'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(name, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${escape(name)}`, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${name}: runner executes`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [mutantName, testName, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${mutantName}: the needle binds exactly once in ${fileURLToPath(http)}`);
  const mutant = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(testName, {});
    assert.equal(control.status, 0, `${mutantName}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(testName)}`), `${mutantName}: control ran the named test`);
    await writeFile(mutant, original.replace(from, to));
    const result = run(testName, { [http.href]: mutant.href });
    assert.notEqual(result.status, 0, `${mutantName}: mutant survived\n${result.output}`);
    assert.match(result.output, new RegExp(`\\nnot ok \\d+ - ${escape(testName)}`), `${mutantName}: named test fails`);
    assert.match(result.output, /name: 'AssertionError'/, `${mutantName}: dies by AssertionError\n${result.output}`);
    assert.match(result.output, new RegExp(`error: (?:[\"']|\\|-\\r?\\n\\s+)${escape(message)}`), `${mutantName}: dies on its own assertion message\n${result.output}`);
    assert.doesNotMatch(result.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${mutantName}: mutant loads`);
    console.log(`KILLED ${mutantName}`);
  } finally {
    await unlink(mutant).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${mutantName}: dist remains byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} pipeline card detail mutants killed`);
