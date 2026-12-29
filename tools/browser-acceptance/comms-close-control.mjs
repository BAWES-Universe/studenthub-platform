/**
 * Negative control for the comms browser runners' cleanup: a browser context whose close() rejects after each case
 * must make the run invalid (valid: false, a cleanupFailure naming the context close) and exit 1. The remaining
 * cleanup must still run: the browser closes (and its close resolves), and the run's own database is dropped.
 *
 * For each runner named on the command line (all six when none is named), it runs that runner as an awaited child
 * with the preload controls/context-close-rejects.mjs, on the same environment as the runner itself (a disposable
 * loopback PostgreSQL, the TLS files). Everything is written to a new `run-…` directory beneath the output folder, one
 * subfolder per runner; nothing already in the output folder is removed. Every runner is controlled even when an
 * earlier one fails, and the control exits 1 if any did. Synthetic control only, not release verification.
 *
 * Env: as the runners, plus COMMS_CLOSE_CONTROL_ARTIFACTS (default artifacts/comms-close-control) and
 * COMMS_CLOSE_CONTROL_DEADLINE_MS (a child's deadline; default 600000, and reports adds its 630 s midnight wait).
 * Usage: node tools/browser-acceptance/comms-close-control.mjs [admin|feed|reports|platform|id-cards|list-exports|self-edit|error-pages|background|civil-id|arabic-profile ...]
 *
 * `--control failure-sets-cookie error-pages` runs the second control instead, for the error pages runner only, under
 * the same supervision: with the preload controls/failure-page-sets-cookie.mjs, every failure response sends the
 * request's own session cookie back unchanged. The run must exit 1 with every case failed on its Set-Cookie check,
 * while the run stays valid (no blocker, no cleanup failure) and its database is dropped.
 *
 * `--control context-close-hangs [runner ...]` runs the third control, for every runner (each bounds its cleanup
 * waits): with the preload controls/context-close-hangs.mjs, every context close never settles. The child gets a 1 s
 * bound (COMMS_BROWSER_CLEANUP_BOUND_MS). The run must exit 1, invalid, with the bounded close named as its cleanup
 * failure, every case itself passed, the browser closed and its database dropped.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

// Each runner: its artifacts variable and the prefix of the databases it creates. A child that runs past its deadline
// is killed with every process of its run, and its database is dropped. The default leaves room for a full run and its
// cleanup. COMMS_CLOSE_CONTROL_DEADLINE_MS (a whole number of milliseconds) replaces it, to exercise the kill path.
const DEADLINE_MS = process.env.COMMS_CLOSE_CONTROL_DEADLINE_MS ? Number(process.env.COMMS_CLOSE_CONTROL_DEADLINE_MS) : 600_000;
assert.ok(Number.isSafeInteger(DEADLINE_MS) && DEADLINE_MS > 0, "COMMS_CLOSE_CONTROL_DEADLINE_MS is a whole number of milliseconds");
const RUNNERS = {
  admin: { artifacts: "COMMS_BROWSER_ARTIFACTS", prefix: "comms_browser_" },
  feed: { artifacts: "COMMS_FEED_BROWSER_ARTIFACTS", prefix: "comms_feed_browser_" },
  // Reports waits for Kuwait midnight to pass when it starts within 10 minutes of it, for up to 630 s (10 minutes plus
  // 30 s), before its cases start. Its deadline adds that wait to the default.
  reports: { artifacts: "COMMS_REPORTS_BROWSER_ARTIFACTS", prefix: "comms_reports_browser_", deadline: DEADLINE_MS + 630_000 },
  platform: { artifacts: "COMMS_PLATFORM_BROWSER_ARTIFACTS", prefix: "comms_platform_browser_" },
  "id-cards": { artifacts: "COMMS_ID_CARDS_BROWSER_ARTIFACTS", prefix: "comms_id_cards_browser_" },
  "list-exports": { artifacts: "COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS", prefix: "comms_lists_browser_" },
  "self-edit": { artifacts: "COMMS_SELF_EDIT_BROWSER_ARTIFACTS", prefix: "comms_selfedit_browser_" },
  "error-pages": { artifacts: "COMMS_ERROR_PAGES_BROWSER_ARTIFACTS", prefix: "comms_errpages_browser_" },
  background: { artifacts: "COMMS_BACKGROUND_BROWSER_ARTIFACTS", prefix: "comms_bg_browser_" },
  "civil-id": { artifacts: "COMMS_CIVIL_ID_BROWSER_ARTIFACTS", prefix: "comms_civilid_browser_" },
  "arabic-profile": { artifacts: "COMMS_ARABIC_PROFILE_BROWSER_ARTIFACTS", prefix: "comms_arabic_browser_" },
};
// The controls: the preload each loads and what it requires of the run's evidence. The context close control applies to
// every runner; the failure-page cookie control only to the error pages runner.
// The cases that did not pass, with the first line of each error, for a failure message the CI log shows on its own
// (the run's evidence is uploaded too, but the log is what a reader without the artifact sees).
const notPassed = (evidence) => {
  const failed = evidence.cases.filter((c) => c.status !== "PASS");
  return failed.length ? ` (not passed: ${failed.map((c) => `${c.name} ${c.status}${c.error ? `: ${String(c.error).split("\n")[0].slice(0, 200)}` : ""}`).join("; ")})` : "";
};
const CONTROLS = {
  "context-close": {
    preload: "context-close-rejects.mjs",
    runners: Object.keys(RUNNERS),
    verdict: (name, evidence) => `run invalid with "${evidence.cleanupFailure}"; browser closed`,
    summary: "fail a run whose context close rejects",
    check: (name, evidence, state) => {
      assert.equal(evidence.valid, false, `${name}: the run is invalid`);
      assert.equal(evidence.blocker, undefined, `${name}: no blocker, only cleanup failed`);
      assert.match(evidence.cleanupFailure ?? "", /^closing a browser context (in|after) [a-z0-9-]+: synthetic context close failure$/, `${name}: the cleanup failure names the context close`);
      assert.deepEqual(evidence.cases.map((c) => c.status), evidence.cases.map(() => "PASS"), `${name}: every case itself passed, so the failure is the cleanup alone${notPassed(evidence)}`);
      assert.ok(state.contextCloses >= evidence.cases.length, `${name}: every case's contexts were closed`);
      assert.equal(state.browserClosed, true, `${name}: the browser still closed, and its close resolved`);
    },
  },
  // A close that never settles (a hung Chromium): the runner's bound must end the wait, record the cleanup failure, and
  // still drop the database, close the browser and write the report. Every runner takes it; the child
  // gets a 1 s bound so the control stays short.
  "context-close-hangs": {
    preload: "context-close-hangs.mjs",
    runners: Object.keys(RUNNERS),
    env: { COMMS_BROWSER_CLEANUP_BOUND_MS: "1000" },
    verdict: (name, evidence) => `run invalid with "${evidence.cleanupFailure}"; browser closed`,
    summary: "end a hung context close at the bound and still clean up",
    check: (name, evidence, state) => {
      assert.equal(evidence.valid, false, `${name}: the run is invalid`);
      assert.equal(evidence.blocker, undefined, `${name}: no blocker, only cleanup failed`);
      assert.match(evidence.cleanupFailure ?? "", /^closing a browser context (in|after) [a-z0-9-]+: the close did not finish within 1 s$/, `${name}: the cleanup failure names the bounded close`);
      assert.deepEqual(evidence.cases.map((c) => c.status), evidence.cases.map(() => "PASS"), `${name}: every case itself passed, so the failure is the cleanup alone${notPassed(evidence)}`);
      assert.ok(state.contextCloses >= evidence.cases.length, `${name}: every case's contexts were asked to close`);
      assert.equal(state.browserClosed, true, `${name}: the browser still closed, after the hung closes`);
    },
  },
  "failure-sets-cookie": {
    preload: "failure-page-sets-cookie.mjs",
    runners: ["error-pages"],
    verdict: (name, evidence) => `${evidence.cases.length} of ${evidence.cases.length} cases failed on Set-Cookie`,
    summary: "fail every case when a failure page sends the session cookie back",
    check: (name, evidence, state) => {
      assert.equal(evidence.valid, true, `${name}: the run stays valid: the cases fail, not the setup or the cleanup`);
      assert.equal(evidence.blocker, undefined, `${name}: no blocker`);
      assert.equal(evidence.cleanupFailure, undefined, `${name}: no cleanup failure`);
      for (const c of evidence.cases) assert.match(`${c.status} ${c.error ?? ""}`, /^FAIL .* sends no Set-Cookie$/, `${name}: ${c.name} fails on its Set-Cookie check`);
      assert.ok(state.refreshedCookies >= evidence.cases.length, `${name}: the preload refreshed the session cookie on failure responses`);
    },
  },
};
const args = process.argv.slice(2);
const controlName = args[0] === "--control" ? args[1] : "context-close";
assert.ok(Object.hasOwn(CONTROLS, controlName ?? ""), `unknown control ${controlName}`);
const CONTROL = CONTROLS[controlName];
const named = args[0] === "--control" ? args.slice(2) : args;
const chosen = named.length ? named : CONTROL.runners;
for (const name of chosen) assert.ok(Object.hasOwn(RUNNERS, name) && CONTROL.runners.includes(name), `unknown runner ${name} for the ${controlName} control`);

const root = process.cwd();
const output = path.resolve(process.env.COMMS_CLOSE_CONTROL_ARTIFACTS || "artifacts/comms-close-control");
const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
const { assertLoopbackDatabase } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/loopback-database.js")).href);
assertLoopbackDatabase(base);
// A new directory of this run's own beneath the output folder. Nothing already in the output folder is removed or
// overwritten (tools/browser-acceptance/src/run-directory.ts).
const { freshRunDirectory } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/run-directory.js")).href);
const run = await freshRunDirectory(output);
const preload = pathToFileURL(path.join(root, "tools/browser-acceptance/controls", CONTROL.preload)).href;

// The supervisor owns cleanup for whatever a child can strand. Before it spawns a child it picks that run's exact
// database name (packages/db/test/helpers/owned-run-database.mjs) and hands it over in COMMS_BROWSER_RUN_DATABASE, which
// the runner passes to isolatedImportDatabase. The same variable is in the environment of every process of the run,
// Chromium included, which Playwright launches in a process group of its own. So the run's processes are found by that
// exact name in /proc/<pid>/environ, whatever group they are in or whoever their parent now is.
const { runDatabaseName, dropRunDatabase, databaseExists } = await import(pathToFileURL(path.join(root, "packages/db/test/helpers/owned-run-database.mjs")).href);
process.env.DATABASE_URL = base; // the admin connection of dropRunDatabase (bounded: 10 s to connect, 30 s a statement)

// The database step's probes for a run without ownership evidence. The step waits at most SETTLE_MS for them in all
// (ownedDatabaseStep), so each probe's own client waits fit well inside it: PROBE_MS to connect, PROBE_MS for the
// query, and PROBE_MS to close before the socket is destroyed.
// Both probes only read server-wide catalogs, so they connect to the maintenance database `postgres` on the same server,
// as dropRunDatabase does: an unavailable run or base database cannot turn an answerable question into "unknown".
const SETTLE_MS = 10_000, PROBE_MS = 2_000;
const maintenanceUrl = (() => { const u = new URL(base); u.pathname = "/postgres"; return u.toString(); })();
const probeQuery = async (text, values) => {
  const client = new pg.Client({ connectionString: maintenanceUrl, connectionTimeoutMillis: PROBE_MS, query_timeout: PROBE_MS });
  client.on("error", () => undefined);
  try {
    await client.connect();
    return (await client.query(text, values)).rows;
  } finally {
    let timer;
    const ended = await Promise.race([client.end().then(() => true, () => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), PROBE_MS); })]);
    clearTimeout(timer);
    if (!ended) client.connection?.stream?.destroy();
  }
};
// Whether a backend is still running exactly `CREATE DATABASE "<name>"`, the statement isolatedImportDatabase sends.
// Compared with strpos, never LIKE (where `_` is a wildcard), and only on active backends.
// pg_stat_activity shows a backend's query only while track_activities is on. When it is off here, "no such backend"
// would prove nothing, so the probe throws and the step reports the state as unknown and leaves the name alone.
// (A backend that turned it off in its own session cannot be seen at all; isolatedImportDatabase does not do that.)
const creatingBackend = async (database) => {
  const statement = `CREATE DATABASE "${database}"`;
  const rows = await probeQuery("SELECT current_setting('track_activities') AS tracking, (SELECT count(*)::int FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND strpos(query, $1) = 1 AND length(rtrim(query, ' ;')) = length($1)) AS n", [statement]);
  if (rows[0].tracking !== "on") throw new Error(`track_activities is ${rows[0].tracking}, so a running CREATE cannot be seen`);
  return rows[0].n > 0;
};
const catalogHas = async (database) => (await probeQuery("SELECT 1 FROM pg_database WHERE datname = $1", [database])).length === 1;

const runProcesses = (database) => {
  const needle = `\0COMMS_BROWSER_RUN_DATABASE=${database}\0`;
  const found = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let environ, stat;
    try { environ = readFileSync(`/proc/${entry}/environ`, "latin1"); stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; } // gone, or not ours
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    if (state !== "Z" && state !== "X" && `\0${environ}`.includes(needle)) found.push(Number(entry));
  }
  return found;
};
// Kills every process of the run and waits until none is left; throws if one survives ten seconds.
const reapRun = async (database) => {
  for (const deadline = Date.now() + 10_000; ;) {
    const left = runProcesses(database);
    if (!left.length) return;
    if (Date.now() > deadline) throw new Error(`processes of ${database} still alive after SIGKILL: ${left.join(", ")}`);
    for (const pid of left) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; } }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
// One bounded cleanup per run (tools/browser-acceptance/src/supervised-run.ts), the same for every way out of the run:
// the run's processes, then its database by exact name (dropRunDatabase first ends any backend still running its CREATE
// DATABASE, so a CREATE sent before a kill cannot commit after the check). Each step has its own bound and is reported
// on its own; a failed step never skips the other, and the cleanup never rejects.
const { onceCleanup, superviseRun, cleanupFailed, describeCleanup, ownedDatabaseStep } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/supervised-run.js")).href);
const CLEANUP_STEP_MS = 60_000;
// The database step fails closed: it drops the name only with positive evidence that this run created it, the marker
// file its CREATE wrote (tools/browser-acceptance/src/run-database.ts). Without that evidence nothing is dropped, and a
// database of the name that exists anyway is reported, not removed.
const cleanupFor = (database, marker) => onceCleanup({
  processes: () => reapRun(database),
  database: ownedDatabaseStep(database, {
    owned: () => { try { return readFileSync(marker, "utf8") === database; } catch { return false; } },
    exists: () => catalogHas(database),
    creating: () => creatingBackend(database),
    drop: () => dropRunDatabase(database),
  }, SETTLE_MS),
}, CLEANUP_STEP_MS);

// A SIGINT or SIGTERM to the supervisor stops the run it is running too, through that same cleanup, and exits 130 or
// 143, or 1 if the cleanup failed. The control loop then starts nothing new and prints no verdict.
let current, stopping = false;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  // process.on, not once: a second SIGINT or SIGTERM while the cleanup runs is ignored instead of falling through to
  // Node's default, which would kill the control before the cleanup finishes.
  process.on(signal, () => {
    if (stopping) { process.stdout.write(`Comms close control: ${signal} again, still cleaning up\n`); return; }
    stopping = true;
    process.stdout.write(`Comms close control: ${signal}, stopping\n`);
    (current ? current() : Promise.resolve({ processes: "ok", database: "ok" })).then((report) => {
      process.stdout.write(`Comms close control: cleanup after ${signal}: ${describeCleanup(report)}\n`);
      process.exit(cleanupFailed(report) ? 1 : code);
    });
  });
}

const control = async (name) => {
  const { artifacts, prefix, deadline: deadlineMs = DEADLINE_MS } = RUNNERS[name];
  const runnerOutput = path.join(run, name, "runner"), marker = path.join(run, name, "close-control.json");
  await mkdir(path.join(run, name)); // inside this run's own new directory
  const database = runDatabaseName(prefix, "run");
  // The name is fresh (12 random hex digits), so it should not exist. If it does, that database is someone else's: the
  // runner is not started and nothing is dropped.
  if (await databaseExists(database)) throw new Error(`${name}: the run's database name ${database} already exists; it is not this run's, so it is left alone`);
  const ownedMarker = path.join(run, name, "database-owned"); // new: written only by this run's CREATE
  const cleanup = cleanupFor(database, ownedMarker);
  current = cleanup;
  const env = { ...process.env, ...(CONTROL.env ?? {}), [artifacts]: runnerOutput, CLOSE_CONTROL_MARKER: marker, COMMS_BROWSER_RUN_DATABASE: database, COMMS_BROWSER_RUN_DATABASE_OWNED: ownedMarker };
  delete env.DATABASE_URL; // set above for this process only; the runners read COMMS_BROWSER_DATABASE_URL
  env.COMMS_BROWSER_DATABASE_URL = base; // the URL checked above, also when the variable was set but empty
  const child = spawn(process.execPath, ["--import", preload, `tools/browser-acceptance/comms-${name}.mjs`], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true, env,
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const closed = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  // Positive control for the process scan: while the run is going, it must find a process of the run outside the
  // child's own process group (Chromium, which Playwright starts detached). Otherwise "nothing left" would prove nothing.
  let seenOutsideGroup = false;
  const groupOf = (pid) => { try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]); } catch { return undefined; } };
  const sampler = setInterval(() => { if (runProcesses(database).some((pid) => { const g = groupOf(pid); return g !== undefined && g !== child.pid; })) seenOutsideGroup = true; }, 250);
  let outcome, failure;
  try {
    // At the deadline the wait ends on its own: the cleanup kills every process of the run (the child and Chromium
    // alike) and drops its database, whether or not the child ever closes.
    const end = await superviseRun(closed, deadlineMs, cleanup);
    clearInterval(sampler);
    assert.equal(end.kind, "exited", `${name}: the run finished within ${deadlineMs} ms (cleanup after the kill: ${end.kind === "deadline" ? describeCleanup(end.cleanup) : ""})`);
    const status = end.status;
    // A run that ended on its own leaves no process behind: anything still alive under its name is a finding.
    const leftRunning = runProcesses(database);
    assert.deepEqual(leftRunning, [], `${name}: no process of the run is left once it exits`);
    assert.ok(seenOutsideGroup, `${name}: the process scan found the run's browser outside the child's process group`);

    const evidence = JSON.parse(await readFile(path.join(runnerOutput, "evidence.json"), "utf8"));
    const state = JSON.parse(await readFile(marker, "utf8"));
    assert.equal(status, 1, `${name}: the run exits 1\n${log}`);
    CONTROL.check(name, evidence, state);
    // The runner itself dropped its database after the failure.
    const pool = new pg.Pool({ connectionString: base, max: 1, connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
    pool.on("error", () => undefined);
    try {
      const left = (await pool.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [database])).rows[0].n;
      assert.equal(left, 0, `${name}: the run's database was dropped`);
    } finally { await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]); }
    outcome = CONTROL.verdict(name, evidence);
  } catch (error) { failure = error; }
  clearInterval(sampler);
  // Whatever happened above, including a kill at the deadline: the same cleanup, and its failure fails the runner too.
  const report = await cleanup();
  current = undefined;
  if (cleanupFailed(report)) throw new Error(`${name}: the supervisor's cleanup failed (${describeCleanup(report)})${failure ? `; before it: ${String(failure?.message ?? failure).split("\n")[0]}` : ""}`);
  if (failure) throw failure;
  return outcome;
};

const failures = [];
// Once a signal arrived, the loop starts no new run and prints no verdict: the handler cleans up and exits.
const stopped = () => new Promise(() => {});
for (const name of chosen) {
  if (stopping) await stopped();
  let line;
  try { line = `PASS ${name}: ${await control(name)}, exit 1; run database dropped\n`; }
  catch (error) { failures.push(name); line = `FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}\n`; }
  if (stopping) await stopped();
  process.stdout.write(line);
}
if (failures.length) { process.stdout.write(`Comms close control: ${failures.length} of ${chosen.length} runners not controlled (${failures.join(", ")})\n`); process.exit(1); }
process.stdout.write(`Comms close control: ${chosen.length}/${chosen.length} runners ${CONTROL.summary}\n`);
