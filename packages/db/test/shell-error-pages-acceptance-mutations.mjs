import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the U-07 shared failure states acceptance journey (postgres-shell-error-pages-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the error pages acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const pages = built("apps/gateway/src/shell/error-pages.js");
const gateway = built("apps/gateway/src/index.js");
const suiteFile = built("packages/db/test/postgres-shell-error-pages-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const SENT_TO = 'writeFailure(request, response, kind, kind === "not-found" ? 404 : 200);';
const mutations = [
  ["show a failure page someone was sent to with the failure's own status", "ERRORS_ACCEPT_NORMAL", pages, SENT_TO, "writeFailure(request, response, kind);"],
  ["show the not-found kind with 200", "ERRORS_ACCEPT_NORMAL", pages, SENT_TO, "writeFailure(request, response, kind, 200);"],
  ["let failure JSON be cached", "ERRORS_ACCEPT_NORMAL", pages, '"cache-control": "no-store", vary: "Accept"', 'vary: "Accept"'],
  ["send every failure kind's JSON as not found", "ERRORS_ACCEPT_NORMAL", pages, "error: p.code }", 'error: "not_found" }'],
  ["refuse HEAD on a failure page", "ERRORS_ACCEPT_NORMAL", pages, 'if (request.method !== "GET" && request.method !== "HEAD") {', 'if (request.method !== "GET") {'],
  ["show the server page as the offline page", "ERRORS_ACCEPT_NORMAL", pages, 'title: "You seem to be offline."', 'title: "StudentHub isn’t responding right now."'],
  ["drop the advice to check the last save from the server page", "ERRORS_ACCEPT_NORMAL", pages, 'message: "Please try again in a moment. If you were saving or sending something, check whether it went through before you try it again."', 'message: "Please try again in a moment."'],
  ["show a signed-in visitor a different page", "ERRORS_ACCEPT_NORMAL", pages, "writeHtml(response, status, errorPage(kind).html);", 'writeHtml(response, status, errorPage(kind).html + (request.headers.cookie ? "<p>Sign out</p>" : ""));'],
  ["unwire the failure pages", "ERRORS_ACCEPT_NORMAL", gateway, "if (request.url && handleErrorPage(request, response, requestPath(request.url)))", "if (request.url && false && handleErrorPage(request, response, requestPath(request.url)))"],
  ["match the kind against the URL with its query", "ERRORS_ACCEPT_NORMAL", gateway, "handleErrorPage(request, response, requestPath(request.url))", "handleErrorPage(request, response, request.url)"],
  ["accept any method on a failure page", "ERRORS_ACCEPT_DENIED", pages, 'if (request.method !== "GET" && request.method !== "HEAD") {', "if (false) {"],
  ["refuse other methods without the allowed ones", "ERRORS_ACCEPT_DENIED", pages, '{ allow: "GET, HEAD" }', "{}"],
  ["show an unknown kind as the server page", "ERRORS_ACCEPT_DENIED", pages, 'isKind(match[1]) ? match[1] : "not-found"', 'isKind(match[1]) ? match[1] : "server"'],
  ["let a deeper path reach a failure page", "ERRORS_ACCEPT_DENIED", pages, "const ERROR_PATH = /^\\/error\\/([^/]+)$/;", "const ERROR_PATH = /^\\/error\\/([^/]+)/;"],
  ["show the wildcard page with 200", "ERRORS_ACCEPT_DENIED", pages, "writeHtml(response, page.status, page.html);", "writeHtml(response, 200, page.html);"],
  ["change the not-found JSON API callers have always had", "ERRORS_ACCEPT_DENIED", pages, 'JSON.stringify({ ok: false, error: "not_found" })', 'JSON.stringify({ ok: false, error: "missing" })'],
  ["give API callers the wildcard page", "ERRORS_ACCEPT_DENIED", pages, "if (wantsHtml(request.headers.accept)) {\n        const page", "if (true) {\n        const page"],
  ["echo the request on the wildcard page", "ERRORS_ACCEPT_DENIED", gateway, "                writeNotFound(request, response);", '                if (wantsHtml(request.headers.accept)) { writeHtml(response, 404, errorPage("not-found").html.replace("</main>", `<p>${request.url}</p></main>`)); return; }\n                writeNotFound(request, response);'],
  ["answer an unhandled failure with 500", "ERRORS_ACCEPT_DENIED", gateway, 'const page = errorPage("server");\n                        writeHtml(response, page.status, page.html);', 'const page = errorPage("server");\n                        writeHtml(response, 500, page.html);'],
  ["send API callers the page on an unhandled failure", "ERRORS_ACCEPT_DENIED", gateway, 'if (html) {\n                        const page = errorPage("server");', 'if (true) {\n                        const page = errorPage("server");'],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, "await logins.sessions.put({ id: noorSession, personId: noor });", "await logins.sessions.put({ id: noorSession, personId: `${noor}-missing` });",
  () => run("ERRORS_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "ERRORS_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "ERRORS_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} error pages acceptance mutations killed\n`);
