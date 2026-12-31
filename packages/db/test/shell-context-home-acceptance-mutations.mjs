import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the U-01 context home acceptance journey (postgres-shell-context-home-acceptance). Each mutation
// rewrites one built module in place (one or more exact edits), the named journey test must fail by its own assertion,
// and the module is restored before the next. This shows the journey would notice each fault; it is not release
// verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the context home acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const nav = built("apps/gateway/src/context-navigation.js");
const ui = built("apps/gateway/src/web-ui.js");
const gateway = built("apps/gateway/src/index.js");
const suiteFile = built("packages/db/test/postgres-shell-context-home-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const JSON_BRANCH = 'managesStores, catalogue !== undefined, tasks) : renderError(503)), {}, true);\n                    }\n                    else {\n                        writeBrowserResponseSafely(response, { ...result, headers: { "cache-control": "no-store", vary: "Accept" } });';
// [name, journey, file, [[from, to], ...]]
const mutations = [
  ["list contexts of deleted organizations", "CONTEXT_ACCEPT_NORMAL", nav, [["if (deleted.has(contexts[index].orgId))", "if (false)"]]],
  ["list contexts in grant order", "CONTEXT_ACCEPT_NORMAL", nav, [["contexts.sort((a, b) =>", "contexts.slice((a, b) =>"]]],
  ["show organization names unescaped in the list", "CONTEXT_ACCEPT_NORMAL", ui, [["<span>${escapeHtml(context.organizationName)}</span><strong>", "<span>${context.organizationName}</span><strong>"]]],
  ["mark no context as current", "CONTEXT_ACCEPT_NORMAL", ui, [["const current = active?.orgId === context.orgId && active.role === context.role;", "const current = false;"]]],
  ["mark every role at the selected organization as current", "CONTEXT_ACCEPT_NORMAL", ui, [["const current = active?.orgId === context.orgId && active.role === context.role;", "const current = active?.orgId === context.orgId;"]]],
  ["show the selected organization's name unescaped", "CONTEXT_ACCEPT_NORMAL", ui, [["at ${escapeHtml(active.organizationName)}.", "at ${active.organizationName}."]]],
  ["select a deleted organization", "CONTEXT_ACCEPT_DENIED", nav, [["if (deletions && await deletions.isDeleted(org.id)) {", "if (false) {"],
    ["if (active && !contexts.some((c) => c.orgId === active.orgId && c.role === active.role)) {", "if (false) {"], ["if (deleted.has(contexts[index].orgId))", "if (false)"]]],
  ["accept a selection with an extra parameter", "CONTEXT_ACCEPT_DENIED", nav, [["if (selected && (selection.size !== 2\n                    || ", "if (selected && ("]]],
  ["accept an empty organization or role", "CONTEXT_ACCEPT_DENIED", nav, [["\n                    || !selection.get(\"org_id\") || !selection.get(\"role\"))) {", ")) {"]]],
  ["ignore the resolver's refusal", "CONTEXT_ACCEPT_DENIED", nav, [["if (resolution.kind !== \"authorized\") {", "if (false) {"]]],
  ["refuse a missing session as forbidden", "CONTEXT_ACCEPT_DENIED", nav, [["return { status: 401, body: { error: \"unauthorized\" } };", "return { status: 403, body: { error: \"context_forbidden\" } };"]]],
  ["show a malformed selection a different page", "CONTEXT_ACCEPT_DENIED", ui, [["if (result.status !== 403 && result.status !== 400)", "if (result.status !== 403)"]]],
  ["serve the context home on any method", "CONTEXT_ACCEPT_DENIED", gateway, [['if (request.method === "GET" && request.url && requestPath(request.url) === "/workspace") {', 'if (request.url && requestPath(request.url) === "/workspace") {']]],
  ["let the context answer vary by cookie only", "CONTEXT_ACCEPT_DENIED", gateway, [[JSON_BRANCH, JSON_BRANCH.replace('vary: "Accept"', 'vary: "Cookie"')]]],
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
async function mutate(file, edits, work) {
  const original = await readFile(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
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
const control = await mutate(suiteFile, [["await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });"]],
  () => run("CONTEXT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "CONTEXT_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "CONTEXT_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} context home acceptance mutations killed\n`);
