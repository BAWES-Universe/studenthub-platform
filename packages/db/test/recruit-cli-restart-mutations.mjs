import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { dropRecordedDatabases, readRunLedger } from "./helpers/run-database-ledger.mjs";

// Recruit import restart safety through the operator CLI (`m4 recruit`, postgres-import-recruit-cli-restart). Each
// mutation rewrites one built module in place (the CLI or the recruit import store), the named journey must fail by its
// own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The planners and the chain have their own mutants (recruit-chain-dry-run-mutations,
// recruit-chain-restart-mutations, recruit-cli-dry-run-mutations); these target what a restart depends on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit CLI restart mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(built("packages/db/test/helpers/pay-aware-fixture-reset.js"));
  try { assertDisposableFixturePool({ options: { connectionString: process.env.DATABASE_URL } }); } catch (error) {
    throw new Error(`the recruit CLI restart mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
/**
 * Positive ownership: a run drops only the databases its own ledger records. Before each CREATE the suite appends
 * `INTENT <name>` to the run's ledger file, and right after the CREATE commits it appends `CREATED <name>`
 * (RECRUIT_RESTART_LEDGER, set only by this harness). A sweep drops exactly the recorded, well-formed names of its run,
 * quoted as identifiers (helpers/run-database-ledger.mjs). A name with no record (even one under the run's prefix), a
 * malformed line, and an intent whose CREATE may have committed without its record are left untouched and reported.
 */
const LEDGER_DIR = mkdtempSync(join(tmpdir(), "rcrs-ledger-"));
// Removed only after a clean end (0, or 130/143 from a clean stop). On any other exit a cleanup may have failed, so the
// ledgers stay as the record of what the runs made, and their directory is named for whoever follows up.
process.on("exit", (code) => {
  if ([0, 130, 143].includes(code)) rmSync(LEDGER_DIR, { recursive: true, force: true });
  else process.stderr.write(`LEDGERS KEPT ${LEDGER_DIR}\n`);
});
const ledgerOf = (runName) => join(LEDGER_DIR, `${runName}.ledger`);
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
 * One child run of the suite under a fresh run name. The suite names every database it makes `rcrs_<run name>_...`,
 * records each in the run's ledger, and drops each in its after hook, which a child killed by the timeout never runs; so
 * what the ledger records as created is dropped here, by its exact name. Nothing else is ever touched.
 */
async function run(pattern) {
  const runName = `r${randomBytes(5).toString("hex")}`;
  try {
    // The suite file runs as the child itself (not under `--test`, which would run it in a grandchild that outlives a
    // killed runner and could still make a database after the drop below). Its tests run one at a time, in order.
    return spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite],
      { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL", env: { ...process.env, RECRUIT_RESTART_RUN: runName, RECRUIT_RESTART_LEDGER: ledgerOf(runName) } });
  } finally { await dropRunDatabases(runName); }
}
/** A run's ledger, checked against the run's own naming (`rcrs_<run>_<label>_<pid>_<12 hex>`, at most 63 characters). */
const readLedger = (runName) => readRunLedger(ledgerOf(runName), new RegExp(`^rcrs_${runName}_[a-z0-9]{1,12}_[0-9]{1,10}_[0-9a-f]{12}$`));
/** Drops exactly the databases one run's ledger records as created; anything ambiguous is left untouched and named. */
async function dropRunDatabases(runName) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  const ledger = readLedger(runName);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return await dropRecordedDatabases(client, ledger, `rcrs_${runName}_`); } finally { await client.end(); }
}
/**
 * Ownership control: a sweep drops only what its run's ledger records as created. Under one fresh run name: own
 * (intended and recorded), unowned (the run's prefix and shape, no record), uncommitted (an intent whose database exists
 * with no record that its CREATE committed), orphan (a record with no intent) and an injection-shaped line naming
 * another database. Only own is dropped, and the sweep fails naming each ambiguous entry. Every fixture is dropped by
 * its exact name afterwards, whatever happened.
 */
async function ownershipControl() {
  const runName = `r${randomBytes(5).toString("hex")}`, name = (n) => `rcrs_${runName}_ctl_${n}_${randomBytes(6).toString("hex")}`;
  const own = name(1), unowned = name(2), uncommitted = name(3), orphan = name(5), target = name(6);
  const validRun = `r${randomBytes(5).toString("hex")}`, vname = (t, n) => `rcrs_${t}_ctl_${n}_${randomBytes(6).toString("hex")}`, validOwn = vname(validRun, 7), validStray = vname(validRun, 8);
  const first = [own, unowned, uncommitted, orphan, target], fixtures = [...first, validOwn, validStray];
  const bad = `CREATED ${name(4)}" WITH (FORCE); DROP DATABASE "${target}`;
  writeFileSync(ledgerOf(runName), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    for (const d of first) await client.query(`CREATE DATABASE ${client.escapeIdentifier(d)}`);
    await assert.rejects(dropRunDatabases(runName), (error) => {
      assert.ok(error.message.includes(`${uncommitted} has no record that its CREATE committed, so it is left untouched`), "the uncommitted intent is reported");
      assert.ok(error.message.includes(`ledger line ${JSON.stringify(bad)} rejected`), "the malformed line is reported");
      assert.ok(error.message.includes(`ledger line ${JSON.stringify(`CREATED ${orphan}`)} rejected`), "a record with no intent before it is reported");
      assert.ok(error.message.includes(`${unowned} is under the run's prefix with no ledger record, so it is left untouched`), "the unrecorded database under the run's prefix is reported");
      return true;
    }, "a sweep with ambiguous entries fails, naming each");
    const left = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [first])).rows.map((r) => r.datname);
    assert.deepEqual(left, [unowned, uncommitted, orphan, target].sort(), "the sweep dropped only its recorded database; the unrecorded one under its own prefix survives");
    // An otherwise valid ledger: the run's own recorded database is dropped, and an unrecorded one under its exact prefix
    // is still reported by name and left in place (the sweep does not pass silently).
    writeFileSync(ledgerOf(validRun), [`INTENT ${validOwn}`, `CREATED ${validOwn}`, ""].join("\n"));
    for (const d of [validOwn, validStray]) { await client.query(`CREATE DATABASE ${client.escapeIdentifier(d)}`); }
    await assert.rejects(dropRunDatabases(validRun), (error) => {
      assert.equal(error.message, `${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "a valid ledger's sweep names the unrecorded database, and only it");
      return true;
    }, "a sweep that finds an unrecorded database under its prefix fails");
    const validLeft = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]])).rows.map((r) => r.datname);
    assert.deepEqual(validLeft, [validStray], "with a valid ledger, the recorded database is dropped and the unrecorded one survives");
  } finally {
    for (const d of fixtures) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(d)} WITH (FORCE)`);
    await client.end();
    for (const r of [runName, validRun]) rmSync(ledgerOf(r), { force: true });
  }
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
await ownershipControl();
process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's prefix (with a valid ledger too), an uncommitted intent, a record with no intent and a malformed line are left untouched and reported\n");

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
