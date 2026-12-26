import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkQuiesceDeadline, checkQuiesceResumeNearDeadline, dropRecordedDatabases, quiesceGroup, readRunLedger } from "./helpers/run-database-ledger.mjs";

// X-4 restore drill mutants. Each mutant is a copy of the compiled drill module with one safeguard removed; the named
// journey is run alone against it (RESTORE_DRILL_TEST_MODULE) and must fail by an AssertionError in that journey. Every
// journey first runs alone unmutated and must pass, so a mutant is never counted as killed by a journey that fails on
// its own. The suite file is the child itself (not under --test), and each child records in a ledger of its run every
// database it makes, so what a killed or timed-out child leaves behind is dropped after the run by its exact name.

const source = new URL("../../../dist/packages/db/src/restore-drill.js", import.meta.url);
const original = await readFile(source, "utf8");
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-restore-drill.test.js", import.meta.url));
const JOURNEYS = ["X4_DRILL_PASS", "X4_DRILL_DROPPED_TABLE", "X4_DRILL_DELETED_ROW", "X4_DRILL_CHANGED_ROW", "X4_DRILL_KEY_TABLE_MISSING", "X4_DRILL_REFUSED", "X4_DRILL_TOOL_MISMATCH", "X4_DRILL_SESSION_TERMINATED", "X4_DRILL_ARCHIVE_WRITE_FAILS", "X4_DRILL_RECONCILE", "X4_DRILL_RUN_NAMED", "X4_DRILL_CLI_OPTIONS", "X4_DRILL_CONNECTION_EDGES", "X4_DRILL_SCRATCH_LOCK", "X4_DRILL_SESSION_RESET"];
const mutations = [
  ["verified ignores the key-table checksums", "X4_DRILL_CHANGED_ROW", "const verified = check.ok && checksums.every((c) => c.present && c.matches);", "const verified = check.ok;"],
  ["checksum compares counts only", "X4_DRILL_CHANGED_ROW", "a.rows === b.rows && a.hash === b.hash", "a.rows === b.rows"],
  ["a missing key table counts as present", "X4_DRILL_KEY_TABLE_MISSING", "const verified = check.ok && checksums.every((c) => c.present && c.matches);", "const verified = check.ok && checksums.every((c) => !c.present || c.matches);"],
  ["scratch suffix guard removed", "X4_DRILL_REFUSED", "if (!NAME.test(scratch) || !scratch.endsWith(SCRATCH_SUFFIX))", "if (!NAME.test(scratch))"],
  ["existing scratch database not refused", "X4_DRILL_REFUSED", "if (exists.rowCount)\n", "if (false)\n"],
  ["connection failure not wrapped", "X4_DRILL_REFUSED", "throw new RestoreDrillError(`cannot reach the source server: ${scrub(error instanceof Error ? error.message : \"unknown error\", password)}`);", "throw error;"],
  ["scrub keeps the password", "X4_DRILL_REFUSED", "out = out.split(password).join(\"[password]\");", "out = out;"],
  ["scrub keeps connection URLs", "X4_DRILL_REFUSED", "text.replace(/postgres(?:ql)?:\\/\\/\\S+/g, \"[connection URL]\")", "text"],
  ["the restore tool's view of the scratch database is not checked", "X4_DRILL_TOOL_MISMATCH", "if (!scratchIdentity || await toolIdentity(client, url, scratch, password, app) !== scratchIdentity) {", "if (false) {"],
  ["the dump tool's view of the source is not checked", "X4_DRILL_TOOL_MISMATCH", "if (await toolIdentity(client, url, source, password, app) !== sourceIdentity) {", "if (false) {"],
  ["scratch database kept after a passing drill", "X4_DRILL_PASS", "if (created && options.keepScratch && finished)\n", "if (created)\n"],
  // The dump is left running (blocked on its full pipe) when the drill reports, and killed only 5 s later, so the suite
  // child can still exit: the bounded session check must see its session after 2 s.
  ["a dump whose archive write fails is left running", "X4_DRILL_ARCHIVE_WRITE_FAILS", "child.kill(\"SIGKILL\");\n                child.stdout.destroy();\n                child.stderr.destroy();\n                child.stdin?.destroy();\n                ok();", "setTimeout(() => child.kill(\"SIGKILL\"), 5_000);\n                ok();\n                done({ code: null, stdout, stderr: writeError });"],
  ["archive write error treated as success", "X4_DRILL_ARCHIVE_WRITE_FAILS", "writeError ? { code: null, stdout, stderr: writeError } : { code, stdout, stderr }", "{ code, stdout, stderr }"],
  ["every drill shares one run id", "X4_DRILL_SESSION_TERMINATED", "const runId = randomBytes(8).toString(\"hex\");", "const runId = \"0000000000000000\";"],
  ["the start is never recorded", "X4_DRILL_PASS", "options.onStart?.({", "void ({"],
  ["reconcile drops a database without the run's marker", "X4_DRILL_RECONCILE", "else if (!marked.marker?.startsWith(ownerMarker(runId)))", "else if (false)"],
  ["reconcile accepts the marker anywhere in the comment", "X4_DRILL_RECONCILE", "!marked.marker?.startsWith(ownerMarker(runId))", "!marked.marker?.includes(ownerMarker(runId))"],
  ["reconcile removes every run's archive folders", "X4_DRILL_RECONCILE", "entry.name.startsWith(`${ARCHIVE_PREFIX}${runId}-`)", "entry.name.startsWith(ARCHIVE_PREFIX)"],
  ["the source URL's application name is kept", "X4_DRILL_RUN_NAMED", "parsed.searchParams.delete(\"application_name\");", "void parsed;"],
  ["the reused restore check runs unnamed", "X4_DRILL_RUN_NAMED", "now: clock, applicationName: app });", "now: clock });"],
  ["exec tools are named only through PGAPPNAME", "X4_DRILL_TOOL_MISMATCH", "${conninfoValue(database)} application_name=${app}`; }", "${conninfoValue(database)}`; }"],
  ["reconcile forces the drop over other sessions", "X4_DRILL_RECONCILE", "await admin.query(`DROP DATABASE ${ident(scratch)}`);", "await admin.query(`DROP DATABASE ${ident(scratch)} WITH (FORCE)`);"],
  ["reconcile stops at a server failure before the archive", "X4_DRILL_RECONCILE", "errors.push(error instanceof RestoreDrillError ? error.message", "throw error;\n        errors.push(error instanceof RestoreDrillError ? error.message"],
  ["the tools ignore a ?host= override", "X4_DRILL_CONNECTION_EDGES", "env.PGHOST = url.searchParams.get(\"host\") || ", "env.PGHOST = "],
  ["the restore input is never closed", "X4_DRILL_CONNECTION_EDGES", "input?.destroy(); void Promise.all", "void Promise.all"],
  ["the exec database name is not quoted", "X4_DRILL_CONNECTION_EDGES", "`dbname=${conninfoValue(database)} application_name", "`dbname=${database} application_name"],
  ["the drill creates without the scratch-name lock", "X4_DRILL_SCRATCH_LOCK", "if (!await tryScratchLock(session, scratch))\n                throw", "if (false)\n                throw"],
  ["reconcile drops without the scratch-name lock", "X4_DRILL_SCRATCH_LOCK", "if (!await tryScratchLock(session, scratch))\n                scratchState = \"locked\";", "if (false)\n                scratchState = \"locked\";"],
  ["reconcile ends every drill's sessions", "X4_DRILL_RECONCILE", "pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = $1 AND", "pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name LIKE 'studenthub_restore_drill_%' AND $1::text IS NOT NULL AND"],
];

