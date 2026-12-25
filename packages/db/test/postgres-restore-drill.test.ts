import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore } from "@studenthub/db";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// X-4 restore drill on a synthetic database of the suite's own (helpers/isolated-import-database, prefix
// x4drill_<run>_, where <run> is RESTORE_DRILL_RUN or local): every migration and a few synthetic people, organizations, grants and their audit rows. The drill
// dumps it with pg_dump, restores the archive into a fresh scratch database, and compares the copy. The journeys show
// that an untouched copy passes; that a copy with a table dropped, a row deleted, or a row changed (same counts) fails,
// each named; that refused targets and a failed dump create nothing; and that no report or error carries the password or
// a connection string. It is drill evidence on synthetic data, not the production drill: X-4 stays open until the
// staging drill is run and recorded.
//
// The module can be swapped for a mutation harness (RESTORE_DRILL_TEST_MODULE). pg_dump must be at or above the server's
// major version: the suite uses a local one if it is (PATH or /usr/lib/postgresql/*/bin), otherwise, when the
// DATABASE_URL port is published by a running container (CI's postgres service), the container's own tools over its
// local socket. With neither, the suite fails with a named prerequisite.

const URL_ = process.env.DATABASE_URL ?? "";
const moduleUrl = process.env.RESTORE_DRILL_TEST_MODULE ?? new URL("../src/restore-drill.js", import.meta.url).href;
const drill = await import(moduleUrl) as typeof import("../src/restore-drill.js");
type DrillClient = import("../src/restore-drill.js").DrillClient;

let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let client: DrillClient;
const scratches: string[] = [];
/**
 * The mutation harness's ownership ledger for this run (RESTORE_DRILL_LEDGER, set only by the harness, with
 * RESTORE_DRILL_RUN): every database name the suite will create, or hands to the drill to create, is recorded as
 * `INTENT <name>` before its CREATE, and every CREATE the suite itself sends is recorded as `CREATED <name>` once it has
 * committed. The harness then drops exactly the recorded names of a killed child, and nothing it merely finds by a
 * name pattern. A scratch database the drill makes stays an intent: if one outlives a killed child, the harness names
 * it and leaves it. Run directly, nothing is recorded.
 */
const LEDGER = process.env.RESTORE_DRILL_LEDGER;
/** The run's name: the harness's (`r` and ten hex digits), or `local`. Every database the suite names starts `x4drill_<run>_`. */
const RUN = process.env.RESTORE_DRILL_RUN ?? "local";
if (!/^(?:r[0-9a-f]{10}|local)$/.test(RUN)) throw new Error("RESTORE_DRILL_RUN is not a harness run name");
if (LEDGER !== undefined && (RUN === "local" || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("RESTORE_DRILL_LEDGER is not this run's ledger");
const ADMIN_TAG = `x4drill_${RUN}_admin`;
const record = (line: string) => { if (LEDGER) appendFileSync(LEDGER, `${line}\n`); };
/**
 * RESTORE_DRILL_RECORD_DELAY_MS (set only by the harness's record-window control) holds the suite, synchronously, between
 * a CREATE's commit and its `CREATED` record, so the control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.RESTORE_DRILL_RECORD_DELAY_MS ?? 0);
const recordCreated = (name: string) => { if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS); record(`CREATED ${name}`); };
const scratch = (label: string) => { const name = `x4drill_${RUN}_${label}_${process.pid}_${randomBytes(4).toString("hex")}_restore_check`; record(`INTENT ${name}`); scratches.push(name); return name; };
/** Creates a database whose name `scratch` recorded, and records that its CREATE committed. */
async function createRecorded(name: string): Promise<void> {
  await admin.query(`CREATE DATABASE "${name}"`);
  recordCreated(name);
}

function major(binary: string): number | undefined {
  try { return Number(/(\d+)(?:\.\d+)+/.exec(execFileSync(binary, ["--version"], { encoding: "utf8" }))?.[1]); } catch { return undefined; }
}
/** The client tools the drill should use here, or a named prerequisite failure. */
function resolveClient(serverMajor: number): DrillClient {
  const candidates = [{ bin: undefined as string | undefined, version: major("pg_dump") }];
  if (existsSync("/usr/lib/postgresql")) for (const v of readdirSync("/usr/lib/postgresql")) candidates.push({ bin: `/usr/lib/postgresql/${v}/bin`, version: major(`/usr/lib/postgresql/${v}/bin/pg_dump`) });
  const local = candidates.filter((c) => c.version !== undefined && c.version >= serverMajor).sort((a, b) => b.version! - a.version!)[0];
  if (local) return { kind: "local", ...(local.bin ? { bin: local.bin } : {}) };
  const url = new URL(URL_);
  let container = "";
  try { container = execFileSync("docker", ["ps", "-q", "--filter", `publish=${url.port || "5432"}`], { encoding: "utf8" }).trim().split("\n")[0] ?? ""; } catch { /* no docker */ }
  if (container) return { kind: "exec", prefix: ["docker", "exec", "-i", container], user: decodeURIComponent(url.username) || "postgres" };
  throw new Error(`PREREQUISITE: no pg_dump at or above the server's major version ${serverMajor}, and no container publishing the DATABASE_URL port`);
}

before(async () => {
  if (!URL_) throw new Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  const own = `x4drill_${RUN}_${process.pid}_${randomBytes(6).toString("hex")}`;
  record(`INTENT ${own}`);
  // The suite's admin connections carry the run's admin tag (`x4drill_<run>_admin`, under the harness only), so the
  // harness's sweep can end them by that tag even before a CREATE shows in pg_stat_activity (helpers/run-database-ledger).
  db = await isolatedImportDatabase(URL_, RUN, (drop) => { dropDb = drop; }, "x4drill_", own, (created) => recordCreated(created), LEDGER ? ADMIN_TAG : undefined);
  const adminUrl = new URL(URL_); adminUrl.pathname = "/postgres";
  if (LEDGER) adminUrl.searchParams.delete("application_name");
  admin = new pg.Pool({ connectionString: adminUrl.toString(), max: 1, ...(LEDGER ? { application_name: ADMIN_TAG } : {}) });
  admin.on("error", () => undefined);
  const { rows: [server] } = await admin.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
  client = resolveClient(Math.floor(Number(server!.v) / 10_000));
  const authz = new PostgresAuthzStore(db.pool);
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));
  for (const n of [1, 2, 3]) {
    await authz.upsertOrganization(createOrganization({ id: `x4-company-${n}`, name: `Drill Company ${n}`, parentOrgId: "root" }));
    await authz.registerPrincipal(createPrincipal({ id: `x4-person-${n}`, pbuuids: [], displayName: `Drill Person ${n}`, email: `x4-person-${n}@example.invalid` }));
    await authz.grantMany(`x4-person-${n}`, [{ orgId: `x4-company-${n}`, role: "org-owner", scope: "self" }]);
  }
});
after(async () => {
  try {
    for (const name of scratches) await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  } finally { await dropDb?.(); }
});

