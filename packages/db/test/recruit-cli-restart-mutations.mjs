import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Recruit import restart safety through the operator CLI (`m4 recruit`, postgres-import-recruit-cli-restart). Each
// mutation rewrites one built module in place (the CLI or the recruit import store), the named journey must fail by its
// own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The planners and the chain have their own mutants (recruit-chain-dry-run-mutations,
// recruit-chain-restart-mutations, recruit-cli-dry-run-mutations); these target what a restart depends on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit CLI restart mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const cli = built("tools/legacy-import/src/m4-cli.js");
// The CLI loads the store through the workspace package (@studenthub/db/recruit), built into packages/db/dist.
const store = new URL("../dist/recruit/import-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-recruit-cli-restart.test.js");
const suite = fileURLToPath(suiteUrl);
const PARTIAL = "RECRUIT_RESTART_PARTIAL", KILLED = "RECRUIT_RESTART_KILLED", STALE = "RECRUIT_RESTART_STALE";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // A failed run names its cause and every slice it could not confirm.
  ["a lost writer is reported as a plain write failure", "run 1 ends failed with writerLost", KILLED, cli,
    [['return fail(await target.stillHeld() ? "recruit.write" : "m4.writerLost");', 'return fail("recruit.write");']]],
  ["a failed run lists no unconfirmed slice", "every slice listed as unconfirmed, in write order", PARTIAL, cli,
    [["    trackOrder(RECRUIT_SLICES);\n", "\n"]]],
  // Only one writer, and one receipt per invocation name.
  ["recruit goes on when the writer lock is held elsewhere", "a held writer lock refuses before any write", STALE, cli,
    [['    if (!await target.recruitReady())\n        return refuse("schema");\n    if (!await target.claimWriter())\n        return refuse("writerBusy");\n',
      '    if (!await target.recruitReady())\n        return refuse("schema");\n    await target.claimWriter();\n']]],
  ["a used invocation name runs again", "a reused invocation name is refused", STALE, cli,
    [["if (!claimInvocation(dir, invocation)) {", "if (false && !claimInvocation(dir, invocation)) {"]]],
  // The re-run takes what committed as unchanged and converges on the twin.
  ["a committed invitation is a conflict on the re-run", "the plain re-run with a fresh invocation completes", PARTIAL, store,
    [['const { rows: held } = await client.query("SELECT legacy_digest FROM recruit_invitations WHERE legacy_invitation_uuid = $1", [row.legacyUuid]);\n                if (held[0]) {\n                    if (held[0].legacy_digest === row.digest)',
      'const { rows: held } = await client.query("SELECT legacy_digest FROM recruit_invitations WHERE legacy_invitation_uuid = $1", [row.legacyUuid]);\n                if (held[0]) {\n                    if (false)']]],
  // Receipts carry counts and codes only.
  ["the receipt names the legacy invitations", "carries no legacy uuid, person, text or legacy time", STALE, cli,
    [["unaccounted: outcome.unaccounted, evaluationsHeld", "unaccounted: { ...outcome.unaccounted, ...Object.fromEntries(sources.invitations.map((r) => [String(r.invitation_uuid), 0])) }, evaluationsHeld"]]],
];
/**
 * One child run of the suite under a fresh run name. The suite names every database it makes `rcrs_<run name>_...` and
 * drops each in its after hook, which a child killed by the timeout never runs; so whatever is left under this child's
 * run name afterwards is its own and is dropped here. Databases with any other name are never touched.
 */
async function run(pattern) {
  const runName = `r${randomBytes(5).toString("hex")}`;
  try {
    // The suite file runs as the child itself (not under `--test`, which would run it in a grandchild that outlives a
    // killed runner and could still make a database after the drop below). Its tests run one at a time, in order.
    return spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite],
      { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL", env: { ...process.env, RECRUIT_RESTART_RUN: runName } });
  } finally { await dropRunDatabases(runName); }
}
async function dropRunDatabases(runName) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // A SIGKILL can land while the child's CREATE DATABASE is running on the server; that statement would still commit
    // after the sweep below. So first end every backend still creating a database under this run's name, and wait
    // until none is left (the child is gone, so no new one can start), then sweep.
    const creating = `CREATE DATABASE "rcrs\\_${runName}\\_%`;
    let left = 1;
    for (let i = 0; i < 200 && left > 0; i++) {
      // Each such backend is ended; one whose CREATE already finished (an idle backend still lists its last statement)
      // is ended too, which is harmless: its database is in pg_database and the sweep drops it.
      const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [creating]);
      left = rowCount;
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (left > 0) throw new Error(`a CREATE DATABASE for run ${runName} did not end`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`rcrs\\_${runName}\\_%`]);
    for (const { datname } of rows) await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  } finally { await client.end(); }
}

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
  if (!new RegExp(`^not ok \\d+ - ${pattern}:`).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
async function mutate(file, edits, work) {
  const original = await readFile(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name).
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a world that fails to set up (the operator org cannot be made) fails the named journey with a plain
// error, not an assertion. That must not count as a kill.
const control = await mutate(suiteUrl, [["await pool.query(\"INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)\", [OPERATOR]);", 'throw new Error("control: setup fails");']],
  () => run(PARTIAL));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, PARTIAL, "run 1 ends failed"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, PARTIAL, "run 1 ends failed").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs every journey");
process.stdout.write(`${mutations.length}/${mutations.length} recruit CLI restart mutations killed\n`);