const base = process.env.DATABASE_URL;
assert.ok(base, "DATABASE_URL is required");
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(new URL("../../../dist/packages/db/test/helpers/pay-aware-fixture-reset.js", import.meta.url).href);
  try { assertDisposableFixturePool({ options: { connectionString: base } }); } catch (error) {
    throw new Error(`the restore drill mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
/**
 * Positive ownership (helpers/run-database-ledger): each child run gets a run name of its own (RESTORE_DRILL_RUN, `r`
 * and ten hex digits) and a ledger file (RESTORE_DRILL_LEDGER) in a directory this harness made. The suite records
 * `INTENT <name>` before every database it creates or hands to the drill, and `CREATED <name>` once a CREATE of its own
 * has committed. After the child, the sweep drops exactly the recorded, well-formed names of that run (its own database
 * x4drill_<run>_<pid>_..., its fixtures x4drill_<run>_<label>_<pid>_..._restore_check), quoted as identifiers. A name with
 * no record (any database under the run's prefix x4drill_<run>_ that the ledger does not account for), a malformed line,
 * and an intent whose database exists with no record that its CREATE committed (a drill's scratch copy in a killed
 * child) are left untouched, and the run fails naming each. So does the spaced, quoted source of
 * X4_DRILL_CONNECTION_EDGES (exactly "x4drill o'q <pid>"), which no ledger line can carry: it is checked by its exact
 * name, never dropped here.
 */
const LEDGER_DIR = mkdtempSync(`${tmpdir()}/x4drill-ledger-`);
// Removed only after a clean end. On any other exit a cleanup may have failed, so the ledgers stay as the record of what
// the runs made, and their directory is named for whoever follows up.
process.on("exit", (code) => {
  if (code === 0) rmSync(LEDGER_DIR, { recursive: true, force: true });
  else process.stderr.write(`LEDGERS KEPT ${LEDGER_DIR}\n`);
});
const ledgerOf = (run) => `${LEDGER_DIR}/${run}.ledger`;
const OWN = (run, pid) => new RegExp(`^x4drill_${run}_(?:${pid}_[0-9a-f]{12}|[a-z]+_${pid}_[0-9a-f]{8}_restore_check)$`);
const adminClient = () => { const url = new URL(base); url.pathname = "/postgres"; return new pg.Client({ connectionString: url.toString() }); };
/**
 * The record-window watch's connection, bounded as the copy harnesses' are: pg has no connect or query deadline by
 * default, and suiteChild awaits the watch, so a stalled server would keep the run from settling and reaching its sweep.
 * The URL loses any timeout parameter (pg lets one override the options). `queryMs` is shortened by the stalled-watch
 * control only.
 */
const watchClient = (queryMs = 30_000) => {
  const url = new URL(base); url.pathname = "/postgres";
  for (const key of ["query_timeout", "connect_timeout", "connectionTimeoutMillis"]) url.searchParams.delete(key);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: queryMs });
  client.on("error", () => undefined);
  return client;
};
/** Closes a connection within 5 s; past that its socket is destroyed and a named teardown error is thrown. */
async function closeClient(client, label) {
  let timer;
  const closed = await Promise.race([client.end().then(() => true, () => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000); })]);
  clearTimeout(timer);
  if (!closed) {
    try { client.connection?.stream?.destroy(); } catch { /* already gone */ }
    throw new Error(`teardown: ${label} did not close within 5 s; its socket was destroyed`);
  }
}
/**
 * Drops what one run's ledger records as created and still exists, and returns how many that were. Throws naming every
 * ambiguous entry, and a spaced source the child left.
 */
async function sweep(run, pid) {
  const ledger = readRunLedger(ledgerOf(run), OWN(run, pid));
  const admin = adminClient();
  await admin.connect();
  try {
    const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1)", [ledger.created]);
    const problems = [];
    try { await dropRecordedDatabases(admin, ledger, `x4drill_${run}_`); } catch (error) { problems.push(error.message); }
    const odd = `x4drill o'q ${pid}`;
    if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [odd])).rowCount) problems.push(`${JSON.stringify(odd)} is left; no ledger records it, so it is left untouched`);
    if (problems.length) throw new Error(`sweep of run ${run}: ${problems.join("; ")}`);
    return rows.length;
  } finally { await admin.end(); }
}
/**
 * One suite child, with the result shape of spawnSync plus `held` (the record-window control). Its one deliberate kill
 * (the timeout, or the record-window control) first brings it to a point where every database the suite itself made is
 * recorded (quiesceGroup, signalling the child alone), then SIGKILLs it; a quiesce that fails is raised after the
 * sweep. A drill's own scratch copies stay INTENT only by design, so a child killed while one exists is still refused by
 * the sweep, and named.
 * The child is retired at `exit`, not at `close`: Node reaps it there, and `close` can come much later while a process
 * that inherited its stdio holds the pipes open. From `exit` on its pid may be reused, so the timer is cleared, an
 * in-flight quiesce reads no pid to signal, and no final SIGKILL is sent. `close` only collects the output; a close that
 * does not come within CLOSE_AFTER_EXIT_MS of the exit is named (`unclosed`) and fails the run. `control` is for the
 * exit-before-close control only: the quiesce's deadline and probe delay, and where its signals, the final kill and the
 * exit are recorded.
 */
