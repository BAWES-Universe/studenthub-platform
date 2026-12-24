import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanupFailed, describeCleanup, onceCleanup, ownedDatabaseStep, superviseRun } from "../src/supervised-run.js";

const never = <T>() => new Promise<T>(() => {});
const elapsed = (started: number) => Date.now() - started;

test("SUPERVISED_RUN_DEADLINE_SETTLES a child that never closes and a reap that rejects still end within the bounds, with both steps reported", async () => {
  const calls: string[] = [];
  const cleanup = onceCleanup({
    processes: async () => { calls.push("processes"); throw new Error("synthetic reap failure"); },
    database: async () => { calls.push("database"); },
  }, 200);
  const started = Date.now();
  const end = await superviseRun(never<number | null>(), 50, cleanup);
  assert.ok(elapsed(started) < 1_000, `settled after ${elapsed(started)} ms`);
  assert.deepEqual(end, { kind: "deadline", cleanup: { processes: "synthetic reap failure", database: "ok" } });
  assert.deepEqual(calls, ["processes", "database"], "the database step still ran after the process step failed");
  assert.equal(cleanupFailed(end.kind === "deadline" ? end.cleanup : { processes: "ok", database: "ok" }), true);
  assert.equal(describeCleanup({ processes: "synthetic reap failure", database: "ok" }), "processes: synthetic reap failure; database: ok");
});

test("SUPERVISED_RUN_HUNG_STEP_BOUNDED a process step that never settles fails on its bound, and the database step still runs", async () => {
  let dropped = false;
  const cleanup = onceCleanup({ processes: () => never<void>(), database: async () => { dropped = true; } }, 100);
  const started = Date.now();
  const end = await superviseRun(never<number | null>(), 30, cleanup);
  assert.ok(elapsed(started) < 1_000, `settled after ${elapsed(started)} ms`);
  assert.deepEqual(end, { kind: "deadline", cleanup: { processes: "did not finish within 100 ms", database: "ok" } });
  assert.equal(dropped, true);
});

test("SUPERVISED_RUN_ONE_CLEANUP every caller (the deadline, a signal, the control's finally) shares one cleanup and one report", async () => {
  let runs = 0;
  const cleanup = onceCleanup({ processes: async () => { runs += 1; }, database: async () => { throw new Error("synthetic drop failure"); } }, 100);
  const [a, b] = await Promise.all([cleanup(), cleanup()]);
  assert.equal(a, b);
  assert.equal(runs, 1);
  assert.deepEqual(await cleanup(), { processes: "ok", database: "synthetic drop failure" });
});

test("SUPERVISED_RUN_EXIT_FIRST a child that closes before the deadline gives its status and starts no cleanup", async () => {
  let started = false;
  const cleanup = onceCleanup({ processes: async () => { started = true; }, database: async () => { started = true; } }, 100);
  assert.deepEqual(await superviseRun(Promise.resolve(1), 5_000, cleanup), { kind: "exited", status: 1 });
  assert.equal(started, false);
});

// The same fakes in a process of its own, as the control uses them: it must exit nonzero within the bounds, even
// though the child never closes and the reap rejects.
test("SUPERVISED_RUN_PROCESS_EXITS_NONZERO a supervisor process with a child that never closes and a rejecting reap exits 1 within the bounds", async () => {
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/supervised-run.js", import.meta.url))).href;
  const script = `
    const { onceCleanup, superviseRun, cleanupFailed, describeCleanup } = await import(${JSON.stringify(moduleUrl)});
    const cleanup = onceCleanup({ processes: async () => { throw new Error("synthetic reap failure"); }, database: async () => {} }, 300);
    const end = await superviseRun(new Promise(() => {}), 100, cleanup);
    process.stdout.write(end.kind + " " + describeCleanup(end.cleanup) + "\\n");
    process.exit(end.kind === "deadline" || cleanupFailed(end.cleanup) ? 1 : 0);
  `;
  const started = Date.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on("close", (code, sig) => resolve([code, sig])));
  clearTimeout(killer);
  assert.equal(signal, null, `not killed by the test's own backstop\n${out}`);
  assert.equal(status, 1, out);
  assert.equal(out.trim(), "deadline processes: synthetic reap failure; database: ok");
  assert.ok(elapsed(started) < 8_000, `exited after ${elapsed(started)} ms`);
});

