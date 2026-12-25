import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkQuiesceDeadline, checkQuiesceResumeNearDeadline, quiesceGroup } from "./helpers/run-database-ledger.mjs";

// M-7 account link churn through the operator CLI (postgres-import-link-churn): staff relink or unlink a legacy
// candidate after a complete import or inside one run, and each person-bound mode runs again. Each mutation rewrites one
// built module in place, the named journey must fail by its own assertion with the pinned message (the assertion this
// mutant targets, not any other), and the module is restored before the next. These target what the pinned behaviour
// depends on: the promotions' link recheck under FOR SHARE (contacts and documents), their pending walks excluding only
// the principal's own promotions, the history modes' digests naming the person (so a relink is a conflict), the link
// read seeing an unlink, candidatework's legacy totals holding a run whose rows went to a principal no longer linked,
// and receipts that carry no person. The signal, timeout and cleanup handling is the document delta harness's
// (import-doc-delta-mutations.mjs), with this suite's names.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the link churn mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(built("packages/db/test/helpers/pay-aware-fixture-reset.js"));
  try { assertDisposableFixturePool({ options: { connectionString: process.env.DATABASE_URL } }); } catch (error) {
    throw new Error(`the link churn mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
/**
 * Positive ownership: a run drops only the databases its own ledger records. Before each CREATE the suite appends
 * `INTENT <name>` to the run's ledger file, and right after the CREATE commits it appends `CREATED <name>`
 * (LINK_CHURN_LEDGER, set only by this harness). A sweep drops exactly the recorded, well-formed names of its run, quoted as
 * identifiers. A name with no record (even one under the run's prefix), a malformed line, and an intent whose CREATE may
 * have committed without its record are left untouched and reported. The ledger directory is made by the outermost
 * harness and handed to its copies (LINKCHURN_MUT_LEDGER_DIR), so an owner reads a killed copy's ledgers too.
 */
const LEDGER_DIR = process.env.LINKCHURN_MUT_LEDGER_DIR ?? mkdtempSync(join(tmpdir(), "lchn-ledger-"));
if (process.env.LINKCHURN_MUT_LEDGER_DIR === undefined) {
  process.env.LINKCHURN_MUT_LEDGER_DIR = LEDGER_DIR;
  process.on("exit", () => rmSync(LEDGER_DIR, { recursive: true, force: true }));
}
const ledgerOf = (runName) => join(LEDGER_DIR, `${runName}.ledger`);
const cli = built("tools/legacy-import/src/m4-cli.js");
const candidates = built("tools/legacy-import/src/m5-candidate.js");
const payPlan = built("tools/legacy-import/src/m5-pay.js");
const applications = built("tools/legacy-import/src/recruit-applications.js");
// The CLI loads the contact promotion through @studenthub/db/import (packages/db/dist); the suite builds the document
// promotion from its own import of the private-documents module. Both are checked byte for byte too.
const contacts = new URL("../dist/import/person-contact-promotion.js", import.meta.url);
const store = built("packages/private-documents/src/legacy-promotion.js");
const suiteUrl = built("packages/db/test/postgres-import-link-churn.test.js");
const suite = fileURLToPath(suiteUrl);
const J = (mode, kase) => `LINK_CHURN_${mode}_${kase}`;
const FIRST = "where the person-bound rows sit after the first run", AFTER = "where the person-bound rows sit after the rerun";
const REFS = "the refs the rerun's private report names", EXITS = "the exits of the first run, the rerun and the run after it";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // The promotions recheck the link inside their own transaction, so a link moved after the pending read promotes nothing to the old principal.
  ["the contact promotion reads the first recorded link, not the current one", FIRST, J("PROMOTE", "MIDRUN"), contacts,
    [['"SELECT legacy_candidate_id FROM legacy_account_links WHERE principal_id = $1 FOR SHARE"',
      `"SELECT legacy_candidate_id FROM legacy_account_link_events WHERE principal_id = $1 AND kind = 'linked' ORDER BY occurred_at LIMIT 1"`]]],
  ["the document promotion does not recheck the link", FIRST, J("DOCPROMOTE", "MIDRUN"), store,
    [["                if (link.rowCount !== 1)\n                    return 'notLinked';\n                if (link.rows[0].legacy_candidate_id !== staged.legacyId)\n                    return 'linkChanged';\n", ""]]],
  // The pending walks exclude a principal's own promotions only, so the newly linked person is taken up (contacts) or
  // held as promotedElsewhere (documents).
  ["contact pending excludes a candidate promoted to anyone", AFTER, J("PROMOTE", "RELINK"), contacts,
    [["WHERE p.principal_id = l.principal_id)", "WHERE p.legacy_candidate_id = l.legacy_candidate_id)"]]],
  ["document pending excludes a candidate's kind promoted to anyone", "the rerun's counts", J("DOCPROMOTE", "RELINK"), cli,
    [["WHERE p.principal_id = l.principal_id AND p.kind = d.kind)", "WHERE p.legacy_candidate_id = d.legacy_candidate_id AND p.kind = d.kind)"]]],
  // The history modes' digests name the person, so a stored row on the old principal is a conflict, not unchanged.
  ["a recruit application's digest leaves out its person", REFS, J("RECRUIT", "RELINK"), applications,
    [["planned.push({ ...body, digest: digestOf(body) });", "planned.push({ ...body, digest: digestOf({ ...body, principalId: null }) });"]]],
  ["a pay history line's digest leaves out its person", REFS, J("PAYHISTORY", "RELINK"), payPlan,
    [["digest: digestOf({ ...l.line, settled })", "digest: digestOf({ ...l.line, personId: null, settled })"]]],
  // The link read sees an unlink.
  ["an unlinked candidate still resolves to its last principal", REFS, J("PAYHISTORY", "UNLINK"), candidates,
    [["FROM legacy_account_links\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id",
      "FROM (SELECT legacy_candidate_id, principal_id FROM legacy_account_links UNION SELECT legacy_candidate_id, principal_id FROM legacy_account_link_events WHERE kind = 'unlinked') x\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id"]]],
  // candidatework's legacy totals read back what was stored per person, so the rows written to the old principal hold the run.
  ["candidatework completes whatever its legacy totals say", EXITS, J("CANDIDATEWORK", "MIDRUN"), cli,
    [["const complete = outcome.complete && totalsAgree;", "const complete = outcome.complete;"]]],
  // Receipts carry counts only.
  ["the candidatework receipt names the linked principals", "no receipt carries a person, a legacy id or a legacy ref", J("CANDIDATEWORK", "RELINK"), cli,
    [["dayDrift: days.drift, legacyTotals: totals });\n    bind(bound, counts);", 'dayDrift: days.drift, legacyTotals: totals });\n    bind({ ...bound, staging: [...links.values()].join(",") }, counts);']]],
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
 * - A suite child still running is ended the way its timeout ends it: brought to a point where every database its run
 *   made is recorded (quiesceGroup), then killed.
 * A copy of this harness that the outer controls start is owned whole (see `ownedHarness`): its process group, the built
 * modules' original bytes and its exact run names. So a copy the outer timeout kills, mid-suite and unable to clean up after
 * itself, still leaves no process, no mutated module and no database behind.
 * LINKCHURN_MUT_REPORT_RUNS (set only by `ownedHarness`) makes the copy write `RUN <run name>` to its stdout (a pipe, so the
 * write is synchronous on Linux) before that run's suite child can make any database; its owner sweeps exactly those names.
 * LINKCHURN_MUT_INTERRUPT (set only by the interruption controls below, for a child copy of this harness) makes the run
 * send itself SIGTERM at one point: `write` (just before the mutant is written) or `child` (just before a suite child
 * starts); `none` runs the first mutant with no signal (the timeout control), `full` the same against the whole suite, ten times over. LINKCHURN_MUT_FAIL_SWEEP (the cleanup-failure control only) makes a run's sweep fail, so the control can show
 * that such a stop is reported as failed.
 */
const INTERRUPT = process.env.LINKCHURN_MUT_INTERRUPT;
const REPORT_RUNS = process.env.LINKCHURN_MUT_REPORT_RUNS === "1";
/**
 * Every database check and sweep of the harness is bounded (pg has no connection or query timeout by default), so a
 * stalled server makes a cleanup or a verification report failure instead of waiting for ever.
 */
const boundedClient = (base = process.env.DATABASE_URL) => {
  // A timeout in DATABASE_URL's query string would override these caps (pg reads it over the config), so it is removed.
  const url = new URL(base);
  for (const key of ["query_timeout", "statement_timeout", "connect_timeout", "connectionTimeoutMillis"]) url.searchParams.delete(key);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  client.on("error", () => undefined);
  return client;
};
/** Ends a client within 5 s; past that its socket is destroyed and a named teardown error is thrown. */
async function closeBounded(client, label) {
  let timer;
  const ended = await Promise.race([
    client.end().then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
  ]);
  clearTimeout(timer);
  if (!ended) {
    client.connection?.stream?.destroy();
    throw new Error(`teardown of ${label}: client.end() did not finish within 5 s; its socket was destroyed`);
  }
}
/**
 * Runs `work` on a bounded client and always closes it within its bound. A close failure after a failed `work` is added
 * to that error (as a CleanupError naming both), never put in its place.
 */
async function withClient(label, work) {
  const client = boundedClient();
  let result, failure;
  try { await client.connect(); result = await work(client); } catch (error) { failure = error; }
  let closeFailure;
  try { await closeBounded(client, label); } catch (error) { closeFailure = error; }
  if (failure && closeFailure) throw new CleanupError([`${failure.message}`, closeFailure.message], { failure });
  if (failure) throw failure;
  if (closeFailure) throw closeFailure;
  return result;
}
const pending = { quiesceControl: undefined, stopping: false, restore: undefined, armed: undefined, active: new Set(), failures: [], runNames: new Set(), groups: new Set(), releases: new Set(), fixtures: new Set(), children: new Map() };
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
  // An owned harness copy is ended with its whole process group by its owner's stop hook (a release), which first brings it
  // to a point where every database its runs made is recorded; its owner then restores and sweeps (tracked work).
  for (const release of pending.releases) release();
  // This harness's own suite children are ended the same way, quiesced first.
  for (const kill of pending.children.values()) void kill();
  while (pending.active.size) await Promise.allSettled([...pending.active]);
  // Verify, not assume: the module holds its original bytes, and nothing of this process's runs is left on the server.
  try {
    if (armed && readFileSync(armed.file, "utf8") !== armed.original) pending.failures.push(`${armed.file.pathname} is still mutated`);
    // Every built module, including those a harness copy changed and its owner put back.
    harnessFiles.forEach((f, i) => { if (!readFileSync(f).equals(startBytes[i])) pending.failures.push(`${fileURLToPath(f)} differs from its bytes at start`); });
    const left = (await harnessDatabases()).filter((name) => [...pending.runNames].some((run) => name.startsWith(`lchn_${run}_`)) || pending.fixtures.has(name));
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
 * One child run of the suite under a fresh run name. The suite names every database it makes `lchn_<run name>_...`,
 * records each in the run's ledger, and drops each in its after hook, which a child killed by the timeout never runs; so
 * what the ledger records as created is dropped here, by its exact name. Nothing else is ever touched.
 */
function run(pattern, options) { return track(runOnce(pattern, options)); }
/**
 * One suite child, in this process's own group (so an owner that kills this harness's group kills it too), with the
 * result shape of spawnSync. Its one deliberate kill (the timeout, or a stop of this harness) first brings it to a point
 * where every database its run made is recorded (quiesceGroup, signalling the child alone), then SIGKILLs it.
 */
function suiteChild(runName, args, env, timeoutMs, killInWindow) {
  return new Promise((resolve) => {
    const held = [];
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", spawnError, timedOut = false, killing;
    const kill = () => killing ??= (async () => {
      try {
        const control = pending.quiesceControl;
        await quiesceGroup(child.pid, async () => { const client = boundedClient(); await client.connect(); return client; }, {
          processes: true,
          deadlineMs: control?.deadlineMs ?? QUIESCE_MS,
          probeDelayMs: control?.probeDelayMs,
          onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
          prefixes: () => [`lchn_${runName}_`],
          ledgers: () => [readLedger(runName)],
        });
      } catch (error) { pending.failures.push(`quiesce of the suite child of run ${runName} before its kill: ${error.message}`); }
      finally { if (pending.quiesceControl) pending.quiesceControl.killedAt ??= Date.now(); try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } }
    })();
    if (child.pid !== undefined) pending.children.set(child.pid, kill);
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; void kill(); }, timeoutMs);
    // The record-window control: kill once a database exists for an intent with no CREATED record yet.
    if (killInWindow) void (async () => {
      while (!killing && child.exitCode === null && child.signalCode === null) {
        const intents = readLedger(runName).uncommitted;
        if (intents.length) held.push(...await withClient("the record-window watch", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents])).rows.map((r) => r.datname)));
        if (held.length) { timedOut = true; void kill(); break; }
        await new Promise((r) => setTimeout(r, 10));
      }
    })().catch((error) => { pending.failures.push(`the record-window watch of run ${runName}: ${error.message}`); });
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      pending.children.delete(child.pid);
      resolve({ status, signal, stdout, stderr, held, error: spawnError ?? (timedOut ? Object.assign(new Error(`spawn ${process.execPath} ETIMEDOUT`), { code: "ETIMEDOUT" }) : undefined) });
    });
  });
}
async function runOnce(pattern, { killInWindow = false } = {}) {
  checkpoint();
  const runName = `r${randomBytes(5).toString("hex")}`;
  pending.runNames.add(runName);
  try {
    if (REPORT_RUNS) process.stdout.write(`RUN ${runName}\n`);
    interruptAt("child");
    if (INTERRUPT) process.stdout.write(`CHILD ${runName} starts\n`);
    // The suite file runs as the child itself (not under `--test`, which would run it in a grandchild that outlives a
    // killed runner and could still make a database after the drop below). Its tests run one at a time, in order.
    const result = await suiteChild(runName, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite],
      { ...process.env, LINK_CHURN_RUN: runName, LINK_CHURN_LEDGER: ledgerOf(runName) }, 300_000, killInWindow);
    checkpoint();
    return result;
  } finally {
    // The sweep always runs; its failure is named and raised (and recorded by track), never swallowed.
    try {
      await dropRunDatabases(runName);
      // The control's failure comes after the sweep's own awaits, as a real failure would, so a pending signal has had its turn.
      if (process.env.LINKCHURN_MUT_FAIL_SWEEP) throw new Error("control: the sweep fails");
    } catch (error) { throw new CleanupError([`sweep of run ${runName}: ${error.message}`]); }
  }
}
/**
 * A run's ledger, read and checked: `created` names were intended and recorded as created; `uncommitted` names were
 * intended with no record of their CREATE committing; `rejected` lines are malformed or name a database outside this
 * run's own naming (`lchn_<run>_<label>_<pid>_<12 hex>`, at most 63 characters), and are never acted on.
 */
function readLedger(runName) {
  const own = new RegExp(`^lchn_${runName}_[a-z0-9]{1,12}_[0-9]{1,10}_[0-9a-f]{12}$`);
  const file = ledgerOf(runName);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
  const intended = new Set(), created = new Set(), rejected = [];
  for (const line of lines) {
    const m = /^(INTENT|CREATED) ([^ ]+)$/.exec(line);
    if (!m || m[2].length > 63 || !own.test(m[2]) || (m[1] === "CREATED" && !intended.has(m[2]))) { rejected.push(line); continue; }
    (m[1] === "INTENT" ? intended : created).add(m[2]);
  }
  return { created: [...created], uncommitted: [...intended].filter((n) => !created.has(n)), rejected };
}
/**
 * Drops exactly the databases one run's ledger records as created, and nothing else. Anything ambiguous is left
 * untouched and named in the error: a rejected ledger line, and an uncommitted intent whose database exists anyway.
 */
async function dropRunDatabases(runName) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  const { created, uncommitted, rejected } = readLedger(runName);
  const ambiguous = [], stray = [];
  await withClient(`the sweep of run ${runName}`, async (client) => {
    // A SIGKILL can land while the child's CREATE DATABASE is running on the server; that statement would still commit
    // after the check below. So first end every backend still running the exact CREATE of an uncommitted intent, and
    // wait until none is left (the child is gone, so no new one can start).
    for (const name of uncommitted) {
      const statement = `CREATE DATABASE ${client.escapeIdentifier(name)}`;
      let left = 1;
      for (let i = 0; i < 200 && left > 0; i++) {
        const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND pid <> pg_backend_pid()", [statement]);
        left = rowCount;
        if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (left > 0) throw new Error(`the CREATE DATABASE of ${name} did not end`);
    }
    for (const name of created) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`);
    if (uncommitted.length) ambiguous.push(...(await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [uncommitted])).rows.map((r) => r.datname));
    // Inventory of the run's exact prefix, for reporting only: a database there that the ledger does not account for is
    // named in the error and left untouched (a prefix match never drops anything).
    const known = new Set([...created, ...uncommitted]);
    stray.push(...(await client.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [`lchn_${runName}_`])).rows
      .map((r) => r.datname).filter((n) => !known.has(n)));
  });
  const problems = [...rejected.map((line) => `ledger line ${JSON.stringify(line)} rejected, nothing done for it`),
    ...ambiguous.map((name) => `${name} has no record that its CREATE committed, so it is left untouched`),
    ...stray.map((name) => `${name} is under the run's prefix with no ledger record, so it is left untouched`)];
  if (problems.length) throw new Error(problems.join("; "));
  return created;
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
  return withClient("the database inventory", async (client) =>
    (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'lchn\\_%' ORDER BY 1")).rows.map((r) => r.datname));
}
const harnessFiles = [cli, candidates, payPlan, applications, contacts, store, suiteUrl];
/** The built modules as this process found them, for the stop handler's check of every module (not only its own mutant). */
const startBytes = harnessFiles.map((f) => readFileSync(f));
/**
 * Whether a process group still has a live member. Signal 0 succeeds for a group whose only members are zombies, which
 * would read as alive for ever, or (after a reap race) as gone while a member still runs; so on Linux the group is read
 * from /proc: a member is live unless its state is Z. Anything that cannot be read for certain counts as live (fail
 * closed), and so does any platform without /proc. `stats` is injectable for the parser control.
 */
function groupState(pgid, stats = procStats) {
  if (process.platform !== "linux") {
    try { process.kill(-pgid, 0); return "live"; } catch (error) { return error.code === "ESRCH" ? "gone" : "unknown"; }
  }
  let entries;
  try { entries = stats(); } catch { return "unknown"; }
  let live = false;
  for (const stat of entries) {
    if (stat === undefined) continue; // the process ended between the listing and the read
    // `pid (comm) state ppid pgrp ...`: comm can hold spaces and parentheses, so fields are counted after the last ')'.
    const close = stat.lastIndexOf(")");
    const fields = close < 0 ? [] : stat.slice(close + 2).split(" ");
    // A dead task the kernel is releasing (state X) reads ppid 0 and pgrp -1: it has ended, like an entry already gone.
    if (fields[0] === "X") continue;
    if (fields.length < 3 || !/^[A-Za-z]$/.test(fields[0]) || !/^\d+$/.test(fields[2])) return "unknown";
    if (Number(fields[2]) === pgid && fields[0] !== "Z") live = true;
  }
  return live ? "live" : "gone";
}
/** Every process's /proc/<pid>/stat line; undefined for a process that ended before it was read; any other error throws. */
function procStats() {
  return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map((n) => {
    try { return readFileSync(`/proc/${n}/stat`, "utf8"); } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") return undefined; throw error; }
  });
}
const groupAlive = (pid) => groupState(pid) !== "gone";
/** The bound on an owner's quiesce of a copy before its kill, apart from the 10 s the copy then has to exit. */
const QUIESCE_MS = 45_000;
function killGroup(pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
/**
 * Runs a copy of this harness that this process owns whole:
 * - its process group: the copy is started detached, as the leader of a group of its own, and the suite child it starts
 *   stays in that group; at the timeout (or, with `killMidSuite`, as soon as the copy's suite child has a
 *   database of its own, or when this harness is stopping) the whole group gets SIGKILL, and afterwards it must be gone;
 * - the built modules' original bytes, read before it starts: any module that differs afterwards is put back and named;
 * - its run names: the copy reports each exact run name before that run can make a database, and afterwards every
 *   database those runs' ledgers record as created is dropped by its exact name (never by a prefix).
 * Returns the copy's exit, its output, the modules it left mutated (already restored) and what the sweep dropped.
 */
function ownedHarness(env, { timeoutMs = 600_000, killMidSuite = false, probeFails = false, probeStalls = false, killInWindow = false } = {}) { return track(ownedHarnessOnce(env, timeoutMs, killMidSuite, probeFails, probeStalls, killInWindow)); }
async function ownedHarnessOnce(env, timeoutMs, killMidSuite, probeFails, probeStalls, killInWindow) {
  checkpoint();
  const originals = harnessFiles.map((f) => readFileSync(f));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)],
    { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, LINKCHURN_MUT_REPORT_RUNS: "1" } });
  let stdout = "", stderr = "", timedOut = false, closed = false, deadline, releaseWatch, probes = 0;
  /** The exact run names the copy has reported so far; each is also known to the stop handler's check. */
  const runs = () => {
    const names = [...stdout.matchAll(/^RUN (r[0-9a-f]{10})$/gm)].map((m) => m[1]);
    for (const n of names) pending.runNames.add(n);
    return names;
  };
  const ours = (n) => runs().some((r) => n.startsWith(`lchn_${r}_`));
  // Released when the copy is killed, closes, or this harness stops, so no probe can hold the watch past any of them.
  const released = new Promise((resolve) => { releaseWatch = resolve; });
  pending.releases.add(releaseWatch);
  const closing = new Promise((resolve) => child.on("close", (status, signal) => { closed = true; resolve({ status, signal }); }));
  child.on("error", () => undefined); // a failed spawn still emits close, and its error is the exit below
  // Every deliberate kill goes through one path: stop the group, bring it to a point where nothing its runs made is left
  // unrecorded (quiesceGroup), then SIGKILL it. A kill that skipped this could land between a CREATE's commit and its
  // CREATED record, leaving a database the sweep must refuse. A failure to get there is named, and the kill goes ahead.
  let killing, quiesceFailure;
  const killOwned = () => killing ??= (async () => {
    if (child.pid === undefined) return;
    // A copy that already exited has nothing in flight; there is nothing to stop.
    if (closed || !groupAlive(child.pid)) return killGroup(child.pid);
    // The quiesce settles by its own deadline (QUIESCE_MS), after which it sends nothing more and its probe client is
    // closed; the post-kill deadline starts only at the SIGKILL. The late-probe control sets `pending.quiesceControl`.
    const control = pending.quiesceControl;
    try {
      await quiesceGroup(child.pid, async () => { const client = boundedClient(); await client.connect(); return client; }, {
        deadlineMs: control?.deadlineMs ?? QUIESCE_MS,
        probeDelayMs: control?.probeDelayMs,
        onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
        prefixes: () => runs().map((r) => `lchn_${r}_`),
        ledgers: () => runs().map((r) => readLedger(r)),
      });
    } catch (error) { quiesceFailure = `quiesce of process group ${child.pid} before its kill: ${error.message}`; }
    finally { if (control) control.killedAt = Date.now(); killGroup(child.pid); }
  })();
  /** Kill and reap the whole group, put back changed modules, sweep its runs; each failure is named. */
  const ownedCleanup = async () => {
    const failures = [];
    let groupGone = true;
    if (child.pid !== undefined) {
      await killOwned();
      if (quiesceFailure) failures.push(quiesceFailure);
      // Reap the copy (bounded), then require its whole group gone before any database is touched.
      await Promise.race([closing, new Promise((r) => setTimeout(r, 5_000))]);
      // The group is judged by the wait's own last reading. Once a reading finds no live member the group cannot get one
      // back (only a reused id could, and that is not this group), so a later, uncertain reading never undoes it.
      let state = groupState(child.pid);
      for (let i = 0; i < 200 && state !== "gone"; i++) { await new Promise((r) => setTimeout(r, 25)); state = groupState(child.pid); }
      groupGone = state === "gone";
      if (!groupGone) failures.push(`process group ${child.pid} is still live after SIGKILL, or its state could not be read for certain (${state})`);
      pending.groups.delete(child.pid);
    }
    const mutatedAtEnd = [];
    harnessFiles.forEach((f, i) => {
      try {
        if (!readFileSync(f).equals(originals[i])) { mutatedAtEnd.push(fileURLToPath(f)); writeFileSync(f, originals[i]); }
      } catch (error) { failures.push(`restore of ${fileURLToPath(f)}: ${error.message}`); }
    });
    const ourDatabases = async () => (await harnessDatabases()).filter(ours);
    let leftAtEnd = [];
    if (groupGone) {
      // Each step is attempted whatever the one before it did: a failed inventory still lets every known run be swept.
      try { leftAtEnd = await ourDatabases(); } catch (error) { failures.push(`inventory of the copy's databases before the sweep: ${error.message}`); }
      for (const r of runs()) {
        try { await dropRunDatabases(r); } catch (error) { failures.push(`sweep of run ${r}: ${error.message}`); }
      }
      try {
        const after = await ourDatabases();
        if (after.length) failures.push(`databases left under the copy's runs: ${after.join(", ")}`);
      } catch (error) { failures.push(`check of the copy's databases after the sweep: ${error.message}`); }
    }
    return { failures, mutatedAtEnd, leftAtEnd };
  };
  // Ownership starts at the spawn: whatever happens from here (an observation that throws included) is caught, and the
  // cleanup above runs before this function returns or throws.
  let exit, failure, stopKill;
  /** The record-window control's databases: committed, with no record yet, when the owner decided to kill. */
  const windowHeld = [];
  try {
    if (child.pid !== undefined) pending.groups.add(child.pid);
    // Every kill (the deadline, the mid-suite watch, or this harness stopping) also arms a post-kill deadline: a copy that
    // has not closed 10 s after its group got SIGKILL is a failed shutdown, never a wait without end.
    let killedAt, onKilled;
    const postKill = new Promise((resolve) => { onKilled = () => setTimeout(() => resolve({ stuck: true }), 10_000); });
    const kill = (why = "owner") => {
      if (why !== "stop") timedOut = true;
      releaseWatch();
      // The 10 s post-kill deadline counts from the SIGKILL itself, after the quiesce that comes before it.
      void killOwned().then(() => { if (!killedAt) { killedAt = Date.now(); onKilled(); } });
    };
    stopKill = () => kill("stop");
    pending.releases.add(stopKill);
    closing.then(() => releaseWatch());
    deadline = setTimeout(kill, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    // Mid-suite: the copy has started its suite child and that child has made a database under one of its run names.
    // Each probe is bounded and raced against the release, so a stalled probe never keeps the watch from the cleanup.
    while (killMidSuite && !closed && !timedOut && !pending.stopping) {
      if (/^CHILD /m.test(stdout)) {
        // The observation-failure control: the probe throws once the copy's suite child is active.
        if (probeFails) throw new Error("control: the observation fails");
        // The stalled-probe control: a probe that never answers (as a stalled server would).
        probes++;
        const probe = probeStalls ? new Promise(() => {}) : harnessDatabases();
        const names = await Promise.race([probe, released.then(() => [])]);
        // The record-window control kills inside the window: a database exists for an intent with no CREATED record yet.
        if (killInWindow) { const held = runs().flatMap((r) => readLedger(r).uncommitted.filter((n) => names.includes(n))); if (held.length) { windowHeld.push(...held); kill(); } else await new Promise((r) => setTimeout(r, 10)); continue; }
        // The kill waits for positive evidence too: a database of the copy's runs that its ledger records as created.
        if (names.some(ours) && runs().some((r) => readLedger(r).created.some((n) => names.includes(n)))) { kill(); continue; }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const settled = await Promise.race([closing, postKill]);
    if (settled.stuck) throw new Error(`the copy did not exit within 10 s of SIGKILL (process group ${child.pid} ${groupAlive(child.pid) ? "still live" : "gone, but never reported its exit"})`);
    exit = settled;
  } catch (error) { failure = error; } finally { clearTimeout(deadline); releaseWatch(); pending.releases.delete(releaseWatch); pending.releases.delete(stopKill); }
  const cleaned = await ownedCleanup();
  // A cleanup failure is added to the observation's own error, never put in its place.
  if (failure || cleaned.failures.length) {
    const error = new CleanupError([...(failure ? [`${failure.message}`] : []), ...cleaned.failures], { cleaned, failure, runs: runs(), pid: child.pid, stdout, probes });
    // Only the observation-failure control's own expected error, with a clean cleanup, is left for the control to check;
    // any real cleanup failure stays visible to track and the stop handler.
    if (probeFails && failure?.message === "control: the observation fails" && cleaned.failures.length === 0) recorded.add(error);
    // Likewise the late-probe control's own expected failure, when it is the only one.
    if (pending.quiesceControl && !failure && cleaned.failures.length === 1 && cleaned.failures[0].endsWith("before its kill: it did not finish within its 300 ms deadline")) recorded.add(error);
    throw error;
  }
  return { ...exit, timedOut, stdout, stderr, runs: runs(), pid: child.pid, probes, mutatedAtEnd: cleaned.mutatedAtEnd, leftAtEnd: cleaned.leftAtEnd, windowHeld };
}
/**
 * Interruption control: an owned copy of this harness, told to send itself SIGTERM at `point` during its first mutant,
 * must exit 143 having put every built module back byte for byte and left no database of its own (checked before its
 * owner's own restore and sweep).
 */
async function interruptionControl(point) {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: point });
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
 * copy cannot clean up; its owner must: the group is gone, the module it left mutated is put back, and its runs'
 * databases are dropped.
 */
async function timeoutControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true });
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `the timeout path: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "the timeout path: the suite child had started");
  assert.doesNotMatch(child.stdout, /^CLEANUP /m, "the timeout path: the copy never ran its own cleanup");
  assert.deepEqual(child.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the timeout path: the copy left its mutant written, and the owner put it back");
  assert.ok(child.leftAtEnd.length > 0, "the timeout path: the killed suite left databases, and the owner swept them");
  assert.deepEqual(harnessFiles.map(sha), before, "the timeout path: every built module is byte-identical to before");
  assert.ok(child.runs.length > 0, "the timeout path: the copy reported its run");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the timeout path: nothing is left under the copy's runs");
  process.stdout.write(`CONTROL a copy killed mid-suite: process group gone, ${child.mutatedAtEnd.length} module restored, ${child.leftAtEnd.length} database(s) swept by its owner\n`);
}

/**
 * Observation-failure control: the owner's watch of a copy throws while the copy's suite child is active (first mutant
 * written). The owner must still kill and reap the whole group, put the module back and sweep its runs, and its error
 * must name the failed observation and nothing else.
 */
async function observationControl() {
  const before = harnessFiles.map(sha);
  const error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true, probeFails: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `the observation fails: the owner reports an error (${error})`);
  // The failure point was reached: the copy's suite child was active when the observation threw.
  assert.match(error.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "the observation fails: the copy's suite child had started");
  assert.deepEqual(error.failures, ["control: the observation fails"], "the observation fails: the error names it, and the cleanup itself had no failure");
  assert.equal(groupAlive(error.pid), false, "the observation fails: the copy's whole process group is gone");
  assert.deepEqual(error.cleaned.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the observation fails: the copy's written mutant was put back by its owner");
  assert.deepEqual(harnessFiles.map(sha), before, "the observation fails: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => error.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the observation fails: nothing is left under the copy's runs");
  process.stdout.write("CONTROL an observation that throws mid-suite: process group gone, module restored, runs swept by the owner\n");
}

/**
 * Late-probe control: the owner's quiesce of a copy it kills mid-suite has a short deadline (300 ms), and each of its
 * probes answers only after 1.5 s, so the deadline passes with a probe pending. The quiesce must settle at its deadline,
 * reported as a cleanup failure, and send no signal from the moment the reap starts, even when that probe answers later.
 * The owner still kills, reaps, restores and sweeps.
 */
async function lateProbeControl() {
  const before = harnessFiles.map(sha);
  const control = { deadlineMs: 300, probeDelayMs: 1_500, signals: [] };
  pending.quiesceControl = control;
  let error;
  try { error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true }).then(() => undefined, (e) => e); }
  finally { pending.quiesceControl = undefined; }
  // Long enough for the pending probe to answer, and for any round after it to have sent its signals.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.ok(error instanceof CleanupError, `the late probe: the owner reports the quiesce that passed its deadline (${error})`);
  assert.ok(error.failures.some((f) => f.endsWith("before its kill: it did not finish within its 300 ms deadline")), `the late probe: the failure names the deadline\n${error.failures.join("\n")}`);
  assert.ok(control.killedAt !== undefined, "the late probe: the owner went on to the kill");
  assert.deepEqual(control.signals.filter((s) => s.at >= control.killedAt), [], "the late probe: no signal is sent once the reap starts");
  assert.deepEqual(control.signals.map((s) => s.signal), ["SIGSTOP"], "the late probe: the only signal is the stop before the first probe");
  assert.equal(groupAlive(error.pid), false, "the late probe: the copy's whole process group is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "the late probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => error.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the late probe: nothing is left under the copy's runs");
  process.stdout.write("CONTROL a quiesce whose probe answers after its deadline: it settled at the deadline, sent nothing after the reap began, and the owner still cleaned up\n");
}
/**
 * Record-window control: a kill that lands after a CREATE committed and before the run recorded it would leave
 * a database the sweep must refuse. The copy's suite is held in that window (LINK_CHURN_RECORD_DELAY_MS), and its owner
 * kills it there: the owner must first let it write the record (quiesceGroup), so its sweep is clean.
 */
async function runRecordWindowControl() {
  process.env.LINK_CHURN_RECORD_DELAY_MS = "1500";
  let result;
  try { result = await run(undefined, { killInWindow: true }); } finally { delete process.env.LINK_CHURN_RECORD_DELAY_MS; }
  // run() did not throw, so its sweep was clean: the held database was recorded before the kill.
  assert.ok(result.held.length > 0, "a suite child's record window: it was killed with a committed CREATE not yet recorded");
  assert.equal(result.signal, "SIGKILL", "a suite child's record window: the child was killed");
  assert.deepEqual((await harnessDatabases()).filter((n) => result.held.includes(n)), [], "a suite child's record window: the held database is gone");
  process.stdout.write("CONTROL a suite child killed between a CREATE's commit and its record: it recorded it first, and its sweep was clean\n");
}
async function recordWindowControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none", LINK_CHURN_RECORD_DELAY_MS: "1500" }, { killMidSuite: true, killInWindow: true });
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `the record window: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  // The cleanup did not fail (ownedHarness would have thrown): each held database was recorded before the kill. Whether the
  // suite's own teardown dropped it in the moment the copy ran, or the owner's sweep did, it is gone.
  assert.ok(child.windowHeld.length > 0, "the record window: the owner killed with a committed CREATE not yet recorded");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.windowHeld.includes(n)), [], "the record window: the held database is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "the record window: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the record window: nothing is left under the copy's runs");
  process.stdout.write(`CONTROL a kill between a CREATE's commit and its record: the owner let the copy record it first, and the cleanup was clean (${child.leftAtEnd.length} swept by the owner)\n`);
}

