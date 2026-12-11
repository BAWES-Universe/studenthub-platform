import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for M-04 (a store's assignment changes) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion (and, where pinned, by that exact
// assertion), and the module is restored before the next. This shows the journey would notice each fault; it is not
// release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work store changes acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const placement = built("packages/work/src/placement.js");
const reviewPages = built("apps/gateway/src/work/review-pages.js");
const wiring = built("apps/gateway/src/wiring/work.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-store-changes-acceptance.test.js"));
const N = "WORK_STORE_CHANGES_ACCEPT_NORMAL", D = "WORK_STORE_CHANGES_ACCEPT_DENIED", O = "WORK_STORE_CHANGES_ACCEPT_OFF";
const mutations = [
  ["list every store's requests on a store's page", N, reviewPages, "requestsFor(actor, place.orgId, { storeId: place.storeId })", "requestsFor(actor, place.orgId, {})", "Kim N never shows"],
  ["offer a cancel button on answered requests", N, reviewPages, "r.status === \"pending\" ? `<form", "true ? `<form", "Badr's request, declined"],
  ["hide StudentHub's answer", N, reviewPages, "${r.decisionReason ? ", "${false ? ", "Badr's request, declined"],
  ["record the company's owner as the requester", N, placement, "requestedBy: actorId,", "requestedBy: \"owner\",", "Rana's request stored as posted"],
  ["take a second waiting request for the same person", N, placement, "(await tx.insertRequest(request)) === \"duplicate_pending\"", "(await tx.insertRequest(request)) === \"never\"", "/request: 303"],
  ["show a sibling store's requests to its manager", D, placement, "if (storeIds.length === 0)\n                return undefined;", "if (storeIds.length === 0)\n                storeIds = [storeId];", "managerA /store/"],
  ["give a sibling store's manager an empty page", D, placement, "if (storeIds.length === 0)\n                return undefined;", "if (storeIds.length === 0)\n                return [];", "managerA /store/"],
  ["let any company ask for people at any store", D, placement, "|| await this.#manages(actorId, store)))", "|| true))", "ownerQ /store/"],
  ["let a store manager cancel any store's request", D, placement, "await this.#manages(actorId, store) : staff;", "true : staff;", "/cancel: 303"],
  ["cancel an answered request", D, placement, "if (request.status !== \"pending\")\n                return { kind: \"refused\", code: \"request_not_pending\" };", "if (false)\n                return { kind: \"refused\", code: \"request_not_pending\" };", "/cancel: 303"],
  ["take a decide post on the assignment changes screen", D, reviewPages, "(screen === \"changes\" && action === \"decide\")", "(false)", "/decide: 400"],
  ["accept a cross-site request", D, reviewPages, "\n        if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "\n        if (false)", "a cross-site post"],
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
// Harness check: a fixture that fails in setup (the suite's own request step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(badr.kind, \"requested\");", "assert.equal(badr.kind, \"unrequested\");", () => run(N));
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
process.stdout.write(`${mutations.length}/${mutations.length} work store changes acceptance mutations killed\n`);
