import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// A-23 webhooks admin page (postgres-comms-webhooks-acceptance), through the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named acceptance test must fail by its own assertion with the pinned message
// (the assertion this mutant targets, not any other), and the module is restored before the next. The pin is a
// distinctive part of the assertion's own error text and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-23 webhooks acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const http = built("apps/gateway/src/comms/webhooks-http.js");
const service = built("packages/comms/src/webhooks.js");
// What @studenthub/db/comms resolves to.
const store = new URL("../dist/comms/postgres-webhooks-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-comms-webhooks-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-comms-webhooks-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, from the journey's own test( on, that
// holds it. Every SQL mutant keeps each bind parameter in use.
const CREATE_CASE = "assert.deepEqual([res.status, alert(res.text)], [400, esc(message)], `create with ${label}: refused with its message`);";
const mutations = [
  ["the service lets operator staff manage webhooks", { error: "operator staff read: the same not found", at: "assert.deepEqual([res.status, res.text], [404, expected.text], `${label} ${what}: the same not found`);" }, "WEBHOOKS_ACCEPT_DENIED", service,
    [["async mayManage(viewer) { return this.#authority.isAdmin(viewer); }", "async mayManage(viewer) { return Boolean(viewer); }"]]],
  ["a write from another origin is taken", { error: "admin, another origin, create: forbidden", at: "assert.deepEqual([res.status, parsed(res.text)], [403, { status: \"forbidden\" }], `admin, ${label}, ${what}: forbidden`);" }, "WEBHOOKS_ACCEPT_DENIED", http,
    [["if (!req.headers.origin || !origin || req.headers.origin !== origin || ", "if (!req.headers.origin || !origin || "]]],
  ["a private address is taken as an endpoint", { error: "create with an endpoint on a private address: refused with its message", at: CREATE_CASE }, "WEBHOOKS_ACCEPT_CREATE", service,
    [['if (isIP(host.replace(/^\\[|\\]$/g, "")) !== 0 && !isPublicAddress(host))', 'if (isIP(host.replace(/^\\[|\\]$/g, "")) !== 0 && !isPublicAddress(host) && false)']]],
  ["the method is not normalized", { error: "create: back to the page", at: 'assert.deepEqual([made.status, made.location], [303, PATH], "create: back to the page");' }, "WEBHOOKS_ACCEPT_CREATE", service,
    [["input.method.trim().toUpperCase()", "input.method.trim()"]]],
  ["an edit ignores the version its form was made from", { error: "old edit form: a conflict with the stale message", at: "assert.deepEqual([stale.status, alert(stale.text)], [409, esc(MESSAGE.stale)]" }, "WEBHOOKS_ACCEPT_EDIT_REMOVE", store,
    [["WHERE id = $1 AND version = $2 AND removed_at IS NULL`, [id, version, values.event", "WHERE id = $1 AND $2::int IS NOT NULL AND removed_at IS NULL`, [id, version, values.event"]]],
  ["a stale form is answered 400, not 409", { error: "old edit form: a conflict with the stale message", at: "assert.deepEqual([stale.status, alert(stale.text)], [409, esc(MESSAGE.stale)]" }, "WEBHOOKS_ACCEPT_EDIT_REMOVE", http,
    [['const status = result.refused === "stale" ? 409 : 400;', "const status = 400;"]]],
  ["a removal does not record who removed it", { error: "remove: kept, never deleted", at: "assert.deepEqual(await stored(moved), [{ ...editedRow, version: 3, removed_by_principal_id: admin.id" }, "WEBHOOKS_ACCEPT_EDIT_REMOVE", store,
    [["removed_at = $3, removed_by_principal_id = $4, updated_by_principal_id = $4", "removed_at = $3, updated_by_principal_id = $4"]]],
  ["a test call is queued with no signing key", { error: "no key: a test call is refused", at: "assert.deepEqual([refused.status, alert(refused.text)], [400, esc(MESSAGE.not_sending)]" }, "WEBHOOKS_ACCEPT_TEST_CALL", service,
    [['if (!this.#master)\n            return { refused: "not_sending" };', 'if (!this.#master && false)\n            return { refused: "not_sending" };']]],
  ["a removed webhook can be test-called", { error: "test of a removed webhook: refused with its message", at: "assert.deepEqual([res.status, alert(res.text)], [400, esc(message)], `test of ${label}: refused with its message`);" }, "WEBHOOKS_ACCEPT_TEST_CALL", store,
    [["FROM hook WHERE removed_at IS NULL RETURNING id", "FROM hook RETURNING id"]]],
  ["a test call is answered 200, not 201", { error: "test as JSON: created", at: 'assert.deepEqual([viaJson.status, answer.status, /^[0-9a-f-]{36}$/.test(answer.delivery)], [201, "ok", true]' }, "WEBHOOKS_ACCEPT_TEST_CALL", http,
    [['form.action === "create" || form.action === "test" ? 201 : 200', 'form.action === "create" ? 201 : 200']]],
  ["the call log loses the test mark", { error: "json: both calls in the log", at: "assert.deepEqual(log.map((d) => [d.event, d.status, d.attempts, d.lastResult, d.test, d.webhookId])" }, "WEBHOOKS_ACCEPT_TEST_CALL", store,
    [["(d.queued_by_principal_id IS NOT NULL OR d.event_key LIKE 'test:%') AS test,", "false AS test,"]]],
  ["a removed webhook keeps its signing key", { error: "json: a removed webhook has no signing key", at: 'assert.equal((await jsonFor(call)).signingKeys[id], undefined, "json: a removed webhook has no signing key");' }, "WEBHOOKS_ACCEPT_TEST_CALL", service,
    [["webhooks.filter(w => !w.removed).map(w => [w.id, webhookKey(master, w.id)", "webhooks.map(w => [w.id, webhookKey(master, w.id)"]]],
];
/**
 * An interrupted run (SIGINT or SIGTERM) must not leave a built module mutated or a database behind.
 * - The handler runs only between turns of the event loop. A mutant is armed and written in one turn: its restore is
 *   registered before the bytes change and the write is synchronous, so the handler sees either the original module or
 *   the mutant with its restore armed, never a write still in flight.
 * - The handler first sets `stopping` and puts the mutated module back (synchronously). Every step of the harness checks
 *   `stopping` before it starts anything new (a mutant, a run's database, a child), so nothing starts after the signal.
 * - It then waits for the work already under way (every run, mutant and control is tracked): each stops at its next
 *   check and drops its own databases in its finally. A cleanup that fails is recorded, never swallowed.
 * - Acknowledging the signal is not the same as a clean stop. Before it reports clean, the handler verifies the cleanup:
 *   no cleanup failed, the armed module holds its original bytes again, and the server has no database left of this
 *   process's runs or their suites. Then it exits 130 (SIGINT) or 143 (SIGTERM). Otherwise it prints what failed and
 *   exits 1.
 * - A signal that arrives while spawnSync blocks is handled as soon as the child has ended (killed at its timeout at the latest).
 * WEBHOOKS_MUT_INTERRUPT (set only by the interruption controls below, for a child copy of this harness) makes the run
 * send itself SIGTERM at one point: `write` (just before the mutant is written), `create` (just before a run's database
 * is created), `child` (just before a suite child starts) or `snapshot` (in a nested control, while the parent takes
 * its database snapshot before it would start the nested copy). WEBHOOKS_MUT_FAIL_DROP (the cleanup-failure control only)
 * makes a run's database drop fail, so the control can show that such a stop is reported as failed.
 */
const INTERRUPT = process.env.WEBHOOKS_MUT_INTERRUPT;
const pending = { stopping: false, restore: undefined, armed: undefined, active: new Set(), failures: [], runNames: new Set(), nestedPids: new Set() };
class Stopped extends Error {}
/** One or more cleanup steps that failed, each named. */
class CleanupError extends Error { constructor(failures) { super(`cleanup failed: ${failures.join("; ")}`); this.failures = failures; } }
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
  while (pending.active.size) await Promise.allSettled([...pending.active]);
  // Verify, not assume: the module holds its original bytes, and nothing of this process's runs is left on the server.
  try {
    if (armed && readFileSync(armed.file, "utf8") !== armed.original) pending.failures.push(`${armed.file.pathname} is still mutated`);
    // This process's runs, the nested harness copies the controls started (by their pids), and every suite run name seen.
    const left = (await harnessDatabases()).filter((name) => [process.pid, ...pending.nestedPids].some((pid) => name.startsWith(`webhooks_mut_run_${pid}_`))
      || [...pending.runNames].some((run) => name.startsWith(`webhooks_acceptance_${run}_`)));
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
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite itself already makes its own database
 * from the one it is given; giving each child a fresh base as well keeps every run, and so every verdict, independent of
 * earlier runs.
 */
function run(pattern) { return track(runOnce(pattern)); }
async function runOnce(pattern) {
  checkpoint();
  // The helper hands over its drop as soon as it can; it is kept and called from the finally, so a migration or setup
  // failure, or an interruption, leaves no database behind either.
  let drop, runName;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    interruptAt("create");
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "webhooks_mut_"); } finally { console.log = log; }
    checkpoint();
    // A fresh run name for this child: the suite names its own database after it, so only that database is this
    // child's, whatever else runs against the same server.
    runName = `r${randomBytes(5).toString("hex")}`;
    pending.runNames.add(runName);
    interruptAt("child");
    if (INTERRUPT) process.stdout.write(`CHILD ${runName} starts\n`);
    // The suite file is the child itself, not a `node --test` runner over it: a runner killed by the timeout can leave
    // the file running in a grandchild that goes on writing (and creating databases) after the cleanup below. The
    // child is killed with SIGKILL, so nothing of it outlives spawnSync, and only then are its databases dropped.
    const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
      { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL", env: { ...process.env, DATABASE_URL: db.url, WEBHOOKS_ACCEPT_RUN: runName } });
    checkpoint();
    return result;
  } finally {
    // Both steps always run; each failure is named and raised (and recorded by track), never swallowed.
    const failures = [];
    if (runName) try { await dropRunDatabases(runName); } catch (error) { failures.push(`sweep of run ${runName}: ${error.message}`); }
    if (drop) {
      try {
        if (process.env.WEBHOOKS_MUT_FAIL_DROP) throw new Error("control: the drop fails");
        await drop();
      } catch (error) { failures.push(`drop of the run database: ${error.message}`); }
    }
    if (failures.length) throw new CleanupError(failures);
  }
}
/**
 * The suite drops its own database in its after hook, which a child killed by the timeout never runs. Its database is
 * named `webhooks_acceptance_<run name>_<pid>_<random>`, and the run name is this child's alone, so whatever is
 * left under it is that child's and is dropped here. Another runner's databases carry other run names and are never
 * touched.
 */
