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
 * Usage: node tools/browser-acceptance/comms-close-control.mjs [admin|feed|reports|platform|id-cards|list-exports ...]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

// Each runner: its artifacts variable and the prefix of the databases it creates. A child that runs past its deadline
// is killed with its whole process group, and its databases are swept. The default leaves room for a full run and its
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
};
const chosen = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(RUNNERS);
for (const name of chosen) assert.ok(Object.hasOwn(RUNNERS, name), `unknown runner ${name}`);

const root = process.cwd();
const output = path.resolve(process.env.COMMS_CLOSE_CONTROL_ARTIFACTS || "artifacts/comms-close-control");
const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
const { assertLoopbackDatabase } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/loopback-database.js")).href);
assertLoopbackDatabase(base);
// A new directory of this run's own beneath the output folder. Nothing already in the output folder is removed or
// overwritten (tools/browser-acceptance/src/run-directory.ts).
const { freshRunDirectory } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/run-directory.js")).href);
const run = await freshRunDirectory(output);
const preload = pathToFileURL(path.join(root, "tools/browser-acceptance/controls/context-close-rejects.mjs")).href;

// The databases isolatedImportDatabase creates for one child are named `<prefix>run_<child pid>_<random>`. Matching the
// child's pid finds exactly that run's databases: a bare prefix would also match the base database itself on CI, where
// it is named comms_browser_acceptance.
const childDatabases = (prefix, pid) => `${prefix}run_${pid}_`.replaceAll("_", "\\_") + "%";

// The supervisor owns cleanup for whatever it can strand. Whatever happened to the child (a clean exit, a failed
// assertion, a kill at the deadline), it drops every database still left under that child's name and checks that none
// is left. It returns the names it found, so the caller can fail the runner that left them.
const sweep = async (prefix, pid) => {
  const pool = new pg.Pool({ connectionString: base, max: 1 });
  try {
    const pattern = childDatabases(prefix, pid);
    const found = (await pool.query("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname", [pattern])).rows.map((r) => r.datname);
    for (const datname of found) await pool.query(`DROP DATABASE IF EXISTS "${datname.replaceAll('"', '""')}" WITH (FORCE)`);
    const still = (await pool.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE $1", [pattern])).rows[0].n;
    assert.equal(still, 0, `the supervisor could not drop the databases left by child ${pid}: ${found.join(", ")}`);
    return found;
  } finally { await pool.end(); }
};

const control = async (name) => {
  const { artifacts, prefix, deadline: deadlineMs = DEADLINE_MS } = RUNNERS[name];
  const runnerOutput = path.join(run, name, "runner"), marker = path.join(run, name, "close-control.json");
  await mkdir(path.join(run, name)); // inside this run's own new directory
  // The child leads its own process group, so a kill at the deadline also reaches the Chromium it launched.
  const child = spawn(process.execPath, ["--import", preload, `tools/browser-acceptance/comms-${name}.mjs`], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true,
    env: { ...process.env, [artifacts]: runnerOutput, CLOSE_CONTROL_MARKER: marker },
  });
  let log = "", timedOut = false;
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; } };
  const deadline = setTimeout(() => { timedOut = true; killGroup(); }, deadlineMs);
  let left = [];
  try {
    const status = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    clearTimeout(deadline);
    killGroup(); // anything the child left running in its group
    assert.ok(!timedOut, `${name}: the run finished within ${deadlineMs} ms (it was killed, and its databases swept)`);

    const evidence = JSON.parse(await readFile(path.join(runnerOutput, "evidence.json"), "utf8"));
    const state = JSON.parse(await readFile(marker, "utf8"));
    assert.equal(status, 1, `${name}: the run exits 1\n${log}`);
    assert.equal(evidence.valid, false, `${name}: the run is invalid`);
    assert.equal(evidence.blocker, undefined, `${name}: no blocker, only cleanup failed`);
    assert.match(evidence.cleanupFailure ?? "", /^closing a browser context (in|after) [a-z0-9-]+: synthetic context close failure$/, `${name}: the cleanup failure names the context close`);
    assert.deepEqual(evidence.cases.map((c) => c.status), evidence.cases.map(() => "PASS"), `${name}: every case itself passed, so the failure is the cleanup alone`);
    assert.ok(state.contextCloses >= evidence.cases.length, `${name}: every case's contexts were closed`);
    assert.equal(state.browserClosed, true, `${name}: the browser still closed, and its close resolved`);
    // The run's own database was dropped by the runner itself, after the failure.
    left = await sweep(prefix, child.pid);
    assert.deepEqual(left, [], `${name}: the run's database was dropped`);
    return evidence.cleanupFailure;
  } finally {
    clearTimeout(deadline);
    killGroup();
    // After any failure above, including a kill at the deadline, the supervisor still sweeps this child's databases.
    if (!left.length) await sweep(prefix, child.pid);
  }
};

const failures = [];
for (const name of chosen) {
  try { process.stdout.write(`PASS ${name}: run invalid with "${await control(name)}", exit 1; browser closed; run database dropped\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}\n`); }
}
if (failures.length) { process.stdout.write(`Comms close control: ${failures.length} of ${chosen.length} runners not controlled (${failures.join(", ")})\n`); process.exit(1); }
process.stdout.write(`Comms close control: ${chosen.length}/${chosen.length} runners fail a run whose context close rejects\n`);
