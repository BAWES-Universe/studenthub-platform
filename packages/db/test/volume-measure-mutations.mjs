import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, runDatabaseName, ownedRun, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic evidence for the X-5 volume tools (tools/volume, built to dist/tools/volume): the seeder, the timing
// harness and the report. Each mutation rewrites one built module in place, the named test must fail by its pinned
// assertion, and the module is restored before the next. This shows the suite would notice each fault; it is not the
// measurement (that is the tool's own run) and not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the volume tools mutations");
const seed = new URL("../../../dist/tools/volume/src/seed.js", import.meta.url);
const measure = new URL("../../../dist/tools/volume/src/measure.js", import.meta.url);
const report = new URL("../../../dist/tools/volume/src/run.js", import.meta.url);
const plan = new URL("../../../dist/tools/volume/src/plan.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-volume-measure.test.js", import.meta.url));
const S = "VOLUME_SEED", O = "VOLUME_ORPHANS", M = "VOLUME_MEASURE", L = "VOLUME_LOCAL_ONLY", F = "VOLUME_PLAN_FLOOR", C = "VOLUME_SAMPLE_COUNTS";
const mutations = [
  ["seed a database that already has rows", S, seed, "if (empty.n !== 0)\n", "if (false)\n", "a second seed is refused"],
  ["give the heavy person's sessions to someone else", S, seed, "CASE WHEN g <= ${H} THEN 1 ELSE", "CASE WHEN g <= ${H} THEN 2 ELSE", "the heavy person's sessions"],
  ["write a person's name without Synthetic", S, seed, "SELECT 'Synthetic ' || initcap(", "SELECT 'Seeded ' || initcap(", "every person's name is synthetic"],
  ["leave legacy transfer totals at zero", S, seed, "UPDATE legacy_pay_history_transfers h SET candidate_total = a.c, company_total = a.k", "UPDATE legacy_pay_history_transfers h SET candidate_total = 0, company_total = 0",
    "legacy transfer totals are their lines'"],
  ["record one rate on every line", S, seed, "THEN '1.000' ELSE '1.250' END", "THEN '1.250' ELSE '1.250' END", "some lines record another hourly rate"],
  ["miss a single orphan", O, seed, "if (r.n > 0)\n            orphans.push", "if (r.n > 1)\n            orphans.push", "the broken foreign key, and only it, is named"],
  ["leave the statement timer in place", M, measure, "timer.restore();", "", "the statement timer is removed afterwards"],
  ["report a table's rows off by one", M, measure, "SELECT count(*)::int AS n FROM ${t}", "SELECT count(*)::int + 1 AS n FROM ${t}", "workspace: grants rows"],
  ["stop a spent budget after one sample", M, measure, "if (i + 1 >= 3 && ", "if (", "a spent budget stops at three samples"],
  ["read a refusal page as the page", M, measure, "/<h1[^>]*>([\\s\\S]*?)<\\/h1>/", "/<title[^>]*>([\\s\\S]*?)<\\/title>/", "the page itself answered"],
  ["flag only pages past the slow mark", M, report, "x.p95Ms >= SLOW_MS ? \"SLOW\"", "x.p95Ms > SLOW_MS ? \"SLOW\"", "a p95 at the slow mark is flagged SLOW, and only it"],
  ["run against any server", L, report, "if (!LOCAL_HOSTS.includes(host))", "if (false)", "refusing DATABASE_URL host"],
  ["follow a host query parameter elsewhere", L, report, "if (k === \"hostaddr\" || (k === \"host\" && !value.startsWith(\"/\")))", "if (k === \"hostaddr\")", "a host query parameter is refused"],
  ["compare an IPv6 host with its brackets", L, report, ".replace(/^\\[(.*)\\]$/, \"$1\")", "", "[::1]:5432/synthetic is local"],
  ["leave the seeder's grants out of the inventory", S, plan, "grants: STAFF_GRANTS, ", "", "the inventory counts the operator's three grants"],
  ["plan decisions out of the pending sessions", F, plan, "contracts + Math.max(base.decisions, base.heavySessions)", "Math.max(base.decisions, base.heavySessions + contracts)", "sessions leave 15 decisions room"],
  ["time a refused answer as a sample", M, measure, "if (r.ok)\n", "if (true)\n", "a refused answer is a failure, not a sample"],
  ["measure with zero samples", C, measure, "iterations >= 1)", "iterations >= 0)", "the run refuses iterations 0"],
  ["take a fractional warmup", C, measure, "if (!(Number.isSafeInteger(warmup) && warmup >= 0))", "if (!(warmup >= 0))", "the run refuses warmup 0.5"],
  ["check the counts only after creating the database", C, report, "    assertSampleCounts({ iterations, warmup });\n", "", "the run refuses iterations 0"],
  ["plan the scale only after creating the database", C, report, "    const plan = legacyVolumePlan(scale);\n    const name", "    const name", "the run refuses a too-small scale before connecting"],
  ["report a failing page as ok", M, report, "x.failures ? `FAILED", "false ? `FAILED", "a failing page is flagged FAILED"],
];
const PREFIX = "volume_measure_", LABEL = "volume";
const args = (pattern) => ["--test", "--test-reporter=tap", "--test-concurrency=1", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite];
/**
 * One run of the suite, or of one named test. The harness names the run's database before it spawns, the runner gets a
 * process group of its own (killed and reaped on the timeout), and the database is dropped by that exact name in
 * finally: for the baseline, the controls, every mutant and the restored run.
 */
const run = (pattern, timeoutMs = 300_000) => ownedRun({ prefix: PREFIX, label: LABEL, args: args(pattern), timeoutMs });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error carrying the mutant's pinned text. A setup or hook failure, a timeout, a signal, a spawn error or any
 * other failure is not a kill.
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 6$/m);
// Harness check: a fixture that fails in setup (before() asserts a seed time that cannot be) fails the named test as a
// hook failure. That must not count as a kill.
const control = await mutate(suite, "seconds = seeded.seconds;", "seconds = seeded.seconds; assert.equal(seconds, -1, \"a broken fixture\");", () => run(M));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, M), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, M).split("\n")[0]}\n`);
// Harness check of the cleanup: a run whose fixture hangs once its database exists is killed at a short timeout. Its
// database must have been created by the run, must be gone after the exact drop, and no process of its group may be left.
const hung = await mutate(suite, "pool = db.pool;", "pool = db.pool; await new Promise(() => { setInterval(() => undefined, 1_000); });", async () => {
  const database = runDatabaseName(PREFIX, LABEL);
  let created = false, result;
  try {
    const running = runGroup(args(M), { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, 30_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    while (!ended && !created) { created = await databaseExists(database); if (!created) await new Promise((resolve) => setTimeout(resolve, 200)); }
    result = await running;
  } finally { await dropRunDatabase(database); }
  return { ...result, database, created };
});
assert.equal(hung.created, true, "the hanging run created its database");
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.notEqual(verdict(hung, M), "killed", "a timeout is never counted as a kill");
assert.equal(await databaseExists(hung.database), false, "the hanging run's database is dropped");
process.stdout.write(`CONTROL a hanging run is stopped, reaped and its database dropped: ${verdict(hung, M).split("\n")[0]}\n`);
await assertDropSparesNeighbours(PREFIX, LABEL);
process.stdout.write("CONTROL the exact drop spares a neighbouring database and idle sessions that named the target\n");

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 6$/m, "the restored suite runs all six tests");
process.stdout.write(`${mutations.length}/${mutations.length} volume tools mutations killed\n`);
