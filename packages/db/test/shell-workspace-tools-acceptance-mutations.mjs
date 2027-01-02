import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the U-01 home page tools (postgres-shell-workspace-tools-acceptance). Each mutation rewrites one
// built module in place, the named journey test must fail by its own assertion, and the module is restored before the
// next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the workspace tools acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const tools = built("apps/gateway/src/shell/workspace-tools.js");
const nav = built("apps/gateway/src/context-navigation.js");
const gateway = built("apps/gateway/src/index.js");
const suiteFile = built("packages/db/test/postgres-shell-workspace-tools-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
// [name, journey, file, [[from, to], ...]]
const mutations = [
  ["list a tool the gateway does not serve", "TOOLS_ACCEPT_SERVED", tools, [["Boolean(tool.served(login, input.catalogueServed === true))", "true"]]],
  ["list hours tools while work is off", "TOOLS_ACCEPT_OFF", tools, [["const work = login => login.work;", "const work = () => true;"]]],
  ["list reference data without a catalogue", "TOOLS_ACCEPT_OFF", gateway, [["managesStores, catalogue !== undefined, tasks)", "managesStores, true, tasks)"]]],
  ["list every operator tool to every operator role", "TOOLS_ACCEPT_ROLES", tools, [["tool.roles.includes(active.role) && (grant.scope", "(grant.scope"]]],
  ["list operator tools for a grant on StudentHub alone", "TOOLS_ACCEPT_ROLES", tools, [["(grant.scope === \"subtree\" || tool.here === true)", "true"]]],
  ["treat a StudentHub grant as one inside the company", "TOOLS_ACCEPT_ROLES", tools, [["viaOperator && tool.inherited ? tool.inherited : tool.roles", "tool.roles"]]],
  ["treat a company grant as a StudentHub one", "TOOLS_ACCEPT_ROLES", nav, [["grantedByOrgId: held.grantedByOrgId", "grantedByOrgId: \"root\""]]],
  ["offer jobs to a person who is not a candidate", "TOOLS_ACCEPT_ROLES", tools, [["!tool.roles || candidate", "true"]]],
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
assert.match(baseline.stdout, /^# pass 3$/m);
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
const control = await mutate(suiteFile, [["await logins.sessions.put({ id: sessions[person], personId: id });", "await logins.sessions.put({ id: sessions[person], personId: `${id}-missing` });"]],
  () => run("TOOLS_ACCEPT_ROLES"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "TOOLS_ACCEPT_ROLES"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "TOOLS_ACCEPT_ROLES").split("\n")[0]}\n`);

for (const [name, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} workspace tools acceptance mutations killed\n`);
