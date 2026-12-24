import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, runDatabaseName, ownedRun, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic evidence for migrations 0597 (pay_transfer_lines indexed by transfer_id) and 0598 (each line's recorded
// hourly rate stored): each mutation rewrites a
// migration (read from packages/db/migrations by the built runner) or a built transfer reads store in place, the
// named test must fail by its pinned assertion, and the file is restored before the next. This shows the suite would
// notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the pay lines index mutations");
const migration = new URL("../migrations/0597_pay_transfer_lines_by_transfer.sql", import.meta.url);
const rate = new URL("../migrations/0598_pay_transfer_lines_recorded_hourly_rate.sql", import.meta.url);
const reads = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const finance = new URL("../dist/billing/postgres-finance-transfer-reads.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-pay-lines-by-transfer.test.js", import.meta.url));
const I = "PAY_LINES_INDEX", P = "PAY_LINES_PLANS", W = "WRONG_HOURLY_ONE_PASS", F = "PAY_TRANSFERS_PAGE_FIRST", S = "WRONG_HOURLY_STORED_RATE";
const INDEX = "CREATE INDEX pay_transfer_lines_by_transfer ON pay_transfer_lines(transfer_id);";
const mutations = [
  ["leave the index out", I, migration, INDEX, "SELECT 1;", "pay_transfer_lines_by_transfer"],
  ["leave the index out, as the lists see it", P, migration, INDEX, "SELECT 1;", "never a sequential scan of pay lines"],
  ["index the lines by person instead", P, migration, INDEX, "CREATE INDEX pay_transfer_lines_by_transfer ON pay_transfer_lines(person_id);", "never a sequential scan of pay lines"],
  ["count a transfer's lines through an expression the index cannot serve", P, reads,
    "(SELECT count(*)::int FROM pay_transfer_lines l WHERE l.transfer_id = t.id)", "(SELECT count(*)::int FROM pay_transfer_lines l WHERE l.transfer_id || '' = t.id)",
    "the transfer is the index condition"],
  ["look up each line's current contract on its own", W, finance,
    "  JOIN (SELECT DISTINCT ON (c.candidate_principal_id, lower(c.store_id))", "  JOIN LATERAL (SELECT DISTINCT ON (c.candidate_principal_id, lower(c.store_id))",
    "contracts are read in one pass, never once per line", ["WHERE c.pay_model = 'hourly' AND c.status = 'active'", "WHERE c.candidate_principal_id = l.person_id AND lower(c.store_id) = l.store_id::text AND c.pay_model = 'hourly' AND c.status = 'active'"]],
  ["count every transfer up to the page, as LIMIT and OFFSET on the whole list did", F, finance,
    "${NEWEST_FIRST} LIMIT $3 OFFSET $4)\n        ${NEWEST_FIRST}`", "${NEWEST_FIRST})\n        ${NEWEST_FIRST} LIMIT $3 OFFSET $4`",
    "lines are read for the page's transfers only"],
  ["read every line's rate out of its calculation again", S, finance,
    'const RECORDED_RATE = "l.recorded_hourly_rate";',
    "const RECORDED_RATE = `CASE WHEN l.calculation #>> '{input,rate,payModel}' = 'hourly' AND l.calculation #>> '{input,rate,candidateHourlyRate}' ~ '^[0-9]{1,9}([.][0-9]{1,3})?$' THEN (l.calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,3) END`;",
    "the statement never reads a line's calculation"],
  ["store the rate with two decimals", S, rate, "THEN (calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,3) END) STORED;",
    "THEN (calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,2) END) STORED;", "the stored rate is the line's recorded rate, by the rule"],
  ["store a rate for lines that are not hourly", S, rate, "CASE WHEN calculation #>> '{input,rate,payModel}' = 'hourly'\n    AND",
    "CASE WHEN true\n    AND", "the stored rate is the line's recorded rate, by the rule"],
  ["store a rate that is not well-formed", S, rate, "    AND calculation #>> '{input,rate,candidateHourlyRate}' ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'\n",
    "    AND calculation #>> '{input,rate,candidateHourlyRate}' ~ '^ ?[0-9]{1,9}([.][0-9]{1,4})?$'\n", "the stored rate is the line's recorded rate, by the rule"],
];
const PREFIX = "pay_lines_index_", LABEL = "paylines";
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
/** Rewrites `from` to `to` (and, when given, a second `[from, to]` in the same file); each must bind exactly once. */
async function mutate(file, from, to, work, also) {
  const original = await readFile(file, "utf8");
  let text = original;
  for (const [f, t] of [[from, to], ...(also ? [also] : [])]) {
    assert.equal(text.split(f).length - 1, 1, `mutation binds exactly once: ${f}`);
    text = text.replace(f, () => t);
  }
  try { await writeFile(file, text); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 5$/m);
// Harness check: a fixture that fails in setup (before() asserts what cannot be) fails the named test as a
// hook failure. That must not count as a kill.
const control = await mutate(suite, "pool = db.pool;\n    await seedVolume(", "pool = db.pool;\n    assert.equal(pool, null, \"a broken fixture\");\n    await seedVolume(", () => run(P));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, P), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, P).split("\n")[0]}\n`);
// Harness check of the cleanup: a run whose fixture hangs once its database exists is killed at a short timeout. Its
// database must have been created by the run, must be gone after the exact drop, and no process of its group may be left.
const hung = await mutate(suite, "pool = db.pool;", "pool = db.pool; await new Promise(() => { setInterval(() => undefined, 1_000); });", async () => {
  const database = runDatabaseName(PREFIX, LABEL);
  let created = false, result;
  try {
    const running = runGroup(args(P), { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, 30_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    while (!ended && !created) { created = await databaseExists(database); if (!created) await new Promise((resolve) => setTimeout(resolve, 200)); }
    result = await running;
  } finally { await dropRunDatabase(database); }
  return { ...result, database, created };
});
assert.equal(hung.created, true, "the hanging run created its database");
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.notEqual(verdict(hung, P), "killed", "a timeout is never counted as a kill");
assert.equal(await databaseExists(hung.database), false, "the hanging run's database is dropped");
process.stdout.write(`CONTROL a hanging run is stopped, reaped and its database dropped: ${verdict(hung, P).split("\n")[0]}\n`);
await assertDropSparesNeighbours(PREFIX, LABEL);
process.stdout.write("CONTROL the exact drop spares a neighbouring database and idle sessions that named the target\n");

for (const [name, pattern, file, from, to, expected, also] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern), also);
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 5$/m, "the restored suite runs all five tests");
process.stdout.write(`${mutations.length}/${mutations.length} pay lines index mutations killed\n`);
