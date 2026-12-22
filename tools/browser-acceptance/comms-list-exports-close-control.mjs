/**
 * Negative control for the list exports browser runner's cleanup: a browser context whose close() rejects after each
 * case must make the run invalid (valid: false, a cleanupFailure naming the context close) and exit 1. The remaining
 * cleanup must still run: the browser closes (and its close resolves), and the run's own database is dropped.
 *
 * It runs comms-list-exports.mjs as an awaited child with the preload controls/context-close-rejects.mjs, on the same
 * environment as the runner itself (a disposable loopback PostgreSQL, the TLS files), writing to its own artifacts
 * folder: each run writes to a new `run-…` directory beneath it, and nothing already there is removed. Synthetic
 * control only, not release verification.
 *
 * Env: as comms-list-exports.mjs, plus COMMS_LIST_EXPORTS_CLOSE_CONTROL_ARTIFACTS (default
 * artifacts/comms-list-exports-close-control).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_LIST_EXPORTS_CLOSE_CONTROL_ARTIFACTS || "artifacts/comms-list-exports-close-control");
const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
const { assertLoopbackDatabase } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/loopback-database.js")).href);
assertLoopbackDatabase(base);
// A new directory of this run's own beneath the output folder. Nothing already in the output folder is removed or
// overwritten (tools/browser-acceptance/src/run-directory.ts).
const { freshRunDirectory } = await import(pathToFileURL(path.join(root, "dist/tools/browser-acceptance/src/run-directory.js")).href);
const run = await freshRunDirectory(output);
const runnerOutput = path.join(run, "runner"), marker = path.join(run, "close-control.json");

const preload = pathToFileURL(path.join(root, "tools/browser-acceptance/controls/context-close-rejects.mjs")).href;
const child = spawn(process.execPath, ["--import", preload, "tools/browser-acceptance/comms-list-exports.mjs"], {
  cwd: root, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS: runnerOutput, CLOSE_CONTROL_MARKER: marker },
});
let log = "";
child.stdout.on("data", (chunk) => { log += chunk; });
child.stderr.on("data", (chunk) => { log += chunk; });
const deadline = setTimeout(() => child.kill("SIGKILL"), 600_000);
const status = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
clearTimeout(deadline);

const evidence = JSON.parse(await readFile(path.join(runnerOutput, "evidence.json"), "utf8"));
const state = JSON.parse(await readFile(marker, "utf8"));
assert.equal(status, 1, `the run exits 1\n${log}`);
assert.equal(evidence.valid, false, "the run is invalid");
assert.equal(evidence.blocker, undefined, "no blocker: only cleanup failed");
assert.match(evidence.cleanupFailure ?? "", /^closing a browser context in [a-z0-9-]+: synthetic context close failure$/, "the cleanup failure names the context close");
assert.deepEqual(evidence.cases.map((c) => c.status), evidence.cases.map(() => "PASS"), "every case itself passed, so the failure is the cleanup alone");
assert.ok(state.contextCloses >= evidence.cases.length, "every case's contexts were closed");
assert.equal(state.browserClosed, true, "the browser still closed, and its close resolved");
// The run's own database was dropped after the failure.
const pool = new pg.Pool({ connectionString: base, max: 1 });
try {
  const left = (await pool.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'comms\\_lists\\_browser\\_%'")).rows[0].n;
  assert.equal(left, 0, "the run's database was dropped");
} finally { await pool.end(); }
process.stdout.write(`List exports close control: run invalid with "${evidence.cleanupFailure}", exit 1; browser closed; run database dropped\n`);