const password = () => decodeURIComponent(new URL(db!.url).password);
const exists = async (name: string) => Boolean((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount);
/** Nothing secret in what the drill prints: no password (when it is long enough to tell from ordinary words), no connection URL. */
function noSecrets(text: string, which: string, secret = password()): void {
  if (secret.length >= 8) assert.ok(!text.includes(secret), `${which}: no password`);
  assert.doesNotMatch(text, /postgres(?:ql)?:\/\//, `${which}: no connection URL`);
}
async function onScratch(url: string, sql: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  // The drill drops the scratch database right after; a session still leaving must not be an uncaught error.
  pool.on("error", () => undefined);
  try { await pool.query(sql); } finally { await pool.end(); }
}

test("X4_DRILL_PASS an untouched copy passes: every table's count and the key tables' checksums match, both steps are timed, and the scratch database is dropped", async () => {
  const name = scratch("pass");
  const root = mkdtempSync(path.join(tmpdir(), "x4pass-"));
  let start: import("../src/restore-drill.js").DrillStart | undefined;
  let report: import("../src/restore-drill.js").RestoreDrillReport;
  try {
    report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, tmpRoot: root, onStart: (s) => { start = s; } });
    assert.ok(start, "the run recorded its start");
    assert.deepEqual([start.runId, start.applicationName, start.scratchName], [report.runId, report.applicationName, name], "the start record names this run");
    assert.equal(path.dirname(start.archiveFile), start.archiveDir, "the exact archive path is inside the run's own folder");
    assert.ok(start.archiveDir.startsWith(path.join(root, `restore-drill-${report.runId}-`)), `the archive folder is named for the run id: ${start.archiveDir}`);
    assert.deepEqual(readdirSync(root), [], "the archive folder is removed");
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.equal(report.ok, true, `the drill passes\n${drill.formatRestoreDrillSummary(report)}`);
  assert.equal(report.check.ok, true, "the restore check passes");
  assert.ok(report.check.tables.length > 50 && report.check.tables.every((t) => t.matches && t.restoredCount >= 0), "every table is present with the same count");
  assert.deepEqual(report.check.tables.filter((t) => ["organizations", "principals", "grants"].includes(t.table)).map((t) => [t.table, t.sourceCount]),
    [["grants", 3], ["organizations", 4], ["principals", 3]], "the synthetic rows are counted");
  assert.deepEqual(report.checksums.map((c) => [c.table, c.present, c.matches]), drill.DEFAULT_KEY_TABLES.map((t) => [t, true, true]), "every key table's checksum matches");
  assert.ok(report.checksums.find((c) => c.table === "authorization_mutation_audit")!.rows > 0, "the audit table has rows to checksum");
  assert.ok(report.dump.seconds >= 0 && report.restore.seconds >= 0 && report.dump.bytes > 0, "both steps are timed, and the archive has bytes");
  assert.ok(report.dump.clientMajor >= report.dump.serverMajor, "the client tools are at or above the server's major version");
  assert.deepEqual([report.verified, report.cleanup], [true, { scratch: "dropped", archive: "removed" }], "the verdict and the cleanup are reported apart: verified, scratch dropped, archive removed");
  assert.match(report.runId, /^[0-9a-f]{16}$/, "the run has an opaque id");
  assert.equal(report.applicationName, `studenthub_restore_drill_${report.runId}`, "the run's application name carries its id");
  assert.equal(await exists(name), false, "the scratch database is gone");
  noSecrets(JSON.stringify(report), "report");
  noSecrets(drill.formatRestoreDrillSummary(report), "summary");
  assert.match(drill.formatRestoreDrillSummary(report), /^restore drill PASS \(studenthub_restore_drill_[0-9a-f]{16}\): dump [0-9.]+s .* restore [0-9.]+s, check PASS .* key-table checksums match \(5\); cleanup: scratch dropped, archive removed$/, "the summary");
});

test("X4_DRILL_DROPPED_TABLE a copy missing a table fails, with the table named as absent", async () => {
  const name = scratch("dropped");
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, afterRestore: (url) => onScratch(url, "DROP TABLE login_sessions CASCADE") });
  assert.equal(report.ok, false, "the drill fails");
  assert.deepEqual(report.check.tables.filter((t) => !t.matches).map((t) => [t.table, t.restoredCount]), [["login_sessions", -1]], "only the dropped table differs, absent on the restored side");
  assert.equal(await exists(name), false, "the scratch database is gone");
});

