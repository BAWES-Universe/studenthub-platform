import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, runDatabaseName, ownedRun, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic evidence for M-5 candidate hours reconciled to legacy totals: legacy's raw working-hour rows as legacy's
// readers sum them (packages/work, through the root build) against the imported sessions totalled back from PostgreSQL
// (@studenthub/db/work, packages/db/dist). Each mutation rewrites one built module in place, the named test must fail
// by its pinned assertion, and the module is restored before the next. This shows the suite would notice each fault;
// it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the legacy hours totals acceptance mutations");
const oracle = new URL("../../../dist/packages/work/src/legacy-hours-totals.js", import.meta.url);
const reader = new URL("../dist/postgres-work-legacy-hours-totals.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-legacy-hours-totals-acceptance.test.js", import.meta.url));
const M = "HOURS_MATCH", G = "HOURS_GAPS_NAMED", D = "HOURS_DRIFT";
const GAPS = "each gap by reason, with its rows and seconds";
const mutations = [
  ["read a null total_time as the session's time", M, oracle, "legacySeconds: total ?? 0", "legacySeconds: total ?? timeSeconds ?? 0", "a null total_time adds nothing to legacy's sum"],
  ["read legacy's Kuwait times as UTC", M, oracle, "((h - 3) * 3600", "(h * 3600", "a session is in its start's Kuwait month"],
  ["ignore the importer's held list", M, oracle, "(held.has(r.legacyRef) ?", "(false ?", "no unexplained difference"],
  ["drop the total_time adjustment", M, oracle, "s.adjust += r.legacySeconds - r.timeSeconds;", "", "no unexplained difference"],
  ["fail to name an open session", G, oracle, ": openEnd ? \"open_session\"", ": false ? \"open_session\"", GAPS],
  ["fail to see an unlinked candidate", G, oracle, "!links.has(candidate) ? \"no_person\"", "false ? \"no_person\"", GAPS],
  ["fail to see an unmapped store", G, oracle, "!stores.has(store) ? \"no_store\"", "false ? \"no_store\"", GAPS],
  ["fail to see an id two rows share", G, oracle, "(seen.get(uuid) ?? 0) > 1 ? \"duplicate_ref\"", "false ? \"duplicate_ref\"", GAPS],
  ["report clean with a row whose key cannot be read", G, oracle, " && legacy.unusable === 0", "", "a row without a readable key is never clean"],
  ["accept year 0000", D, oracle, "if (y === 0 || mo < 1", "if (mo < 1", "a start in year 0000 is unusable"],
  ["read year 0050 as 1950", D, oracle, "day.setUTCFullYear(y, mo - 1, d);", "day.setTime(Date.UTC(y, mo - 1, d));",
    "year 0050 is read as written, and a total_time past the 32-bit column is a bad row"],
  ["accept any safe total_time", D, oracle, " && n >= -2_147_483_648 && n <= 2_147_483_647 ? n", " ? n",
    "year 0050 is read as written, and a total_time past the 32-bit column is a bad row"],
  ["compare session counts only", D, oracle, " && expected.seconds === s.stored[1]", "", "a minute missing from the stored seconds alone is unexplained"],
  ["count hours logged in StudentHub as legacy's", M, reader, "s.source = 'import' AND ", "", "the stored hours: start to end"],
  ["read a store mapped from two legacy stores as one", D, reader, "CASE WHEN count(*) = 1 THEN min(legacy_id) END AS legacy_id FROM legacy_id_maps",
    "min(legacy_id) AS legacy_id FROM legacy_id_maps", "an ambiguous store map is never clean"],
];
const PREFIX = "hour_totals_acceptance_", LABEL = "hourtotals";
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a session that is not
// there, so before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "[{ s: 0, m: 0 }]", "[{ s: 1, m: 0 }]", () => run(M));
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
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} legacy hours totals acceptance mutations killed\n`);
