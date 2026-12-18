import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Access lane A-07 synthetic acceptance: the reference data index page, paging past 50 entries, a gateway without the
// signing key, and the 503 page, on the real gateway over PostgreSQL. Each mutation rewrites one built module in place,
// the named acceptance test must fail by its own assertion with the pinned message (the assertion this mutant targets,
// not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the reference data index acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/reference-data-page.js");
const suite = fileURLToPath(built("packages/db/test/postgres-reference-data-index-acceptance.test.js"));
const JOURNEYS = ["REFIDX_ACCEPT_INDEX", "REFIDX_ACCEPT_PAGING", "REFIDX_ACCEPT_NO_KEY", "REFIDX_ACCEPT_UNAVAILABLE"];
const mutations = [
  ["the index leaves out the first catalogue", "operator: one link per catalogue, in order, with its name", "REFIDX_ACCEPT_INDEX", page,
    "const links = CATALOGUE_TYPES.map(", "const links = CATALOGUE_TYPES.slice(1).map("],
  ["the index takes any query", "a query: status", "REFIDX_ACCEPT_INDEX", page,
    "if (type === undefined) {\n        if (url.searchParams.size !== 0)\n            return plain(ctx, 400);", "if (type === undefined) {"],
  ["a company admin is an operator", "coadmin: the unknown-path 404", "REFIDX_ACCEPT_INDEX", page,
    "DEFAULT_OPERATOR_ORG_IDS.includes(context.orgId))", "true)"],
  ["a page holds 51 entries", "page 1: the first 50 by name", "REFIDX_ACCEPT_PAGING", page,
    "cursor: cursors[0], pageSize: 50", "cursor: cursors[0], pageSize: 51"],
  ["the next page link is never shown", "page 1: a next page link", "REFIDX_ACCEPT_PAGING", page,
    "const next = list.nextCursor ? `<p><a href=\"/reference-data/${type}", "const next = false ? `<p><a href=\"/reference-data/${type}"],
  ["the add form is shown without the key", "no key: no add form", "REFIDX_ACCEPT_NO_KEY", page,
    "const add = writes ?", "const add = true ?"],
  ["the entry forms are shown without the key", "no key: no change or remove form", "REFIDX_ACCEPT_NO_KEY", page,
    "!removed && writes", "!removed"],
  ["an unreadable catalogue reads as not found", "catalogue unreadable: list: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "${next}${add}</main>`));\n    }\n    catch (error) {\n        if (error instanceof CatalogueError && error.code === \"invalid_cursor\")\n            return plain(ctx, 400);\n        return unavailable(ctx);", "${next}${add}</main>`));\n    }\n    catch (error) {\n        if (error instanceof CatalogueError && error.code === \"invalid_cursor\")\n            return plain(ctx, 400);\n        return plain(ctx, 404);"],
  ["an unreadable entry reads as not found", "catalogue unreadable: entry: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "error.code === \"invalid_catalogue_id\")\n                return plain(ctx, 404);\n            return unavailable(ctx);", "error.code === \"invalid_catalogue_id\")\n                return plain(ctx, 404);\n            return plain(ctx, 404);"],
  ["a failing operator check reads as not found", "grants unreadable: index: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "navigation.status === 503 ? unavailable(ctx) : plain(ctx, 404)", "plain(ctx, 404)"],
];
/**
 * One child run of the suite. The suite file runs as the child itself, not under `--test`: a `--test` runner runs it in a
 * grandchild, which outlives a runner killed by the timeout and could still make a database after the drop below. Its
 * tests run one at a time, in order. Each child gets a run token of its own (`REFIDX_RUN`, `r` and 10 random hex digits):
 * the suite names its database `refdata_acceptance_<token>_<pid>_<random>`, and every connection the child opens carries
 * the application name `refidx_<token>` (PGAPPNAME). The suite drops its database in its after hook, which a child killed
 * by the timeout never runs; so whatever is left under this child's token afterwards is its own and is dropped here.
 * Nothing under any other token or name is touched, even from a run on another host whose child had the same pid.
 */
const newRun = () => `r${randomBytes(5).toString("hex")}`;
/**
 * The child's environment for a run. The application name goes into the child's DATABASE_URL itself (an
 * application_name already in the URL would win over PGAPPNAME), with every other parameter kept; PGAPPNAME is set too.
 */
function runEnv(token, env = {}) {
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("application_name", `refidx_${token}`);
  return { ...process.env, ...env, DATABASE_URL: url.toString(), REFIDX_RUN: token, PGAPPNAME: `refidx_${token}` };
}
async function run(pattern) {
  const token = newRun();
  const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
    { encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL", env: runEnv(token) });
  await dropRunDatabases(token);
  return result;
}
async function dropRunDatabases(token) {
  if (!/^r[0-9a-f]{10}$/.test(token)) throw new Error(`not a harness run token: ${token}`);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: "refidx_sweep" });
  await client.connect();
  try {
    // The child is dead, so no new connection of its can start, but its backends may live on: one may be running a
    // CREATE DATABASE, or hold one the client sent just before it was killed, and either would commit after the sweep
    // below read pg_database. So first end every backend that carries this run's application name, idle or not, and
    // every backend running a CREATE DATABASE under this run's token, and wait until none is left. If one will not end,
    // fail.
    const creating = `CREATE DATABASE "refdata\\_acceptance\\_${token}\\_%`;
    let left = 1;
    for (let i = 0; i < 200 && left > 0; i++) {
      ({ rowCount: left } = await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE (application_name = $1 OR query LIKE $2) AND pid <> pg_backend_pid()`, [`refidx_${token}`, creating]));
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (left > 0) throw new Error(`a backend of run ${token} did not end`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`refdata\\_acceptance\\_${token}\\_%`]);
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
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Kills the child if it still runs and waits at most 5 s for its exit. Returns only once the exit is confirmed; otherwise
 * it throws, and nothing that relies on the child being gone may run after it.
 */
async function reap(child, exited) {
  if (child.pid === undefined) return; // the spawn failed, so no process ever ran
  // A refused kill (for example EPERM) emits 'error', not 'exit'; only an 'exit' confirms the child is gone.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  const gone = await Promise.race([exited.then(() => true), sleep(5_000).then(() => false)]);
  if (!gone) throw new Error(`control: child ${child.pid} did not exit within 5 s`);
}
/**
 * Harness check of the sweep on a disposable fixture: a child is killed while its CREATE DATABASE is still in flight on
 * the server, and the sweep must leave nothing of the child's run. The CREATE is held in flight by a session on its
 * template (PostgreSQL waits up to 5 s for a template's other sessions to leave). Once the child's exit is confirmed, the
 * hold is released, so the CREATE would commit unless the sweep ends it. The template has its own name, outside the
 * swept pattern.
 *
 * Every exit path, including a failed setup or observation, reaps the child first (bounded, confirmed). Only after a
 * confirmed exit is the hold released and the run swept; the template is then dropped. If the exit is not confirmed,
 * the control fails with that error and does not release, sweep or claim a clean teardown. `seen` gets the run's token,
 * the child's pid, the template's name, and `observed` once the real CREATE was seen in flight. With
 * `failAfterObserve`, the control fails on purpose right after that observation: that is the failure-path check below.
 */
async function inFlightControl({ failAfterObserve = false } = {}, seen = {}) {
  const url = process.env.DATABASE_URL;
  const template = seen.template = `refidx_inflight_template_${randomBytes(5).toString("hex")}`;
  const token = seen.token = newRun();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  let holder, child, exited;
  try {
    try {
      await admin.query(`CREATE DATABASE "${template}"`);
      const target = new URL(url);
      target.pathname = `/${template}`;
      holder = new pg.Client({ connectionString: target.toString() });
      holder.on("error", () => {});
      await holder.connect();
      // The child opens one connection that stays idle and one whose CREATE DATABASE the template hold keeps waiting.
      // It gives up on its own after 60 s, so even a child nothing kills does not run on.
      const script = 'const pg = require("pg"); const idle = new pg.Client({ connectionString: process.env.DATABASE_URL }); idle.on("error", () => {}); idle.connect().catch(() => {}); '
        + 'const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); c.on("error", () => {}); '
        + 'c.connect().then(() => c.query(`CREATE DATABASE "refdata_acceptance_${process.env.REFIDX_RUN}_${process.pid}_inflight" TEMPLATE "${process.env.TEMPLATE}"`)).catch(() => {}); setTimeout(() => process.exit(0), 60_000);';
      child = spawn(process.execPath, ["-e", script], { env: runEnv(token, { TEMPLATE: template }), stdio: "ignore" });
      // Only 'exit' confirms the child is gone; an 'error' (a failed spawn or a refused kill) is recorded, never taken as an exit.
      exited = new Promise((resolve) => { child.once("exit", resolve); });
      child.on("error", (error) => { seen.childError = error; });
      seen.pid = child.pid;
      const name = `refdata_acceptance_${token}_${child.pid}_inflight`;
      let waiting = 0;
      for (let i = 0; i < 200 && waiting === 0; i++) {
        await sleep(10);
        ({ rowCount: waiting } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1", [`CREATE DATABASE "${name}"%`]));
      }
      assert.equal(waiting, 1, "control: the child's CREATE DATABASE is in flight");
      let open = 0;
      for (let i = 0; i < 200 && open < 2; i++) {
        ({ rowCount: open } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1", [`refidx_${token}`]));
        if (open < 2) await sleep(10);
      }
      assert.equal(open, 2, "control: the child's idle connection and its CREATE are both open");
      seen.observed = true;
      if (failAfterObserve) throw new Error("control: injected failure after the CREATE was seen in flight");
      await reap(child, exited);
      await holder.end(); holder = undefined; // nothing holds the CREATE back any more
      await dropRunDatabases(token);
      await sleep(500);
      const { rowCount: left } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
      assert.equal(left, 0, "control: no database is left under the killed child's run");
      const { rowCount: running } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [`CREATE DATABASE "${name}"%`]);
      assert.equal(running, 0, "control: no CREATE DATABASE for the killed child is still running");
    } finally {
      // Cleanup on every path. reap throws if the child's exit is not confirmed; then nothing below runs except
      // closing the admin connection, and the control fails with that error.
      if (child) await reap(child, exited);
      try { if (holder) await holder.end().catch(() => {}); } finally {
        try { await dropRunDatabases(token); } finally {
          await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
        }
      }
    }
  } finally { await admin.end(); }
}
/** Nothing of a control run is left: its child is gone, and no database, template, connection or CREATE under its token remains. */
async function assertNothingLeft(seen, label) {
  assert.ok(Number.isInteger(seen.pid) && seen.pid > 0, `${label}: the child started`);
  assert.throws(() => process.kill(seen.pid, 0), { code: "ESRCH" }, `${label}: the child is gone`);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1 OR datname = $2",
      [`refdata\\_acceptance\\_${seen.token}\\_%`, seen.template]);
    assert.deepEqual(rows, [], `${label}: no database or template is left`);
    const { rowCount } = await client.query("SELECT 1 FROM pg_stat_activity WHERE (application_name = $1 OR query LIKE $2) AND pid <> pg_backend_pid()",
      [`refidx_${seen.token}`, `CREATE DATABASE "refdata\\_acceptance\\_${seen.token}\\_%`]);
    assert.equal(rowCount, 0, `${label}: no connection or CREATE DATABASE of the run is left`);
  } finally { await client.end(); }
}
const passed = {};
await inFlightControl({}, passed);
await assertNothingLeft(passed, "control");
process.stdout.write("CONTROL a child killed during its CREATE DATABASE leaves no database\n");
// The failure path: the control first sees the real CREATE in flight, then fails on purpose. It must still confirm the
// child's exit, sweep its run and drop its template.
const failed = {};
await assert.rejects(inFlightControl({ failAfterObserve: true }, failed), /control: injected failure after the CREATE was seen in flight/, "failed control: it fails where injected");
assert.equal(failed.observed, true, "failed control: the real CREATE was in flight before the failure");
await assertNothingLeft(failed, "failed control");
process.stdout.write("CONTROL a control that fails after seeing the CREATE in flight leaves no child, database, connection or template\n");

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = await run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));', 'throw new Error("control: setup fails");', () => run("REFIDX_ACCEPT_INDEX"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "REFIDX_ACCEPT_INDEX", "operator: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "REFIDX_ACCEPT_INDEX", "operator: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} reference data index acceptance mutations killed\n`);