test("X4_DRILL_DELETED_ROW a copy missing a row fails on that table's count and its checksum", async () => {
  const name = scratch("deleted");
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, afterRestore: (url) => onScratch(url, "DELETE FROM grants WHERE principal_id = 'x4-person-3'") });
  assert.equal(report.ok, false, "the drill fails");
  assert.deepEqual(report.check.tables.filter((t) => !t.matches).map((t) => [t.table, t.sourceCount, t.restoredCount]), [["grants", 3, 2]], "the count differs on grants only");
  assert.deepEqual(report.checksums.filter((c) => !c.matches).map((c) => c.table), ["grants"], "the grants checksum differs");
});

test("X4_DRILL_CHANGED_ROW a copy with one changed row and the same counts passes the count check but fails on that key table's checksum", async () => {
  const name = scratch("changed");
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, afterRestore: (url) => onScratch(url, "UPDATE organizations SET name = 'Drill Company 2 changed' WHERE id = 'x4-company-2'") });
  assert.equal(report.check.ok, true, "the counts, migrations and integrity all match");
  assert.deepEqual(report.checksums.filter((c) => !c.matches).map((c) => c.table), ["organizations"], "only the organizations checksum differs");
  assert.equal(report.ok, false, "the drill fails");
  assert.match(drill.formatRestoreDrillSummary(report), /^restore drill FAIL \(studenthub_restore_drill_[0-9a-f]{16}\): .* key-table checksums differ: organizations; cleanup: scratch dropped, archive removed$/, "the summary names the table");
  assert.ok(!JSON.stringify(report).includes("Drill Company 2"), "the report carries no row value");
});

test("X4_DRILL_KEY_TABLE_MISSING a key table that the source does not have fails the drill", async () => {
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: scratch("missing"), client, keyTables: ["organizations", "no_such_table"] });
  assert.deepEqual(report.checksums.map((c) => [c.table, c.present, c.matches]), [["organizations", true, true], ["no_such_table", false, false]], "the missing key table is named");
  assert.equal(report.ok, false, "the drill fails");
});

test("X4_DRILL_REFUSED bad scratch names, an existing scratch database and a missing source are refused with named errors, create nothing, and print no secret", async () => {
  const before = (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database")).rows[0]!.n;
  const source = decodeURIComponent(new URL(db!.url).pathname.slice(1));
  for (const [name, message] of [
    ["x4drill_no_suffix", /must be a plain lower-case name ending in _restore_check/],
    ["X4DRILL_UPPER_restore_check", /must be a plain lower-case name ending in _restore_check/],
    ["x4drill_quote\"_restore_check", /must be a plain lower-case name ending in _restore_check/],
  ] as const) await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client }), (error: Error) => error instanceof drill.RestoreDrillError && message.test(error.message), name);
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: source, client }), drill.RestoreDrillError, "the source itself is refused");
  const taken = scratch("taken");
  await createRecorded(taken);
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: taken, client }), /the scratch database already exists/, "an existing scratch database is refused");
  await admin.query(`DROP DATABASE "${taken}"`);
  // A source that does not exist, with the real password in the URL: refused before any tool runs against it.
  const missing = new URL(db!.url); missing.pathname = "/x4drill_no_such_source";
  const failed = scratch("failed");
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: missing.toString(), scratchName: failed, client }), (error: Error) => {
    assert.ok(error instanceof drill.RestoreDrillError, `a named drill error, not ${error}`);
    assert.equal(error.message, "the source database is not on the server", "the missing source is named");
    noSecrets(error.message, "missing source");
    return true;
  });
  assert.equal(await exists(failed), false, "a missing source creates no scratch database");
  // A wrong password, long and random: refused before anything runs, and the error does not repeat it.
  const fake = `x4drill${randomBytes(12).toString("hex")}`;
  const wrong = new URL(db!.url); wrong.password = fake;
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: wrong.toString(), scratchName: scratch("wrong"), client }), (error: Error) => {
    assert.ok(error instanceof drill.RestoreDrillError, `a named drill error, not ${error}`);
    assert.match(error.message, /^cannot reach the source server: /, "the connection failure is named");
    noSecrets(error.message, "connection failure", fake);
    return true;
  });
  assert.equal((await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database")).rows[0]!.n, before, "no database was left behind");
  assert.equal(drill.scrub(`could not connect: postgres://u:s3cret@h:1/d failed for s3cret`, "s3cret"), "could not connect: [connection URL] failed for [password]", "the scrubber removes URLs and the password");
});

// A stand-in for a tool connection that reaches another database than the one the drill checked (in production: an exec
// prefix naming the wrong container). It runs the suite's own client tools, in exec mode, and swaps the value of
// the database named in `--dbname` when it is `from`. Without `from` it changes nothing, which the first call below shows
// still passes. Like a container exec, it does not pass the caller's PGAPPNAME on, and it logs each `--dbname` value.
const REDIRECT = `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
const spec = JSON.parse(process.argv[2]);
const [name, ...args] = process.argv.slice(3);
const at = args.indexOf("--dbname");
if (at >= 0) appendFileSync(spec.log, args[at + 1] + "\\n");
if (spec.from && at >= 0) args[at + 1] = args[at + 1].replace("dbname='" + spec.from + "' ", "dbname='" + spec.to + "' ");
if (spec.quitRestore && name === "pg_restore") process.exit(3);
const env = { ...process.env };
delete env.PGAPPNAME;
const command = [...spec.prefix, spec.bin ? path.join(spec.bin, name) : name, ...args];
const result = spawnSync(command[0], command.slice(1), { stdio: "inherit", env });
process.exit(result.status ?? 1);
`;
function redirected(dir: string, from?: string, to?: string, quitRestore = false): DrillClient {
  const file = path.join(dir, "redirect.mjs");
  writeFileSync(file, REDIRECT);
  const inner = client.kind === "exec" ? { prefix: client.prefix } : { prefix: [], ...(client.bin ? { bin: client.bin } : {}) };
  const user = client.kind === "exec" ? client.user : decodeURIComponent(new URL(db!.url).username) || "postgres";
  return { kind: "exec", prefix: [process.execPath, file, JSON.stringify({ ...inner, from, to, quitRestore, log: path.join(dir, "dbname.log") })], user };
}