const CLOSE_AFTER_EXIT_MS = 30_000;
// The failed-spawn control only: the executable suiteChild spawns instead of node. That control calls suiteChild
// directly, so it covers the child and its watch settling, not run()'s sweep (a child that never started makes nothing).
let spawnPathControl;
function suiteChild(name, args, env, timeoutMs, killInWindow, control) {
  return new Promise((resolve) => {
    const held = [];
    const child = spawn(spawnPathControl ?? process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", spawnError, timedOut = false, exited = false, terminal = false, exitStatus, exitSignal, settled = false, killing, quiesceError, closeBound;
    // Only a child that has not exited is ever signalled (an unreaped pid cannot be reused).
    const live = () => !exited && child.pid !== undefined;
    const kill = () => killing ??= (async () => {
      try {
        await quiesceGroup(() => (live() ? [child.pid] : []), async () => { const client = adminClient(); client.on("error", () => undefined); await client.connect(); return client; }, {
          processes: true,
          deadlineMs: control?.deadlineMs ?? 45_000,
          probeDelayMs: control?.probeDelayMs,
          onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
          prefixes: () => [`x4drill_${name}_`],
          ledgers: () => [readRunLedger(ledgerOf(name), OWN(name, child.pid))],
        });
      } catch (error) { quiesceError = error; }
      finally {
        if (control) control.killedAt ??= Date.now();
        if (live()) { control?.kills.push({ pid: child.pid, at: Date.now() }); try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } }
      }
    })();
    if (control) control.pid = child.pid;
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; void kill(); }, timeoutMs);
    // The record-window control: kill once a database exists for an intent with no CREATED record yet. The watch is
    // awaited before the run settles, and its failure is part of the result (not a held database name), so run() fails
    // with it on a normally completing run too.
    let watchFailure;
    const watching = !killInWindow ? undefined : (async () => {
      const stall = Boolean(process.env.RESTORE_DRILL_MUT_STALL_WATCH);
      const client = watchClient(stall ? 500 : undefined);
      await client.connect();
      try {
        while (!killing && !exited && !terminal) {
          if (process.env.RESTORE_DRILL_MUT_FAIL_WATCH) throw new Error("control: the record-window watch fails");
          // The stalled-watch control: one query the server answers only after 3 s, past the watch's 500 ms query bound.
          if (stall) await client.query("SELECT pg_sleep(3)");
          const intents = readRunLedger(ledgerOf(name), OWN(name, child.pid)).uncommitted;
          if (intents.length) held.push(...(await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents])).rows.map((r) => r.datname));
          // The query took a turn of its own: the child may have exited, been found terminal, or a kill started meanwhile.
          if (killing || exited || terminal) break;
          if (held.length) { timedOut = true; void kill(); break; }
          await new Promise((r) => setTimeout(r, 10));
        }
      } finally { await closeClient(client, "the record-window watch"); }
    })().catch((error) => { watchFailure = `the record-window watch of run ${name}: ${error.message}`; });
    // A child that never started (no pid) is terminal at once: the timer is cleared, and the watch stops at its next turn,
    // so the run settles with the spawn error instead of waiting on a watch that has no exit to see.
    child.on("error", (error) => { spawnError = error; if (child.pid === undefined) { terminal = true; clearTimeout(timer); } });
    // A kill under way is waited for, so its quiesce error (if any) is part of the result.
    const finish = (unclosed) => {
      if (settled) return;
      settled = true;
      clearTimeout(closeBound);
      void Promise.all([killing, watching]).then(() => resolve({ pid: child.pid, status: exitStatus ?? null, signal: exitSignal ?? null, stdout, stderr, held, quiesceError, unclosed, watchFailure,
        error: spawnError ?? (timedOut ? Object.assign(new Error(`spawn ${process.execPath} ETIMEDOUT`), { code: "ETIMEDOUT" }) : undefined) }));
    };
    child.on("exit", (status, signal) => {
      exited = true;
      exitStatus = status; exitSignal = signal;
      clearTimeout(timer);
      if (control) control.exitAt = Date.now();
      closeBound = setTimeout(() => finish(true), CLOSE_AFTER_EXIT_MS);
    });
    // A failed spawn has no exit; its close still settles the run, and makes the child terminal for the watch.
    child.on("close", (status, signal) => { if (!exited) { terminal = true; exitStatus = status; exitSignal = signal; clearTimeout(timer); } finish(false); });
  });
}
async function run(pattern, module, { killInWindow = false } = {}) {
  const name = `r${randomBytes(5).toString("hex")}`;
  try {
    const result = await suiteChild(name, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
      { ...process.env, RESTORE_DRILL_RUN: name, RESTORE_DRILL_LEDGER: ledgerOf(name), ...(module ? { RESTORE_DRILL_TEST_MODULE: module } : {}) }, 180_000, killInWindow);
    const left = result.pid ? await sweep(name, result.pid) : 0;
    if (result.quiesceError) throw new Error(`quiesce of the suite child of run ${name} before its kill: ${result.quiesceError.message}`);
    // The child's own result goes with the error, so a control can tell a watch failure from a failed child.
    if (result.watchFailure) throw Object.assign(new Error(result.watchFailure), { result });
    if (result.unclosed) throw new Error(`the suite child of run ${name} exited, but its output did not close within ${CLOSE_AFTER_EXIT_MS / 1000} s (a process holds its pipes)`);
    // The run's ledger is removed only once its cleanup is verified; after a failed sweep it stays, with the directory.
    rmSync(ledgerOf(name), { force: true });
    return { ...result, left, output: result.stdout + result.stderr };
  } catch (error) { process.stderr.write(`LEDGER KEPT ${ledgerOf(name)}\n`); throw error; }
}

