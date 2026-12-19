import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

// M-1 contact promotion restart safety through the operator CLI (`m4 promote`, postgres-import-promote-restart). Each
// mutation rewrites one built module in place (the CLI or the contact promotion store), the named journey must fail by
// its own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is
// restored before the next. These target what a restart depends on: the failure code and partial counts of a failed run,
// the one-writer lock, one receipt per invocation name, a re-run that takes up only the people still pending, and
// receipts that carry counts and codes only.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the promote restart mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const cli = built("tools/legacy-import/src/m4-cli.js");
// The CLI loads the promotion store through the workspace package (@studenthub/db/import), built into packages/db/dist.
const store = new URL("../dist/import/person-contact-promotion.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-promote-restart.test.js");
const suite = fileURLToPath(suiteUrl);
const PARTIAL = "PROMOTE_RESTART_PARTIAL", KILLED = "PROMOTE_RESTART_KILLED", STALE = "PROMOTE_RESTART_STALE";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // A failed run names its cause and counts the people promoted before it.
  ["a lost writer is reported as a plain promotion failure", "run 1 ends failed with writerLost", KILLED, cli,
    [['const code = target.lost() ? "m4.writerLost" : error instanceof ContactPromotionError', 'const code = error instanceof ContactPromotionError']]],
  ["a failed run counts nobody", "the failed receipt counts the two people promoted before it", PARTIAL, cli,
    [['publish("failed", code, counts);', 'publish("failed", code, { promoted: 0, skipped: {}, phone: {}, handle: {}, civilId: {}, email: {} });']]],
  // Only one writer, and one receipt per invocation name.
  ["promote goes on when the writer lock is held elsewhere", "a held writer lock refuses before any promotion", STALE, cli,
    [['    if (!await target.claimWriter())\n        return refuse("writerBusy");\n    // Under the writer lock, so no write can change the staged set',
      '    await target.claimWriter();\n    // Under the writer lock, so no write can change the staged set']]],
  ["a used invocation name runs again", "a reused invocation name is refused", STALE, cli,
    [["if (!claimInvocation(dir, invocation)) {", "if (false && !claimInvocation(dir, invocation)) {"]]],
  // The re-run takes up only the people a promotion does not hold yet.
  ["pending lists people already promoted", "the re-run takes up no person a promotion already holds", PARTIAL, store,
    [["WHERE NOT EXISTS (SELECT 1 FROM legacy_contact_promotions p WHERE p.principal_id = l.principal_id)", "WHERE TRUE"]]],
  // Receipts carry counts and codes only.
  ["the receipt names the legacy candidates", "carries no legacy id, person, value or address", STALE, cli,
    [["    bump(counts.email, result.outcomes.email);\n}", "    bump(counts.email, result.outcomes.email);\n    bump(counts.handle, String(result.legacyId));\n}"]]],
];
/**
 * An interrupted run (SIGINT or SIGTERM) must not leave a built module mutated or a database behind (the pattern of
 * comms-webhooks-acceptance-mutations.mjs).
 * - The handler runs only between turns of the event loop. A mutant is armed and written in one turn: its restore is
 *   registered before the bytes change and the write is synchronous, so the handler sees either the original module or
 *   the mutant with its restore armed, never a write still in flight.
 * - The handler first sets `stopping` and puts the mutated module back (synchronously). Every step of the harness checks
 *   `stopping` before it starts anything new (a mutant, a child), so nothing starts after the signal.
 * - It then waits for the work already under way (every run and mutant is tracked): each stops at its next check and
 *   sweeps its run's databases in its finally. A cleanup that fails is recorded, never swallowed.
 * - Acknowledging the signal is not the same as a clean stop. Before it reports clean, the handler verifies the cleanup:
 *   no cleanup failed, the armed module holds its original bytes again, and the server has no database left under any
 *   of this process's run names. Then it exits 130 (SIGINT) or 143 (SIGTERM). Otherwise it prints what failed and exits 1.
 * - A signal that arrives while spawnSync blocks is handled as soon as the child has ended (killed at its timeout at the
 *   latest).
 * A copy of this harness that the outer controls start is owned whole (see `ownedHarness`): its process group, the built
 * modules' original bytes and its run scope. So a copy the outer timeout kills, mid-suite and unable to clean up after
 * itself, still leaves no process, no mutated module and no database behind.
 * PROMOTE_MUT_SCOPE (set only by `ownedHarness`) is `r` and four hex digits: every run name of that copy starts with it.
 * PROMOTE_MUT_INTERRUPT (set only by the interruption controls below, for a child copy of this harness) makes the run
 * send itself SIGTERM at one point: `write` (just before the mutant is written) or `child` (just before a suite child
 * starts); `none` runs the first mutant with no signal (the timeout control). PROMOTE_MUT_FAIL_SWEEP (the cleanup-failure control only) makes a run's sweep fail, so the control can show
 * that such a stop is reported as failed.
 */
