import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// X-4 restore drill mutants. Each mutant is a copy of the compiled drill module with one safeguard removed; the named
// journey is run alone against it (RESTORE_DRILL_TEST_MODULE) and must fail by an AssertionError in that journey. Every
// journey first runs alone unmutated and must pass, so a mutant is never counted as killed by a journey that fails on
// its own. The suite file is the child itself (not under --test), so any database a killed or timed-out child leaves
// behind carries its pid and is dropped after the run.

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
/**
 * Drops the databases a child left behind: the suite's own (restore_drill_*_<pid>_*), its scratch copies
 * (x4drill_*_<pid>_*) and the spaced, quoted source of X4_DRILL_CONNECTION_EDGES (exactly "x4drill o'q <pid>").
 */
const SWEEP = (pid) => `^((restore_drill_x4|x4drill_[a-z]+)_${pid}_|x4drill o'q ${pid}$)`;
async function sweep(pid) {
  const url = new URL(base); url.pathname = "/postgres";
  const admin = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname ~ $1", [SWEEP(pid)]);
    for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname.replaceAll('"', '""')}" WITH (FORCE)`);
    return rows.length;
  } finally { await admin.end(); }
}
async function run(pattern, module) {
  const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], {
    encoding: "utf8", env: { ...process.env, ...(module ? { RESTORE_DRILL_TEST_MODULE: module } : {}) }, timeout: 180000, killSignal: "SIGKILL",
  });
  const left = result.pid ? await sweep(result.pid) : 0;
  return { ...result, left, output: result.stdout + result.stderr };
}

// Sweep control: the spaced, quoted name is matched only for its own pid, and dropped.
{
  const fake = 2147480000 + Math.floor(Math.random() * 3000);
  const url = new URL(base); url.pathname = "/postgres";
  const admin = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    await admin.query(`CREATE DATABASE "x4drill o'q ${fake}"`);
    await admin.query(`CREATE DATABASE "x4drill o'q ${fake}1"`);
    assert.equal(await sweep(fake), 1, "the sweep drops exactly the pid's own spaced, quoted source");
    const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY 1", [`x4drill o'q ${fake}%`]);
    assert.deepEqual(rows.map((r) => r.datname), [`x4drill o'q ${fake}1`], "another pid's name (a longer number) is left");
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "x4drill o'q ${fake}" WITH (FORCE)`).catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "x4drill o'q ${fake}1" WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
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
