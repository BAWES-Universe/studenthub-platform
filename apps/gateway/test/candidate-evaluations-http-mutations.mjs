import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-30: each mutant of the candidate evaluation question bank page dies on its own named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url), page = new URL("src/reports/candidate-evaluations-http.js", dist);
const suite = fileURLToPath(new URL("test/candidate-evaluations-http.test.js", dist)), hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  [page, "hide a department past the limit", "EVALBANK_TOO_MANY", "EVALBANK_TOO_MANY 201 flagged", "(d.questions.length > EVALUATION_QUESTIONS_MAX ?", "(false ?"],
  [page, "show the bank to everyone signed in", "EVALBANK_HIDDEN", "EVALBANK_HIDDEN s-alia POST", "if (!service || !person || !allowed) {", "if (!service || !person) {"],
  [page, "let staff write to the bank", "EVALBANK_METHOD", "EVALBANK_METHOD read only", "if (!manager) {", "if (false) {"],
  [page, "answer any method", "EVALBANK_METHOD", "EVALBANK_METHOD other methods", 'if (req.method !== "GET") {\n        res.writeHead(405, { allow: "GET, POST" });\n        res.end();\n        return true;\n    }\n    const page = await service.bank(person);', "const page = await service.bank(person);"],
  [page, "show the admin forms to staff", "EVALBANK_METHOD", "EVALBANK_METHOD staff get no forms", '(page.canManage ? `<p><a href="${REPORTS}">', '(true ? `<p><a href="${REPORTS}">'],
  [page, "accept a cross-site write", "EVALBANK_ORIGIN", "EVALBANK_ORIGIN {", "return !req.headers.origin || !origin || req.headers.origin !== origin || req.headers", "return req.headers"],
  [page, "lose which departments ask a question", "EVALBANK_MANAGE", "EVALBANK_MANAGE admin forms", 'departments.includes(d.code) ? " checked" : ""', 'false ? " checked" : ""'],
  [page, "accept a repeated field", "EVALBANK_REFUSE", "EVALBANK_REFUSE action=create&question=Q&question=R", "|| new Set(keys).size !== keys.length)", ")"],
  [page, "hide why a form was refused", "EVALBANK_REFUSE", "EVALBANK_REFUSE html alert", '+ (alert ? `<p role="alert">${esc(alert)}</p>` : "")\n        + (page.questionCount', '+ ""\n        + (page.questionCount'],
  [page, "drop the version from the forms", "EVALBANK_MANAGE", "EVALBANK_MANAGE forms carry the version", '<input type="hidden" name="version" value="${esc(q.version)}">', ""],
  [page, "pass a stale write off as done", "EVALBANK_STALE", "EVALBANK_STALE second edit refused", 'if (typeof result === "object" && "conflict" in result) {', "if (false) {"],
  [page, "lose the attempted text", "EVALBANK_STALE", "EVALBANK_STALE html keeps the attempted text", 'Your text, not saved: <q>${esc(attempted.question ?? "")}</q>', "Your text, not saved: <q></q>"],
  [page, "drop the question escaping", "EVALBANK_LIST", "EVALBANK_LIST rows", "`<li>${esc(q.question)}</li>`", "`<li>${q.question}</li>`"],
  [page, "lose questions no department asks", "EVALBANK_LIST", "EVALBANK_LIST unassigned kept", "const unassigned = page.unassigned.length ?", "const unassigned = false ?"],
  [page, "say nothing for an empty department", "EVALBANK_LIST", "EVALBANK_LIST empty department", ": `<p>No questions for this department yet.</p>`)", ': "")'],
  [page, "always say questions", "EVALBANK_EMPTY", "EVALBANK_EMPTY singular", 'page.questionCount === 1 ? "question"', 'false ? "question"'],
  [page, "list empty departments for an empty bank", "EVALBANK_EMPTY", "EVALBANK_EMPTY says so", "(page.questionCount ? departments + unassigned", "(true ? departments + unassigned"],
  [page, "answer paths under the bank", "EVALBANK_OTHER", "EVALBANK_OTHER only the exact path", "if (path !== CANDIDATE_EVALUATIONS_PATH)", "if (!path.startsWith(CANDIDATE_EVALUATIONS_PATH))"],
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) { const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`; const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 }); assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr }; }
for (const [file, name, prefix, message, from, to] of cases) { const original = await readFile(file, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`); const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`)); try { const control = run(prefix, {}); assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`); await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [file.href]: target.href }); assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`); assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${mutant.output}`); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/); } finally { await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`); } console.log(`KILLED ${name}`); }
console.log(`${cases.length}/${cases.length} candidate evaluation bank mutants killed`);
