import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, runDatabaseName, ownedRun, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic evidence for M-5 finance history reconciled to legacy totals: legacy's raw rows totalled by legacy's reader
// rules (@studenthub/billing, packages/billing/dist) against the read model totalled back from PostgreSQL
// (@studenthub/db/billing, packages/db/dist). Each mutation rewrites one built module in place, the named test must
// fail by its pinned assertion, and the module is restored before the next. This shows the suite would notice each
// fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the legacy pay totals acceptance mutations");
const oracle = new URL("../../billing/dist/legacy-pay-totals.js", import.meta.url);
const reader = new URL("../dist/billing/postgres-legacy-pay-totals.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-legacy-pay-totals-acceptance.test.js", import.meta.url));
const M = "PAY_TOTALS_MATCH", G = "PAY_TOTALS_GAPS_NAMED", D = "PAY_TOTALS_DRIFT";
const mutations = [
  ["count a deleted line", M, oracle, "excluded.lines++;\n            continue;", "excluded.lines++;", "a deleted line is out and a complete sub-company's line is settled"],
  ["read 10.25 as 10.025", M, oracle, "DECIMAL.exec(s);\n    return m ? BigInt(m[1]) * 1000n + BigInt((m[2] ?? \"\").padEnd(3, \"0\"))",
    "DECIMAL.exec(s);\n    return m ? BigInt(m[1]) * 1000n + BigInt((m[2] ?? \"\").padStart(3, \"0\"))", "a deleted line is out and a complete sub-company's line is settled"],
  ["settle a sub-company's line whatever its child's status", M, oracle, "governs.get(`${owner}:${companyId}`) === true", "true",
    "a sub-company's line is not settled while its child transfer is still distributing"],
  ["settle a line on a transfer that is not complete", M, oracle, "paid && p.status === \"complete\" &&", "paid &&", "nothing on a distributing transfer is settled"],
  ["lose a line that names a sub-company's child", M, oracle, "viaChild !== undefined && parents.has(viaChild) ? viaChild : undefined", "undefined",
    "one deleted transfer and one deleted line are not history; one line names no transfer"],
  ["ignore the importer's held list", M, oracle, "(held.has(`lht:${t.legacyTransferId}`) ?", "(false ?", "no unexplained difference"],
  ["fail to name a draft", G, oracle, "p.status === \"draft\" ? \"draft\"", "false ? \"draft\"", "each gap by reason, with its transfers, lines and amounts"],
  ["fail to name a cancelled transfer", G, oracle, "p.status === \"cancelled\" ? \"cancelled\"", "false ? \"cancelled\"", "each gap by reason, with its transfers, lines and amounts"],
  ["fail to see another currency", G, oracle, "p.currency !== \"KWD\" || !a.lineCurrencyOk ? \"currency_not_kwd\"", "false ? \"currency_not_kwd\"",
    "each gap by reason, with its transfers, lines and amounts"],
  ["fail to see totals that are not the sum of the lines", G, oracle, "p.total !== sum.candidate || p.companyTotal !== sum.company ? \"totals_differ\"",
    "false ? \"totals_differ\"", "each gap by reason, with its transfers, lines and amounts"],
  ["compare without the settled sum", D, oracle, " && expected.settledCandidate === s.stored.settledCandidate", "", "a stored settled sum that alone differs is unexplained"],
  ["crash on an impossible date", D, oracle, "Number.isFinite(t) && ", "", "an impossible date is an unreadable row, never a crash"],
  ["read a status named like an object property", D, oracle, "Object.hasOwn(STATUS_NAMES, s) ? STATUS_NAMES[s] : \"unknown\"", "STATUS_NAMES[s] ?? \"unknown\"",
    "a status named like an object property is unknown"],
  ["count a deleted line without an id as unusable", D, oracle, "if (deleted === true) {\n            excluded.lines++;", "if (deleted === true && id) {\n            excluded.lines++;",
    "a deleted line without a usable id is excluded, not unusable"],
  ["report clean with rows that have no usable id", D, oracle, " && legacy.unusable.transfers === 0 && legacy.unusable.lines === 0", "", "a transfer without a usable id is never clean"],
  ["let an unreadable stored row match", D, oracle, "!s.unreadable && ", "", "a key whose only stored row is unreadable never matches"],
  ["cap a stored total at 15 digits", D, oracle, "const TOTAL = /^([0-9]+)", "const TOTAL = /^([0-9]{1,15})", "a stored total of 10^15 or more still reads"],
  ["settle every stored line", M, reader, " FILTER (WHERE l.settled)", "", "the read model's totals: a sub-company's line on its parent"],
  ["put the company side in the stored settled sum", M, reader, "COALESCE(sum(l.candidate_total) FILTER", "COALESCE(sum(l.company_total) FILTER",
    "the read model's totals: a sub-company's line on its parent"],
  ["read an organization mapped to two companies as one", D, reader, "CASE WHEN count(*) = 1 THEN min(legacy_id) END", "min(legacy_id)",
    "an organization mapped to two legacy companies reads as no company"],
];
const PREFIX = "pay_totals_acceptance_", LABEL = "paytotals";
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
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a map row that is not
// there, so before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "[{ t: 0, m: 0 }]", "[{ t: 0, m: 1 }]", () => run(M));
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
process.stdout.write(`${mutations.length}/${mutations.length} legacy pay totals acceptance mutations killed\n`);
