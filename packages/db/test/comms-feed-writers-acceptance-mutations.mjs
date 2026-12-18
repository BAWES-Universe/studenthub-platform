import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// U-04 notification feed from the placement and transfer writers (postgres-comms-feed-writers-acceptance), through the
// real dispatchers and the real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named
// acceptance test must fail by its own assertion with the pinned message (the assertion this mutant targets, not any
// other), and the module is restored before the next. The pin is a distinctive part of the assertion's own error text
// and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the U-04 feed writers acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const kinds = built("packages/notifications/src/notifications.js");
// What @studenthub/db and @studenthub/db/comms resolve to.
const store = new URL("../dist/postgres-notifications-store.js", import.meta.url);
const placementFeed = new URL("../dist/comms/postgres-placement-feed.js", import.meta.url);
const transferFeed = new URL("../dist/comms/postgres-transfer-initiated-feed.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-comms-feed-writers-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-comms-feed-writers-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, from the journey's own test( on, that
// holds it. Every SQL mutant keeps each bind parameter in use.
const mutations = [
  ["the placement dispatcher skips the events it claims", { error: "the dispatcher writes one feed row", at: 'assert.equal(await drain(), 1, "the dispatcher writes one feed row");' }, "FEEDW_ACCEPT_PLACEMENT", placementFeed,
    [["if (marked.rowCount !== 1)", "if (marked.rowCount === 1)"]]],
  ["a placement links to the assignment page", { error: "/work/assignment", at: "assert.deepEqual(page.lines, [{ href: \"/work\"" }, "FEEDW_ACCEPT_PLACEMENT", kinds,
    [['href: "/work" }', 'href: "/work/assignment" }']]],
  ["the transfer dispatcher fires on a lock", { error: "a locked transfer is not yet initiated", at: 'assert.equal(await drain(), 0, "a locked transfer is not yet initiated");' }, "FEEDW_ACCEPT_TRANSFER", transferFeed,
    [["WHERE h.action = 'payment_received'", "WHERE h.action IN ('payment_received', 'lock')"]]],
  ["an amount loses its thousands separator", { error: "KWD 1250.000", at: "assert.deepEqual(firstPage.lines.map((line) => line.text).sort(), [" }, "FEEDW_ACCEPT_TRANSFER", store,
    [["to_char(l.candidate_total,'FM999,999,999,990.000') amount,t.currency_code currency", "to_char(l.candidate_total,'FM999999999990.000') amount,t.currency_code currency"]]],
  ["a transfer line links somewhere other than pay history", { error: "each line opens the person's pay history", at: "assert.ok(firstPage.lines.every((line) => line.href === \"/pay\")" }, "FEEDW_ACCEPT_TRANSFER", kinds,
    [['export const PAY_HISTORY_HREF = "/pay";', 'export const PAY_HISTORY_HREF = "/pay/history";']]],
  ["a placement line reads anyone's placement", { error: "the reader sees neither line", at: 'assert.deepEqual(page.lines, [], "the reader sees neither line");' }, "FEEDW_ACCEPT_FOREIGN", store,
    [["WHERE a.person_principal_id=$1 AND a.id=ANY($2::uuid[])", "WHERE $1::text IS NOT NULL AND a.id=ANY($2::uuid[])"]]],
  ["a transfer line reads anyone's line", { error: "the reader sees neither line", at: 'assert.deepEqual(page.lines, [], "the reader sees neither line");' }, "FEEDW_ACCEPT_FOREIGN", store,
    [["WHERE l.person_id=$1 AND l.id=ANY($2::text[])", "WHERE $1::text IS NOT NULL AND l.id=ANY($2::text[])"]]],
  ["the bell counts another person's placement", { error: "and neither is counted", at: 'assert.equal(page.bell, "Notifications", "and neither is counted");' }, "FEEDW_ACCEPT_FOREIGN", store,
    [["AND a.person_principal_id=n.recipient_principal_id WHERE", "WHERE"]]],
  ["the bell counts another person's transfer line", { error: "and neither is counted", at: 'assert.equal(page.bell, "Notifications", "and neither is counted");' }, "FEEDW_ACCEPT_FOREIGN", store,
    [["AND l.person_id=n.recipient_principal_id JOIN pay_transfers", "JOIN pay_transfers"]]],
];
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite itself already makes its own database
 * from the one it is given; giving each child a fresh base as well keeps every run, and so every verdict, independent of
 * earlier runs.
 */
async function run(pattern) {
  // The helper hands over its drop the moment the database exists, before it migrates; it is kept and called from the
  // outer finally, so a migration or setup failure leaves no database behind either.
  let drop;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "feed_writers_mutation_"); } finally { console.log = log; }
    // A fresh run name for this child: the suite names its own database after it, so only that database is this
    // child's, whatever else runs against the same server.
    const runName = `r${randomBytes(5).toString("hex")}`;
    // The suite file is the child itself, not a `node --test` runner over it: a runner killed by the timeout can leave
    // the file running in a grandchild that goes on writing (and creating databases) after the cleanup below. The
    // child is killed with SIGKILL, so nothing of it outlives spawnSync, and only then are its databases dropped.
    const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
      { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL", env: { ...process.env, DATABASE_URL: db.url, FEED_WRITERS_RUN: runName } });
    await dropRunDatabases(runName);
    return result;
  } finally { if (drop) await drop(); }
}
/**
 * The suite drops its own database in its after hook, which a child killed by the timeout never runs. Its database is
 * named `feed_writers_acceptance_<run name>_<pid>_<random>`, and the run name is this child's alone, so whatever is
 * left under it is that child's and is dropped here. Another runner's databases carry other run names and are never
 * touched.
 */