/**
 * Stalled-probe control: the owner's database probe never answers once the copy's suite child is active. The deadline
 * must still kill the group and release the watch, so the cleanup runs: group gone, module put back, runs swept.
 */
async function stalledProbeControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "full" }, { killMidSuite: true, probeStalls: true, timeoutMs: 8_000 });
  // The failure point was reached: the copy's suite child had started and the owner was inside a probe that never answered.
  assert.match(child.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "a stalled probe: the copy's suite child had started");
  assert.equal(child.probes, 1, "a stalled probe: the owner entered exactly one probe, which never answered");
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `a stalled probe: the deadline killed the copy\n${child.stdout}${child.stderr}`);
  assert.equal(groupAlive(child.pid), false, "a stalled probe: the copy's whole process group is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "a stalled probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "a stalled probe: nothing is left under the copy's runs");
  process.stdout.write("CONTROL a probe that never answers: the deadline still reached the cleanup (group gone, modules unchanged, runs swept)\n");
}
/**
 * Ownership control: a sweep drops only what its run's ledger records as created. A database under the run's own
 * prefix with no record, an intent with no record that its CREATE committed, a record with no intent before it, a
 * malformed line and another run's database all survive, and the sweep fails naming each ambiguous entry. It is tracked
 * through its teardown, and every fixture name is known to the stop handler's check, so an interruption waits for the
 * teardown and then verifies that no fixture is left.
 */
