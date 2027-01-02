import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for what is waiting on the U-01 home page (postgres-shell-home-tasks-acceptance). Each mutation rewrites one
// built module in place, the named journey test must fail by its own assertion, and the module is restored before the
// next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the home tasks acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const tasks = built("apps/gateway/src/shell/candidate-tasks.js");
const gateway = built("apps/gateway/src/index.js");
const ui = built("apps/gateway/src/web-ui.js");
const suiteFile = built("packages/db/test/postgres-shell-home-tasks-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
// [name, journey, file, [[from, to], ...]]
const mutations = [
  ["count answered invitations", "TASKS_ACCEPT_WAITING", tasks, [["filter(invitation => invitation.canAnswer)", "filter(() => true)"]]],
  ["show no interview", "TASKS_ACCEPT_WAITING", tasks, [["[interview, invitations, civilId, bank]", "[invitations, civilId, bank]"]]],
  ["show text unescaped", "TASKS_ACCEPT_WAITING", ui, [["<p>${escapeHtml(task.text)}</p></div>", "<p>${task.text}</p></div>"]]],
  ["show items on the list of workspaces only", "TASKS_ACCEPT_WAITING", gateway, [["(!result.body.active || result.body.active.role === \"candidate\")", "!result.body.active"]]],
  ["ask everyone for a Civil ID", "TASKS_ACCEPT_OTHERS", tasks, [["if (!candidate || !login.civilId || !login.web)", "if (!login.civilId || !login.web)"]]],
  ["ask for bank details without work", "TASKS_ACCEPT_OTHERS", tasks, [["|| !(await login.work.placements.mine(personId)).length)", ")"]]],
  ["ask for bank details already given", "TASKS_ACCEPT_OTHERS", tasks, [["|| own.body?.details !== null)", ")"]]],
  ["ask for a Civil ID already given", "TASKS_ACCEPT_OTHERS", tasks, [["number: Boolean(saved?.maskedNumber?.trim())", "number: false"]]],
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
const control = await mutate(suiteFile, [["await logins.sessions.put({ id: sessions[person], personId: id(person) });", "await logins.sessions.put({ id: sessions[person], personId: `${id(person)}-missing` });"]],
  () => run("TASKS_ACCEPT_WAITING"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "TASKS_ACCEPT_WAITING"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "TASKS_ACCEPT_WAITING").split("\n")[0]}\n`);

for (const [name, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} home tasks acceptance mutations killed\n`);