test("X4_DRILL_TOOL_MISMATCH tools that reach another database than the one checked are refused before the dump or the restore, and write nothing there", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "restore-drill-redirect-"));
  try {
    // The stand-in itself works: with no redirect, a drill through it passes.
    const through = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: scratch("through"), client: redirected(dir) });
    assert.equal(through.ok, true, `a drill through the unchanged stand-in passes\n${drill.formatRestoreDrillSummary(through)}`);
    // Exec mode names its tools' sessions in --dbname itself (a container exec does not forward PGAPPNAME), with no password.
    const logged = readFileSync(path.join(dir, "dbname.log"), "utf8").trim().split("\n");
    assert.ok(logged.length >= 4 && logged.every((v) => /^dbname='[a-z0-9_]+' application_name=studenthub_restore_drill_[0-9a-f]{16}$/.test(v) && v.endsWith(through.applicationName)), `every exec tool carries the run's name in --dbname: ${logged.join(" ; ")}`);
    rmSync(path.join(dir, "dbname.log"));
    // A decoy database the tools are pointed at instead: empty, and it must stay empty.
    const decoy = scratch("decoy");
    await createRecorded(decoy);
    const decoyUrl = new URL(db!.url); decoyUrl.pathname = `/${decoy}`;
    const decoyTables = async () => {
      const pool = new pg.Pool({ connectionString: decoyUrl.toString(), max: 1 });
      pool.on("error", () => undefined);
      try { return (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0]!.n; } finally { await pool.end(); }
    };
    const before = (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database")).rows[0]!.n;
    // The restore tool sees another database than the scratch database the drill created.
    const target = scratch("mismatch");
    await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: target, client: redirected(dir, target, decoy) }), (error: Error) => {
      assert.ok(error instanceof drill.RestoreDrillError, `a named drill error, not ${error}`);
      assert.equal(error.message, "the restore tool does not see the scratch database this drill created; refusing before the restore", "the scratch mismatch is refused before the restore");
      assert.deepEqual(error.cleanup, { scratch: "dropped", archive: "removed" }, "the cleanup after the refusal is reported");
      noSecrets(error.message, "scratch mismatch");
      return true;
    });
    assert.equal(await exists(target), false, "the scratch database the drill created is dropped");
    // The dump tool sees another database than the source the drill checked.
    const source = decodeURIComponent(new URL(db!.url).pathname.slice(1));
    const unseen = scratch("unseen");
    await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: unseen, client: redirected(dir, source, decoy) }), (error: Error) => {
      assert.ok(error instanceof drill.RestoreDrillError, `a named drill error, not ${error}`);
      assert.equal(error.message, "the dump tool does not see the source database this drill checked; refusing before the dump", "the source mismatch is refused before the dump");
      return true;
    });
    assert.equal(await exists(unseen), false, "a source mismatch creates no scratch database");
    assert.equal(await decoyTables(), 0, "nothing was restored into the decoy");
    assert.equal((await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database")).rows[0]!.n, before, "no database was left behind");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("X4_DRILL_SESSION_TERMINATED a drill whose own idle sessions are terminated mid-run still finishes, reports a pass, and leaves nothing behind; another drill's sessions are not touched", async () => {
  const name = scratch("terminated");
  // A session named like another drill's run: terminating this run by its own application name must leave it alone.
  const other = new pg.Client({ connectionString: new URL("/postgres", db!.url).toString(), application_name: "studenthub_restore_drill_0000000000000000" });
  other.on("error", () => undefined);
  await other.connect();
  try {
    let ended = 0, app = "";
    const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, afterRestore: async (_url, applicationName) => {
      app = applicationName;
      // Every session this run holds open at this point (its admin pool), found by the run's own application name, ended by the server.
      ended = (await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [applicationName])).rowCount ?? 0;
    } });
    assert.equal(app, report.applicationName, "the hook got this run's application name");
    assert.ok(ended >= 1, "at least one of the drill's own sessions was terminated mid-run");
    assert.equal(report.ok, true, `the drill still passes\n${drill.formatRestoreDrillSummary(report)}`);
    assert.equal(await exists(name), false, "the scratch database is gone");
    const alive = await other.query("SELECT 1 AS alive").then((r) => r.rows, () => "terminated");
    assert.deepEqual(alive, [{ alive: 1 }], "another drill's session was not terminated");
  } finally { await other.end().catch(() => undefined); }
});

test("X4_DRILL_ARCHIVE_WRITE_FAILS an archive that cannot be written (ENOSPC) fails the drill promptly with a named error: the dump is killed, nothing is created, and the cleanup is reported", async () => {
  const name = scratch("fullarchive");
  // /dev/full fails every write with ENOSPC; the source is far larger than a pipe buffer, so a dump left undrained would block.
  let recorded = "";
  const settled = drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, archiveFile: "/dev/full", onStart: (s) => { recorded = s.archiveFile; } }).then(() => "resolved", (error: unknown) => error);
  const outcome = await Promise.race([settled, new Promise((resolve) => setTimeout(() => resolve("timeout"), 30_000).unref())]);
  assert.notEqual(outcome, "timeout", "the drill settles after the archive write fails");
  assert.ok(outcome instanceof drill.RestoreDrillError, `a named drill error, not ${String(outcome)}`);
  assert.equal(outcome.message, "pg_dump failed: writing the archive failed (ENOSPC)", "the write failure is the error, not the dump's exit");
  assert.deepEqual(outcome.cleanup, { scratch: "not_created", archive: "removed" }, "the cleanup is reported: no scratch database was made, the temporary directory is removed");
  assert.equal(await exists(name), false, "no scratch database");
  const app = outcome.applicationName;
  assert.ok(app, "the error names the run's application name");
  try {
    // The dump was SIGKILLed, but its backend can still be exiting when the drill settles: the server ends it only once it
    // sees the connection close. So the run's sessions get a 2 s bound to go; one that lives past it is a dump left running.
    assert.equal(await sessionsLeftAfter(app), 0, "no session of the run is left (the dump was killed)");
  } finally {
    // A dump left running (a mutant) would hold the source database; its session is ended so the teardown can drop it.
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [app]);
  }
  assert.equal(recorded, "/dev/full", "the exact archive path was recorded before the work");
  // The bound still fails on a session that lives on: one held open under a name of its own is still counted after it.
  const heldName = `x4drill_held_${randomBytes(4).toString("hex")}`;
  const held = new pg.Client({ connectionString: new URL("/postgres", db!.url).toString(), application_name: heldName });
  held.on("error", () => undefined);
  await held.connect();
  try {
    const started = Date.now();
    assert.equal(await sessionsLeftAfter(heldName), 1, "the bound still counts a session that does not end");
    assert.ok(Date.now() - started >= SESSION_EXIT_BOUND_MS, "the bound was waited out in full before counting it");
  } finally { await held.end().catch(() => undefined); }
});