// Ownership control: under one fake pid and run, a database recorded as created is dropped; one of the run's own shape
// with no record, an intent with no record that its CREATE committed (its database exists), a record with no intent
// before it, a malformed line naming a database, another pid's database and the pid's spaced source all survive, and the
// sweep fails naming each ambiguous entry and the spaced source. The control drops every fixture itself.
{
  const fake = 2147480000 + Math.floor(Math.random() * 3000);
  const runName = `r${randomBytes(5).toString("hex")}`;
  const name = (label, run = runName, pid = fake) => `x4drill_${run}_${label}_${pid}_${randomBytes(4).toString("hex")}_restore_check`;
  const own = name("own"), unowned = name("unrec"), uncommitted = name("uncom"), orphan = name("orph"), neighbour = `x4drill_${runName}0_other_${fake}_${randomBytes(4).toString("hex")}_restore_check`;
  const odd = `x4drill o'q ${fake}`;
  const first = [own, unowned, uncommitted, orphan, neighbour, odd];
  // The valid-ledger run has a pid of its own, so the spaced source above is not its business.
  const validRun = `r${randomBytes(5).toString("hex")}`, validPid = fake + 3000, validOwn = name("own", validRun, validPid), validStray = name("stray", validRun, validPid);
  const fixtures = [...first, validOwn, validStray];
  const bad = `CREATED ${name("bad")}" WITH (FORCE); DROP DATABASE "${neighbour}`;
  const admin = adminClient();
  await admin.connect();
  let failure;
  try {
    writeFileSync(ledgerOf(runName), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
    for (const d of first) await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(d)}`);
    await assert.rejects(sweep(runName, fake), (error) => {
      assert.ok(error.message.includes(`${uncommitted} has no record that its CREATE committed, so it is left untouched`), `the uncommitted intent is reported: ${error.message}`);
      assert.ok(error.message.includes(`ledger line ${JSON.stringify(bad)} rejected`), "the malformed line is reported");
      assert.ok(error.message.includes(`ledger line ${JSON.stringify(`CREATED ${orphan}`)} rejected`), "a record with no intent before it is reported");
      assert.ok(error.message.includes(`${JSON.stringify(odd)} is left; no ledger records it`), "the spaced source is reported");
      assert.ok(error.message.includes(`${unowned} is under the run's prefix with no ledger record, so it is left untouched`), "the unrecorded database under the run's prefix is reported");
      return true;
    }, "a sweep with ambiguous entries fails, naming each");
    const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [first]);
    assert.deepEqual(rows.map((r) => r.datname), [unowned, uncommitted, orphan, neighbour, odd].sort(), "the sweep dropped only its recorded database; the unrecorded one of the run's own shape survives");
    // An otherwise valid ledger: the recorded database is dropped, and an unrecorded one under the run's exact prefix is
    // still named and left in place, so such a sweep never passes silently.
    writeFileSync(ledgerOf(validRun), [`INTENT ${validOwn}`, `CREATED ${validOwn}`, ""].join("\n"));
    for (const d of [validOwn, validStray]) await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(d)}`);
    // A backend tagged with the run's admin tag (`<prefix>admin`), busy but showing no CREATE, stands in for one the server
    // has been sent but does not show yet: the sweep must end it by its tag.
    const tagged = new pg.Client({ connectionString: Object.assign(new URL(base), { pathname: "/postgres" }).toString(), application_name: `x4drill_${validRun}_admin` });
    tagged.on("error", () => undefined);
    await tagged.connect();
    const { rows: [{ pid: taggedPid }] } = await tagged.query("SELECT pg_backend_pid() AS pid");
    const busy = tagged.query("SELECT pg_sleep(30)").catch(() => undefined);
    await assert.rejects(sweep(validRun, validPid), (error) => {
      assert.equal(error.message, `sweep of run ${validRun}: ${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "a valid ledger's sweep names the unrecorded database, and only it");
      return true;
    }, "a sweep that finds an unrecorded database under its prefix fails");
    await busy; await tagged.end().catch(() => undefined);
    assert.equal((await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [taggedPid])).rowCount, 0, "the sweep ended the backend carrying the run's admin tag");
    const { rows: validLeft } = await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]]);
    assert.deepEqual(validLeft.map((r) => r.datname), [validStray], "with a valid ledger, the recorded database is dropped and the unrecorded one survives");
  } catch (error) { failure = error; }
  // Teardown: every drop and the close are attempted, each failure named. The control's ledgers are removed only once
  // every fixture is dropped; after a failed teardown they stay as the record of what the control made (and the script,
  // exiting non-zero, keeps its ledger directory and names it).
  const teardown = [];
  for (const d of fixtures) {
    try { await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(d)} WITH (FORCE)`); } catch (error) { teardown.push(`drop of ${d}: ${error.message}`); }
  }
  try { await admin.end(); } catch (error) { teardown.push(`close of the control's connection: ${error.message}`); }
  if (!teardown.length) for (const r of [runName, validRun]) rmSync(ledgerOf(r), { force: true });
  else teardown.push(`the control's ledgers are kept: ${[runName, validRun].map(ledgerOf).join(", ")}`);
  // The control's own failure stays first; a teardown failure is added to it, never put in its place.
  if (teardown.length) throw new Error(`the ownership control's teardown failed: ${[...(failure ? [failure.message] : []), ...teardown].join("; ")}`);
  if (failure) throw failure;
  process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's prefix (with a valid ledger too), an uncommitted intent, a record with no intent, a malformed line and the spaced source are left untouched and reported\n");
}