async function dropRunDatabases(runName, url = process.env.DATABASE_URL, { waitSteps = 100, settleSteps = 50, terminate = (client, pid) => client.query("SELECT pg_terminate_backend($1)", [pid]) } = {}) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    // A child killed during its CREATE DATABASE leaves that statement running on the server, and it can still commit
    // after the sweep below has read pg_database. So first let this run's CREATE DATABASE backends finish (up to 10
    // seconds), then terminate any still running (which rolls the creation back). Only statements that create a
    // database under this run's own name are waited for or terminated.
    const creating = `CREATE DATABASE "feed\\_writers\\_acceptance\\_${runName}\\_%`;
    const busy = async () => (await client.query("SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()", [creating])).rows;
    for (let i = 0; i < waitSteps && (await busy()).length; i++) await new Promise((r) => setTimeout(r, 100));
    for (const { pid } of await busy()) await terminate(client, pid);
    for (let i = 0; i < settleSteps && (await busy()).length; i++) await new Promise((r) => setTimeout(r, 100));
    // A creator still running here could commit after the sweep, so cleanup fails loudly rather than looking done.
    const left = await busy();
    if (left.length) throw new Error(`cleanup: run ${runName} still has ${left.length} CREATE DATABASE backend(s) after termination; its databases were not swept`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`feed\\_writers\\_acceptance\\_${runName}\\_%`]);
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
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));', 'throw new Error("control: setup fails");']],
  () => run("FEEDW_ACCEPT_PLACEMENT"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "FEEDW_ACCEPT_PLACEMENT", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "FEEDW_ACCEPT_PLACEMENT", { error: "" }).split("\n")[0]}\n`);
// Cleanup check: a run's CREATE DATABASE that termination does not stop must fail the cleanup, never pass for a sweep.
// A SHARE lock on pg_database holds the control run's CREATE DATABASE open, and termination is replaced by a no-op.
{
  const controlRun = `r${randomBytes(5).toString("hex")}`;
  const connect = async () => { const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); c.on("error", () => {}); await c.connect(); return c; };
  const holder = await connect(), creator = await connect();
  let creating = Promise.resolve("not started");
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK pg_database IN SHARE MODE");
    creating = creator.query(`CREATE DATABASE "feed_writers_acceptance_${controlRun}_control"`).then(() => "committed", (e) => `stopped: ${e.message}`);
    let seen = 0;
    for (let i = 0; i < 50 && !seen; i++) {
      await new Promise((r) => setTimeout(r, 100));
      // The holder is inside its BEGIN, and pg_stat_activity is a snapshot taken at its first read in a transaction:
      // clear it before each count, or a CREATE that starts after the first poll is never seen.
      await holder.query("SELECT pg_stat_clear_snapshot()");
      seen = (await holder.query("SELECT count(*)::int n FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1", [`CREATE DATABASE "feed\\_writers\\_acceptance\\_${controlRun}\\_%`])).rows[0].n;
    }
    assert.equal(seen, 1, "the control run's CREATE DATABASE is waiting");
    await assert.rejects(dropRunDatabases(controlRun, process.env.DATABASE_URL, { waitSteps: 3, settleSteps: 3, terminate: async () => {} }),
      new RegExp(`^Error: cleanup: run ${controlRun} still has 1 CREATE DATABASE backend\\(s\\) after termination`), "a creator that outlives termination fails the cleanup");
    await holder.query("COMMIT");
    assert.equal(await creating, "committed", "released, the control run's CREATE DATABASE commits");
    await dropRunDatabases(controlRun);
    const { rows } = await holder.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`feed\\_writers\\_acceptance\\_${controlRun}\\_%`]);
    assert.deepEqual(rows, [], "then the normal cleanup drops it");
  } finally {
    // Whatever failed above, release the lock, let the control create finish and drop it, so the check leaves nothing.
    await holder.query("ROLLBACK").catch(() => undefined);
    await creating;
    await holder.end(); await creator.end().catch(() => undefined);
    await dropRunDatabases(controlRun).catch(() => undefined);
  }
  process.stdout.write("CONTROL a CREATE DATABASE that outlives termination fails the cleanup\n");
}

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} U-04 feed writers acceptance mutations killed\n`);