async function dropRunDatabases(runName, url = process.env.DATABASE_URL, options = {}) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  await sweepDatabases(`webhooks_acceptance_${runName}_`, `run ${runName}`, url, options);
}
/** Drops every database whose name starts with `prefix`, after its CREATE DATABASE statements have ended (see above). */
async function sweepDatabases(prefix, label, url = process.env.DATABASE_URL, { waitSteps = 100, settleSteps = 50, terminate = (client, pid) => client.query("SELECT pg_terminate_backend($1)", [pid]) } = {}) {
  if (!/^webhooks_(acceptance|mut_run)_[a-z0-9_]+_$/.test(prefix)) throw new Error(`not a harness database prefix: ${prefix}`);
  const like = prefix.replaceAll("_", "\\_");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    // A child killed during its CREATE DATABASE leaves that statement running on the server, and it can still commit
    // after the sweep below has read pg_database. So first let these CREATE DATABASE backends finish (up to 10
    // seconds), then terminate any still running (which rolls the creation back). Only statements that create a
    // database under this prefix are waited for or terminated.
    const creating = `CREATE DATABASE "${like}%`;
    const busy = async () => (await client.query("SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()", [creating])).rows;
    for (let i = 0; i < waitSteps && (await busy()).length; i++) await new Promise((r) => setTimeout(r, 100));
    for (const { pid } of await busy()) await terminate(client, pid);
    for (let i = 0; i < settleSteps && (await busy()).length; i++) await new Promise((r) => setTimeout(r, 100));
    // A creator still running here could commit after the sweep, so cleanup fails loudly rather than looking done.
    const left = await busy();
    if (left.length) throw new Error(`cleanup: ${label} still has ${left.length} CREATE DATABASE backend(s) after termination; its databases were not swept`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${like}%`]);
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
  if (!error.includes(expected.error)) return `the failing assertion is not "${expected.error}": ${error}`;
  // The assertion's own line: the stack (not the test's location) must pass through it.
  const stack = block.slice(block.indexOf("\n  stack: "));
  const frames = [...stack.matchAll(new RegExp(`${SUITE_FILE}:(\\d+):\\d+`, "g"))].map((m) => Number(m[1]));
  const line = lineOf(pattern, expected.at);
  if (!frames.includes(line)) return `the failing assertion is not at suite line ${line} (${expected.at}): frames ${frames.join(", ") || "none"}`;
  return "killed";
}
const builtSuite = (await readFile(suiteUrl, "utf8")).split("\n");
/** The 1-based built suite line that holds `text`: the first from the journey's own test( line on (the built suite keeps
 * several statements on that line). */
function lineOf(pattern, text) {
  const start = builtSuite.findIndex((l) => l.startsWith(`test("${pattern} `));
  assert.ok(start >= 0, `the built suite has ${pattern}`);
  const at = builtSuite.findIndex((l, i) => i >= start && l.includes(text));
  assert.ok(at >= start, `${pattern} has a line with ${text}`);
  return at + 1;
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
/** This harness's databases on the server: its runs' own and their suites'. */
async function harnessDatabases() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'webhooks\\_mut\\_%' OR datname LIKE 'webhooks\\_acceptance\\_%' ORDER BY 1")).rows.map((r) => r.datname);
  } finally { await client.end(); }
}
/**
 * Runs a copy of this harness with `env` (an interruption control) and hands its result to `check`. The parent owns the
 * copy's cleanup, whatever happens, the copy being killed at its 300 s timeout included: in the finally it kills the
 * copy's whole process group (the copy is started detached, so a suite child it started is in that group too), puts
 * back the original bytes of every built module it kept before the start, and sweeps the copy's databases (its runs'
 * by its pid, its suites' by the run names it printed). A cleanup step that fails is named and raised.
 */
function nestedHarness(env, check) { return track(nestedOnce(env, check)); }
async function nestedOnce(env, check) {
  checkpoint();
  const files = [http, service, store, suiteUrl], originals = files.map((file) => readFileSync(file));
  interruptAt("snapshot");
  const databases = await harnessDatabases();
  // The snapshot awaited the server: a signal may have come meanwhile. Check again right before the copy is started,
  // so nothing starts once stopping.
  checkpoint();
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  if (INTERRUPT) process.stdout.write(`NESTED ${child.pid} starts\n`);
  const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  const timer = setTimeout(() => { timedOut = true; killGroup(); }, 300_000);
  try {
    if (child.pid === undefined) throw new Error("the nested harness did not start");
    pending.nestedPids.add(child.pid);
    const [status, signal] = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, sig) => resolve([code, sig])); });
    const result = { status, signal, timedOut, stdout, stderr, pid: child.pid, unchanged: files.map((file, i) => readFileSync(file).equals(originals[i])) };
    await check(result, databases);
    return result;
  } finally {
    clearTimeout(timer);
    const failures = [];
    try { if (child.pid !== undefined) killGroup(); } catch (error) { failures.push(`kill of the nested harness ${child.pid}: ${error.message}`); }
    files.forEach((file, i) => {
      try { if (!readFileSync(file).equals(originals[i])) writeFileSync(file, originals[i]); } catch (error) { failures.push(`restore of ${file.pathname}: ${error.message}`); }
    });
    for (const run of [...stdout.matchAll(/^CHILD (r[0-9a-f]{10}) starts$/gm)].map((m) => m[1])) {
      pending.runNames.add(run);
      try { await dropRunDatabases(run); } catch (error) { failures.push(`sweep of nested run ${run}: ${error.message}`); }
    }
    if (child.pid !== undefined) try { await sweepDatabases(`webhooks_mut_run_${child.pid}_`, `nested harness ${child.pid}`); } catch (error) { failures.push(`sweep of nested harness ${child.pid}: ${error.message}`); }
    if (failures.length) throw new CleanupError(failures);
  }
}
/**
 * Interruption control: a copy of this harness, told to send itself SIGTERM at `point` during its first mutant, must exit
 * 143 having put every built module back byte for byte and left no database of its own.
 */