const SESSION_EXIT_BOUND_MS = 2_000;
/**
 * The sessions under application name `app` that are still listed after a bound: polled every 50 ms for up to
 * SESSION_EXIT_BOUND_MS. A backend whose client was just killed is still exiting for a moment after the kill, so it is
 * not counted, while a session that lives on is.
 */
async function sessionsLeftAfter(app: string): Promise<number> {
  const until = Date.now() + SESSION_EXIT_BOUND_MS;
  for (;;) {
    const { rows: [left] } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [app]);
    if (left!.n === 0 || Date.now() >= until) return left!.n;
    await new Promise((ok) => setTimeout(ok, 50));
  }
}

test("X4_DRILL_RECONCILE recovery removes only what carries the run's own evidence (its marked scratch database, its archive folders, its sessions); a database that existed before the run, another run's database and an unproved one are left alone", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "x4reconcile-"));
  const serverUrl = new URL("/postgres", db!.url).toString();
  const sessions: pg.Client[] = [];
  const session = async (app: string) => { const c = new pg.Client({ connectionString: serverUrl, application_name: app }); c.on("error", () => undefined); await c.connect(); sessions.push(c); return c; };
  const alive = (c: pg.Client) => c.query("SELECT 1 AS alive").then((r) => r.rows, () => "terminated");
  try {
    // A run that kept its scratch database stands in for one interrupted after creating and marking it.
    const kept = scratch("kept");
    let start: import("../src/restore-drill.js").DrillStart | undefined;
    const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: kept, client, keepScratch: true, tmpRoot: root, onStart: (s) => { start = s; } });
    assert.deepEqual([report.cleanup.scratch, start?.runId], ["kept", report.runId], "the run kept its scratch database and recorded its id");
    const runId = report.runId;
    const other = randomBytes(8).toString("hex");
    // Leftovers of this run and of another: archive folders and open sessions.
    mkdirSync(path.join(root, `restore-drill-${runId}-left`)); writeFileSync(path.join(root, `restore-drill-${runId}-left`, "drill.dump"), "x");
    mkdirSync(path.join(root, `restore-drill-${other}-left`));
    // The kept run's closed pools can still be leaving (pg-pool's end() resolves first): wait, so the only session left is the one opened here.
    for (let i = 0; i < 100 && (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [`studenthub_restore_drill_${runId}`])).rows[0]!.n; i++) await new Promise((r) => setTimeout(r, 50));
    const mine = await session(`studenthub_restore_drill_${runId}`);
    const theirs = await session(`studenthub_restore_drill_${other}`);
    // A database another run marked, and one with this run's marker text not at the start: neither is this run's.
    const foreign = scratch("foreign");
    await createRecorded(foreign);
    await admin.query(`COMMENT ON DATABASE "${foreign}" IS 'studenthub restore drill run ${other} 00'`);
    const embedded = scratch("embedded");
    await createRecorded(embedded);
    await admin.query(`COMMENT ON DATABASE "${embedded}" IS 'copied: studenthub restore drill run ${runId} 00'`);

    const result = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: kept, tmpRoot: root });
    assert.deepEqual(result, { runId, sessions: { ended: 1, left: 0 }, scratch: "dropped", archive: { removed: 1, failed: 0 }, errors: [] }, "this run's marked database, its folder and its session are cleaned up");
    assert.equal(await exists(kept), false, "the run's own scratch database is gone");
    assert.deepEqual(readdirSync(root), [`restore-drill-${other}-left`], "only the run's own archive folder is removed");
    assert.equal(await alive(mine), "terminated", "the run's own session is ended");
    assert.deepEqual(await alive(theirs), [{ alive: 1 }], "another run's session is not touched");
    for (const name of [foreign, embedded]) {
      const again = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: name, tmpRoot: root });
      assert.equal(again.scratch, "not_owned", `${name} does not carry this run's marker, so it is left alone`);
      assert.equal(await exists(name), true, `${name} still exists`);
    }

    // A database that existed before the run: the drill refuses it, and its run id gives no claim to it.
    const preexisting = scratch("preexisting");
    await createRecorded(preexisting);
    let refusedRun = "";
    await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: preexisting, client, tmpRoot: root }), (error: Error) => {
      assert.ok(error instanceof drill.RestoreDrillError && /the scratch database already exists/.test(error.message), `refused as existing, not ${error}`);
      refusedRun = error.runId ?? "";
      return true;
    });
    assert.match(refusedRun, /^[0-9a-f]{16}$/, "the refusal names its run");
    const refused = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId: refusedRun, scratchName: preexisting, tmpRoot: root });
    assert.deepEqual([refused.scratch, refused.archive], ["not_owned", { removed: 0, failed: 0 }], "the refused run owns neither the database nor any folder");
    assert.equal(await exists(preexisting), true, "the database that existed before the run is untouched");
    // Malformed run ids are refused before anything is looked at.
    await assert.rejects(drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId: "0", scratchName: preexisting, tmpRoot: root }), /the run id must be the 16 hex characters/);

    // A database this run marked but that another session is using: the drop is plain, so it is blocked, reported, and
    // the other session keeps working. Once that session leaves, the same reconcile drops it.
    const busy = scratch("busy");
    await createRecorded(busy);
    await admin.query(`COMMENT ON DATABASE "${busy}" IS 'studenthub restore drill run ${runId} 00'`);
    const user = new pg.Client({ connectionString: new URL(`/${busy}`, db!.url).toString(), application_name: "x4_someone_else" });
    user.on("error", () => undefined);
    await user.connect();
    const blocked = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: busy, tmpRoot: root });
    const userAlive = await alive(user);
    await user.end().catch(() => undefined);
    assert.deepEqual([blocked.scratch, blocked.errors], ["drop_blocked", []], "a database in use by another session is not dropped");
    assert.deepEqual(userAlive, [{ alive: 1 }], "the other session was not ended");
    assert.equal(await exists(busy), true, "the busy database still exists");
    assert.equal((await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: busy, tmpRoot: root })).scratch, "dropped", "once free, it is dropped");

    // The server cannot be reached: the host's archive folder is still handled, and both outcomes are reported.
    mkdirSync(path.join(root, `restore-drill-${runId}-again`));
    const down = new URL(db!.url); down.port = "1";
    const offline = await drill.reconcileRestoreDrill({ sourceUrl: down.toString(), runId, scratchName: busy, tmpRoot: root })
      .catch((error: unknown) => ({ sessions: "threw", scratch: "threw", archive: "threw", errors: [String(error)] }) as unknown as import("../src/restore-drill.js").ReconcileReport);
    assert.deepEqual([offline.sessions, offline.scratch, offline.archive], ["unchecked", "unchecked", { removed: 1, failed: 0 }], "the archive is handled although the server step failed");
    assert.equal(offline.errors.length, 1, `one named failure: ${offline.errors.join(" ; ")}`);
    assert.match(offline.errors[0]!, /^cannot reach the server: /, "the server failure is named");
    noSecrets(offline.errors[0]!, "offline reconcile");
  } finally {
    await Promise.allSettled(sessions.map((c) => c.end()));
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * One sampled session for X4_DRILL_RUN_NAMED, as `<where>|<application name>`, or undefined for a backend that has not
 * finished its startup. PostgreSQL publishes a new backend in pg_stat_activity (pgstat_bestart) with its database set and
 * an empty application_name, and reports the startup packet's application_name in a second write right after; its
 * state stays NULL until it first reports activity, at the end of its startup. A sample that lands between those writes
 * sees a session the drill named as unnamed, so such a row says nothing about its name and is left out. Every session
 * that has started (any state) is judged strictly: an unnamed one that runs anything is seen with a state.
 */
function sampledSession(row: { datname: string; app: string; state: string | null }, names: { scratch: string; source: string }): string | undefined {
  if (row.state === null) return undefined;
  return `${row.datname === names.scratch ? "scratch" : row.datname === names.source ? "source" : "server"}|${row.app}`;
}

test("X4_DRILL_RUN_NAMED every session of a run carries the run's name, even when the source URL names another application, and the reused restore check is named too", async () => {
  const name = scratch("named");
  const source = decodeURIComponent(new URL(db!.url).pathname.slice(1));
  // The classification itself: a backend still in its startup (state NULL, its name not yet reported) is left out, and
  // a started session with no name is kept, so the check below stays strict for everything that has started.
  assert.equal(sampledSession({ datname: name, app: "", state: null }, { scratch: name, source }), undefined, "a backend still in its startup is not judged by its name");
  for (const state of ["idle", "active", "idle in transaction"]) {
    assert.equal(sampledSession({ datname: name, app: "", state }, { scratch: name, source }), "scratch|", `an unnamed session that has started (${state}) is kept`);
  }
  const foreign = new URL(db!.url); foreign.searchParams.set("application_name", "x4_foreign_name");
  const seen = new Set<string>();
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows } = await admin.query<{ datname: string; app: string; state: string | null }>(
        "SELECT datname, application_name AS app, state FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND datname = ANY($1::text[])", [[source, name, "postgres"]]);
      for (const row of rows) { const session = sampledSession(row, { scratch: name, source }); if (session !== undefined) seen.add(session); }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  let report: import("../src/restore-drill.js").RestoreDrillReport;
  try {
    report = await drill.runRestoreDrill({ sourceUrl: foreign.toString(), scratchName: name, client });
  } finally { sampling = false; await sampler; }
  assert.equal(report.ok, true, `the drill passes\n${drill.formatRestoreDrillSummary(report)}`);
  const names = [...seen];
  assert.ok(names.includes(`scratch|${report.applicationName}`), `the run's sessions on the scratch database were seen: ${names.join(" ; ")}`);
  assert.deepEqual(names.filter((n) => n.endsWith("|x4_foreign_name")), [], "no session took the URL's application name");
  assert.deepEqual(names.filter((n) => n.startsWith("scratch|") && n !== `scratch|${report.applicationName}`), [], "every session on the scratch database is the run's (the restore check's too)");
});

