import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { reapGroup } from "./helpers/owned-run-database.mjs";
import { checkQuiesceDeadline, checkQuiesceResumeNearDeadline, dropRecordedDatabases, quiesceGroup, readRunLedger } from "./helpers/run-database-ledger.mjs";

// M-7 deltas and deletions for `m4 recruit` and `m4 staffwork` (a characterization of today's CLI): each mutation
// rewrites one built module in place (the recruit import store, the recruit chain, the jobs planner, the staff
// resolution, the work import store or the CLI, in the build only). The named journey must then fail on its own
// assertion with the pinned message, and the module is restored before the next one. This shows the suite would notice
// each fault. It is not release verification, and it never touches legacy or staging.
//
// Every run of the suite is a child `node --test` in a process group of its own, killed with SIGKILL and reaped at its
// timeout. Each run gets a fresh RDELTA_RUN token, so all of its databases are named rdlt_<token>_... and its temporary
// directories rdlt-<token>-.... Cleanup takes positive ownership of each database, never a prefix: before each CREATE the
// suite appends `INTENT <name>` to the run's ledger (RDELTA_LEDGER) and right after the commit `CREATED <name>`. After the
// run, whatever happened, the harness ends any backend still running the exact CREATE of an uncommitted intent, drops
// exactly the recorded names WITH (FORCE), quoted as identifiers, and removes the run's directories. A name with no
// record (even one under the run's own prefix), a malformed line and an intent whose database exists with no record that
// its CREATE committed are left untouched and reported (helpers/run-database-ledger.mjs). The harness runs only against a
// disposable test target.
//
// An interrupted harness (SIGINT or SIGTERM) leaves no mutated module and nothing on the server. The handler first marks
// the harness as stopping and puts the armed module's original bytes back (synchronously), then kills and reaps every
// child's process group, sweeps every token still in use, checks the module holds its original bytes, and exits 130
// (SIGINT) or 143 (SIGTERM); if any of that fails it prints what and exits 1. Every step checks the stopping mark before
// it starts anything new. A mutant's restore is armed before its bytes are written, and the write is synchronous, so the
// handler sees either the original module or the mutant with its restore armed.
// A copy of this harness (the interruption controls run one) is accounted for too, with all of its descendants. A copy's
// scope always starts with the scope of the harness that runs it (a top-level copy gets s + 6 hex digits, a copy run by
// a copy gets its parent's scope + n + 3 hex digits), and every run token starts with its harness's scope, so one scope
// prefix covers the copy, every copy below it and every suite child any of them started. Before a copy starts, the
// harness notes the bytes of every module the copy could mutate. When the copy ends (normally, at its timeout, or because
// the harness is stopping) the same cleanup runs: kill and reap the copy's group; then, until none is left, kill and reap
// the group of every process whose RDELTA_MUT_SCOPE or RDELTA_RUN starts with the copy's scope (read from /proc), plus any
// group the copy announced on its stdout (`GROUP <pid>`); put back any module whose bytes differ from the noted ones; and
// sweep every database and temporary directory under the scope. After a normal end, the interruption controls check that
// this cleanup found nothing, so a copy's own cleanup is still what they prove.
// RDELTA_MUT_SCOPE, RDELTA_MUT_INTERRUPT and RDELTA_MUT_NEST are set only by the interruption controls below, for a copy:
// it signals itself at one point, with RDELTA_MUT_SIGNAL (SIGINT or SIGTERM): `write` (just after the first mutant's bytes
// are written), `child` (once the first mutant's suite child has created its database) or `copy` (once a grandchild copy,
// run through a child copy started with RDELTA_MUT_NEST=1, has written its first mutant and has a suite database).
// `neighbour` signals once the neighbour check's three databases exist, `create` right after its first CREATE is sent, and `busy` with its first
// name pending on a busy neighbour connection. RDELTA_MUT_HOLD=neighbour instead makes the copy
// wait there until the harness running it kills it. A copy announces each neighbour name (`NEIGHBOUR <name>`) before its
// CREATE, and the harness running it drops exactly those names in its cleanup, since they lie outside every scope.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit delta and deletion mutations");
const built = (p) => new URL(`../../../dist/${p}`, import.meta.url);
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(built("packages/db/test/helpers/pay-aware-fixture-reset.js"));
  // The busy control runs a copy whose DATABASE_URL also carries an application_name (to show it never replaces the
  // connection's tag); that one parameter is set aside for the check, and any other query string is still refused.
  const bound = new URL(process.env.DATABASE_URL); bound.searchParams.delete("application_name");
  const target = bound.toString();
  try { assertDisposableFixturePool({ options: { connectionString: target } }, { ...process.env, DATABASE_URL: target }); } catch (error) {
    throw new Error(`the recruit delta and deletion mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
// The ledger directory: made by the outermost harness, handed to every copy (RDELTA_MUT_LEDGER_DIR), and removed when the
// outermost harness exits, so an owner reads the ledgers of a copy it killed, and of every copy below it.
const LEDGER_DIR = process.env.RDELTA_MUT_LEDGER_DIR ?? mkdtempSync(path.join(tmpdir(), "rdlt-ledger-"));
if (process.env.RDELTA_MUT_LEDGER_DIR === undefined) {
  process.env.RDELTA_MUT_LEDGER_DIR = LEDGER_DIR;
  // Removed only after a clean end (0, or 130/143 from a clean stop). On any other exit a cleanup may have failed, so the
  // ledgers stay as the record of what the runs made, and their directory is named for whoever follows up.
  process.on("exit", (code) => {
    if ([0, 130, 143].includes(code)) rmSync(LEDGER_DIR, { recursive: true, force: true });
    else process.stderr.write(`LEDGERS KEPT ${LEDGER_DIR}\n`);
  });
}
/** A run token: r + 8 hex at the top, or a copy's scope + 3 hex. */
const TOKEN = /^(r[0-9a-f]{8}|s[0-9a-f]{6}(n[0-9a-f]{3})*[0-9a-f]{3})$/;
const ledgerOf = (token) => path.join(LEDGER_DIR, `${token}.ledger`);
/** A run's ledger, checked against the run's own naming (`rdlt_<token>_<rc|sw>_<pid>_<12 hex>`). */
const readLedger = (token) => readRunLedger(ledgerOf(token), new RegExp(`^rdlt_${token}_(rc|sw)_[0-9]{1,10}_[0-9a-f]{12}$`));
/** Whether a run under `scope` has a database its ledger records as created: positive evidence, not a name seen by prefix. */
const scopeCreated = (scope) => readdirSync(LEDGER_DIR).some((entry) => entry.startsWith(scope) && entry.endsWith(".ledger")
  && TOKEN.test(entry.slice(0, -".ledger".length)) && readLedger(entry.slice(0, -".ledger".length)).created.length > 0);
// @studenthub/db/recruit and @studenthub/db/work resolve to the db package's own build.
const recruitStore = new URL("../dist/recruit/import-store.js", import.meta.url);
const workStore = new URL("../dist/postgres-work-import.js", import.meta.url);
const chain = built("tools/legacy-import/src/recruit-run.js");
const jobs = built("tools/legacy-import/src/recruit-jobs.js");
const staff = built("tools/legacy-import/src/m5-staff.js");
const cli = built("tools/legacy-import/src/m4-cli.js");
const suite = fileURLToPath(built("packages/db/test/postgres-import-delta-deletion-recruit.test.js"));
const JOURNEYS = ["RDELTA_RC_NEW", "RDELTA_RC_CHANGED_REQUEST", "RDELTA_RC_CHANGED_INTEREST", "RDELTA_RC_DELETED_REQUEST", "RDELTA_RC_DELETED_REQUEST_ONLY", "RDELTA_RC_DELETED_TICK",
  "RDELTA_RC_DELETED_INTEREST", "RDELTA_RC_SOFT_DELETED_JOB", "RDELTA_SW_NEW", "RDELTA_SW_CHANGED_SESSION", "RDELTA_SW_CHANGED_HOURS", "RDELTA_SW_DELETED_SESSION",
  "RDELTA_SW_DELETED_ANSWER", "RDELTA_SW_SOFT_DELETED_STAFF"];
const COUNTS = (j, of) => `${j}: the receipt's counts per ${of}`;
const EXIT = (j) => `${j}: exit code, status, complete and clean`;
const SCOPE = process.env.RDELTA_MUT_SCOPE, INTERRUPT = process.env.RDELTA_MUT_INTERRUPT, SIGNAL = process.env.RDELTA_MUT_SIGNAL ?? "SIGTERM";
const NEST = process.env.RDELTA_MUT_NEST === "1";
// RDELTA_MUT_HOLD=neighbour: a copy creates its three neighbour databases and then waits, for the harness running it to kill it.
// RDELTA_MUT_HOLD=busy: it waits instead with its first neighbour name announced and its neighbour connection busy, standing in
// for a CREATE the server has been sent but does not show yet.
const HOLD = process.env.RDELTA_MUT_HOLD;
// Copies are found and reaped through /proc; on a host where it cannot be listed and read, the cleanup could not see them,
// so the harness refuses to start rather than report a clean stop it cannot check.
try { readdirSync("/proc"); readFileSync("/proc/self/environ"); readFileSync("/proc/self/stat"); } catch (error) { throw new Error(`the recruit delta mutations need a listable /proc: ${error.message}`); }
if (SCOPE !== undefined && !/^s[0-9a-f]{6}(n[0-9a-f]{3})*$/.test(SCOPE)) throw new Error("RDELTA_MUT_SCOPE is not a harness scope");
if (NEST && (SCOPE === undefined || process.env.RDELTA_MUT_INTERRUPT !== undefined)) throw new Error("RDELTA_MUT_NEST is for a scoped copy only");
if (HOLD !== undefined && (SCOPE === undefined || !["neighbour", "busy"].includes(HOLD) || INTERRUPT !== undefined || NEST)) throw new Error("RDELTA_MUT_HOLD is for a scoped copy only");
if (INTERRUPT !== undefined && (SCOPE === undefined || !["write", "child", "copy", "neighbour", "create", "busy", "fixture1", "fixture2", "fixturebusy"].includes(INTERRUPT) || !["SIGINT", "SIGTERM"].includes(SIGNAL))) throw new Error("RDELTA_MUT_INTERRUPT is for a scoped copy only");
/** The scope for a copy this harness runs: under this harness's own scope, so the parent's prefix covers it. */
// Nesting stops at a grandchild: its run tokens (18 characters) are the longest the suite takes (19).
const childScope = () => SCOPE ? `${SCOPE}n${randomBytes(2).toString("hex").slice(0, 3)}` : `s${randomBytes(3).toString("hex")}`;
const newToken = () => SCOPE ? `${SCOPE}${randomBytes(2).toString("hex").slice(0, 3)}` : `r${randomBytes(4).toString("hex")}`;
const state = { stopping: false, armed: undefined, groups: new Set(), tokens: new Set(), copies: new Map(), neighbours: new Set(), neighbourApps: new Map(), creating: undefined, interrupted: false, fixtures: new Set(), fixtureCreating: undefined, fixturesSeen: new Set(), fixtureConn: undefined, failCleanupQuiesce: false, quiesceControl: undefined };
class Stopped extends Error {}
const checkpoint = () => { if (state.stopping) throw new Stopped("the harness is stopping (interrupted)"); };
const interruptAt = (point) => {
  if (INTERRUPT !== point || state.interrupted) return;
  state.interrupted = true;
  process.stdout.write(`INTERRUPT ${point} ${SIGNAL}\n`);
  process.kill(process.pid, SIGNAL);
};
async function stop(signal) {
  if (state.stopping) return;
  state.stopping = true;
  process.stdout.write(`SIGNAL ${signal} acknowledged: stopping\n`);
  const failures = [], armed = state.armed;
  if (armed) { try { writeFileSync(armed.file, armed.original); } catch (error) { failures.push(`restore of ${armed.file.pathname}: ${error.message}`); } }
  // Copies first, with everything below them.
  for (const [pid, copy] of [...state.copies]) {
    try {
      const found = await cleanupCopy(pid, copy);
      process.stdout.write(`REAPED copy ${copy.scope}: its group and ${found.groups} descendant group${found.groups === 1 ? "" : "s"}\n`);
      for (const file of found.restored) process.stdout.write(`RESTORED ${path.basename(file)} after copy ${copy.scope}\n`);
    } catch (error) { failures.push(`copy ${copy.scope}: ${error.message}`); }
  }
  try { await quiesceRuns(() => [...state.groups].filter((group) => { try { process.kill(-group, 0); return true; } catch { return false; } }), () => [...state.tokens]); }
  catch (error) { failures.push(`quiesce of this harness's run groups: ${error.message}`); }
  for (const group of [...state.groups]) { try { await reapGroup(group); } catch (error) { failures.push(`reap of group ${group}: ${error.message}`); } }
  for (const token of [...state.tokens]) { try { await sweep(token); } catch (error) { failures.push(`sweep of ${token}: ${error.message}`); } }
  // The ownership control's fixtures, by their exact names (it created each one itself). A fixture CREATE may still be in
  // flight: wait for it to settle within a bound, then end the fixture connection by its tag and backend pid (whatever it
  // is running, shown or not) and any backend running a fixture's exact CREATE, until none is left, and only then drop.
  if (state.fixtures.size || state.fixtureConn) {
    if (state.fixtureCreating) await Promise.race([state.fixtureCreating.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    try {
      const conn = state.fixtureConn?.pid === undefined ? [] : [[state.fixtureConn.app, state.fixtureConn.pid]];
      const { ended } = await dropFixtures([...state.fixtures], conn);
      if (ended) process.stdout.write(`ENDED ${ended} fixture connection backend${ended === 1 ? "" : "s"}\n`);
      state.fixtures.clear(); state.fixtureConn = undefined;
    } catch (error) { failures.push(`drop of the ownership control's fixtures: ${error.message}`); }
  }
  // The neighbour control's own databases, by their exact names (never by prefix).
  if (state.neighbours.size || state.neighbourApps.size) {
    // A CREATE this harness already sent may not have reached the server yet: wait for it to settle (its error is ignored),
    // within a bound, before the scans; dropNeighbours also ends the neighbour connection itself, by the tag it was given
    // (tracked apart from the names), so nothing queued on it can arrive later.
    if (state.creating) await Promise.race([state.creating.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    try {
      const { ended } = await dropNeighbours([...state.neighbours], [...state.neighbourApps].filter(([, pid]) => pid !== undefined));
      if (ended) process.stdout.write(`ENDED ${ended} neighbour connection backend${ended === 1 ? "" : "s"}\n`);
      state.neighbours.clear(); state.neighbourApps.clear();
    }
    catch (error) { failures.push(`drop of the neighbour databases: ${error.message}`); }
  }
  if (armed && readFileSync(armed.file, "utf8") !== armed.original) failures.push(`${armed.file.pathname} does not hold its original bytes`);
  // A clean report needs positive evidence: no fixture this harness ever sent a CREATE for may exist now.
  if (state.fixturesSeen.size) {
    try {
      const client = admin(); await client.connect();
      try {
        const left = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[]) ORDER BY 1", [[...state.fixturesSeen]])).rows.map((r) => r.datname);
        if (left.length) failures.push(`ownership fixtures still there: ${left.join(", ")}`);
      } finally { await client.end().catch(() => undefined); }
    } catch (error) { failures.push(`the fixture check: ${error.message}`); }
  }
  if (failures.length) { process.stdout.write(`STOP FAILED: ${failures.join("; ")}\n`); process.exit(1); }
  process.stdout.write("STOPPED clean\n");
  process.exit(signal === "SIGINT" ? 130 : 143);
}
process.on("SIGINT", () => { void stop("SIGINT"); });
process.on("SIGTERM", () => { void stop("SIGTERM"); });

const mutations = [
  ["a stored request legacy deleted is not extra", "RDELTA_RC_DELETED_REQUEST_ONLY", recruitStore,
    "const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));\n        const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);\n        const forgotten",
    "const extra = [];\n        const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);\n        const forgotten",
    COUNTS("RDELTA_RC_DELETED_REQUEST_ONLY", "slice")],
  ["a stored tick legacy deleted is not read back", "RDELTA_RC_DELETED_TICK", recruitStore,
    "return this.#reconcile(planned, reported, rows, sameChecklistTick);",
    "return this.#reconcile(planned, reported, rows.filter((s) => planned.some((x) => x.legacyUuid === s.u)), sameChecklistTick);", EXIT("RDELTA_RC_DELETED_TICK")],
  ["a stored interest legacy deleted is not read back", "RDELTA_RC_DELETED_INTEREST", recruitStore,
    "return this.#reconcile(planned, reported, rows, sameJobInterest);",
    "return this.#reconcile(planned, reported, rows.filter((s) => planned.some((x) => x.legacyUuid === s.u)), sameJobInterest);", EXIT("RDELTA_RC_DELETED_INTEREST")],
  ["the private report names no extra ref", "RDELTA_RC_DELETED_REQUEST", chain, "extra: sorted(r.extra),", "extra: [],", "RDELTA_RC_DELETED_REQUEST: the refs the private report names"],
  ["a job legacy soft-deleted is imported as live", "RDELTA_RC_SOFT_DELETED_JOB", jobs,
    'if (deletedAt !== null)\n            return report(ref, "deleted");', 'if (false)\n            return report(ref, "deleted");', EXIT("RDELTA_RC_SOFT_DELETED_JOB")],
  ["recruit exits 0 when incomplete", "RDELTA_RC_CHANGED_REQUEST", cli,
    "clean=${outcome.clean} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);\n    return outcome.complete ? 0 : 3;",
    "clean=${outcome.clean} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);\n    return 0;",
    EXIT("RDELTA_RC_CHANGED_REQUEST")],
  ["a stored staff session legacy deleted is not extra", "RDELTA_SW_DELETED_SESSION", workStore,
    "const extra = [...here].filter((r) => !there.has(r)).sort();", "const extra = [];", EXIT("RDELTA_SW_DELETED_SESSION")],
  ["a staff member legacy soft-deleted still resolves", "RDELTA_SW_SOFT_DELETED_STAFF", staff,
    'if (c.deleted)\n            unresolved.set(c.staffId, "deleted");', 'if (false)\n            unresolved.set(c.staffId, "deleted");', EXIT("RDELTA_SW_SOFT_DELETED_STAFF")],
  ["staffwork exits 0 when incomplete", "RDELTA_SW_DELETED_ANSWER", cli,
    "resolved=${counts.staff.resolved} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);\n    return outcome.complete ? 0 : 3;",
    "resolved=${counts.staff.resolved} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);\n    return 0;",
    EXIT("RDELTA_SW_DELETED_ANSWER")],
];

/** An admin connection on the DATABASE_URL server, in its `postgres` database, with bounded waits. */
function admin(application_name) {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = "/postgres";
  // pg lets an application_name in the URL's query string override the one passed in, so a tag is set on the URL itself
  // (an untagged client keeps the URL as given).
  if (application_name) url.searchParams.set("application_name", application_name);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, statement_timeout: 30_000, ...(application_name ? { application_name } : {}) });
  client.on("error", () => undefined);
  return client;
}
const databasesOf = async (client, prefix) => (await client.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [prefix])).rows.map((r) => r.datname);
/**
 * Removes everything run `token` left: exactly the databases its ledger records as created (after ending any backend
 * still running the exact CREATE of an uncommitted intent; one a killed child sent may still commit), and each temporary
 * directory rdlt-<token>-.... Returns the databases it found and dropped. Throws, naming each ambiguous ledger entry, which
 * it leaves untouched; the directories are removed either way. The ledger is removed once its sweep is clean.
 */
async function sweep(token) {
  if (!TOKEN.test(token)) throw new Error(`not a harness run token: ${token}`);
  const ledger = readLedger(token);
  let dropped;
  try {
    const client = admin();
    await client.connect();
    try { dropped = await dropRecordedDatabases(client, ledger, `rdlt_${token}_`); } finally { await client.end().catch(() => undefined); }
  } finally {
    const dir = `rdlt-${token}-`;
    for (const entry of readdirSync(tmpdir())) if (entry.startsWith(dir)) rmSync(path.join(tmpdir(), entry), { recursive: true, force: true });
    assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(dir)), [], `run ${token}: no temporary directory is left`);
  }
  rmSync(ledgerOf(token), { force: true });
  return dropped;
}
/**
 * Reports, never drops, every database under a scope's prefix. A ledger survives only a sweep that failed, so a database a
 * surviving ledger records as created is a cleanup failure, one it records only as an intent is ambiguous, and one no
 * ledger accounts for (a ledger lost or never written) is unrecorded. Each is named and left untouched.
 */