// Record-window control: a kill between a CREATE's commit and its record (the suite is held there by
// RESTORE_DRILL_RECORD_DELAY_MS) must first let the suite write the record, so the sweep drops it instead of refusing it.
{
  process.env.RESTORE_DRILL_RECORD_DELAY_MS = "1500";
  let result;
  try { result = await run(JOURNEYS[0], undefined, { killInWindow: true }); } finally { delete process.env.RESTORE_DRILL_RECORD_DELAY_MS; }
  // run() did not throw, so its sweep was clean and its quiesce succeeded: the held database was recorded before the kill.
  assert.ok(result.held.length > 0 && result.held.every((n) => n.startsWith("x4drill_")), `the record window: the child was killed with a committed CREATE not yet recorded (${result.held.join(", ")})`);
  assert.equal(result.signal, "SIGKILL", "the record window: the child was killed");
  const check = adminClient(); await check.connect();
  try { assert.deepEqual((await check.query("SELECT datname FROM pg_database WHERE datname = ANY($1)", [result.held])).rows, [], "the record window: the held database is gone"); }
  finally { await check.end(); }
  process.stdout.write("CONTROL a suite child killed between a CREATE's commit and its record: it recorded it first, and its sweep was clean\n");
}
// Watch-failure control: the record-window watch fails at once (RESTORE_DRILL_MUT_FAIL_WATCH) while the run itself
// completes normally, with no kill. The run must still fail, naming the watch, and its held list holds no such text.
{
  process.env.RESTORE_DRILL_MUT_FAIL_WATCH = "1";
  let error;
  try { error = await run(JOURNEYS[0], undefined, { killInWindow: true }).then(() => undefined, (e) => e); }
  finally { delete process.env.RESTORE_DRILL_MUT_FAIL_WATCH; }
  assert.match(String(error?.message), /^the record-window watch of run r[0-9a-f]{10}: control: the record-window watch fails$/, `the watch failure: the run fails naming the watch (${error})`);
  assert.deepEqual([error.result?.status, error.result?.signal, error.result?.error], [0, null, undefined], "the watch failure: the child itself completed normally (exit 0, no signal, no error)");
  process.stdout.write("CONTROL a record-window watch that fails on a normally completing run fails that run\n");
}
// Stalled-watch control: the watch's query stalls past its bound (RESTORE_DRILL_MUT_STALL_WATCH: a 500 ms bound, a 3 s
// pg_sleep). The run must still settle, reach its sweep, and fail naming the watch's timeout, with the child itself
// completing normally.
{
  process.env.RESTORE_DRILL_MUT_STALL_WATCH = "1";
  let error;
  try { error = await run(JOURNEYS[0], undefined, { killInWindow: true }).then(() => undefined, (e) => e); }
  finally { delete process.env.RESTORE_DRILL_MUT_STALL_WATCH; }
  assert.match(String(error?.message), /^the record-window watch of run r[0-9a-f]{10}: Query read timeout$/, `the stalled watch: the run fails naming the watch's query timeout (${error})`);
  assert.deepEqual([error.result?.status, error.result?.signal, error.result?.error], [0, null, undefined], "the stalled watch: the child itself completed normally");
  assert.equal(typeof error.result?.pid, "number", "the stalled watch: the run had a child to sweep for");
  process.stdout.write("CONTROL a record-window watch whose query stalls past its bound fails the run by name, and the run still settles\n");
}
// Failed-spawn control: the suite child cannot be spawned at all (no such executable), with the record-window watch on.
// The run must settle well within a bound, with the original spawn error, and its watch must stop and close its client
// rather than loop on a child that never had an exit.
{
  spawnPathControl = "/nonexistent/x4drill-node";
  const started = Date.now();
  let result;
  try { result = await Promise.race([suiteChild(`r${randomBytes(5).toString("hex")}`, [], process.env, 20_000, true), new Promise((r) => setTimeout(r, 10_000, "unsettled").unref())]); }
  finally { spawnPathControl = undefined; }
  assert.notEqual(result, "unsettled", "a failed spawn: the run settles within 10 s, with its record-window watch on");
  assert.equal(result.error?.code, "ENOENT", "a failed spawn: the run returns the original spawn error");
  assert.deepEqual([result.watchFailure, result.held, result.quiesceError], [undefined, [], undefined], "a failed spawn: the watch stopped cleanly, held nothing, and nothing was killed");
  process.stdout.write(`CONTROL a suite child that cannot be spawned settles with its spawn error, its watch stopped (${Date.now() - started} ms)\n`);
}
// Exit-before-close controls: a suite child that starts a detached grandchild sharing its stdout and stderr, then ends,
// so Node reports its `exit` long before its `close`. The child is retired at the exit: from then on nothing may signal
// its pid. Two ways in: the timer (the child exits before its timeout, which would fire while the pipes are still open),
// and an in-flight quiesce (the timeout starts a quiesce whose probes answer only after 1.5 s, and the child is killed
// from outside, as the kernel's OOM killer would, while a probe is pending). In both, no signal (the quiesce's or the
// final SIGKILL) may reach the pid after its exit, and the close, when it comes, still collects the output.
{
  const child = (holdMs, exitMs) => ["-e", `const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${holdMs})"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); g.unref(); process.stdout.write("GRANDCHILD " + g.pid + "\\n"); setTimeout(() => process.exit(0), ${exitMs});`];
  const fresh = () => `r${randomBytes(5).toString("hex")}`;
  // The timer: the child exits at 100 ms, its 400 ms timeout would fire while the grandchild holds the pipes (2.5 s).
  {
    const control = { signals: [], kills: [] };
    const result = await suiteChild(fresh(), child(2_500, 100), process.env, 400, false, control);
    assert.ok(control.exitAt !== undefined, "exit before close, timer: the child's exit was seen");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, timer: the close still collected the output");
    assert.deepEqual([result.error, result.status, result.unclosed], [undefined, 0, false], "exit before close, timer: the timeout never fired after the exit");
    assert.deepEqual([control.signals, control.kills], [[], []], "exit before close, timer: nothing was sent to the child's pid");
  }
  // An in-flight quiesce: the 500 ms timeout starts it (SIGSTOP, after the grandchild has started), the child is killed
  // from outside at 800 ms while the quiesce's probe is pending, and the grandchild holds the pipes for 12 s.
  {
    const control = { deadlineMs: 10_000, probeDelayMs: 1_500, signals: [], kills: [] };
    const running = suiteChild(fresh(), child(12_000, 60_000), process.env, 500, false, control);
    // The child is still unreaped (stopped by the quiesce), so its pid is still its own.
    const outside = setTimeout(() => { try { process.kill(control.pid, "SIGKILL"); } catch { /* gone */ } }, 800);
    let result;
    try { result = await running; } finally { clearTimeout(outside); }
    assert.ok(control.exitAt !== undefined, "exit before close, in-flight quiesce: the child's exit was seen");
    assert.ok(control.killedAt !== undefined && control.killedAt > control.exitAt + 1_000, "exit before close, in-flight quiesce: the quiesce was still running well after the exit");
    assert.deepEqual(control.signals.filter((x) => x.at >= control.exitAt), [], "exit before close, in-flight quiesce: the quiesce sent nothing after the exit");
    assert.deepEqual(control.kills, [], "exit before close, in-flight quiesce: no final SIGKILL went to the released pid");
    assert.deepEqual([result.signal, result.unclosed], ["SIGKILL", false], "exit before close, in-flight quiesce: the outside kill ended the child, and the close still came");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, in-flight quiesce: the close still collected the output");
  }
  process.stdout.write("CONTROL a suite child that exits long before its pipes close: retired at the exit, so neither its timer nor an in-flight quiesce signalled its pid afterwards\n");
}
// The quiesce's own deadline, on a real sleeping process group with a probe that answers late.
{
  const sleeper = () => spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" });
  const seen = await checkQuiesceDeadline(sleeper);
  process.stdout.write(`CONTROL quiesceGroup past its deadline: settled in ${seen.settledMs} ms, ${seen.signals} signal sent (the first stop), none after\n`);
  const near = await checkQuiesceResumeNearDeadline(sleeper);
  process.stdout.write(`CONTROL quiesceGroup near its deadline: no resume it could not stop again in time, the group left stopped (${near.states.join(", ")})\n`);
}

