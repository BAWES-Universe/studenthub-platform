import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-30 slice 3: each mutant of the candidate evaluation pages (a person's list, the form, one evaluation) dies on its own named assertion.
const dist = new URL("../../../dist/apps/gateway/", import.meta.url), page = new URL("src/reports/candidate-evaluations-http.js", dist);
const suite = fileURLToPath(new URL("test/candidate-evaluation-records-http.test.js", dist)), hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  [page, "offer a form the server will refuse", "EVALREC_LIMIT", "EVALREC_LIMIT 201 questions: told why, no form", "if (form.questions.length > EVALUATION_QUESTIONS_MAX)", "if (false)"],
  [page, "drop the version from the form", "EVALREC_LIST", "EVALREC_LIST form", '+ `<input type="hidden" name="version:${esc(q.id)}" value="${esc(q.version)}">`', ""],
  [page, "lose the answer limit on the form", "EVALREC_STALE", "EVALREC_STALE answers limited as the server checks", 'maxlength="${EVALUATION_ANSWER_MAX}"', 'maxlength="10000"'],
  [page, "answer the PDF with the page", "EVALREC_PDF", "EVALREC_PDF download", "if (asPdf) {", "if (false) {"],
  [page, "serve a PDF under a person", "EVALREC_PDF", "EVALREC_PDF not found /people/alia/pdf s-staff", 'const asPdf = path.startsWith(EVALUATIONS) && rest.endsWith("/pdf");', 'const asPdf = rest.endsWith("/pdf");'],
  [page, "show evaluations to everyone signed in", "EVALREC_HIDDEN", "EVALREC_HIDDEN /people/alia s-alia PUT", "if (!service || !person || !allowed || !id ||", "if (!service || !person || !id ||"],
  [page, "answer nested paths", "EVALREC_HIDDEN", "EVALREC_HIDDEN nested path", '|| id.includes("/") ||', "||"],
  [page, "drop the person name escaping", "EVALREC_LIST", "EVALREC_LIST escaped name", 'const nameOf = (name) => esc(name ?? "Unnamed person");', 'const nameOf = (name) => name ?? "Unnamed person";'],
  [page, "show the form before a department is chosen", "EVALREC_LIST", "EVALREC_LIST json", "const form = department === null ? undefined : await", 'const form = department === null ? await service.form(person, id, "1") : await'],
  [page, "offer a form for a department with no questions", "EVALREC_LIST", "EVALREC_LIST empty department", "if (!form.questions.length)\n        return", "if (false)\n        return"],
  [page, "drop the question escaping in the form", "EVALREC_LIST", "EVALREC_LIST form", "<legend>${i + 1}. ${esc(q.question)}</legend>", "<legend>${i + 1}. ${q.question}</legend>"],
  [page, "lose line breaks in answers", "EVALREC_VIEW", "EVALREC_VIEW answers", '.replace(/\\n/g, "<br>")', ""],
  [page, "let staff post to an evaluation", "EVALREC_VIEW", "EVALREC_VIEW read only", 'if (req.method !== "GET") {\n            res.writeHead(405, { allow: "GET" });', 'if (false) {\n            res.writeHead(405, { allow: "GET" });'],
  [page, "land somewhere else after saving", "EVALREC_WRITE", "EVALREC_WRITE lands on it", "location: `${EVALUATIONS}${result.id}`", "location: PEOPLE"],
  [page, "hide why an evaluation was refused", "EVALREC_REFUSE", "EVALREC_REFUSE html", '(alert ? `<p role="alert">${esc(alert)}</p>` : "") + list', '"" + list'],
  [page, "answer an unknown person as a form error", "EVALREC_REFUSE", "EVALREC_REFUSE unknown person", 'if (result.refused === "unknown_person")\n                return notFound(req, res);', ""],
  [page, "accept unknown form keys", "EVALREC_REFUSE", 'EVALREC_REFUSE {"status":"invalid","field":"form"}', "if (!m)\n            return null;", "if (!m)\n            continue;"],
  [page, "accept a cross-site evaluation", "EVALREC_ORIGIN", "EVALREC_ORIGIN {", "return !req.headers.origin || !origin || req.headers.origin !== origin || req.headers", "return req.headers"],
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) { const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`; const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite], { encoding: "utf8", timeout: 60000 }); assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr }; }
for (const [file, name, prefix, message, from, to] of cases) { const original = await readFile(file, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`); const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`)); try { const control = run(prefix, {}); assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`); await writeFile(target, original.replace(from, to)); const mutant = run(prefix, { [file.href]: target.href }); assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`); assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${mutant.output}`); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/); } finally { await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`); } console.log(`KILLED ${name}`); }
console.log(`${cases.length}/${cases.length} candidate evaluation record mutants killed`);