test("X4_DRILL_CLI_OPTIONS the CLI checks every option before any database work: a missing value, an unknown, repeated or stray argument, and an option that does not fit the mode are refused, and nothing starts", async () => {
  const cli = fileURLToPath(new URL("../src/restore-drill-cli.js", import.meta.url));
  const name = scratch("cliopts");
  for (const [args, message] of [
    [["--scratch", name, "--reconcile"], "--reconcile needs a value"],
    [["--scratch", name, "--reconcile", "--text"], "--reconcile needs a value"],
    [["--scratch", "--text"], "--scratch needs a value"],
    [["--scratch", name, "--exec"], "--exec needs a value"],
    [["--scratch", name, "--exec", "docker exec -i x", "--exec-user", "--keep"], "--exec-user needs a value"],
    [["--scratch", name, "--bin"], "--bin needs a value"],
    [["--scratch", name, "--key-tables", "--text"], "--key-tables needs a value"],
    // A missing operand at the end is refused in local mode too, not ignored.
    [["--scratch", name, "--exec-user"], "--exec-user needs a value"],
    [["--scratch", name, "--exec-user", "postgres"], "--exec-user needs --exec"],
    [["--scratch", name, "--exec", "docker exec -i x"], "--exec needs --exec-user"],
    [["--scratch", name, "--exec", "docker exec -i x", "--exec-user", "postgres", "--bin", "/usr/bin"], "--bin does not apply with --exec"],
    [["--scratch", name, "--key-tables", ","], "--key-tables needs at least one table name"],
    [["--scratch", name, "--frobnicate"], "unknown option --frobnicate"],
    [["--scratch", name, "stray"], "unexpected argument stray"],
    [["--scratch", name, "--text", "--text"], "--text is given more than once"],
    // Reconcile: every other option is checked before reconciling starts.
    [["--scratch", name, "--reconcile", "0123456789abcdef", "--bin"], "--bin needs a value"],
    [["--scratch", name, "--reconcile", "0123456789abcdef", "--exec-user"], "--exec-user needs a value"],
    [["--scratch", name, "--reconcile", "0123456789abcdef", "--key-tables", "grants"], "--key-tables does not apply to --reconcile"],
    [["--scratch", name, "--reconcile", "0123456789abcdef", "--keep"], "--keep does not apply to --reconcile"],
  ] as const) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, RESTORE_DRILL_SOURCE_URL: db!.url }, timeout: 60_000 });
    assert.equal(result.status, 1, `${args.join(" ")} exits 1\n${result.stderr}`);
    assert.ok(result.stderr.includes(`restore drill failed: ${message}`), `${args.join(" ")} is refused by name\n${result.stderr}`);
    assert.doesNotMatch(result.stderr, /restore drill run [0-9a-f]{16}/, `${args.join(" ")} starts no run`);
    assert.equal(result.stdout, "", `${args.join(" ")} prints no report (no drill and no reconcile ran)`);
  }
  assert.equal(await exists(name), false, "no scratch database was created");
});