const baseline = await run();
assert.equal(baseline.status, 0, `unmutated restore-drill suite must pass\n${baseline.output}`);
assert.match(baseline.stdout, new RegExp(`^# pass ${JOURNEYS.length}$`, "m"), `all ${JOURNEYS.length} journeys pass\n${baseline.output}`);
assert.equal(baseline.left, 0, "the unmutated suite leaves no database behind");
for (const journey of JOURNEYS) {
  const alone = await run(journey);
  assert.equal(alone.status, 0, `${journey} must pass alone\n${alone.output}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs alone as one passing test\n${alone.output}`);
}
for (const [name, pattern, from, to] of mutations) {
  assert.equal(original.split(from).length - 1, 1, `${name} binds once`);
  const target = new URL(`./restore-drill-mutation-${process.pid}.js`, source);
  try {
    await writeFile(target, original.replace(from, to));
    const result = await run(pattern, `${target.href}?mutation=${encodeURIComponent(name)}`);
    assert.equal(result.error, undefined, `${name}: runner error ${result.error}`);
    assert.notEqual(result.status, 0, `${name} survived\n${result.output}`);
    assert.match(result.output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${result.output}`);
    assert.match(result.stdout, /^# fail 1$/m, `${name}: exactly one failure\n${result.output}`);
    assert.doesNotMatch(result.output, /SyntaxError|ERR_MODULE_NOT_FOUND|PREREQUISITE/, `${name}: infrastructure failure\n${result.output}`);
    assert.match(result.output, /code: 'ERR_ASSERTION'/, `${name}: must die by AssertionError\n${result.output}`);
    process.stdout.write(`killed: ${name} (${pattern})\n`);
  } finally { await unlink(target).catch(() => undefined); }
}
const restored = await run();
assert.equal(restored.status, 0, `unmutated restore-drill suite must still pass\n${restored.output}`);
process.stdout.write(`${mutations.length}/${mutations.length} X-4 restore drill mutations killed (${JOURNEYS.length} journeys passed alone first)\n`);
