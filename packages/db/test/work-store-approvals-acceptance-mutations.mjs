import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for M-03 (a store's time approvals) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion (and, where pinned, by that exact
// assertion), and the module is restored before the next. This shows the journey would notice each fault; it is not
// release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work store approvals acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const views = built("packages/work/src/views.js");
const decisions = built("packages/work/src/decisions.js");
const reviewPages = built("apps/gateway/src/work/review-pages.js");
const wiring = built("apps/gateway/src/wiring/work.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-store-approvals-acceptance.test.js"));
const N = "WORK_STORE_APPROVALS_ACCEPT_NORMAL", D = "WORK_STORE_APPROVALS_ACCEPT_DENIED", O = "WORK_STORE_APPROVALS_ACCEPT_OFF";
const mutations = [
  ["show every status by default on a store's queue", N, reviewPages, "const status = raw === null ? (place.storeId ? \"pending\" : null)", "const status = raw === null ? (null)", "waiting is the default status"],
  ["drop each entry's details link", N, reviewPages, "const details = place.storeId ?", "const details = false ?", "the details link"],
  ["send an entry's decision back to the queue", N, reviewPages, "return back.startsWith(`${place.base}/${id}?`)", "return false && back.startsWith(`${place.base}/${id}?`)", "/decide answered 303"],
  ["undo leaves the hours decided", N, decisions, "setStatus([s.id], \"pending\", decision.id)", "setStatus([s.id], s.status, decision.id)", "the morning waits again"],
  ["show a store's queue to another store's manager", D, views, "if (!(await this.#scope.covers(actorId, orgId, storeId)))\n                return { kind: \"refused\", code: \"forbidden\" };", "if (false)\n                return { kind: \"refused\", code: \"forbidden\" };", "managerA /store/"],
  ["open an entry to anyone", D, views, "if (!(await this.#scope.covers(actorId, orgId, store)))\n            return undefined;", "if (false)\n            return undefined;", "managerA /store/"],
  ["open another store's entry from this store", D, views, "storeIds: [store], sessionIds: [sessionId.toLowerCase()]", "sessionIds: [sessionId.toLowerCase()]", ": 200"],
  ["open an entry on any day", D, views, "\n            range: { from: date, to: date }, limit: 1 }, employerDecisionView);", "\n            range: { from: \"2000-01-01\", to: \"2100-12-31\" }, limit: 1 }, employerDecisionView);", ": 200"],
  ["let a store manager decide any store's hours", D, decisions, "if (actor.managed.has(storeId))\n            return true;", "if (actor.managed.size > 0)\n            return true;", "managerA /store/"],
  ["take a request post on the approvals screen", D, reviewPages, "(screen === \"review\" && action !== undefined && action !== \"decide\")", "(false)", ": 400"],
  ["let an entry's page take a post", D, reviewPages, "if (entry) {\n            if (req.method !== \"GET\") {", "if (entry) {\n            if (false) {", ": 200"],
  ["accept a cross-site decision", D, reviewPages, "\n        if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "\n        if (false)", "a cross-site post"],
  ["switch the work lane on when it is left unset", O, wiring, "if (value === undefined || value === \"false\")\n        return false;", "if (value === undefined || value === \"false\")\n        return true;", "manager /store/"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern, expected) {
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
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
// Harness check: a fixture that fails in setup (the suite's own hours step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(out.kind, \"added\", key);", "assert.equal(out.kind, \"unadded\", key);", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} work store approvals acceptance mutations killed\n`);
