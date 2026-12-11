import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the C-04 own documents acceptance journey (postgres-people-own-documents-acceptance). Each mutation
// rewrites built modules in place (one or more exact edits), the named journey test must fail by its own assertion, and
// every module is restored before the next. This shows the journey would notice each fault; it is not release
// verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the own documents acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/documents-page.js");
const upload = built("apps/gateway/src/documents-upload-http.js");
const actions = built("apps/gateway/src/documents-actions-http.js");
const lifecycle = built("packages/private-documents/src/candidate-lifecycle.js");
const content = built("packages/private-documents/src/candidate-content.js");
const storage = built("packages/private-documents/src/index.js");
const suiteFile = built("packages/db/test/postgres-people-own-documents-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const ORIGIN_CHECK = "request.headers.origin !== service.options.origin || ";
// [name, journey, [[file, from, to], ...]]
const mutations = [
  ["show every slot as not uploaded", "OWNDOCS_ACCEPT_NORMAL", [[page, "const document = documents.find(row => row.type === type);", "const document = undefined;"]]],
  ["show a document's size in the wrong unit", "OWNDOCS_ACCEPT_NORMAL", [[page, "escape(String(document.size))", "escape(String(document.size * 1024))"]]],
  ["upload over the current file as if the slot were empty", "OWNDOCS_ACCEPT_NORMAL", [[upload, "expectedVersion: current?.version ?? null", "expectedVersion: null"]]],
  ["serve a document inline", "OWNDOCS_ACCEPT_NORMAL", [[storage, "'Content-Disposition': 'attachment'", "'Content-Disposition': 'inline'"]]],
  ["remove a document with any stamp", "OWNDOCS_ACCEPT_DENIED", [[actions, "!equal(supplied, stamp(service, personId, type, document.version))", "false"]]],
  ["accept a signed link whose signature was changed", "OWNDOCS_ACCEPT_DENIED", [[storage, "const expected = this.mac('delivery:' + payload);\n            if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))", "const expected = this.mac('delivery:' + payload);\n            if (false)"]]],
  ["accept an upload from another Origin", "OWNDOCS_ACCEPT_DENIED", [[upload, ORIGIN_CHECK, ""]]],
  ["accept a view or removal from another Origin", "OWNDOCS_ACCEPT_DENIED", [[actions, ORIGIN_CHECK, ""]]],
  ["accept a format the slot does not take", "OWNDOCS_ACCEPT_DENIED", [[lifecycle, "!admission.mimeTypes.includes(b.mime)", "false"], [content, "else if (type !== 'resume' && mime === 'image/png')", "else if (mime === 'image/png')"]]],
  ["accept a file whose bytes are not its declared PNG", "OWNDOCS_ACCEPT_DENIED", [[content, "            png(bytes);", "            ;"]]],
  ["treat an empty file as a wrong format", "OWNDOCS_ACCEPT_DENIED", [[upload, "if (form.noFile)", "if (false)"]]],
  ["open a view with GET", "OWNDOCS_ACCEPT_DENIED", [[actions, "action === 'view' ? request.method !== 'POST'", "action === 'view' ? false"]]],
  ["serve the documents page to API callers", "OWNDOCS_ACCEPT_DENIED", [[page, "if (request.method !== 'GET' || !wantsHtml(request.headers.accept)) {", "if (request.method !== 'GET') {"]]],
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
async function mutate(edits, work) {
  const originals = new Map();
  try {
    for (const [file, from, to] of edits) {
      if (!originals.has(file.href)) originals.set(file.href, [file, await readFile(file, "utf8")]);
      const current = await readFile(file, "utf8");
      assert.equal(current.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
      await writeFile(file, current.replace(from, () => to));
    }
    return await work();
  } finally {
    for (const [file, original] of originals.values()) await writeFile(file, original);
  }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 2$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate([[suiteFile, "await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });"]],
  () => run("OWNDOCS_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "OWNDOCS_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "OWNDOCS_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, edits] of mutations) {
  const result = await mutate(edits, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} own documents acceptance mutations killed\n`);