function exactNameControl() { return track(exactNameControlOnce()); }
async function exactNameControlOnce() {
  checkpoint();
  const runName = `r${randomBytes(5).toString("hex")}`, name = (n) => `lchn_${runName}_ctl_${n}_${randomBytes(6).toString("hex")}`;
  // own: intended and recorded as created. unowned: the run's own prefix and shape, but no record. uncommitted: an intent
  // with no record of its CREATE committing, whose database exists. orphan: recorded as created with no intent before it.
  // neighbour: another run's prefix. A malformed line names a database the sweep must never touch.
  const own = name(1), unowned = name(2), uncommitted = name(3), orphan = name(5), neighbour = `lchn_${runName}0_other`;
  const validRun = `r${randomBytes(5).toString("hex")}`, validOwn = `lchn_${validRun}_ctl_7_${randomBytes(6).toString("hex")}`, validStray = `lchn_${validRun}_ctl_8_${randomBytes(6).toString("hex")}`;
  const first = [own, unowned, uncommitted, orphan, neighbour], fixtures = [...first, validOwn, validStray];
  const bad = `CREATED ${name(4)}" WITH (FORCE); DROP DATABASE "${neighbour}`;
  for (const d of fixtures) pending.fixtures.add(d);
  let failure;
  try {
    writeFileSync(ledgerOf(runName), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
    await withClient("the ownership control", async (client) => {
      for (const d of first) { checkpoint(); await client.query(`CREATE DATABASE ${client.escapeIdentifier(d)}`); }
      const made = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [first])).rows.map((r) => r.datname);
      assert.deepEqual(made, [...first].sort(), "every fixture exists before the sweep");
      await assert.rejects(dropRunDatabases(runName), (error) => {
        assert.match(error.message, new RegExp(`${uncommitted} has no record that its CREATE committed, so it is left untouched`), "the uncommitted intent is reported");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(bad)} rejected`), "the malformed line is reported");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(`CREATED ${orphan}`)} rejected`), "a record with no intent before it is reported");
        assert.ok(error.message.includes(`${unowned} is under the run's prefix with no ledger record, so it is left untouched`), "the unrecorded database under the run's prefix is reported");
        assert.ok(!error.message.includes(`${neighbour} is under`), "another run's database is not this run's to report");
        return true;
      }, "a sweep with ambiguous entries fails, naming each");
      const left = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [fixtures])).rows.map((r) => r.datname);
      assert.deepEqual(left, [unowned, uncommitted, orphan, neighbour].sort(), "the sweep dropped only its recorded database; the unrecorded one under its own prefix survives");
      // An otherwise valid ledger: the run's own recorded database is dropped, and an unrecorded one under its exact
      // prefix is still reported by name and left in place (the sweep does not pass silently).
      writeFileSync(ledgerOf(validRun), [`INTENT ${validOwn}`, `CREATED ${validOwn}`, ""].join("\n"));
      for (const d of [validOwn, validStray]) { checkpoint(); await client.query(`CREATE DATABASE ${client.escapeIdentifier(d)}`); }
      await assert.rejects(dropRunDatabases(validRun), (error) => {
        assert.equal(error.message, `${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "a valid ledger's sweep names the unrecorded database, and only it");
        return true;
      }, "a sweep that finds an unrecorded database under its prefix fails");
      const validLeft = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]])).rows.map((r) => r.datname);
      assert.deepEqual(validLeft, [validStray], "with a valid ledger, the recorded database is dropped and the unrecorded one survives");
    });
  } catch (error) { failure = error; }
  // Teardown: every drop, the ledger's removal and the close are attempted, each failure named.
  const teardown = [];
  try {
    await withClient("the ownership control's teardown", async (client) => {
      for (const d of fixtures) {
        try { await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(d)} WITH (FORCE)`); } catch (error) { teardown.push(`drop of ${d}: ${error.message}`); }
      }
    });
  } catch (error) { teardown.push(error.message); }
  // The control's ledgers are its record of what it made, so they go only once every drop succeeded.
  if (!teardown.length) for (const r of [runName, validRun]) { try { rmSync(ledgerOf(r), { force: true }); } catch (error) { teardown.push(`removal of the control's ledger: ${error.message}`); } }
  if (!teardown.length) for (const d of fixtures) pending.fixtures.delete(d);
  // The control's own failure stays first; a teardown failure is added to it, never put in its place.
  if (teardown.length) throw new CleanupError([...(failure ? [`${failure.message}`] : []), ...teardown], { failure });
  if (failure) throw failure;
  process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's prefix (with a valid ledger too), an uncommitted intent and malformed lines are left untouched and reported\n");
}