async function inventoryScope(client, scope) {
  const created = new Map(), intended = new Map();
  for (const entry of readdirSync(LEDGER_DIR)) {
    const token = entry.endsWith(".ledger") ? entry.slice(0, -".ledger".length) : "";
    if (!token.startsWith(scope) || !TOKEN.test(token)) continue;
    const ledger = readLedger(token);
    for (const name of ledger.created) created.set(name, token);
    for (const name of ledger.uncommitted) intended.set(name, token);
  }
  return (await databasesOf(client, `rdlt_${scope}`)).map((name) => created.has(name)
    ? `${name} is recorded as created by run ${created.get(name)} but is still there after its sweep`
    : intended.has(name) ? `${name} is recorded only as an intent by run ${intended.get(name)}, so it is left untouched`
    : `${name} is under the scope's prefix with no ledger record, so it is left untouched`);
}
/** Everything under a copy's scope: what the ledgers of every run the copy (or a copy below it) started record, and their directories. */
async function sweepScope(scope) {
  const dropped = [], failures = [];
  for (const entry of readdirSync(LEDGER_DIR)) {
    const token = entry.endsWith(".ledger") ? entry.slice(0, -".ledger".length) : "";
    if (!token.startsWith(scope) || !TOKEN.test(token)) continue;
    try { dropped.push(...await sweep(token)); } catch (error) { failures.push(`run ${token}: ${error.message}`); }
  }
  // Inventory of the scope's database prefix, for reporting only: a database under it that no surviving ledger accounted
  // for (a ledger lost or never written) is named and left untouched, never dropped on the prefix match.
  try {
    const client = admin(); await client.connect();
    try { failures.push(...await inventoryScope(client, scope)); }
    finally { await client.end().catch(() => undefined); }
  } catch (error) { failures.push(`the scope's inventory: ${error.message}`); }
  const dir = `rdlt-${scope}`;
  for (const entry of readdirSync(tmpdir())) if (entry.startsWith(dir)) rmSync(path.join(tmpdir(), entry), { recursive: true, force: true });
  if (failures.length) throw new Error(`scope ${scope}: ${failures.join("; ")}`);
  assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(dir)), [], `scope ${scope}: no temporary directory is left`);
  return dropped;
}

