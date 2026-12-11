import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-13 (staff appeals and corrections) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work staff appeals acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const appeals = built("packages/work/src/appeals.js");
const staffPages = built("apps/gateway/src/work/staff-pages.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-staff-appeals-acceptance.test.js"));
const A = "WORK_STAFF_APPEALS_ACCEPT_NORMAL", C = "WORK_STAFF_CORRECTIONS_ACCEPT_NORMAL", D = "WORK_STAFF_APPEALS_ACCEPT_DENIED";
const mutations = [
  ["list every company's appeals for one company", A, appeals, "...(options.orgId !== undefined ? { orgIds: [options.orgId], includeSubtree: reach === \"subtree\" } : {})", "...({})"],
  ["drop the status filter", A, appeals, "...(status ? { status: status } : {})", "...({})"],
  ["accept a blank reply", A, appeals, "title === undefined || !detail)", "title === undefined)"],
  ["store a reply with no author", A, appeals, "insertUpdate({ id: this.#newId(), appealId: appeal.id, title, detail, authorId: actorId })", "insertUpdate({ id: this.#newId(), appealId: appeal.id, title, detail, authorId: null })"],
  ["detach a correction from its appeal", A, staffPages, "...(form.appealId ? { appealId: form.appealId } : {})", "...({})"],
  ["store added time as a correction", A, appeals, "source: correctsSessionId ? \"correction\" : \"manual\"", "source: \"correction\""],
  ["list added time as a correction", A, staffPages, "e.source === \"correction\" ? t.correctedTo : t.added", "t.correctedTo"],
  ["drop the typed times on a refusal", C, staffPages, "const values = entryValues(form);", "const values = {};"],
  ["correct without a reason", C, appeals, "if (!startedAt || !endedAt || !reason || note === undefined)", "if (!startedAt || !endedAt || note === undefined)"],
  ["correct a replaced entry again", C, appeals, "if (await tx.isReplaced(original.id))", "if (false)"],
  ["give company staff every company's appeals", D, appeals, "(await this.#scope.isOperatorStaff(actorId)) ? \"subtree\" : \"none\"", "\"subtree\""],
  ["show another company's appeal", D, appeals, "found.appeal.personId !== actorId && !(await this.#scope.isStaff(actorId, found.appeal.orgId))", "false"],
  ["let anyone answer an appeal", D, appeals, "if (!appeal || !(await scope.isStaff(actorId, appeal.orgId)))", "if (!appeal)"],
  ["correct another company's hours", D, appeals, "!original || original.deletedAt !== null || !(await scope.isStaff(actorId, original.orgId))", "!original || original.deletedAt !== null"],
  ["accept a cross-site staff post", D, staffPages, "if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (false)"],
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
  if (!failed[0].startsWith("not ok ") || !new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own placement step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(out.kind, \"placed\", `placed ${person}`);", "assert.equal(out.kind, \"unplaced\", `placed ${person}`);", () => run(A));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, A), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, A).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} work staff appeals acceptance mutations killed\n`);