test("SUPERVISED_RUN_OWNERSHIP_FAILS_CLOSED an early cleanup (deadline before the run's CREATE was confirmed) never drops a database whose ownership was not established", async () => {
  let dropped = 0;
  let owned = false;
  const database = ownedDatabaseStep("comms_x_run_h1_aaaaaaaaaaaa", { owned: () => owned, exists: async () => true, creating: async () => false, drop: async () => { dropped += 1; } });
  const cleanup = onceCleanup({ processes: async () => {}, database }, 200);
  const end = await superviseRun(never<number | null>(), 30, cleanup);
  assert.deepEqual(end, { kind: "deadline", cleanup: { processes: "ok", database: "ownership of comms_x_run_h1_aaaaaaaaaaaa was never established, so it was left in place" } });
  assert.equal(dropped, 0, "nothing was dropped");
  owned = true; // evidence arriving after the shared cleanup has run changes nothing: the cleanup ran once
  assert.equal((await cleanup()).database.startsWith("ownership of"), true);
  assert.equal(dropped, 0);
});

test("SUPERVISED_RUN_OWNERSHIP_DROPS positive control: with ownership established the same step drops; with neither ownership nor a database it is ok and drops nothing", async () => {
  let dropped = 0;
  const drop = async () => { dropped += 1; };
  await ownedDatabaseStep("d", { owned: () => true, exists: async () => true, creating: async () => false, drop })();
  assert.equal(dropped, 1);
  await ownedDatabaseStep("d", { owned: () => false, exists: async () => false, creating: async () => false, drop })();
  assert.equal(dropped, 1);
});

test("SUPERVISED_RUN_UNSETTLED_CREATE a CREATE still running when the cleanup starts is waited for; if it then commits, the database is left in place and reported", async () => {
  let polls = 0, dropped = 0;
  const step = ownedDatabaseStep("d", {
    owned: () => false,
    creating: async () => { polls += 1; return polls < 4; }, // running for the first three looks, then committed
    exists: async () => polls >= 4,
    drop: async () => { dropped += 1; },
  }, 2_000);
  await assert.rejects(step(), /ownership of d was never established, so it was left in place/);
  assert.equal(polls, 4, "the step waited until the CREATE settled before it looked at the catalog");
  assert.equal(dropped, 0);
});

test("SUPERVISED_RUN_CREATE_NEVER_SETTLES a CREATE that keeps running past the settle bound is reported, not taken for 'never happened', and nothing is dropped", async () => {
  let dropped = 0;
  const started = Date.now();
  const step = ownedDatabaseStep("d", { owned: () => false, creating: async () => true, exists: async () => false, drop: async () => { dropped += 1; } }, 200);
  await assert.rejects(step(), /a CREATE of d was still running after 200 ms; ownership was never established, so it was left alone/);
  assert.ok(elapsed(started) < 2_000, `reported after ${elapsed(started)} ms`);
  assert.equal(dropped, 0);
});

test("SUPERVISED_RUN_STALLED_PROBE a CREATE check that never answers is cut at the settle bound and reported as unknown; nothing is dropped", async () => {
  let dropped = 0, looked = 0;
  const started = Date.now();
  const step = ownedDatabaseStep("d", { owned: () => false, creating: () => never<boolean>(), exists: async () => { looked += 1; return false; }, drop: async () => { dropped += 1; } }, 200);
  await assert.rejects(step(), /the CREATE check for d did not answer within 200 ms; ownership was never established, so it was left alone/);
  assert.ok(elapsed(started) < 1_000, `reported after ${elapsed(started)} ms`);
  assert.equal(looked, 0, "an unanswered CREATE check is not taken for 'no CREATE'");
  assert.equal(dropped, 0);
});

test("SUPERVISED_RUN_SLOW_PROBE a CREATE check that answers 'no CREATE' only after the settle bound does not skip the bound", async () => {
  let dropped = 0;
  const started = Date.now();
  const late = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500));
  const step = ownedDatabaseStep("d", { owned: () => false, creating: late, exists: async () => false, drop: async () => { dropped += 1; } }, 150);
  await assert.rejects(step(), /the CREATE check for d did not answer within 150 ms/);
  assert.ok(elapsed(started) < 450, `reported at the bound, after ${elapsed(started)} ms, not when the late answer came`);
  assert.equal(dropped, 0);
});

test("SUPERVISED_RUN_STALLED_CATALOG a catalog look that never answers, or a probe that fails, is reported as unknown within the bound", async () => {
  let dropped = 0;
  const drop = async () => { dropped += 1; };
  const started = Date.now();
  await assert.rejects(ownedDatabaseStep("d", { owned: () => false, creating: async () => false, exists: () => never<boolean>(), drop }, 150)(), /the catalog look for d did not answer within 150 ms/);
  assert.ok(elapsed(started) < 1_000);
  await assert.rejects(ownedDatabaseStep("d", { owned: () => false, creating: async () => { throw new Error("connection refused"); }, exists: async () => false, drop }, 150)(), /the CREATE check for d failed \(connection refused\); ownership was never established/);
  assert.equal(dropped, 0);
});