const INTERRUPT = process.env.PROMOTE_MUT_INTERRUPT;
const SCOPE = process.env.PROMOTE_MUT_SCOPE;
if (SCOPE !== undefined && !/^r[0-9a-f]{4}$/.test(SCOPE)) throw new Error("PROMOTE_MUT_SCOPE is not a harness scope");
const pending = { stopping: false, restore: undefined, armed: undefined, active: new Set(), failures: [], runNames: new Set(), groups: new Set() };
class Stopped extends Error {}
/** One or more cleanup steps that failed, each named. */
class CleanupError extends Error { constructor(failures, detail = {}) { super(`cleanup failed: ${failures.join("; ")}`); this.failures = failures; Object.assign(this, detail); } }
const checkpoint = () => { if (pending.stopping) throw new Stopped("the harness is stopping (interrupted)"); };
const interruptAt = (point) => { if (INTERRUPT === point) process.kill(process.pid, "SIGTERM"); };
const recorded = new WeakSet();
/** Tracks work so the handler can wait for it; any failure but the stop itself is recorded for the handler's verdict. */
const track = (promise) => {
  pending.active.add(promise);
  promise.then(() => pending.active.delete(promise), (error) => {
    // An error passes up through every tracked caller (a run inside a mutant); it is recorded once.
    if (!(error instanceof Stopped) && !recorded.has(error)) recorded.add(error), pending.failures.push(...(error instanceof CleanupError ? error.failures : [`${error?.message ?? error}`]));
    pending.active.delete(promise);
  });
  return promise;
};
async function stop(signal) {
  if (pending.stopping) return;
  pending.stopping = true;
  process.stdout.write(`SIGNAL ${signal} acknowledged: stopping\n`);
  const armed = pending.armed;
  try { pending.restore?.(); } catch (error) { pending.failures.push(`restore of ${armed?.file.pathname}: ${error.message}`); }
  // An owned harness copy is ended with its whole process group; its owner then restores and sweeps (tracked work).
  for (const group of pending.groups) killGroup(group);
  while (pending.active.size) await Promise.allSettled([...pending.active]);
  // Verify, not assume: the module holds its original bytes, and nothing of this process's runs is left on the server.
  try {
    if (armed && readFileSync(armed.file, "utf8") !== armed.original) pending.failures.push(`${armed.file.pathname} is still mutated`);
    const left = (await harnessDatabases()).filter((name) => [...pending.runNames].some((run) => name.startsWith(`prrs_${run}`)));
    if (left.length) pending.failures.push(`databases left: ${left.join(", ")}`);
  } catch (error) { pending.failures.push(`cleanup check: ${error.message}`); }
  if (pending.failures.length) {
    process.stdout.write(`CLEANUP FAILED after ${signal}: ${pending.failures.join("; ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`CLEANUP verified after ${signal}: built modules restored, run databases dropped\n`);
  process.exit(signal === "SIGINT" ? 130 : 143);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void stop(signal); });

/**
 * One child run of the suite under a fresh run name. The suite names every database it makes `prrs_<run name>_...` and
 * drops each in its after hook, which a child killed by the timeout never runs; so whatever is left under this child's
 * run name afterwards is its own and is dropped here. Databases with any other name are never touched.
 */
function run(pattern) { return track(runOnce(pattern)); }
async function runOnce(pattern) {
  checkpoint();
  const runName = SCOPE ? `${SCOPE}${randomBytes(3).toString("hex")}` : `r${randomBytes(5).toString("hex")}`;
  pending.runNames.add(runName);
  try {
    interruptAt("child");
    if (INTERRUPT) process.stdout.write(`CHILD ${runName} starts\n`);
    // The suite file runs as the child itself (not under `--test`, which would run it in a grandchild that outlives a
    // killed runner and could still make a database after the drop below). Its tests run one at a time, in order.
    const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite],
      { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL", env: { ...process.env, PROMOTE_RESTART_RUN: runName } });
    checkpoint();
    return result;
  } finally {
    // The sweep always runs; its failure is named and raised (and recorded by track), never swallowed.
    try {
      await dropRunDatabases(runName);
      // The control's failure comes after the sweep's own awaits, as a real failure would, so a pending signal has had its turn.
      if (process.env.PROMOTE_MUT_FAIL_SWEEP) throw new Error("control: the sweep fails");
    } catch (error) { throw new CleanupError([`sweep of run ${runName}: ${error.message}`]); }
  }
}
/** Drops every database under a run name (`r` and ten hex digits) or a harness scope (`r` and four), and nothing else. */
async function dropRunDatabases(runName) {
  if (!/^r(?:[0-9a-f]{4}|[0-9a-f]{10})$/.test(runName)) throw new Error(`not a harness run name or scope: ${runName}`);
  const tail = runName.length === 11 ? "\\_" : "";
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // A SIGKILL can land while the child's CREATE DATABASE is running on the server; that statement would still commit
    // after the sweep below. So first end every backend still creating a database under this run's name, and wait
    // until none is left (the child is gone, so no new one can start), then sweep.
    const creating = `CREATE DATABASE "prrs\\_${runName}${tail}%`;
    let left = 1;
    for (let i = 0; i < 200 && left > 0; i++) {
      // Each such backend is ended; one whose CREATE already finished (an idle backend still lists its last statement)
      // is ended too, which is harmless: its database is in pg_database and the sweep drops it.
      const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [creating]);
      left = rowCount;
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (left > 0) throw new Error(`a CREATE DATABASE for run ${runName} did not end`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`prrs\\_${runName}${tail}%`]);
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
function mutate(file, edits, work) { return track(mutateOnce(file, edits, work)); }
async function mutateOnce(file, edits, work) {
  checkpoint();
  const original = readFileSync(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  // Armed and written in one turn (see the handler): the restore first, then the synchronous write.
  pending.armed = { file, original };
  pending.restore = () => writeFileSync(file, original);
  try {
    interruptAt("write");
    writeFileSync(file, changed);
    // Give a signal that came during the write its turn before any work starts; the check then refuses to start it.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    checkpoint();
    return await work();
  } finally { writeFileSync(file, original); pending.restore = undefined; pending.armed = undefined; }
}
const sha = (url) => createHash("sha256").update(readFileSync(url)).digest("hex");
/** Databases on the server under any harness run name. */
async function harnessDatabases() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'prrs\\_%' ORDER BY 1")).rows.map((r) => r.datname);
  } finally { await client.end(); }
}
const harnessFiles = [cli, store, suiteUrl];
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
function killGroup(pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
/**
 * Runs a copy of this harness that this process owns whole:
 * - its process group: the copy is started detached, as the leader of a group of its own, and the suite child it starts
 *   with spawnSync stays in that group; at the timeout (or, with `killMidSuite`, as soon as the copy's suite child has a
 *   database of its own, or when this harness is stopping) the whole group gets SIGKILL, and afterwards it must be gone;
 * - the built modules' original bytes, read before it starts: any module that differs afterwards is put back and named;
 * - its run scope: every run name of the copy starts with a scope of its own, and afterwards every database under that
 *   scope is swept.
 * Returns the copy's exit, its output, the modules it left mutated (already restored) and what the sweep dropped.
 */
function ownedHarness(env, { timeoutMs = 600_000, killMidSuite = false, probeFails = false } = {}) { return track(ownedHarnessOnce(env, timeoutMs, killMidSuite, probeFails)); }
async function ownedHarnessOnce(env, timeoutMs, killMidSuite, probeFails) {
  checkpoint();
  const scope = `r${randomBytes(2).toString("hex")}`;
  pending.runNames.add(scope);
  const originals = harnessFiles.map((f) => readFileSync(f));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)],
    { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, PROMOTE_MUT_SCOPE: scope } });
  let stdout = "", stderr = "", timedOut = false, closed = false, deadline;
  const closing = new Promise((resolve) => child.on("close", (status, signal) => { closed = true; resolve({ status, signal }); }));
  child.on("error", () => undefined); // a failed spawn still emits close, and its error is the exit below
  /** Kill and reap the whole group, put back changed modules, sweep the scope; each failure is named. */
  const ownedCleanup = async () => {
    const failures = [];
    let groupGone = true;
    if (child.pid !== undefined) {
      killGroup(child.pid);
      // Reap the copy (bounded), then require its whole group gone before any database is touched.
      await Promise.race([closing, new Promise((r) => setTimeout(r, 5_000))]);
      for (let i = 0; i < 200 && groupAlive(child.pid); i++) await new Promise((r) => setTimeout(r, 25));
      groupGone = !groupAlive(child.pid);
      if (!groupGone) failures.push(`process group ${child.pid} outlived SIGKILL`);
      pending.groups.delete(child.pid);
    }
    const mutatedAtEnd = [];
    harnessFiles.forEach((f, i) => {
      try {
        if (!readFileSync(f).equals(originals[i])) { mutatedAtEnd.push(fileURLToPath(f)); writeFileSync(f, originals[i]); }
      } catch (error) { failures.push(`restore of ${fileURLToPath(f)}: ${error.message}`); }
    });
    const scoped = async () => (await harnessDatabases()).filter((n) => n.startsWith(`prrs_${scope}`));
    let leftAtEnd = [];
    if (groupGone) {
      try {
        leftAtEnd = await scoped();
        await dropRunDatabases(scope);
        const after = await scoped();
        if (after.length) failures.push(`databases left under scope ${scope}: ${after.join(", ")}`);
      } catch (error) { failures.push(`sweep of scope ${scope}: ${error.message}`); }
    }
    return { failures, mutatedAtEnd, leftAtEnd };
  };
  // Ownership starts at the spawn: whatever happens from here (an observation that throws included) is caught, and the
  // cleanup above runs before this function returns or throws.
  let exit, failure;
  try {
    if (child.pid !== undefined) pending.groups.add(child.pid);
    const kill = () => { timedOut = true; if (child.pid !== undefined) killGroup(child.pid); };
    deadline = setTimeout(kill, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    // Mid-suite: the copy has started its suite child and that child has made a database under the copy's scope.
    while (killMidSuite && !closed && !timedOut) {
      if (/^CHILD /m.test(stdout)) {
        // The observation-failure control: the probe throws once the copy's suite child is active.
        if (probeFails) throw new Error("control: the observation fails");
        if ((await harnessDatabases()).some((n) => n.startsWith(`prrs_${scope}`))) { kill(); continue; }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    exit = await closing;
  } catch (error) { failure = error; } finally { clearTimeout(deadline); }
  const cleaned = await ownedCleanup();
  // A cleanup failure is added to the observation's own error, never put in its place.
  if (failure || cleaned.failures.length) {
    const error = new CleanupError([...(failure ? [`${failure.message}`] : []), ...cleaned.failures], { cleaned, failure, scope, pid: child.pid });
    // The observation-failure control expects this error and checks it itself; it is not a harness failure to report.
    if (probeFails) recorded.add(error);
    throw error;
  }
  return { ...exit, timedOut, stdout, stderr, scope, mutatedAtEnd: cleaned.mutatedAtEnd, leftAtEnd: cleaned.leftAtEnd };
}
/**
 * Interruption control: an owned copy of this harness, told to send itself SIGTERM at `point` during its first mutant,
 * must exit 143 having put every built module back byte for byte and left no database of its own (checked before its
 * owner's own restore and sweep).
 */
async function interruptionControl(point) {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ PROMOTE_MUT_INTERRUPT: point });
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `interrupted at ${point}: exits 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, `interrupted at ${point}: the handler acknowledged the signal`);
  assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, `interrupted at ${point}: the cleanup was verified`);
  assert.equal(/^CHILD /m.test(child.stdout), point === "child", `interrupted at ${point}: ${point === "child" ? "the suite child had started" : "no suite child started after the signal"}`);
  assert.deepEqual([child.mutatedAtEnd, child.leftAtEnd], [[], []], `interrupted at ${point}: the copy itself restored every module and dropped its databases`);
  assert.deepEqual(harnessFiles.map(sha), before, `interrupted at ${point}: every built module is byte-identical to before`);
  process.stdout.write(`CONTROL interrupted at ${point}: exit 143, built modules unchanged, no database left\n`);
}
/**
 * Timeout-path control: an owned copy runs its first mutant with no signal, and its owner kills the whole process group
 * as soon as the copy's suite child has a database of its own, while the mutant is written and the suite is mid-journey. The
 * copy cannot clean up; its owner must: the group is gone, the module it left mutated is put back, and its scope's
 * databases are dropped.
 */
async function timeoutControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ PROMOTE_MUT_INTERRUPT: "none" }, { killMidSuite: true });
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `the timeout path: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "the timeout path: the suite child had started");
  assert.doesNotMatch(child.stdout, /^CLEANUP /m, "the timeout path: the copy never ran its own cleanup");
  assert.deepEqual(child.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the timeout path: the copy left its mutant written, and the owner put it back");
  assert.ok(child.leftAtEnd.length > 0, "the timeout path: the killed suite left databases, and the owner swept them");
  assert.deepEqual(harnessFiles.map(sha), before, "the timeout path: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`prrs_${child.scope}`)), [], "the timeout path: nothing is left under the copy's scope");
  process.stdout.write(`CONTROL a copy killed mid-suite: process group gone, ${child.mutatedAtEnd.length} module restored, ${child.leftAtEnd.length} database(s) swept by its owner\n`);
}

/**
 * Observation-failure control: the owner's watch of a copy throws while the copy's suite child is active (first mutant
 * written). The owner must still kill and reap the whole group, put the module back and sweep the scope, and its error
 * must name the failed observation and nothing else.
 */
async function observationControl() {
  const before = harnessFiles.map(sha);
  const error = await ownedHarness({ PROMOTE_MUT_INTERRUPT: "none" }, { killMidSuite: true, probeFails: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `the observation fails: the owner reports an error (${error})`);
  assert.deepEqual(error.failures, ["control: the observation fails"], "the observation fails: the error names it, and the cleanup itself had no failure");
  assert.equal(groupAlive(error.pid), false, "the observation fails: the copy's whole process group is gone");
  assert.deepEqual(error.cleaned.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the observation fails: the copy's written mutant was put back by its owner");
  assert.deepEqual(harnessFiles.map(sha), before, "the observation fails: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`prrs_${error.scope}`)), [], "the observation fails: nothing is left under the copy's scope");
  process.stdout.write("CONTROL an observation that throws mid-suite: process group gone, module restored, scope swept by the owner\n");
}

async function main() {
if (INTERRUPT) {
  assert.ok(["write", "child", "none"].includes(INTERRUPT), `PROMOTE_MUT_INTERRUPT must be write, child or none, not ${INTERRUPT}`);
  const [, , pattern, file, edits] = mutations[0];
  await mutate(file, edits, () => run(pattern));
  throw new Error(`the run was not interrupted at ${INTERRUPT}`);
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
const control = await mutate(suiteUrl, [["await db.pool.query(\"INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)\", [OPERATOR]);", 'throw new Error("control: setup fails");']],
  () => run(PARTIAL));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, PARTIAL, "run 1 ends failed"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, PARTIAL, "run 1 ends failed").split("\n")[0]}\n`);

// Interruption controls: a signal while the mutant is written, and while a suite child runs.
for (const point of ["write", "child"]) await interruptionControl(point);
// Timeout-path control: a copy killed with its suite mid-journey is cleaned up by its owner.
await timeoutControl();
// Observation-failure control: the owner's own watch throws while the copy's suite child is active.
await observationControl();
// Cleanup-failure control: the run's sweep fails during an interruption. The stop must be reported as failed (exit 1, a
// line naming the failed sweep), never as a clean interruption.
{
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ PROMOTE_MUT_INTERRUPT: "child", PROMOTE_MUT_FAIL_SWEEP: "1" });
  const started = /^CHILD (r[0-9a-f]{10}) starts$/m.exec(child.stdout)?.[1];
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `a failed sweep: exits 1, not 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, "a failed sweep: the signal is acknowledged");
  assert.doesNotMatch(child.stdout, /^CLEANUP verified/m, "a failed sweep: the cleanup is not reported as verified");
  assert.match(child.stdout, new RegExp(`^CLEANUP FAILED after SIGTERM: sweep of run ${started}: control: the sweep fails$`, "m"),
    "a failed sweep: the line names the run whose sweep failed");
  assert.deepEqual(child.mutatedAtEnd, [], "a failed sweep: the copy itself restored the built modules");
  assert.deepEqual(harnessFiles.map(sha), before, "a failed sweep: the built modules are byte-identical to before");
  process.stdout.write("CONTROL a sweep that fails during an interruption is reported as failed (exit 1), not as clean\n");
}

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs every journey");
process.stdout.write(`${mutations.length}/${mutations.length} promote restart mutations killed\n`);
}
main().catch((error) => {
  // Once stopping, the handler owns the exit; any other failure is the harness's own.
  if (pending.stopping) return;
  console.error(error);
  process.exit(1);
});
