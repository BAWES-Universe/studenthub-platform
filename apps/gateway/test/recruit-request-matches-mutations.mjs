import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// O-09: each mutant of a request's matches page dies on its own named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url), page = new URL("src/recruit/requests-http.js", dist);
const suite = fileURLToPath(new URL("test/recruit-request-matches.test.js", dist)), hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  [page, "answer another company with a recruit error page", "REQMATCH_HIDDEN", "REQMATCH_HIDDEN other", "if (r.status === 404)\n            writeNotFound(req, res);\n        else if (r.status === 401)", "if (false)\n            writeNotFound(req, res);\n        else if (r.status === 401)"],
  [page, "let a refused caller see an empty list", "REQMATCH_HIDDEN", "REQMATCH_HIDDEN other", "if (!r)\n                return NOT_FOUND;", "if (!r)\n                return { status: 200, body: { requestId: requestId, positionTitle: \"\", orgId: \"\", company: \"\", store: \"\", status: \"open\", more: false, matches: [] } };"],
  [page, "pass a bad id to the store", "REQMATCH_HIDDEN", "only valid ids reach the store; signed out and writes read nothing", "if (!isRecruitId(requestId))\n                return NOT_FOUND;\n            const r = await p.store.matches(", "if (false)\n                return NOT_FOUND;\n            const r = await p.store.matches("],
  [page, "drop the name escaping", "REQMATCH_LIST", "REQMATCH_LIST rows", '${html(m.personName ?? "Unnamed person")}</a>` : `', '${m.personName ?? "Unnamed person"}</a>` : `'],
  [page, "link a full-timer to a profile", "REQMATCH_LIST", "REQMATCH_LIST rows", '<th scope="row">${m.personId ? `<a', '<th scope="row">${true ? `<a'],
  [page, "label every match as suggested", "REQMATCH_LIST", "REQMATCH_LIST rows", 'm.kind === "suggested" ? "suggested" : m.status', '"suggested"'],
  [page, "hide the cap", "REQMATCH_MORE", "REQMATCH_MORE the cap is shown", "+ (b.more ? `<p role=\"status\">Only the", "+ (false ? `<p role=\"status\">Only the"],
  [page, "answer a failing read as not found", "REQMATCH_QUIET", "REQMATCH_QUIET a failing read is unavailable", "    catch {\n        if (!res.headersSent)\n            unavailable();", "    catch {\n        if (!res.headersSent)\n            writeNotFound(req, res);"],
  [page, "drop the link from the request page", "REQMATCH_LINK", "REQMATCH_LINK request links matches", '<a class="text-link" href="/recruit/requests/${html(r.requestId)}/matches">Matches</a> · ', ""],
  [page, "show the link to every reader", "REQMATCH_LINK", "REQMATCH_LINK staff see no matches link", "${body.matches ? `<a", "${true ? `<a"],
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) { const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`; const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 }); assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr }; }
for (const [file, name, prefix, message, from, to] of cases) { const original = await readFile(file, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`); const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`)); try { const control = run(prefix, {}); assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`); await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [file.href]: target.href }); assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`); assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${mutant.output}`); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/); } finally { await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`); } console.log(`KILLED ${name}`); }
console.log(`${cases.length}/${cases.length} request matches mutants killed`);