function interruptionControl(point) {
  return nestedHarness({ WEBHOOKS_MUT_INTERRUPT: point }, async (child, databases) => {
    assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `interrupted at ${point}: exits 143\n${child.stdout}${child.stderr}`);
    assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, `interrupted at ${point}: the handler acknowledged the signal`);
    assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, `interrupted at ${point}: the cleanup was verified`);
    assert.equal(/^CHILD /m.test(child.stdout), point === "child", `interrupted at ${point}: ${point === "child" ? "the suite child had started" : "no suite child started after the signal"}`);
    assert.doesNotMatch(child.stdout, /^NESTED /m, `interrupted at ${point}: no nested harness copy started`);
    assert.deepEqual(child.unchanged, [true, true, true, true], `interrupted at ${point}: every built module is byte-identical to before`);
    assert.deepEqual(await harnessDatabases(), databases, `interrupted at ${point}: no database is left`);
    process.stdout.write(`CONTROL interrupted at ${point}: exit 143, built modules unchanged, no database left\n`);
  });
}

async function main() {
if (INTERRUPT) {
  assert.ok(["write", "create", "child", "snapshot"].includes(INTERRUPT), `WEBHOOKS_MUT_INTERRUPT must be write, create, child or snapshot, not ${INTERRUPT}`);
  // `snapshot`: this copy runs one nested control itself and is interrupted while taking its pre-spawn snapshot.
  if (INTERRUPT === "snapshot") { await interruptionControl("write"); throw new Error("the nested control was not interrupted at its snapshot"); }
  const [, , pattern, file, edits] = mutations[0];
  await mutate(file, edits, () => run(pattern));
  throw new Error(`the run was not interrupted at ${INTERRUPT}`);
}
const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a setup that fails (before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));', 'throw new Error("control: setup fails");']],
  () => run("WEBHOOKS_ACCEPT_CREATE"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "WEBHOOKS_ACCEPT_CREATE", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "WEBHOOKS_ACCEPT_CREATE", { error: "" }).split("\n")[0]}\n`);
// Cleanup check: a run's CREATE DATABASE that termination does not stop must fail the cleanup, never pass for a sweep.
// A SHARE lock on pg_database holds the control run's CREATE DATABASE open, and termination is replaced by a no-op.
await track((async () => {
  checkpoint();
  const controlRun = `r${randomBytes(5).toString("hex")}`;
  const connect = async () => { const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); c.on("error", () => {}); await c.connect(); return c; };
  const holder = await connect(), creator = await connect();
  let creating = Promise.resolve("not started");
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK pg_database IN SHARE MODE");
    creating = creator.query(`CREATE DATABASE "webhooks_acceptance_${controlRun}_control"`).then(() => "committed", (e) => `stopped: ${e.message}`);
    let seen = 0;
    for (let i = 0; i < 50 && !seen; i++) {
      await new Promise((r) => setTimeout(r, 100));
      // The holder is inside its BEGIN, and pg_stat_activity is a snapshot taken at its first read in a transaction:
      // clear it before each count, or a CREATE that starts after the first poll is never seen.
      await holder.query("SELECT pg_stat_clear_snapshot()");
      seen = (await holder.query("SELECT count(*)::int n FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1", [`CREATE DATABASE "webhooks\\_acceptance\\_${controlRun}\\_%`])).rows[0].n;
    }
    assert.equal(seen, 1, "the control run's CREATE DATABASE is waiting");
    await assert.rejects(dropRunDatabases(controlRun, process.env.DATABASE_URL, { waitSteps: 3, settleSteps: 3, terminate: async () => {} }),
      new RegExp(`^Error: cleanup: run ${controlRun} still has 1 CREATE DATABASE backend\\(s\\) after termination`), "a creator that outlives termination fails the cleanup");
    await holder.query("COMMIT");
    assert.equal(await creating, "committed", "released, the control run's CREATE DATABASE commits");
    await dropRunDatabases(controlRun);
    const { rows } = await holder.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`webhooks\\_acceptance\\_${controlRun}\\_%`]);
    assert.deepEqual(rows, [], "then the normal cleanup drops it");
  } finally {
    // Whatever failed above (an interruption included), release the lock, let the control create finish and drop it, so
    // the check leaves nothing.
    await holder.query("ROLLBACK").catch(() => undefined);
    await creating;
    await holder.end().catch(() => undefined); await creator.end().catch(() => undefined);
    // A failed sweep is raised (and recorded), never swallowed.
    try { await dropRunDatabases(controlRun); } catch (error) { throw new CleanupError([`sweep of the cleanup control ${controlRun}: ${error.message}`]); }
  }
  process.stdout.write("CONTROL a CREATE DATABASE that outlives termination fails the cleanup\n");
})());
// Interruption controls: a signal while the mutant is written, while a run's database is created, and while a suite child runs.
// `snapshot`: a copy interrupted while its own nested control takes the pre-spawn database snapshot must start no nested
// copy (no NESTED line) and still stop clean.
for (const point of ["write", "create", "child", "snapshot"]) await interruptionControl(point);
// Cleanup-failure control: the run's database drop fails during an interruption. The stop must be reported as failed
// (exit 1, a line naming the failed drop and the database left), never as a clean interruption. The database it leaves
// is swept by the nested harness's own cleanup (by the copy's pid).
let failedPid;
await nestedHarness({ WEBHOOKS_MUT_INTERRUPT: "child", WEBHOOKS_MUT_FAIL_DROP: "1" }, async (child) => {
  failedPid = child.pid;
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `a failed drop: exits 1, not 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, "a failed drop: the signal is acknowledged");
  assert.doesNotMatch(child.stdout, /^CLEANUP verified/m, "a failed drop: the cleanup is not reported as verified");
  assert.match(child.stdout, new RegExp(`^CLEANUP FAILED after SIGTERM: drop of the run database: control: the drop fails; databases left: webhooks_mut_run_${child.pid}_[0-9a-f]+$`, "m"),
    "a failed drop: the line names the failed drop and the database it left");
  assert.deepEqual(child.unchanged, [true, true, true, true], "a failed drop: the built modules are still restored");
});
assert.deepEqual((await harnessDatabases()).filter((name) => name.startsWith(`webhooks_mut_run_${failedPid}_`)), [], "the failed-drop control leaves nothing once swept");
process.stdout.write("CONTROL a drop that fails during an interruption is reported as failed (exit 1), not as clean\n");

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 4$/m, "the restored suite runs all four tests");
process.stdout.write(`${mutations.length}/${mutations.length} A-23 webhooks acceptance mutations killed\n`);
}
main().catch((error) => {
  // Once stopping, the handler owns the exit; any other failure is the harness's own.
  if (pending.stopping) return;
  console.error(error);
  process.exit(1);
});