test("X4_DRILL_CONNECTION_EDGES a ?host= override reaches the same server for tools and pools, a source comment ending in spaces is still the same source, a database name with a space and a quote works in exec mode, and a restore tool that exits early leaves no open archive", async () => {
  const outcome = (promise: Promise<import("../src/restore-drill.js").RestoreDrillReport>) => promise.then((r) => r, (error: unknown) => error instanceof Error ? error : new Error(String(error)));
  // The URL's authority names a host that does not exist; ?host= names the real one, as pg honours it.
  const overridden = new URL(db!.url);
  overridden.searchParams.set("host", overridden.hostname.replace(/^\[|\]$/g, ""));
  overridden.hostname = "x4-not-a-host.invalid";
  // The local-mode tool environment takes the overriding host, whichever client this run uses (in exec mode the tools
  // never read PGHOST, so this is what pins the override in every client mode).
  const toolEnv = drill.connectionEnv(overridden, "x4drill_env_check", "studenthub_restore_drill_0000000000000000");
  assert.equal(toolEnv.PGHOST, new URL(db!.url).hostname.replace(/^\[|\]$/g, ""), "the tools get the ?host= override, not the URL's authority");
  // And end to end: the pools and, in local mode, the tools reach the same server.
  const viaQuery = await outcome(drill.runRestoreDrill({ sourceUrl: overridden.toString(), scratchName: scratch("hostq"), client, keyTables: ["organizations"] }));
  assert.ok(!(viaQuery instanceof Error) && viaQuery.ok, `a ?host= override reaches the same server for the tools: ${viaQuery instanceof Error ? viaQuery.message : drill.formatRestoreDrillSummary(viaQuery)}`);

  const source = decodeURIComponent(new URL(db!.url).pathname.slice(1));
  await admin.query(`COMMENT ON DATABASE "${source}" IS 'x4 comment ending in spaces   '`);
  try {
    const spaced = await outcome(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: scratch("spaced"), client, keyTables: ["organizations"] }));
    assert.ok(!(spaced instanceof Error) && spaced.ok, `a source whose comment ends in spaces is not refused: ${spaced instanceof Error ? spaced.message : "fail"}`);
  } finally { await admin.query(`COMMENT ON DATABASE "${source}" IS NULL`); }

  const dir = mkdtempSync(path.join(tmpdir(), "restore-drill-edges-"));
  // Not in the harness's ledger: a name with a space cannot be a ledger line (helpers/run-database-ledger), so if a killed
  // child leaves this one behind, the harness names it and leaves it for an operator.
  const odd = `x4drill o'q ${process.pid}`;
  try {
    await admin.query(`CREATE DATABASE "${odd}" TEMPLATE template0`);
    const oddUrl = new URL(db!.url); oddUrl.pathname = `/${encodeURIComponent(odd)}`;
    const quoted = await outcome(drill.runRestoreDrill({ sourceUrl: oddUrl.toString(), scratchName: scratch("quoted"), client: redirected(dir), keyTables: [] }));
    assert.ok(!(quoted instanceof Error) && quoted.ok, `a source named with a space and a quote works in exec mode: ${quoted instanceof Error ? quoted.message : "fail"}`);
    const logged = readFileSync(path.join(dir, "dbname.log"), "utf8");
    assert.ok(logged.includes("dbname='x4drill o\\'q "), `the name is quoted and escaped in --dbname: ${logged}`);

    // pg_restore exits at once without reading its input: the drill fails by name, drops its scratch database, and
    // keeps no file descriptor on the archive.
    const root = mkdtempSync(path.join(tmpdir(), "x4early-"));
    try {
      const name = scratch("early");
      // A ref'd timer: a drill that never settles must fail this assert, not leave an empty event loop.
      let timer: NodeJS.Timeout | undefined;
      const early = await Promise.race([outcome(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client: redirected(dir, undefined, undefined, true), tmpRoot: root })),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve("timeout"), 30_000); })]);
      clearTimeout(timer);
      assert.notEqual(early, "timeout", "the drill settles after the restore tool exits early");
      assert.ok(early instanceof drill.RestoreDrillError, `a named drill error, not ${String(early)}`);
      assert.equal(early.message, "pg_restore failed: exit 3", "the early exit is the error");
      assert.deepEqual(early.cleanup, { scratch: "dropped", archive: "removed" }, "the scratch database it created is dropped, the archive removed");
      assert.equal(await exists(name), false, "no scratch database");
      const open = readdirSync("/proc/self/fd").map((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return ""; } }).filter((target) => target.startsWith(root));
      assert.deepEqual(open, [], "no file descriptor is left on the archive");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${odd}" WITH (FORCE)`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("X4_DRILL_SCRATCH_LOCK the drill's create step and reconcile share a lock on the scratch name: while another session holds it, a drill refuses before creating and a reconcile drops nothing", async () => {
  const holder = new pg.Client({ connectionString: new URL("/postgres", db!.url).toString(), application_name: "x4_lock_holder" });
  holder.on("error", () => undefined);
  await holder.connect();
  try {
    const name = scratch("locked");
    await holder.query("SELECT pg_advisory_lock($1, hashtext($2))", [drill.SCRATCH_LOCK_CLASS, name]);
    let refused: unknown;
    try { await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, keyTables: ["organizations"] }); } catch (error) { refused = error; }
    assert.ok(refused instanceof drill.RestoreDrillError, `the drill is refused, not ${String(refused)}`);
    assert.equal(refused.message, "another restore drill or reconcile is using this scratch name; try again or choose a new name", "named");
    assert.deepEqual(refused.cleanup, { scratch: "not_created", archive: "removed" }, "nothing was created");
    assert.equal(await exists(name), false, "no scratch database");

    // A database marked as this run's, with its name locked by another session: reconcile leaves it.
    const runId = randomBytes(8).toString("hex");
    const marked = scratch("lockmarked");
    await createRecorded(marked);
    await admin.query(`COMMENT ON DATABASE "${marked}" IS 'studenthub restore drill run ${runId} 00'`);
    await holder.query("SELECT pg_advisory_lock($1, hashtext($2))", [drill.SCRATCH_LOCK_CLASS, marked]);
    const root = mkdtempSync(path.join(tmpdir(), "x4lock-"));
    try {
      const waiting = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: marked, tmpRoot: root });
      assert.deepEqual([waiting.scratch, waiting.errors], ["locked", []], "reconcile reports the lock and drops nothing");
      assert.equal(await exists(marked), true, "the database is still there");
      await holder.query("SELECT pg_advisory_unlock($1, hashtext($2))", [drill.SCRATCH_LOCK_CLASS, marked]);
      assert.equal((await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: marked, tmpRoot: root })).scratch, "dropped", "once the lock is free, it is dropped");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { await holder.end().catch(() => undefined); }
});

