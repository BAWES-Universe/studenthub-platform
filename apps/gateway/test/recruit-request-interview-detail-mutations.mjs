import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/interviews-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-request-interview-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["serve the first interview", "REQINTDET_INHERITS", "REQINTDET_INHERITS unavailable interviews are 404",
    'const interview = r.body.interviews.find((candidate) => candidate.interviewId === interviewId.toLowerCase());', 'const interview = r.body.interviews[0];'],
  ["drop shared-note escaping", "REQINTDET_SHOW", "REQINTDET_SHOW the shared note is escaped",
    '${html(v.sharedNote)}</p>` : ""}${b.seesInternal', '${v.sharedNote}</p>` : ""}${b.seesInternal'],
  ["reveal an internal note", "REQINTDET_READONLY", "REQINTDET_READONLY internal note is hidden without seesInternal",
    '${b.seesInternal && v.internalNote ? `<p class="muted"', '${v.internalNote ? `<p class="muted"'],
  ["add request-page fields to JSON", "REQINTDET_SHOW", "REQINTDET_SHOW JSON has only request and interview",
    'store: r.body.store }, interview } });', 'store: r.body.store }, interview, canWrite: r.body.canWrite, cards: r.body.cards } });'],
  ["drop the interview link", "REQINTDET_LINK", "REQINTDET_LINK each interview links to its detail page",
    '<span class="badge">${STATUS[v.status]}</span>${detail}</h2>', '<span class="badge">${STATUS[v.status]}</span></h2>'],
  ["link an interview id the detail route refuses", "REQINTDET_LINK", "REQINTDET_LINK no link for an id the detail route refuses",
    'const detail = isRecruitId(v.interviewId) ?', 'const detail = true ?'],
  ["turn a thrown read into 404", "REQINTDET_UNAVAILABLE", "REQINTDET_UNAVAILABLE thrown reads are 503",
    'if (!res.headersSent)\n            wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });\n        else\n            res.destroy();\n    }\n    return true;\n}\nasync function handleStaffInterviews',
    'if (!res.headersSent)\n            wantsHtml ? errorPage(write, 404, back) : sendJson(res, { status: 404, body: { error: "not_found" } });\n        else\n            res.destroy();\n    }\n    return true;\n}\nasync function handleStaffInterviews'],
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
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${item}: it dies on "${message}"\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} request interview detail mutants killed by their named assertions`);
