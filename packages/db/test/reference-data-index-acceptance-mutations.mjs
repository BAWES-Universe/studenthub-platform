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
    "pageSize: 50", "pageSize: 51"],
  ["the next page link is never shown", "page 1: a next page link", "REFIDX_ACCEPT_PAGING", page,
    "const next = list.nextCursor ?", "const next = false ?"],
  ["the add form is shown without the key", "no key: no add form", "REFIDX_ACCEPT_NO_KEY", page,
    "const add = writes ?", "const add = true ?"],
  ["the entry forms are shown without the key", "no key: no change or remove form", "REFIDX_ACCEPT_NO_KEY", page,
    "!removed && writes", "!removed"],
  ["an unreadable catalogue reads as not found", "catalogue unreadable: list: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "error.code === \"invalid_cursor\")\n            return plain(ctx, 400);\n        return unavailable(ctx);", "error.code === \"invalid_cursor\")\n            return plain(ctx, 400);\n        return plain(ctx, 404);"],
  ["an unreadable entry reads as not found", "catalogue unreadable: entry: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "error.code === \"invalid_catalogue_id\")\n                return plain(ctx, 404);\n            return unavailable(ctx);", "error.code === \"invalid_catalogue_id\")\n                return plain(ctx, 404);\n            return plain(ctx, 404);"],
  ["a failing operator check reads as not found", "grants unreadable: index: status", "REFIDX_ACCEPT_UNAVAILABLE", page,
    "navigation.status === 503 ? unavailable(ctx) : plain(ctx, 404)", "plain(ctx, 404)"],
];
/**
 * One child run of the suite. The suite file runs as the child itself, not under `--test`: a `--test` runner runs it in a
 * grandchild, which outlives a runner killed by the timeout and could still make a database after the drop below. Its
 * tests run one at a time, in order. The suite names its database `refdata_acceptance_refidx_<its pid>_<random>` and drops
 * it in its after hook, which a child killed by the timeout never runs; so whatever is left under this child's pid
 * afterwards is its own and is dropped here. Databases with any other name are never touched.
 */
async function run(pattern) {
  const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
    { encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL" });
  await dropRunDatabases(result.pid);
  return result;
}
async function dropRunDatabases(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return; // the child never started, so it made no database
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // A SIGKILL can land while the child's CREATE DATABASE is still running on the server, and that statement would
    // commit after the sweep below read pg_database. So first end every backend still creating a database under this
    // child's pid, and wait until none is left (the child is gone, so no new one can start). If one will not end, fail.
    const creating = `CREATE DATABASE "refdata\\_acceptance\\_refidx\\_${pid}\\_%`;
    let left = 1;
    for (let i = 0; i < 200 && left > 0; i++) {
      // A backend whose CREATE already finished (an idle backend still lists its last statement) is ended too, which is
      // harmless: its database is already in pg_database and the sweep drops it.
      ({ rowCount: left } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [creating]));
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (left > 0) throw new Error(`a CREATE DATABASE for child ${pid} did not end`);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`refdata\\_acceptance\\_refidx\\_${pid}\\_%`]);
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

/**
 * Harness check of the sweep on a disposable fixture: a child is killed while its CREATE DATABASE is still in flight on
 * the server, and the sweep must leave no database under that child's pid. The CREATE is held in flight by a session on
 * its template (PostgreSQL waits up to 5 s for a template's other sessions to leave). Once the child is dead, the hold is
 * released, so the CREATE would commit unless the sweep ends it. The template has its own name, outside the swept pattern,
 * and is dropped afterwards.
 */
async function inFlightControl() {
  const url = process.env.DATABASE_URL;
  const template = `refidx_inflight_template_${randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const target = new URL(url);
  let holder;
  try {
    await admin.query(`CREATE DATABASE "${template}"`);
    target.pathname = `/${template}`;
    holder = new pg.Client({ connectionString: target.toString() });
    holder.on("error", () => {});
    await holder.connect();
    const script = 'const pg = require("pg"); const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); '
      + 'c.connect().then(() => c.query(`CREATE DATABASE "refdata_acceptance_refidx_${process.pid}_inflight" TEMPLATE "${process.env.TEMPLATE}"`)).catch(() => {}); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, TEMPLATE: template }, stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const name = `refdata_acceptance_refidx_${child.pid}_inflight`;
    let waiting = 0;
    for (let i = 0; i < 200 && waiting === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      ({ rowCount: waiting } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1", [`CREATE DATABASE "${name}"%`]));
    }
    assert.equal(waiting, 1, "control: the child's CREATE DATABASE is in flight");
    child.kill("SIGKILL");
    await exited;
    await holder.end(); holder = undefined; // nothing holds the CREATE back any more
    await dropRunDatabases(child.pid);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const { rowCount: left } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    assert.equal(left, 0, "control: no database is left under the killed child's pid");
    const { rowCount: running } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [`CREATE DATABASE "${name}"%`]);
    assert.equal(running, 0, "control: no CREATE DATABASE for the killed child is still running");
  } finally {
    if (holder) await holder.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
    await admin.end();
  }
}
await inFlightControl();
process.stdout.write("CONTROL a child killed during its CREATE DATABASE leaves no database\n");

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
