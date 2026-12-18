import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane G-02 synthetic acceptance: the store manager confirm from the Access page when something changed between
// the review and the confirm (a pause, an expired review, a removed store, a deleted company), on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own assertion
// with the pinned message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the store changed acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/access/admin-access.js");
const grant = built("packages/access/src/store-grant.js");
const change = built("packages/access/src/grant-change.js");
// The grants store as @studenthub/db resolves it (the package's own dist), not dist/packages/db/src.
const store = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-access-store-changed-acceptance.test.js"));
const JOURNEYS = ["STORE_CHANGED_ACCEPT_PAUSED", "STORE_CHANGED_ACCEPT_EXPIRED", "STORE_CHANGED_ACCEPT_STORE_REMOVED", "STORE_CHANGED_ACCEPT_COMPANY_DELETED"];
const mutations = [
  ["a paused person is given store access", "paused: status", "STORE_CHANGED_ACCEPT_PAUSED", grant,
    'return snapshot.paused ? refuse("paused") :', 'return false ? refuse("paused") :'],
  ["a resumed pause still counts", "resumed: a fresh review is offered", "STORE_CHANGED_ACCEPT_PAUSED", store,
    '// this read is final.\n        const paused = await db.query("SELECT 1 FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL"',
    '// this read is final.\n        const paused = await db.query("SELECT 1 FROM account_pauses WHERE principal_id = $1"'],
  ["a review lasts 10 minutes", "within 15 minutes: the review applies", "STORE_CHANGED_ACCEPT_EXPIRED", change,
    "GRANT_TOKEN_TTL_MS = 15 * 60 * 1000;", "GRANT_TOKEN_TTL_MS = 10 * 60 * 1000;"],
  ["a removed store is still offered", "store removed: status", "STORE_CHANGED_ACCEPT_STORE_REMOVED", store,
    'row.status === "active" && await organizationLive(db, row.org_id, lock)', "await organizationLive(db, row.org_id, lock)"],
  ["a deleted company's store is still offered", "company deleted: status", "STORE_CHANGED_ACCEPT_COMPANY_DELETED", store,
    'row.status === "active" && await organizationLive(db, row.org_id, lock)', 'row.status === "active"'],
  ["the removed store's reason is not shown", "store removed: the reason shown", "STORE_CHANGED_ACCEPT_STORE_REMOVED", page,
    'unknown_store: "This store was removed, or its company was deleted.",', 'unknown_store: "Not available.",'],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });

/**
 * The #934 classifier, with the expected message pinned. A mutant counts as killed only when the child ran and exited
 * normally with status 1, exactly one test failed, that failure is the named test's own assertion (its TAP record says
 * `failureType: 'testCodeFailure'`, `code: 'ERR_ASSERTION'`, `name: 'AssertionError'`), and its error line is the
 * assertion this mutant targets. A setup or hook failure, a timeout, a signal, a spawn error, another test's failure or
 * another assertion is not a kill.
 */
function verdict(result, pattern, expected) {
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
  // The error value is one quoted line, or a YAML block scalar (`error: |-`) whose lines are indented further.
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith("  error: "));
  if (at < 0) return "no error line for the failure";
  const head = lines[at].slice("  error: ".length);
  let error = head;
  if (/^[|>]-?$/.test(head)) {
    const body = [];
    for (let index = at + 1; index < end && lines[index].startsWith("    "); index++) body.push(lines[index].trim());
    error = body.join(" ");
  }
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));', 'throw new Error("control: setup fails");', () => run("STORE_CHANGED_ACCEPT_PAUSED"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "STORE_CHANGED_ACCEPT_PAUSED", "paused: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "STORE_CHANGED_ACCEPT_PAUSED", "paused: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} store changed acceptance mutations killed\n`);