test("X4_DRILL_SESSION_RESET a reset of the checked-out create-and-mark session, or of reconcile's locked session, fails no process: the drill still finishes and cleans up, and reconcile still handles the archive and reports the server failure", async () => {
  // Ends every session with this application name, waits until the server shows none, then gives the client's 'error'
  // event time to arrive while the client is still checked out.
  const reset = async (app: string) => {
    const ended = (await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [app])).rowCount ?? 0;
    for (let i = 0; i < 100 && (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [app])).rows[0]!.n; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    return ended;
  };
  const name = scratch("reset");
  let ended = 0;
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client, keyTables: ["organizations"], afterMark: async (app) => { ended = await reset(app); } });
  assert.equal(ended, 1, "the checked-out create-and-mark session was ended by the server");
  assert.equal(report.ok, true, `the drill still passes\n${drill.formatRestoreDrillSummary(report)}`);
  assert.deepEqual(report.cleanup, { scratch: "dropped", archive: "removed" }, "and cleans up");
  assert.equal(await exists(name), false, "the scratch database is gone");

  const root = mkdtempSync(path.join(tmpdir(), "x4reset-"));
  try {
    const runId = randomBytes(8).toString("hex");
    const marked = scratch("resetmarked");
    await createRecorded(marked);
    await admin.query(`COMMENT ON DATABASE "${marked}" IS 'studenthub restore drill run ${runId} 00'`);
    mkdirSync(path.join(root, `restore-drill-${runId}-left`));
    let resetDuringLock = 0;
    const result = await drill.reconcileRestoreDrill({ sourceUrl: db!.url, runId, scratchName: marked, tmpRoot: root, afterLock: async () => { resetDuringLock = await reset("studenthub_restore_drill_reconcile"); } });
    assert.equal(resetDuringLock, 1, "reconcile's locked session was ended by the server");
    assert.deepEqual([result.scratch, result.archive], ["unchecked", { removed: 1, failed: 0 }], "the archive is still handled after the reset");
    assert.equal(result.errors.length, 1, `one named failure: ${result.errors.join(" ; ")}`);
    assert.match(result.errors[0]!, /^the server step failed: /, "the reset is reported as the server step's failure");
    noSecrets(result.errors[0]!, "reset reconcile");
    assert.equal(await exists(marked), true, "nothing was dropped on a session that was reset");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