/**
 * Bound controls: a client whose end() never settles is torn down within its bound (socket destroyed, named error), and
 * a `query_timeout` in the database URL cannot lower or lift the harness's own cap.
 */
async function boundControls() {
  checkpoint();
  let destroyed = false;
  const stuck = { end: () => new Promise(() => {}), connection: { stream: { destroy: () => { destroyed = true; } } } };
  await assert.rejects(closeBounded(stuck, "a stuck client"), /^Error: teardown of a stuck client: client\.end\(\) did not finish within 5 s; its socket was destroyed$/,
    "a client whose end() never settles fails its teardown by name");
  assert.equal(destroyed, true, "and its socket is destroyed");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("query_timeout", "1");
  // The failure point is real: a plain client given the same URL and the same 30 s cap does cut the query.
  const plain = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  plain.on("error", () => undefined);
  await plain.connect();
  try {
    await assert.rejects(plain.query("SELECT pg_sleep(0.2)"), /Query read timeout/, "without the strip, the URL's query_timeout overrides the cap");
  } finally { await closeBounded(plain, "the plain URL client"); }
  const client = boundedClient(url.toString());
  await client.connect();
  try {
    await client.query("SELECT pg_sleep(0.2)");
  } finally { await closeBounded(client, "the URL-override control"); }
  // Group-state parser: zombies are not live members; a live member (even beside zombies) is; an unreadable or garbled
  // /proc entry is uncertain and counts as live (fail closed); a member of another group does not count.
  const stat = (pid, comm, state, pgrp) => `${pid} (${comm}) ${state} 1 ${pgrp} ${pgrp} 0 -1 4194560`;
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), stat(4243, "node (x) y", "Z", 4242)]), "gone", "a zombie-only group is gone");
  // What a reaped task reads while the kernel releases it (as seen during a group's teardown): it has ended.
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), "4243 (node) X 0 -1 -1 0 -1 4227084 98 0 0"]), "gone", "a dead task being released (state X, pgrp -1) has ended");
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), stat(4243, "sh", "S", 4242)]), "live", "a live member beside zombies keeps the group live");
  assert.equal(groupState(4242, () => [stat(4243, "sh", "R", 4241), undefined]), "gone", "members of another group, and ended processes, do not count");
  assert.equal(groupState(4242, () => ["garbled"]), "unknown", "a garbled entry is uncertain");
  assert.equal(groupState(4242, () => { throw new Error("EACCES"); }), "unknown", "an unreadable /proc is uncertain");
  process.stdout.write("CONTROL group state: zombie-only groups and released tasks are gone, uncertain reads count as live\n");
  process.stdout.write("CONTROL a stuck end() is torn down by name, and a URL query_timeout does not override the harness cap\n");
}

