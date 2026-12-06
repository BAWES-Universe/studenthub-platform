// Each mutant is a sibling of the freshly built module imported by the real
// handler tests. The built handler itself is never overwritten.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const http = new URL("src/recruit/invitations-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-request-invitation-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first invitation", "REQINVDET_INHERITS", "REQINVDET_INHERITS selects the asked invitation in memory", "const invitation = r.body.invitations.find((candidate) => candidate.invitationId === invitationId.toLowerCase());", "const invitation = r.body.invitations[0];"],
  ["drop person name escaping", "REQINVDET_SHOW", "REQINVDET_SHOW escaped page contains <h1>A &lt;B&gt; &amp; C</h1>", "<h1>${html(name)}</h1>", "<h1>${name}</h1>"],
  ["render a withdraw form", "REQINVDET_READONLY", "REQINVDET_READONLY detail page has no form", '${answeredAt}<p><a class="text-link" href="/recruit/staff/requests/${html(requestId)}/invitations">Back to invitations</a>', '${answeredAt}<form method="post"><button>Withdraw</button></form><p><a class="text-link" href="/recruit/staff/requests/${html(requestId)}/invitations">Back to invitations</a>'],
  ["return the invitation list", "REQINVDET_SHOW", "REQINVDET_SHOW JSON has only requestId and selected invitation", "body: { requestId: r.body.requestId, invitation }", "body: { requestId: r.body.requestId, invitation, invitations: r.body.invitations }"],
  ["answer a thrown read as not found", "REQINVDET_UNAVAILABLE", "REQINVDET_UNAVAILABLE thrown read is unavailable", 'catch {\n                wantsHtml ? errorPage(write, 503, back) : sendJson(res, { status: 503, body: { error: "recruit_unavailable" } });', 'catch {\n                wantsHtml ? errorPage(write, 404, back) : sendJson(res, { status: 404, body: { error: "not_found" } });'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(http, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(http)}`);
  const mutant = new URL(http.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`);
    await writeFile(mutant, original.replace(from, to));
    const killed = run(prefix, { [http.href]: mutant.href });
    assert.notEqual(killed.status, 0, `${name}: mutant survived\n${killed.output}`);
    assert.match(killed.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`);
    assert.match(killed.output, /name: 'AssertionError'/, `${name}: dies by AssertionError\n${killed.output}`);
    assert.match(killed.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${killed.output}`);
    assert.doesNotMatch(killed.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: mutant loads`);
  } finally {
    await unlink(mutant).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(http, "utf8"), original, `${name}: dist is byte-identical`);
  }
  console.log(`KILLED ${name}`);
}
console.log(`${cases.length}/${cases.length} request invitation detail mutants killed`);