/** The only names the neighbour control ever creates; an announced name must be one of them before it is dropped. */
const NEIGHBOUR_NAME = /^(rdlt_r[0-9a-f]{8}_rc_neighbour|rdltxr[0-9a-f]{8}_rc_neighbour|rdlt_r[0-9a-f]{8}x_rc_neighbour)$/;
/**
 * The application_name of the connection the neighbour check creates its databases on. It is tracked as its own value,
 * never derived from a name (the first name holds another token).
 */
const neighbourApp = (token) => `rdlt_nb_${token}`;
const NEIGHBOUR_APP = /^rdlt_nb_r[0-9a-f]{8}$/;
/**
 * Drops neighbour databases by their exact names (never by prefix: they are look-alikes the sweep must not reach). A
 * CREATE still in flight could commit after the drop (its client may already be dead), and one already sent may not
 * have reached the server yet, so the neighbour connection's own backend and every active CREATE of such a name is
 * ended first; this checks until none of those backends and none of the databases is there. `conns` holds
 * [application_name, backend pid] pairs: the connection reports its own pg_backend_pid() before it sends any CREATE, and
 * a backend is ended only while that pid still carries that tag on the postgres database. Selecting and ending happen in
 * one statement, so another session that happens to carry the same tag is never touched; a reused pid is very unlikely
 * to carry the same random tag, but this narrows that case rather than ruling it out. Returns the names it found and
 * dropped, and how many backends it ended.
 */
