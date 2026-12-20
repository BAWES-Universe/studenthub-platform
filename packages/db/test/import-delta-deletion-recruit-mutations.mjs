import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runGroup } from "./helpers/owned-run-database.mjs";

// M-7 deltas and deletions for `m4 recruit` and `m4 staffwork` (a characterization of today's CLI): each mutation
// rewrites one built module in place (the recruit import store, the recruit chain, the jobs planner, the staff
// resolution, the work import store or the CLI, in the build only). The named journey must then fail on its own
// assertion with the pinned message, and the module is restored before the next one. This shows the suite would notice
// each fault. It is not release verification, and it never touches legacy or staging.
//
// Every run of the suite is a child `node --test` in a process group of its own, killed with SIGKILL and reaped at its
// timeout. Each run gets a fresh RDELTA_RUN token, so all of its databases are named rdlt_<token>_... and its temporary
// directories rdlt-<token>-...; after the run, whatever happened, the harness ends any backend on those databases (or
// still creating one), drops each WITH (FORCE), removes the directories and checks nothing is left. The prefix is compared
// with starts_with, never LIKE (where `_` matches any character), so a neighbour is never swept.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit delta and deletion mutations");
const built = (p) => new URL(`../../../dist/${p}`, import.meta.url);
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
function admin() {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = "/postgres";
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
  client.on("error", () => undefined);
  return client;
}
const databasesOf = async (client, prefix) => (await client.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [prefix])).rows.map((r) => r.datname);
/**
 * Removes everything run `token` may have left: each database named rdlt_<token>_..., after ending every backend on it
 * or still running a CREATE DATABASE for such a name (one a killed child sent may still commit), and each temporary
 * directory rdlt-<token>-.... Returns what it dropped; throws if anything is left.
 */
async function sweep(token) {
  const prefix = `rdlt_${token}_`;
  const client = admin();
  await client.connect();
  const dropped = [];
  try {
    for (const deadline = Date.now() + 15_000; ;) {
      const { rows } = await client.query(`SELECT pid FROM pg_stat_activity WHERE pid <> pg_backend_pid()
        AND (starts_with(datname, $1) OR (state = 'active' AND starts_with(query, $2)))`, [prefix, `CREATE DATABASE "${prefix}`]);
      const names = await databasesOf(client, prefix);
      if (!rows.length && !names.length) break;
      if (Date.now() > deadline) throw new Error(`run ${token}: ${names.join(", ")} or backends ${rows.map((r) => r.pid).join(", ")} still there`);
      if (rows.length) await client.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [rows.map((r) => r.pid)]);
      for (const name of names) {
        assert.match(name, /^[a-z0-9_]{1,63}$/);
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        dropped.push(name);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally { await client.end(); }
  for (const entry of readdirSync(tmpdir())) if (entry.startsWith(`rdlt-${token}-`)) rmSync(path.join(tmpdir(), entry), { recursive: true, force: true });
  assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith(`rdlt-${token}-`)), [], `run ${token}: no temporary directory is left`);
  return dropped;
}

const args = (pattern) => ["--test", "--test-reporter=tap", "--test-concurrency=1", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite];
/** One run of the suite, or of one journey, under a fresh token; swept in finally, whatever the run did. */
async function run(pattern, timeoutMs = 300_000, onStart) {
  const token = `r${randomBytes(4).toString("hex")}`;
  let result;
  try {
    const running = runGroup(args(pattern), { ...process.env, RDELTA_RUN: token }, timeoutMs);
    if (onStart) await onStart(token, running);
    result = await running;
  } finally {
    result = { ...result, token, dropped: await sweep(token) };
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
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}
const passes = (result, n, what) => {
  assert.deepEqual([result.error, result.signal, result.status], [undefined, null, 0], `${what} passes\n${result.stdout}${result.stderr}`);
  assert.match(result.stdout, new RegExp(`^# pass ${n}$`, "m"), `${what} runs ${n} test${n === 1 ? "" : "s"}`);
};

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
const hung = await mutate(suite, 'const db = await isolatedImportDatabase(URL, mode === "recruit" ? "rc" : "sw", (drop) => t.after(drop), PREFIX);',
  'const db = await isolatedImportDatabase(URL, mode === "recruit" ? "rc" : "sw", (drop) => t.after(drop), PREFIX); mkdtempSync(path.join(tmpdir(), `rdlt-${RUN}-`)); await new Promise(() => { setInterval(() => undefined, 1_000); });',
  () => run("RDELTA_RC_NEW", 30_000, async (token, running) => {
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    const client = admin(); await client.connect();
    try { while (!ended && !(await databasesOf(client, `rdlt_${token}_`)).length) await new Promise((resolve) => setTimeout(resolve, 200)); } finally { await client.end(); }
  }));
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.equal(hung.signal, "SIGKILL", "with SIGKILL");
assert.notEqual(verdict(hung, "RDELTA_RC_NEW"), "killed", "a timeout is never counted as a kill");
assert.equal(hung.dropped.length, 1, "the hanging run's own database was there, and the sweep dropped it");
assert.ok(hung.dropped[0].startsWith(`rdlt_${hung.token}_rc_`), "the dropped database is the run's own");
process.stdout.write(`CONTROL a hanging run is killed, reaped and swept: ${verdict(hung, "RDELTA_RC_NEW").split("\n")[0]}\n`);

// Harness check of the sweep's reach: it never takes a database of another run, or one a LIKE pattern would match
// because `_` matches any character, and it never ends an idle session on such a database.
{
  const token = `r${randomBytes(4).toString("hex")}`, other = `r${randomBytes(4).toString("hex")}`;
  const neighbours = [`rdlt_${other}_rc_neighbour`, `rdltx${token}_rc_neighbour`, `rdlt_${token}x_rc_neighbour`];
  const client = admin(); await client.connect();
  try {
    for (const name of neighbours) await client.query(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DATABASE_URL); url.pathname = `/${neighbours[1]}`;
    const idle = new pg.Client({ connectionString: url.toString() }); idle.on("error", () => undefined);
    await idle.connect();
    try {
      assert.deepEqual(await sweep(token), [], "the sweep finds nothing of its own");
      assert.deepEqual((await idle.query("SELECT 1 AS alive")).rows, [{ alive: 1 }], "an idle session on a neighbour is left alone");
      for (const name of neighbours) assert.equal((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount, 1, `${name} is spared`);
    } finally { await idle.end(); }
  } finally {
    for (const name of neighbours) await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.end();
  }
}
process.stdout.write("CONTROL the sweep spares another run's database, LIKE look-alikes and their idle sessions\n");

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
passes(await run(), JOURNEYS.length, "the restored suite");
process.stdout.write(`${mutations.length}/${mutations.length} recruit delta and deletion mutations killed\n`);
