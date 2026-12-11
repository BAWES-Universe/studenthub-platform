import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-11 (a company's work review) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion (and, where pinned, by that exact
// assertion), and the module is restored before the next. This shows the journey would notice each fault; it is not
// release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work company review acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const views = built("packages/work/src/views.js");
const decisions = built("packages/work/src/decisions.js");
const reviewPages = built("apps/gateway/src/work/review-pages.js");
const wiring = built("apps/gateway/src/wiring/work.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-company-review-acceptance.test.js"));
const N = "WORK_COMPANY_REVIEW_ACCEPT_NORMAL", D = "WORK_COMPANY_REVIEW_ACCEPT_DENIED", O = "WORK_COMPANY_REVIEW_ACCEPT_OFF";
const mutations = [
  ["let a self-scoped grant reach the sub-company", N, views, "includeSubtree: reach === \"subtree\" }, employerDecisionView)", "includeSubtree: true }, employerDecisionView)", "Kids Corner never shows"],
  ["show a store manager every shop of the company", N, views, "includeSubtree: false, storeIds: managed }", "includeSubtree: false }", "Badr K never shows"],
  ["ignore the shop filter", N, reviewPages, "place.storeId ?? (query.get(\"store\") || undefined)", "place.storeId", "only Avenues"],
  ["store a rejection as an approval", N, decisions, "status: input.decision === \"approve\" ? \"approved\" : \"rejected\"", "status: \"approved\"", "both decisions stored as posted, by the owner"],
  ["keep every note private", N, decisions, "const notePublic = visibility === true || visibility === \"true\" || visibility === \"on\";", "const notePublic = false;", "both decisions stored as posted, by the owner"],
  ["undo leaves the hours decided", N, decisions, "setStatus([s.id], \"pending\", decision.id)", "setStatus([s.id], s.status, decision.id)", "the afternoon waits again"],
  ["drop the filters on the way back", N, reviewPages, "if (value === place.base || value.startsWith(`${place.base}?`))", "if (value === place.base)", "/organization/P/work/decide answered 303"],
  ["open the review to anyone", D, views, "if (reach !== \"none\")\n            return this.#page", "if (true)\n            return this.#page", "ownerQ /organization/P/work"],
  ["let anyone decide any hours", D, decisions, "return isStaffFor(actor.grants, orgId, ancestors) || isCompanyFor(actor.grants, orgId, ancestors);", "return true;", "owner /organization/P/work/decide: 303"],
  // With the service's range check gone, the rating reaches the database, whose own check then fails the post with a 503
  // where the page must answer its 400 refusal.
  ["accept a rating out of range", D, decisions, "value < 1 || value > 5", "value < 1", "owner /organization/P/work/decide: 503"],
  ["let a signed-out visitor through", D, reviewPages, "if (!actor) {", "if (false) {", "null /organization/P/work"],
  ["accept a cross-site decision", D, reviewPages, "\n        if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "\n        if (false)", "a cross-site post"],
  ["switch the work lane on when it is left unset", O, wiring, "if (value === undefined || value === \"false\")\n        return false;", "if (value === undefined || value === \"false\")\n        return true;", "owner /organization/P/work"],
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
process.stdout.write(`${mutations.length}/${mutations.length} work company review acceptance mutations killed\n`);