async function main() {
if (INTERRUPT) {
  assert.ok(["write", "child", "none", "full"].includes(INTERRUPT), `LINKCHURN_MUT_INTERRUPT must be write, child, none or full, not ${INTERRUPT}`);
  const [, , pattern, file, edits] = mutations[0];
  // `full` runs the first mutant against the whole suite, ten times over, for the stalled-probe control's deadline: this
  // suite takes a few seconds, so one pass could end before an 8 s deadline on a fast host; ten cannot.
  await mutate(file, edits, async () => {
    if (INTERRUPT !== "full") return run(pattern);
    for (let i = 0; i < 10; i++) await run();
  });
  throw new Error(`the run was not interrupted at ${INTERRUPT}`);
}
const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 15$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name).
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a world that fails to set up (before its first run) fails the named journey with a plain error, not an
// assertion. That must not count as a kill.
const CONTROL = J("PROMOTE", "MIDRUN");
const control = await mutate(suiteUrl, [["const w = await personWorld(t);", 'throw new Error("control: setup fails");\n        const w = await personWorld(t);']], () => run(CONTROL));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, CONTROL, FIRST), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, CONTROL, FIRST).split("\n")[0]}\n`);

// Interruption controls: a signal while the mutant is written, and while a suite child runs.
for (const point of ["write", "child"]) await interruptionControl(point);
// Timeout-path control: a copy killed with its suite mid-journey is cleaned up by its owner.
await timeoutControl();
// Observation-failure control: the owner's own watch throws while the copy's suite child is active.
await observationControl();
// Record-window control: a kill between a CREATE's commit and its record still ends with a clean sweep.
await recordWindowControl();
// The quiesce's deadline itself, on a real process group with a probe that answers late: it settles at the deadline
// and sends nothing after it.
{
  const seen = await checkQuiesceDeadline(() => spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" }));
  process.stdout.write(`CONTROL quiesceGroup past its deadline: settled in ${seen.settledMs} ms, ${seen.signals} signal sent (the first stop), none after\n`);
  const near = await checkQuiesceResumeNearDeadline(() => spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" }));
  process.stdout.write(`CONTROL quiesceGroup near its deadline: no resume it could not stop again in time, the group left stopped (${near.states.join(", ")})\n`);
}
// Late-probe control: a quiesce past its deadline sends nothing once the reap starts.
await lateProbeControl();
// The same window for this harness's own suite child, killed by the run itself (its timeout path).
await runRecordWindowControl();
// Stalled-probe control: a probe that never answers cannot keep the owner from its cleanup.
await stalledProbeControl();
// Ownership control: a run's sweep drops only what its ledger records, and leaves an unrecorded database under its own prefix.
await exactNameControl();
// Bound controls: a stuck close and a URL timeout override.
await boundControls();
// Cleanup-failure control: the run's sweep fails during an interruption. The stop must be reported as failed (exit 1, a
// line naming the failed sweep), never as a clean interruption.
{
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "child", LINKCHURN_MUT_FAIL_SWEEP: "1" });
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
assert.match(restored.stdout, /^# pass 15$/m, "the restored suite runs every journey");
process.stdout.write(`${mutations.length}/${mutations.length} link churn mutations killed\n`);
}
main().catch((error) => {
  // Once stopping, the handler owns the exit; any other failure is the harness's own.
  if (pending.stopping) return;
  console.error(error);
  process.exit(1);
});