async function dropNeighbours(names, conns) {
  for (const name of names) assert.match(name, NEIGHBOUR_NAME);
  for (const [app, pid] of conns) { assert.match(app, NEIGHBOUR_APP); assert.ok(Number.isInteger(pid) && pid > 0, `${pid} is a backend pid`); }
  const dropped = new Set(), ended = new Set();
  if (!names.length && !conns.length) return { dropped: [], ended: 0 };
  const client = admin();
  await client.connect();
  try {
    for (const deadline = Date.now() + 15_000; ;) {
      // Select and end in one statement, so the row that matched is the backend that is signalled.
      const { rows } = await client.query(`SELECT pid, pg_terminate_backend(pid) AS signalled FROM pg_stat_activity WHERE pid <> pg_backend_pid()
        AND (((pid, application_name) IN (SELECT * FROM unnest($2::int[], $3::text[])) AND datname = 'postgres')
          OR (state = 'active' AND query = ANY($1::text[])))`, [names.map((n) => `CREATE DATABASE "${n}"`), conns.map(([, pid]) => pid), conns.map(([app]) => app)]);
      const { rows: there } = await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names]);
      if (!rows.length && !there.length) break;
      if (Date.now() > deadline) throw new Error(`${there.map((r) => r.datname).join(", ")} or backends ${rows.map((r) => r.pid).join(", ")} still there`);
      for (const { pid, signalled } of rows) if (signalled) ended.add(pid);
      for (const { datname } of there) { await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`); dropped.add(datname); }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally { await client.end().catch(() => undefined); }
  return { dropped: [...dropped].sort(), ended: ended.size };
}

/**
 * The one cleanup for a copy (at its end, at its timeout, or on a stop): its group, then every group still running under
 * its scope and every group it announced, until none is left; then its modules, its scope and the neighbour databases it
 * announced. Returns what it found:
 * the descendant groups it reaped, the modules it put back, the databases it dropped and the neighbour connection backends
 * it ended. Throws if anything is left.
 */
async function cleanupCopy(pid, copy) {
  // Whatever ended the copy, groups may still run under its scope: stop them where nothing their runs made is unrecorded
  // before any is killed (a kill between a CREATE's commit and its record leaves a database the sweep must refuse). If
  // that fails, the failure is kept and everything below still runs (reap, confirm, restore, drops and sweep); the copy's
  // cleanup then fails naming it, never skipping a step.
  let quiesceError;
  try {
    if (state.failCleanupQuiesce) throw new Error("control: the quiesce fails");
    await quiesceRuns(() => [...scopeGroups(copy.scope)], () => tokensUnder(copy.scope));
  } catch (error) { quiesceError = error; }
  // A group id is killed only while a live member of it still carries the copy's scope (read from /proc): the copy's own
  // group may already be gone, and an announced group the copy reaped itself may have had its id reused by something else.
  if (scopeGroups(copy.scope).has(pid)) await reapGroup(pid);
  const reaped = new Set();
  // Announced groups count only if something in them still runs under the scope (a copy that cleaned up has reaped them).
  const live = scopeGroups(copy.scope);
  for (const group of copy.groups) if (live.has(group)) { reaped.add(group); await reapGroup(group); }
  for (const deadline = Date.now() + 20_000; ;) {
    const left = scopeGroups(copy.scope);
    if (!left.size) break;
    if (Date.now() > deadline) throw new Error(`processes still run under scope ${copy.scope}: groups ${[...left].join(", ")}`);
    for (const group of left) { await reapGroup(group); reaped.add(group); }
  }
  const restored = [];
  copy.files.forEach((file, k) => { if (readFileSync(file, "utf8") !== copy.bytes[k]) { writeFileSync(file, copy.bytes[k]); restored.push(file); } });
  // The copy's neighbour databases sit outside its scope by design, so they are dropped by the exact names it announced
  // (`NEIGHBOUR <name>`, before each CREATE): a copy killed outright never runs its own handler.
  const neighbours = await dropNeighbours([...copy.neighbours], [...copy.conns]);
  // Its ownership fixtures lie outside its scope too, so they go by the exact names it announced (`FIXTURE <name>`).
  const fixtures = (await dropFixtures([...copy.fixtures], [...copy.fixtureConns])).dropped;
  const dropped = [...await sweepScope(copy.scope), ...neighbours.dropped];
  copy.files.forEach((file, k) => { if (readFileSync(file, "utf8") !== copy.bytes[k]) throw new Error(`${file} does not hold the bytes it had before copy ${copy.scope}`); });
  if (quiesceError) throw Object.assign(new Error(`copy ${copy.scope}: quiesce before the reap: ${quiesceError.message}`), { left: { groups: reaped.size, restored, dropped: [...dropped, ...fixtures] } });
  return { groups: reaped.size, restored, dropped: [...dropped, ...fixtures], ended: neighbours.ended };
}

/** Whether process group `group` still has a live member (a zombie, which a container's init may never reap, is not one). */
function alive(group) {
  try {
    return readdirSync("/proc").some((entry) => {
      if (!/^[0-9]+$/.test(entry)) return false;
      try { const stat = readFileSync(`/proc/${entry}/stat`, "latin1"); const [st, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" "); return Number(pgrp) === group && st !== "Z" && st !== "X"; } catch { return false; }
    });
  } catch { try { process.kill(-group, 0); return true; } catch { return false; } }
}

/** The process groups of every process (of this user) whose RDELTA_MUT_SCOPE or RDELTA_RUN starts with `scope`, from /proc. */
function scopeGroups(scope) {
  const groups = new Set();
  let pids = [];
  pids = readdirSync("/proc").filter((entry) => /^[0-9]+$/.test(entry)); // throws rather than report nothing found
  for (const pid of pids) {
    try {
      if (Number(pid) === process.pid) continue;
      if (!readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").some((v) => v.startsWith(`RDELTA_RUN=${scope}`) || v.startsWith(`RDELTA_MUT_SCOPE=${scope}`))) continue;
      const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
      groups.add(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]));
    } catch { /* gone, or not ours to read */ }
  }
  return groups;
}

/**
 * Runs `args` under the current node in a process group of its own, registered for the stop handler. On a timeout the
 * group is killed with SIGKILL; either way it is reaped before this resolves. A timeout sets `error`, so it never counts
 * as a kill.
 */
function runGroup(args, env, timeoutMs, copy, tokens) {
  checkpoint();
  let killNow;
  const running = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    // The one deliberate kill (the timeout, or `running.kill()`): first bring the group, or every group under the copy's
    // scope, to a point where nothing its runs made is left unrecorded (quiesceGroup), then SIGKILL it.
    let killing;
    killNow = () => killing ??= (async () => {
      timedOut = true;
      if (child.pid === undefined) return;
      try { await quiesceRuns(copy ? () => [...scopeGroups(copy.scope)] : () => [child.pid], tokens); } catch { /* the sweep still refuses anything left unrecorded */ }
      if (state.quiesceControl) state.quiesceControl.killedAt ??= Date.now();
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    })();
    if (child.pid !== undefined) {
      state.groups.add(child.pid);
      if (copy) state.copies.set(child.pid, { ...copy, groups: new Set(), neighbours: new Set(), conns: new Map(), fixtures: new Set(), fixtureConns: new Map() });
      // A copy announces each group it starts (a suite child or a copy of its own) to the harness that runs it (stdout to
      // a pipe is synchronous on Linux).
      if (SCOPE) process.stdout.write(`GROUP ${child.pid}\n`);
    }
    let stdout = "", stderr = "", timedOut = false, spawnError, parsed = 0;
    child.stdout.setEncoding("utf8").on("data", (d) => {
      stdout += d;
      if (!copy) return;
      // Whole lines only: a copy announces each group it starts and each neighbour database before it creates it.
      const upTo = stdout.lastIndexOf("\n") + 1;
      const lines = stdout.slice(parsed, upTo);
      parsed = upTo;
      const registered = state.copies.get(child.pid);
      for (const [, group] of lines.matchAll(/^GROUP ([0-9]+)$/gm)) registered?.groups.add(Number(group));
      for (const [, name] of lines.matchAll(/^NEIGHBOUR ([a-z0-9_]+)$/gm)) if (NEIGHBOUR_NAME.test(name)) registered?.neighbours.add(name);
      for (const [, name] of lines.matchAll(/^FIXTURE ([a-z0-9_]+)$/gm)) if (FIXTURE_NAME.test(name)) registered?.fixtures.add(name);
      for (const [, app, pid] of lines.matchAll(/^FIXTUREAPP ([a-z0-9_]+) ([0-9]+)$/gm)) if (FIXTURE_APP.test(app)) registered?.fixtureConns.set(app, Number(pid));
      for (const [, app, pid] of lines.matchAll(/^NEIGHBOURAPP ([a-z0-9_]+) ([0-9]+)$/gm)) if (NEIGHBOUR_APP.test(app)) registered?.conns.set(app, Number(pid));
    });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { void killNow(); }, timeoutMs);
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const done = (left) => { state.groups.delete(child.pid); state.copies.delete(child.pid); resolve({ error: spawnError ?? (timedOut ? Object.assign(new Error(`timed out after ${timeoutMs} ms`), { code: "ETIMEDOUT" }) : undefined),
        signal: timedOut ? (signal ?? "SIGKILL") : signal, status, stdout, stderr, timedOut, left }); };
      if (child.pid === undefined) return done();
      // A copy gets the same cleanup however it ended (unless a stop owns it); `left` is what that cleanup found.
      const registered = state.copies.get(child.pid);
      if (registered && !state.stopping) cleanupCopy(child.pid, registered).then(done, (error) => { state.groups.delete(child.pid); state.copies.delete(child.pid); reject(error); });
      else reapGroup(child.pid).then(() => done(), reject);
    });
  });
  running.kill = () => killNow?.();
  return running;
}
/** The tokens of every run under a copy's scope, from the ledgers in the shared ledger directory. */
const tokensUnder = (scope) => readdirSync(LEDGER_DIR).filter((e) => e.endsWith(".ledger")).map((e) => e.slice(0, -".ledger".length)).filter((t) => t.startsWith(scope) && TOKEN.test(t));
/** quiesceGroup for `groups` (a function returning the live ones) and the runs `tokens()` names. */
async function quiesceRuns(groups, tokens) {
  // The quiesce owns its probe client and settles by its deadline, sending nothing after it. The late-probe control
  // sets `state.quiesceControl` (a short deadline, a slow probe, and a record of every signal sent).
  const control = state.quiesceControl;
  return quiesceGroup(groups, async () => { const client = admin(); await client.connect(); return client; }, {
    deadlineMs: control?.deadlineMs ?? 45_000,
    probeDelayMs: control?.probeDelayMs,
    onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
    prefixes: () => tokens().map((t) => `rdlt_${t}_`),
    ledgers: () => tokens().map((t) => readLedger(t)),
  });
}
const args = (pattern) => ["--test", "--test-reporter=tap", "--test-concurrency=1", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite];
/** Every module a copy of this harness could mutate. */
const copyFiles = () => [...new Set([suite, ...mutations.map((m) => fileURLToPath(m[2]))])];
/** Runs a copy of this harness under `scope`, accounted for by the stop handler (its modules' bytes, its groups, its scope). */
function runCopy(scope, env, timeoutMs) {
  const files = copyFiles();
  const base = { ...process.env };
  delete base.RDELTA_MUT_INTERRUPT; delete base.RDELTA_MUT_SIGNAL; delete base.RDELTA_MUT_NEST; delete base.RDELTA_MUT_HOLD;
  return runGroup([fileURLToPath(import.meta.url)], { ...base, RDELTA_MUT_SCOPE: scope, ...env }, timeoutMs, { scope, files, bytes: files.map((f) => readFileSync(f, "utf8")) }, () => tokensUnder(scope));
}
/** One run of the suite, or of one journey, under a fresh token; swept in finally, whatever the run did. */
async function run(pattern, timeoutMs = 300_000, onStart) {
  checkpoint();
  const token = newToken();
  state.tokens.add(token);
  let result;
  try {
    const running = runGroup(args(pattern), { ...process.env, RDELTA_RUN: token, RDELTA_LEDGER: ledgerOf(token), RDELTA_MUT_SCOPE: "", RDELTA_MUT_INTERRUPT: "" }, timeoutMs, undefined, () => [token]);
    if (INTERRUPT === "child" && !state.interrupted) {
      // The copy signals itself once this child's database exists, so the stop handler has a live group and a database to clean.
      let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
      const client = admin(); await client.connect();
      // Positive evidence: the database exists and the run's ledger records its CREATE as committed.
      try { while (!ended && !(readLedger(token).created.length && (await databasesOf(client, `rdlt_${token}_`)).length)) await new Promise((resolve) => setTimeout(resolve, 100)); } finally { await client.end(); }
      if (!ended) interruptAt("child");
    }
    if (onStart) await onStart(token, running);
    result = await running;
  } finally {
    result = { ...result, token, dropped: await sweep(token) };
    state.tokens.delete(token);
  }
  return result;
}

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and that
 * failure is the named journey's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an assertion
 * error carrying the mutant's pinned text. A hook failure, a timeout, a signal, a spawn error or any other failure is not
 * a kill.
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
/** Writes the mutant, runs `work`, and puts the original back; the restore is armed before the bytes change. */
async function mutate(file, from, to, work) {
  checkpoint();
  const original = readFileSync(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  state.armed = { file, original };
  try {
    writeFileSync(file, original.replace(from, () => to));
    interruptAt("write");
    return await work();
  } finally {
    writeFileSync(file, original);
    state.armed = undefined;
  }
}
const passes = (result, n, what) => {
  assert.deepEqual([result.error, result.signal, result.status], [undefined, null, 0], `${what} passes\n${result.stdout}${result.stderr}`);
  assert.match(result.stdout, new RegExp(`^# pass ${n}$`, "m"), `${what} runs ${n} test${n === 1 ? "" : "s"}`);
};

/** The baseline and the controls: skipped by an interruption control's copy, which goes straight to its first mutant. */
async function checks() {
  // Every journey passes alone, unmutated, so a kill below is the mutant's and not the journey's own fault.
  for (const journey of JOURNEYS) {
    const alone = await run(journey);
    passes(alone, 1, `${journey} alone`);
    assert.equal(alone.dropped.length, 0, `${journey} alone drops its own database, leaving nothing to sweep`);
  }
  process.stdout.write(`BASELINE ${JOURNEYS.length} journeys pass alone\n`);
  passes(await run(), JOURNEYS.length, "the unmutated suite");

  // Harness check: a suite whose before() hook fails is reported as a hook failure, which must not count as a kill.
  const hook = await mutate(suite, 'assert.ok(URL, "DATABASE_URL is required', 'assert.ok(false, "DATABASE_URL is required', () => run("RDELTA_RC_NEW"));
  assert.notEqual(hook.status, 0, "the failing hook fails the run");
  assert.match(hook.stdout, /failureType: 'hookFailed'/, "the failing hook is reported as a hook failure");
  assert.notEqual(verdict(hook, "RDELTA_RC_NEW"), "killed", "a hook failure is never counted as a kill");
  process.stdout.write(`CONTROL a failing hook is not counted: ${verdict(hook, "RDELTA_RC_NEW").split("\n")[0]}\n`);

  // Harness check of the cleanup: a journey that hangs once its database exists is killed with SIGKILL at a short timeout.
  // Its database and temporary directory must have existed, and both must be gone after the sweep.
  const hung = await mutate(suite, 'const db = await ownDatabase(t, mode === "recruit" ? "rc" : "sw");',
    'const db = await ownDatabase(t, mode === "recruit" ? "rc" : "sw"); mkdtempSync(path.join(tmpdir(), `rdlt-${RUN}-`)); await new Promise(() => { setInterval(() => undefined, 1_000); });',
    async () => {
      const seen = { database: false, directory: false };
      const result = await run("RDELTA_RC_NEW", 30_000, async (token, running) => {
        // Both are observed while the run is still going, before the sweep: a run that never got that far (a migration
        // using up the deadline) leaves this control failing, not passing on the database cleanup alone.
        let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
        const client = admin(); await client.connect();
        try {
          while (!ended && !(seen.database && seen.directory)) {
            seen.database ||= readLedger(token).created.length > 0 && (await databasesOf(client, `rdlt_${token}_`)).length > 0;
            seen.directory ||= readdirSync(tmpdir()).some((entry) => entry.startsWith(`rdlt-${token}-`));
            if (!(seen.database && seen.directory)) await new Promise((resolve) => setTimeout(resolve, 200));
          }
        } finally { await client.end(); }
      });
      return { ...result, seen };
    });
  assert.deepEqual(hung.seen, { database: true, directory: true }, "the hanging run's database and temporary directory were both observed before the sweep");
  assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
  assert.equal(hung.signal, "SIGKILL", "with SIGKILL");
  assert.notEqual(verdict(hung, "RDELTA_RC_NEW"), "killed", "a timeout is never counted as a kill");
  assert.equal(hung.dropped.length, 1, "the hanging run's own database was there, and the sweep dropped it");
  assert.ok(hung.dropped[0].startsWith(`rdlt_${hung.token}_rc_`), "the dropped database is the run's own");
  process.stdout.write(`CONTROL a hanging run is killed, reaped and swept: ${verdict(hung, "RDELTA_RC_NEW").split("\n")[0]}\n`);

  // The quiesce's deadline itself, on a real process group with a probe that answers late: it settles at the deadline
  // and sends nothing after it.
  {
    const seen = await checkQuiesceDeadline(() => spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" }));
    process.stdout.write(`CONTROL quiesceGroup past its deadline: settled in ${seen.settledMs} ms, ${seen.signals} signal sent (the first stop), none after\n`);
    const near = await checkQuiesceResumeNearDeadline(() => spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" }));
    process.stdout.write(`CONTROL quiesceGroup near its deadline: no resume it could not stop again in time, the group left stopped (${near.states.join(", ")})\n`);
  }
  // A quiesce whose probe answers after its deadline: a run killed once its database is recorded, with the quiesce given
  // 300 ms and each probe 1.5 s. The quiesce must settle at its deadline and send no signal from the kill on, even when
  // the pending probe answers later; the run is still killed and swept clean.
  {
    const control = { deadlineMs: 300, probeDelayMs: 1_500, signals: [] };
    let result;
    try {
      result = await run("RDELTA_RC_NEW", 120_000, async (token, running) => {
        let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
        const client = admin(); await client.connect();
        try { while (!ended && !readLedger(token).created.length) await new Promise((resolve) => setTimeout(resolve, 20)); } finally { await client.end(); }
        state.quiesceControl = control;
        running.kill();
      });
    } finally { state.quiesceControl = undefined; }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.deepEqual([result.timedOut, result.signal], [true, "SIGKILL"], "the late probe: the run was killed");
    assert.ok(control.killedAt !== undefined, "the late probe: the kill went ahead after the quiesce");
    assert.deepEqual(control.signals.filter((s) => s.at >= control.killedAt), [], "the late probe: no signal is sent once the kill starts");
    assert.deepEqual(control.signals.map((s) => s.signal), ["SIGSTOP"], "the late probe: the only signal is the stop before the first probe");
    process.stdout.write("CONTROL a quiesce whose probe answers after its deadline: it settled at the deadline, sent nothing after the kill, and the run was swept clean\n");
  }

  // A kill between a CREATE's commit and its record: the suite is held in that window (RDELTA_RECORD_DELAY_MS) and the run
  // is killed there. The kill must first let it write the record, so the sweep drops the database instead of refusing it.
  {
    process.env.RDELTA_RECORD_DELAY_MS = "1500";
    let inWindow = false, held = [];
    const result = await run("RDELTA_RC_NEW", 120_000, async (token, running) => {
      let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
      const client = admin(); await client.connect();
      try {
        while (!ended && !inWindow) {
          const intents = readLedger(token).uncommitted;
          held = intents.length ? (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents])).rows.map((r) => r.datname) : [];
          inWindow = held.length > 0;
          if (!inWindow) await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally { await client.end(); }
      if (inWindow) running.kill();
    }).finally(() => { delete process.env.RDELTA_RECORD_DELAY_MS; });
    assert.equal(inWindow, true, "the record window: the run was seen with a committed CREATE and no record yet");
    assert.deepEqual([result.timedOut, result.signal], [true, "SIGKILL"], "the record window: the run was killed there");
    // The sweep did not throw (run() would have): the held database was recorded before the kill. Whether the suite's own
    // teardown dropped it in the moment it ran, or the sweep did, it is gone.
    assert.ok(result.dropped.every((name) => held.includes(name)), "the record window: the sweep dropped only the held database, if anything");
    const after = admin(); await after.connect();
    try { assert.deepEqual((await after.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [held])).rows, [], "the record window: the held database is gone"); }
    finally { await after.end(); }
    process.stdout.write(`CONTROL a kill between a CREATE's commit and its record: the run recorded it first, and its sweep was clean (${result.dropped.length} dropped by the sweep)\n`);
  }

  await neighbourControl();
  process.stdout.write("CONTROL the sweep spares another run's database, LIKE look-alikes and their idle sessions\n");
  await ownershipControl();
  process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's own prefix (with a valid ledger too), an uncommitted intent, a record with no intent and a malformed line are left untouched and reported\n");

  // Interruption controls: a copy of this harness, under a scope of its own, signals itself at one point. It must exit 130
  // or 143 after a clean stop, every module it could mutate must hold its original bytes, and nothing under its scope may
  // be left on the server or in the temporary directory.
  for (const [point, signal, code] of [["write", "SIGTERM", 143], ["child", "SIGINT", 130]]) {
    checkpoint();
    const scope = childScope();
    const files = copyFiles();
    const bytes = files.map((f) => readFileSync(f, "utf8"));
    const copy = await runCopy(scope, { RDELTA_MUT_INTERRUPT: point, RDELTA_MUT_SIGNAL: signal }, 180_000);
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, `${point}/${signal}: the copy cleaned up after itself; the harness found nothing left`);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, code], `${point}/${signal}: the copy stops with ${code}\n${copy.stdout}${copy.stderr}`);
    for (const line of [`INTERRUPT ${point} ${signal}`, `SIGNAL ${signal} acknowledged: stopping`, "STOPPED clean"]) assert.ok(copy.stdout.includes(line), `${point}/${signal}: ${line}\n${copy.stdout}`);
    assert.ok(!copy.stdout.includes("KILLED "), `${point}/${signal}: the copy stopped at its first mutant`);
    files.forEach((f, k) => assert.equal(readFileSync(f, "utf8"), bytes[k], `${point}/${signal}: ${f} holds its original bytes`));
    const client = admin(); await client.connect();
    try { assert.deepEqual(await databasesOf(client, `rdlt_${scope}`), [], `${point}/${signal}: no database is left under the copy's scope`); } finally { await client.end(); }
    assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(`rdlt-${scope}`)), [], `${point}/${signal}: no temporary directory is left under the copy's scope`);
    process.stdout.write(`CONTROL interrupted at ${point} by ${signal}: restored, reaped and swept, exit ${code}\n`);
  }

  // Interrupting a harness while its copy is running a copy of its own: copy A (the harness interrupted here) runs copy B
  // with RDELTA_MUT_NEST=1, B runs copy C, and A signals itself once C has written its first mutant and C's suite child has
  // a database. A knows only B; its stop must still reap B, C and C's suite child, put back the module C armed, and sweep
  // C's databases and directories, all through B's scope, which C's scope starts with.
  {
    checkpoint();
    const scope = childScope();
    const files = copyFiles();
    const bytes = files.map((f) => readFileSync(f, "utf8"));
    const outer = await runCopy(scope, { RDELTA_MUT_INTERRUPT: "copy", RDELTA_MUT_SIGNAL: "SIGTERM" }, 240_000);
    assert.deepEqual([outer.error, outer.signal, outer.status], [undefined, null, 143], `copy/SIGTERM: the interrupted copy stops with 143\n${outer.stdout}${outer.stderr}`);
    const inner = /^COPY ([0-9]+) (s[0-9a-f]{6}n[0-9a-f]{3})$/m.exec(outer.stdout);
    assert.ok(inner, `copy/SIGTERM: the interrupted copy names the copy it runs\n${outer.stdout}`);
    const [, innerPid, innerScope] = inner;
    for (const line of ["INTERRUPT copy SIGTERM", "SIGNAL SIGTERM acknowledged: stopping", "STOPPED clean"]) assert.ok(outer.stdout.includes(line), `copy/SIGTERM: ${line}\n${outer.stdout}`);
    // The copy's copy and its suite child: two groups below the copy A started, and only reachable through the scope.
    const reaped = new RegExp(`^REAPED copy ${innerScope}: its group and ([0-9]+) descendant groups?$`, "m").exec(outer.stdout);
    assert.ok(reaped && Number(reaped[1]) >= 2, `copy/SIGTERM: the grandchild copy and its suite child were reaped\n${outer.stdout}`);
    assert.match(outer.stdout, new RegExp(`^RESTORED [^ ]+ after copy ${innerScope}$`, "m"), `copy/SIGTERM: the module the grandchild copy armed was put back\n${outer.stdout}`);
    assert.deepEqual(outer.left, { groups: 0, restored: [], dropped: [], ended: 0 }, "copy/SIGTERM: the interrupted copy cleaned up after itself; the harness found nothing left");
    files.forEach((f, k) => assert.equal(readFileSync(f, "utf8"), bytes[k], `copy/SIGTERM: ${f} holds its original bytes`));
    assert.equal(alive(Number(innerPid)), false, "copy/SIGTERM: the child copy's group is gone");
    assert.deepEqual([...scopeGroups(scope)], [], `copy/SIGTERM: no process runs under scope ${scope} or any scope below it`);
    const client = admin(); await client.connect();
    try { assert.deepEqual(await databasesOf(client, `rdlt_${scope}`), [], `copy/SIGTERM: no database is left under scope ${scope} or below it`); } finally { await client.end(); }
    assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(`rdlt-${scope}`)), [], `copy/SIGTERM: no temporary directory is left under scope ${scope} or below it`);
    process.stdout.write("CONTROL interrupted while its copy ran a copy mid-mutant: every descendant reaped, the module restored and the scope swept, exit 143\n");
  }

  // The same copy past its timeout, with the cleanup's quiesce failing: the failure is reported, and the cleanup still
  // reaps every group under the scope, confirms none is left, restores every module and sweeps the scope.
  {
    checkpoint();
    const scope = childScope();
    const files = copyFiles();
    const bytes = files.map((f) => readFileSync(f, "utf8"));
    state.failCleanupQuiesce = true;
    const error = await runCopy(scope, { RDELTA_MUT_NEST: "1" }, 8_000).then(() => undefined, (e) => e).finally(() => { state.failCleanupQuiesce = false; });
    assert.ok(error instanceof Error && error.message === `copy ${scope}: quiesce before the reap: control: the quiesce fails`, `quiesce fails: the cleanup reports the failed quiesce, and only it (${error?.message})`);
    assert.ok(error.left.groups >= 1, `quiesce fails: the cleanup still reaped what the copy's copy left running (${error.left.groups} groups)`);
    assert.ok(error.left.restored.length >= 1, `quiesce fails: the cleanup still restored the module the copy's copy had mutated (${error.left.restored.length})`);
    files.forEach((f, k) => assert.equal(readFileSync(f, "utf8"), bytes[k], `quiesce fails: ${f} holds its original bytes`));
    assert.deepEqual([...scopeGroups(scope)], [], `quiesce fails: no process runs under scope ${scope} or below it`);
    const client = admin(); await client.connect();
    try { assert.deepEqual(await databasesOf(client, `rdlt_${scope}`), [], `quiesce fails: no database is left under scope ${scope} or below it`); } finally { await client.end(); }
    process.stdout.write(`CONTROL a failed quiesce in a copy's cleanup: reported, and still ${error.left.groups} groups reaped, ${error.left.restored.length} module(s) restored, the scope swept\n`);
  }

  // A copy that runs past its timeout gets the same cleanup: copy B runs copy C (RDELTA_MUT_NEST) and is killed at 8 s,
  // while C is part-way through its mutants (C's nine take about 15 s here, longer on a slower host). Only B's group is killed by the timeout; C and anything it started must
  // still be reaped through B's scope, and every module and the scope must come back clean.
  {
    checkpoint();
    const scope = childScope();
    const files = copyFiles();
    const bytes = files.map((f) => readFileSync(f, "utf8"));
    const late = await runCopy(scope, { RDELTA_MUT_NEST: "1" }, 8_000);
    assert.equal(late.timedOut, true, `timeout: the copy is stopped at its timeout\n${late.stdout}${late.stderr}`);
    assert.match(late.stdout, /^NEST s[0-9a-f]{6}n[0-9a-f]{3}$/m, `timeout: the copy had started its own copy\n${late.stdout}`);
    assert.ok(late.left.groups >= 1, `timeout: the cleanup reaped what the copy's copy left running (${late.left.groups} groups)`);
    files.forEach((f, k) => assert.equal(readFileSync(f, "utf8"), bytes[k], `timeout: ${f} holds its original bytes`));
    assert.deepEqual([...scopeGroups(scope)], [], `timeout: no process runs under scope ${scope} or below it`);
    const client = admin(); await client.connect();
    try { assert.deepEqual(await databasesOf(client, `rdlt_${scope}`), [], `timeout: no database is left under scope ${scope} or below it`); } finally { await client.end(); }
    assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(`rdlt-${scope}`)), [], `timeout: no temporary directory is left under scope ${scope} or below it`);
    process.stdout.write(`CONTROL a copy past its timeout: ${late.left.groups} descendant groups reaped, ${late.left.restored.length} module(s) restored, ${late.left.dropped.length} database(s) dropped\n`);
  }

  // A stop during the neighbour check: a copy signals itself once its three neighbour databases exist. It must stop clean
  // with every one of them dropped by its exact name.
  {
    checkpoint();
    const copy = await runCopy(childScope(), { RDELTA_MUT_INTERRUPT: "neighbour", RDELTA_MUT_SIGNAL: "SIGINT" }, 120_000);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, 130], `neighbour/SIGINT: the copy stops with 130\n${copy.stdout}${copy.stderr}`);
    for (const line of ["INTERRUPT neighbour SIGINT", "SIGNAL SIGINT acknowledged: stopping", "STOPPED clean"]) assert.ok(copy.stdout.includes(line), `neighbour/SIGINT: ${line}\n${copy.stdout}`);
    const names = /^NEIGHBOURS (.+)$/m.exec(copy.stdout)?.[1].split(" ") ?? [];
    assert.equal(names.length, 3, `neighbour/SIGINT: the copy created its three neighbours\n${copy.stdout}`);
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, "neighbour/SIGINT: the copy dropped its neighbours itself; the harness found nothing left");
    const client = admin(); await client.connect();
    try { assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows, [], "neighbour/SIGINT: every neighbour database was dropped"); }
    finally { for (const name of names) await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await client.end(); }
    process.stdout.write("CONTROL interrupted during the neighbour check: its three databases dropped by name, exit 130\n");
  }

  // A stop during the ownership control's CREATE loops: a copy signals itself right after sending a fixture CREATE, in the
  // first loop and then in the second. It must stop clean only with every fixture it announced gone, its in-flight CREATE
  // settled first, so no fixture database can appear after a clean report.
  for (const [point, signal, code] of [["fixture1", "SIGTERM", 143], ["fixture2", "SIGINT", 130]]) {
    checkpoint();
    const copy = await runCopy(childScope(), { RDELTA_MUT_INTERRUPT: point, RDELTA_MUT_SIGNAL: signal }, 120_000);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, code], `${point}/${signal}: the copy stops with ${code}\n${copy.stdout}${copy.stderr}`);
    for (const line of [`INTERRUPT ${point} ${signal}`, `SIGNAL ${signal} acknowledged: stopping`, "STOPPED clean"]) assert.ok(copy.stdout.includes(line), `${point}/${signal}: ${line}\n${copy.stdout}`);
    assert.match(copy.stdout, /^FIXTUREAPP rdlt_r[0-9a-f]{8}_fixture [0-9]+$/m, `${point}/${signal}: the copy announced its fixture connection's tag and backend before any CREATE\n${copy.stdout}`);
    const names = [...copy.stdout.matchAll(/^FIXTURE ([a-z0-9_]+)$/gm)].map((m) => m[1]);
    assert.equal(names.length, point === "fixture1" ? 1 : 6, `${point}/${signal}: the copy announced the fixtures up to its interrupted CREATE\n${copy.stdout}`);
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, `${point}/${signal}: the copy dropped its fixtures itself; the harness found nothing left`);
    // Give any CREATE the copy's stop did not settle time to commit, then check: nothing may appear after the clean report.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const client = admin(); await client.connect();
    try { assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows, [], `${point}/${signal}: no fixture database is left`); }
    finally { for (const name of names) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`); await client.end(); }
    process.stdout.write(`CONTROL interrupted during the ownership control's ${point === "fixture1" ? "first" : "second"} CREATE loop: the CREATE settled, every fixture dropped by name, exit ${code}\n`);
  }

  // A stop while the fixture connection runs something the server does not show as a fixture CREATE: the stop's bounded wait
  // expires, so only ending the connection by its tag and backend pid lets it finish, and it must still report clean.
  {
    checkpoint();
    const started = Date.now();
    const copy = await runCopy(childScope(), { RDELTA_MUT_INTERRUPT: "fixturebusy", RDELTA_MUT_SIGNAL: "SIGTERM" }, 120_000);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, 143], `fixturebusy/SIGTERM: the copy stops with 143\n${copy.stdout}${copy.stderr}`);
    for (const line of ["INTERRUPT fixturebusy SIGTERM", "SIGNAL SIGTERM acknowledged: stopping", "ENDED 1 fixture connection backend\n", "STOPPED clean"]) assert.ok(copy.stdout.includes(line), `fixturebusy/SIGTERM: ${line}\n${copy.stdout}`);
    assert.ok(Date.now() - started < 45_000, "fixturebusy/SIGTERM: the stop ended the busy connection instead of waiting out its sleep");
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, "fixturebusy/SIGTERM: the copy cleaned up itself; the harness found nothing left");
    process.stdout.write("CONTROL interrupted while the fixture connection runs an unseen statement: ended by its tag and backend, exit 143\n");
  }

  // A stop while a neighbour CREATE is in flight: the copy signals itself right after sending its first CREATE, before the
  // server answers. Its stop must wait for that CREATE (or end its connection) before it checks, so the database cannot
  // appear after a clean report.
  {
    checkpoint();
    const copy = await runCopy(childScope(), { RDELTA_MUT_INTERRUPT: "create", RDELTA_MUT_SIGNAL: "SIGTERM" }, 120_000);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, 143], `create/SIGTERM: the copy stops with 143\n${copy.stdout}${copy.stderr}`);
    for (const line of ["INTERRUPT create SIGTERM", "SIGNAL SIGTERM acknowledged: stopping", "STOPPED clean"]) assert.ok(copy.stdout.includes(line), `create/SIGTERM: ${line}\n${copy.stdout}`);
    const names = [...copy.stdout.matchAll(/^NEIGHBOUR ([a-z0-9_]+)$/gm)].map((m) => m[1]);
    assert.equal(names.length, 1, `create/SIGTERM: the copy stopped during its first CREATE\n${copy.stdout}`);
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, "create/SIGTERM: the copy dropped its neighbour itself; the harness found nothing left");
    const client = admin(); await client.connect();
    try {
      // Checked twice, the second time after a pause, so a CREATE that landed late would show.
      for (const pause of [0, 1_000]) {
        await new Promise((resolve) => setTimeout(resolve, pause));
        assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows, [], "create/SIGTERM: the neighbour being created is not there");
      }
    } finally { for (const name of names) await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await client.end(); }
    process.stdout.write("CONTROL interrupted during a neighbour CREATE: the CREATE settled and its database dropped by name, exit 143\n");
  }

  // A copy killed outright while its neighbour databases exist: its own handler never runs, and the names lie outside its
  // scope, so only the names it announced to this harness can bring them back. The copy holds once its three neighbours
  // exist; this harness kills the copy's group with SIGKILL, and its cleanup must drop all three by name.
  {
    checkpoint();
    const scope = childScope();
    const running = runCopy(scope, { RDELTA_MUT_HOLD: "neighbour" }, 120_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    let pid, held = [], client;
    for (const [p, c] of state.copies) if (c.scope === scope) pid = p;
    const registered = state.copies.get(pid);
    try {
      assert.ok(registered, "neighbour/SIGKILL: the copy is registered");
      client = admin(); await client.connect();
      for (const deadline = Date.now() + 60_000; !ended && Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {
        const names = [...registered.neighbours];
        if (names.length === 3 && (await client.query("SELECT 1 FROM pg_database WHERE datname = ANY($1::text[])", [names])).rowCount === 3) { held = names.sort(); break; }
      }
      assert.equal(held.length, 3, "neighbour/SIGKILL: the copy announced and created its three neighbours");
      process.kill(-pid, "SIGKILL");
      const copy = await running;
      assert.deepEqual([copy.error, copy.signal], [undefined, "SIGKILL"], `neighbour/SIGKILL: the copy was killed by this harness\n${copy.stdout}${copy.stderr}`);
      assert.ok(!copy.stdout.includes("acknowledged"), "neighbour/SIGKILL: the copy's own handler never ran");
      assert.deepEqual([...copy.left.dropped].sort(), held, "neighbour/SIGKILL: this harness dropped the three neighbours by the names the copy announced");
      assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [held])).rows, [], "neighbour/SIGKILL: no neighbour database is left");
      assert.deepEqual([...scopeGroups(scope)], [], `neighbour/SIGKILL: no process runs under scope ${scope}`);
    } finally {
      // Whatever failed above (the connection, the wait, a query), the held copy is killed and awaited (its own cleanup
      // drops what it announced), and anything it announced is dropped again by name.
      // Only while a live member still carries the copy's scope: the group may have exited, and its id been reused.
      if (!ended && pid !== undefined && scopeGroups(scope).has(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
      await running.catch(() => undefined);
      await dropNeighbours([...new Set([...(registered?.neighbours ?? []), ...held])], [...(registered?.conns ?? [])]);
      await client?.end().catch(() => undefined);
    }
    process.stdout.write("CONTROL a copy killed by this harness during the neighbour check: its three databases dropped by the names it announced\n");
  }

  // The first neighbour pending on a busy connection, before any CREATE is visible by its query text. The first name holds
  // another token than the connection's tag, so only the tag the copy announced finds the connection. Twice: the copy
  // stops itself (its own handler must end the connection), and the copy is killed by this harness (the supervisor must).
  {
    checkpoint();
    // The copy's DATABASE_URL already carries an application_name, which must not replace the connection's tag.
    const tagged = new URL(process.env.DATABASE_URL); tagged.searchParams.set("application_name", "rdlt_url_given");
    const copy = await runCopy(childScope(), { RDELTA_MUT_INTERRUPT: "busy", RDELTA_MUT_SIGNAL: "SIGINT", DATABASE_URL: tagged.toString() }, 120_000);
    assert.deepEqual([copy.error, copy.signal, copy.status], [undefined, null, 130], `busy/SIGINT: the copy stops with 130\n${copy.stdout}${copy.stderr}`);
    for (const line of ["BUSY", "INTERRUPT busy SIGINT", "ENDED 1 neighbour connection backend", "STOPPED clean"]) assert.ok(copy.stdout.split("\n").includes(line), `busy/SIGINT: ${line}\n${copy.stdout}`);
    const app = /^NEIGHBOURAPP (\S+) [0-9]+$/m.exec(copy.stdout)?.[1];
    const names = [...copy.stdout.matchAll(/^NEIGHBOUR ([a-z0-9_]+)$/gm)].map((m) => m[1]);
    assert.equal(names.length, 1, `busy/SIGINT: one name was pending\n${copy.stdout}`);
    assert.ok(app && !names[0].includes(app.slice("rdlt_nb_".length)), "busy/SIGINT: the pending name does not hold the connection's token");
    assert.deepEqual(copy.left, { groups: 0, restored: [], dropped: [], ended: 0 }, "busy/SIGINT: the copy ended its own connection; the harness found nothing left");
    const client = admin(); await client.connect();
    try { assert.deepEqual((await client.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [app])).rows, [], "busy/SIGINT: no backend of the neighbour connection is left"); }
    finally { await client.end(); }
    process.stdout.write("CONTROL interrupted with the first neighbour pending on a busy connection: the connection ended by its tag, exit 130\n");
  }
  {
    checkpoint();
    const scope = childScope();
    const running = runCopy(scope, { RDELTA_MUT_HOLD: "busy" }, 120_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    let pid, client, app, backend, decoy;
    for (const [p, c] of state.copies) if (c.scope === scope) pid = p;
    const registered = state.copies.get(pid);
    try {
      assert.ok(registered, "busy/SIGKILL: the copy is registered");
      client = admin(); await client.connect();
      let seen = false;
      for (const deadline = Date.now() + 60_000; !ended && Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {
        [[app, backend] = []] = registered.conns;
        if (!app || registered.neighbours.size !== 1) continue;
        const { rows } = await client.query("SELECT query FROM pg_stat_activity WHERE pid = $2 AND application_name = $1 AND state = 'active'", [app, backend]);
        if (rows.length === 1 && rows[0].query === "SELECT pg_sleep(60)") { seen = true; break; }
      }
      assert.ok(seen, "busy/SIGKILL: the copy's tagged connection is busy with its first name announced");
      const [name] = registered.neighbours;
      assert.ok(!name.includes(app.slice("rdlt_nb_".length)), "busy/SIGKILL: the pending name does not hold the connection's token");
      assert.equal((await client.query("SELECT 1 FROM pg_stat_activity WHERE query = $1", [`CREATE DATABASE "${name}"`])).rowCount, 0, "busy/SIGKILL: no CREATE is visible by its query text");
      // A session the copy does not own, on the same database with the same tag: the cleanup must leave it alone.
      decoy = admin(app); await decoy.connect();
      const { rows: [{ pid: decoyPid }] } = await decoy.query("SELECT pg_backend_pid() AS pid");
      assert.notEqual(decoyPid, backend, "busy/SIGKILL: the decoy is another backend");
      process.kill(-pid, "SIGKILL");
      const copy = await running;
      assert.deepEqual([copy.error, copy.signal], [undefined, "SIGKILL"], `busy/SIGKILL: the copy was killed by this harness\n${copy.stdout}${copy.stderr}`);
      assert.equal(copy.left.ended, 1, "busy/SIGKILL: this harness ended the copy's neighbour connection by the tag it announced");
      assert.deepEqual((await client.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [backend])).rows, [], "busy/SIGKILL: the copy's neighbour connection backend is gone");
      assert.equal(await decoy.query("SELECT 1 AS alive").then((r) => r.rows[0].alive, () => 0), 1, "busy/SIGKILL: a session with the same tag that the copy does not own is left alone");
      assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname = $1", [name])).rows, [], "busy/SIGKILL: the pending neighbour database is not there");
    } finally {
      // Only while a live member still carries the copy's scope: the group may have exited, and its id been reused.
      if (!ended && pid !== undefined && scopeGroups(scope).has(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
      await running.catch(() => undefined);
      await dropNeighbours([...(registered?.neighbours ?? [])], [...(registered?.conns ?? [])]);
      await decoy?.end().catch(() => undefined);
      await client?.end().catch(() => undefined);
    }
    process.stdout.write("CONTROL a copy killed with the first neighbour pending on a busy connection: the connection ended by the tag and backend it announced, a same-tag session spared\n");
  }
}

/**
 * Harness check of the sweep's reach: it never takes a database of another run, or one a LIKE pattern would match because
 * `_` matches any character, and it never ends an idle session on such a database. The neighbours are registered by exact
 * name before each CREATE, so a stop in the middle drops them too.
 */
async function neighbourControl() {
  {
    const token = `r${randomBytes(4).toString("hex")}`, other = `r${randomBytes(4).toString("hex")}`;
    const neighbours = [`rdlt_${other}_rc_neighbour`, `rdltx${token}_rc_neighbour`, `rdlt_${token}x_rc_neighbour`];
    // The connection's tag and its own backend pid are registered (and a copy announces both) before any CREATE is sent,
    // so a stop or a supervisor can end exactly that backend whatever name is pending: the first name holds `other`, not
    // `token`.
    const app = neighbourApp(token);
    state.neighbourApps.set(app, undefined);
    const client = admin(app); await client.connect();
    const { rows: [{ pid: backend }] } = await client.query("SELECT pg_backend_pid() AS pid");
    state.neighbourApps.set(app, backend);
    if (SCOPE) process.stdout.write(`NEIGHBOURAPP ${app} ${backend}\n`);
    try {
      for (const name of neighbours) {
        checkpoint();
        state.neighbours.add(name);
        // A copy tells the harness running it first (stdout to a pipe is synchronous), so a kill it cannot handle still leaves
        // the name with someone who will drop it.
        if (SCOPE) process.stdout.write(`NEIGHBOUR ${name}\n`);
        if (name === neighbours[0] && (INTERRUPT === "busy" || HOLD === "busy")) {
          // Stands in for a CREATE the server has been sent but does not show yet: the connection is busy, its query text
          // is not the CREATE, and only the connection's tag can find it.
          state.creating = client.query("SELECT pg_sleep(60)");
          process.stdout.write("BUSY\n");
          interruptAt("busy");
          if (HOLD === "busy") await new Promise(() => { setInterval(() => undefined, 1_000); });
          await state.creating;
          checkpoint();
        }
        state.creating = client.query(`CREATE DATABASE "${name}"`);
        // The `create` point: signal with this CREATE sent but not yet answered.
        interruptAt("create");
        await state.creating;
        state.creating = undefined;
      }
      process.stdout.write(`NEIGHBOURS ${neighbours.join(" ")}\n`);
      interruptAt("neighbour");
      if (HOLD === "neighbour") await new Promise(() => { setInterval(() => undefined, 1_000); });
      checkpoint();
      const url = new URL(process.env.DATABASE_URL); url.pathname = `/${neighbours[1]}`;
      const idle = new pg.Client({ connectionString: url.toString() }); idle.on("error", () => undefined);
      await idle.connect();
      try {
        assert.deepEqual(await sweep(token), [], "the sweep finds nothing of its own");
        assert.deepEqual((await idle.query("SELECT 1 AS alive")).rows, [{ alive: 1 }], "an idle session on a neighbour is left alone");
        for (const name of neighbours) assert.equal((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount, 1, `${name} is spared`);
      } finally { await idle.end(); }
    } finally {
      if (!state.stopping) for (const name of neighbours) { await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); state.neighbours.delete(name); }
      await client.end();
    }
  }
}

/**
 * Ownership control: a sweep drops only what its run's ledger records as created. Fixtures, all under one fresh token:
 * own (intended and recorded as created), unowned (the run's own prefix and shape, no record), uncommitted (an intent with
 * no record that its CREATE committed, whose database exists), orphan (recorded as created with no intent before it), and
 * a malformed, injection-shaped line naming another database. Only own is dropped; the sweep fails naming each ambiguous
 * entry. Each fixture is registered by exact name before its CREATE, so a stop in the middle drops it too.
 */
/** Sends one fixture's CREATE with the promise kept in state, so a stop waits for it to settle before it drops the name. */
async function createFixture(client, name, point) {
  // A copy tells the harness running it first (stdout to a pipe is synchronous), so a kill it cannot handle still leaves
  // the name with someone who will drop it.
  state.fixturesSeen.add(name);
  if (SCOPE) process.stdout.write(`FIXTURE ${name}\n`);
  // The `fixturebusy` point stands in for a statement the server has been sent but does not show as the CREATE: the fixture
  // connection runs a long sleep instead, so only ending it by its tag and backend pid lets the stop finish.
  state.fixtureCreating = INTERRUPT === "fixturebusy" ? client.query("SELECT pg_sleep(60)") : client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
  // The `fixture1` and `fixture2` points: signal with this CREATE sent but not yet answered, in the first or second loop.
  interruptAt(point === "fixture1" && INTERRUPT === "fixturebusy" ? "fixturebusy" : point);
  try { await state.fixtureCreating; } finally { state.fixtureCreating = undefined; }
}
/** The only names the ownership control creates; an announced name must match before it is dropped. */
const FIXTURE_NAME = /^rdlt_r[0-9a-f]{8}_rc_[0-9]_[0-9a-f]{12}$/;
/** The ownership control's connection tag: `rdlt_<token>_fixture`, tracked as its own value with its backend pid. */
const FIXTURE_APP = /^rdlt_r[0-9a-f]{8}_fixture$/;
/**
 * Drops ownership fixtures by exact name. Until nothing matches: it ends the fixture connection by (backend pid, tag), so a
 * CREATE it was sent but does not show yet cannot commit later, and any backend running a fixture's exact CREATE, then
 * drops every fixture that exists. Returns the names it dropped and how many backends it ended.
 */
async function dropFixtures(names, conns) {
  for (const name of names) assert.match(name, FIXTURE_NAME);
  for (const [app, pid] of conns) { assert.match(app, FIXTURE_APP); assert.ok(Number.isInteger(pid) && pid > 0, `${pid} is a backend pid`); }
  if (!names.length && !conns.length) return { dropped: [], ended: 0 };
  const dropped = new Set(), ended = new Set();
  const client = admin(); await client.connect();
  try {
    for (const deadline = Date.now() + 15_000; ;) {
      // Select and end in one statement, so the row that matched is the backend that is signalled.
      const { rows } = await client.query(`SELECT pid, pg_terminate_backend(pid) AS signalled FROM pg_stat_activity WHERE pid <> pg_backend_pid()
        AND ((pid, application_name) IN (SELECT * FROM unnest($2::int[], $3::text[])) OR (state = 'active' AND query = ANY($1::text[])))`,
        [names.map((n) => `CREATE DATABASE ${client.escapeIdentifier(n)}`), conns.map(([, pid]) => pid), conns.map(([app]) => app)]);
      const { rows: there } = await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names]);
      if (!rows.length && !there.length) break;
      if (Date.now() > deadline) throw new Error(`${there.map((r) => r.datname).join(", ")} or backends ${rows.map((r) => r.pid).join(", ")} still there`);
      for (const { pid, signalled } of rows) if (signalled) ended.add(pid);
      for (const { datname } of there) { await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(datname)} WITH (FORCE)`); dropped.add(datname); }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally { await client.end().catch(() => undefined); }
  return { dropped: [...dropped].sort(), ended: ended.size };
}
async function ownershipControl() {
  checkpoint();
  const token = `r${randomBytes(4).toString("hex")}`, name = (n) => `rdlt_${token}_rc_${n}_${randomBytes(6).toString("hex")}`;
  const own = name(1), unowned = name(2), uncommitted = name(3), orphan = name(5), target = name(6);
  const validRun = `r${randomBytes(4).toString("hex")}`, vname = (t, n) => `rdlt_${t}_rc_${n}_${randomBytes(6).toString("hex")}`, validOwn = vname(validRun, 7), validStray = vname(validRun, 8);
  const first = [own, unowned, uncommitted, orphan, target], fixtures = [...first, validOwn, validStray];
  const bad = `CREATED ${name(4)}" WITH (FORCE); DROP DATABASE "${target}`;
  writeFileSync(ledgerOf(token), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
  // The fixtures' CREATEs go over one connection with its own tag. The tag and the backend pid are registered (and a copy
  // announces both) before any CREATE is sent, so a stop or a supervisor ends exactly that backend, whatever it runs.
  const app = `rdlt_${token}_fixture`;
  state.fixtureConn = { app, pid: undefined };
  const client = admin(app); await client.connect();
  const { rows: [{ pid: fixturePid }] } = await client.query("SELECT pg_backend_pid() AS pid");
  state.fixtureConn = { app, pid: fixturePid };
  if (SCOPE) process.stdout.write(`FIXTUREAPP ${app} ${fixturePid}\n`);
  let failure;
  try {
    for (const d of first) { checkpoint(); state.fixtures.add(d); await createFixture(client, d, "fixture1"); }
    // The scope inventory tells a database the ledger records apart from one no ledger accounts for. With every fixture made and before the sweep, own
    // is recorded as created, uncommitted as an intent only, and unowned is not recorded at all.
    {
      const inventory = await inventoryScope(client, token);
      assert.ok(inventory.includes(`${own} is recorded as created by run ${token} but is still there after its sweep`), `the inventory names a recorded leftover as a cleanup failure\n${inventory.join("\n")}`);
      assert.ok(inventory.includes(`${uncommitted} is recorded only as an intent by run ${token}, so it is left untouched`), `the inventory names an uncommitted intent as such\n${inventory.join("\n")}`);
      assert.ok(!inventory.some((line) => line.startsWith(`${own} `) && line.includes("no ledger record")), "a recorded leftover is never called unrecorded");
    }
    await assert.rejects(sweep(token), (error) => {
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
    for (const d of [validOwn, validStray]) { checkpoint(); state.fixtures.add(d); await createFixture(client, d, "fixture2"); }
    // A backend tagged with the run's admin tag (`<prefix>admin`), busy but showing no CREATE, stands in for one the server
    // has been sent but does not show yet: the sweep must end it by its tag.
    const tagged = admin(`rdlt_${validRun}_admin`);
    tagged.on("error", () => undefined);
    await tagged.connect();
    const { rows: [{ pid: taggedPid }] } = await tagged.query("SELECT pg_backend_pid() AS pid");
    const busy = tagged.query("SELECT pg_sleep(30)").catch(() => undefined);
    await assert.rejects(sweep(validRun), (error) => {
      assert.equal(error.message, `${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "a valid ledger's sweep names the unrecorded database, and only it");
      return true;
    }, "a sweep that finds an unrecorded database under its prefix fails");
    await busy; await tagged.end().catch(() => undefined);
    assert.equal((await client.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [taggedPid])).rowCount, 0, "the sweep ended the backend carrying the run's admin tag");
    const validLeft = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]])).rows.map((r) => r.datname);
    assert.deepEqual(validLeft, [validStray], "with a valid ledger, the recorded database is dropped and the unrecorded one survives");
  } catch (error) { failure = error; }
  const teardown = [];
  if (!state.stopping) {
    for (const d of fixtures) {
      try { await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(d)} WITH (FORCE)`); state.fixtures.delete(d); } catch (error) { teardown.push(`drop of ${d}: ${error.message}`); }
    }
  }
  await client.end().catch(() => undefined);
  if (!state.stopping) state.fixtureConn = undefined;
  // The control's ledgers are its record of what it made, so they go only once its teardown is clean.
  if (!teardown.length && !state.stopping) for (const t of [token, validRun]) rmSync(ledgerOf(t), { force: true });
  if (failure) throw failure;
  if (teardown.length) throw new Error(`the ownership control's teardown: ${teardown.join("; ")}`);
}

/**
 * The `copy` interruption point: run a child copy that itself runs a copy (RDELTA_MUT_NEST), and signal this harness once
 * that grandchild has written its first mutant and its suite child has a database. This harness never learns the
 * grandchild's pid or scope; only the child's scope, which the grandchild's starts with.
 */
async function copyInterrupt() {
  const scope = childScope();
  const files = copyFiles(), bytes = files.map((f) => readFileSync(f, "utf8"));
  const running = runCopy(scope, { RDELTA_MUT_NEST: "1" }, 180_000);
  let pid;
  for (const [p, c] of state.copies) if (c.scope === scope) pid = p;
  process.stdout.write(`COPY ${pid} ${scope}\n`);
  let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
  const client = admin(); await client.connect();
  try {
    const mid = async () => files.some((f, k) => readFileSync(f, "utf8") !== bytes[k]) && scopeCreated(`${scope}n`) && (await databasesOf(client, `rdlt_${scope}n`)).length > 0;
    while (!ended && !(await mid())) await new Promise((resolve) => setTimeout(resolve, 100));
  } finally { await client.end(); }
  if (!ended) interruptAt("copy");
  await running;
}
/** RDELTA_MUT_NEST: run one copy, under a scope below this one, and wait for it. */
async function nest() {
  const scope = childScope();
  process.stdout.write(`NEST ${scope}\n`);
  await runCopy(scope, {}, 170_000);
}
async function mutants() {
  for (const [name, pattern, file, from, to, expected] of mutations) {
    const result = await mutate(file, from, to, () => run(pattern));
    const outcome = verdict(result, pattern, expected);
    assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  }
  passes(await run(), JOURNEYS.length, "the restored suite");
  process.stdout.write(`${mutations.length}/${mutations.length} recruit delta and deletion mutations killed\n`);
}
try {
  if (INTERRUPT === "copy") await copyInterrupt();
  else if (["neighbour", "create", "busy"].includes(INTERRUPT) || HOLD !== undefined) await neighbourControl();
  else if (["fixture1", "fixture2", "fixturebusy"].includes(INTERRUPT)) await ownershipControl();
  else if (NEST) await nest();
  else {
    if (SCOPE === undefined) await checks();
    await mutants();
  }
  // A run the handler killed may let the flow end first; the handler still owns the exit.
  if (state.stopping) await new Promise(() => undefined);
} catch (error) {
  // Once stopping, the handler owns the exit: a run it killed fails here, and that is not the harness's verdict.
  if (state.stopping) await new Promise(() => undefined);
  throw error;
}
