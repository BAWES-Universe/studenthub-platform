import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore } from "@studenthub/db";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// X-4 restore drill on a synthetic database of the suite's own (helpers/isolated-import-database, prefix
// restore_drill_): every migration and a few synthetic people, organizations, grants and their audit rows. The drill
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
const scratch = (label: string) => { const name = `x4drill_${label}_${process.pid}_${randomBytes(4).toString("hex")}_restore_check`; scratches.push(name); return name; };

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
  db = await isolatedImportDatabase(URL_, "x4", (drop) => { dropDb = drop; }, "restore_drill_");
  const adminUrl = new URL(URL_); adminUrl.pathname = "/postgres";
  admin = new pg.Pool({ connectionString: adminUrl.toString(), max: 1 });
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
  try { await pool.query(sql); } finally { await pool.end(); }
}

test("X4_DRILL_PASS an untouched copy passes: every table's count and the key tables' checksums match, both steps are timed, and the scratch database is dropped", async () => {
  const name = scratch("pass");
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client });
  assert.equal(report.ok, true, `the drill passes\n${drill.formatRestoreDrillSummary(report)}`);
  assert.equal(report.check.ok, true, "the restore check passes");
  assert.ok(report.check.tables.length > 50 && report.check.tables.every((t) => t.matches && t.restoredCount >= 0), "every table is present with the same count");
  assert.deepEqual(report.check.tables.filter((t) => ["organizations", "principals", "grants"].includes(t.table)).map((t) => [t.table, t.sourceCount]),
    [["grants", 3], ["organizations", 4], ["principals", 3]], "the synthetic rows are counted");
  assert.deepEqual(report.checksums.map((c) => [c.table, c.present, c.matches]), drill.DEFAULT_KEY_TABLES.map((t) => [t, true, true]), "every key table's checksum matches");
  assert.ok(report.checksums.find((c) => c.table === "authorization_mutation_audit")!.rows > 0, "the audit table has rows to checksum");
  assert.ok(report.dump.seconds >= 0 && report.restore.seconds >= 0 && report.dump.bytes > 0, "both steps are timed, and the archive has bytes");
  assert.ok(report.dump.clientMajor >= report.dump.serverMajor, "the client tools are at or above the server's major version");
  assert.equal(report.scratchDropped, true, "the report says the scratch database was dropped");
  assert.equal(await exists(name), false, "the scratch database is gone");
  noSecrets(JSON.stringify(report), "report");
  noSecrets(drill.formatRestoreDrillSummary(report), "summary");
  assert.match(drill.formatRestoreDrillSummary(report), /^restore drill PASS: dump [0-9.]+s .* restore [0-9.]+s, check PASS .* key-table checksums match \(5\)$/, "the summary");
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
  assert.match(drill.formatRestoreDrillSummary(report), /^restore drill FAIL: .* key-table checksums differ: organizations$/, "the summary names the table");
  assert.ok(!JSON.stringify(report).includes("Drill Company 2"), "the report carries no row value");
});

test("X4_DRILL_KEY_TABLE_MISSING a key table that the source does not have fails the drill", async () => {
  const report = await drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: scratch("missing"), client, keyTables: ["organizations", "no_such_table"] });
  assert.deepEqual(report.checksums.map((c) => [c.table, c.present, c.matches]), [["organizations", true, true], ["no_such_table", false, false]], "the missing key table is named");
  assert.equal(report.ok, false, "the drill fails");
});

test("X4_DRILL_REFUSED bad scratch names, an existing scratch database and a failed dump are refused with named errors, create nothing, and print no secret", async () => {
  const before = (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database")).rows[0]!.n;
  const source = decodeURIComponent(new URL(db!.url).pathname.slice(1));
  for (const [name, message] of [
    ["x4drill_no_suffix", /must be a plain lower-case name ending in _restore_check/],
    ["X4DRILL_UPPER_restore_check", /must be a plain lower-case name ending in _restore_check/],
    ["x4drill_quote\"_restore_check", /must be a plain lower-case name ending in _restore_check/],
  ] as const) await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: name, client }), (error: Error) => error instanceof drill.RestoreDrillError && message.test(error.message), name);
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: source, client }), drill.RestoreDrillError, "the source itself is refused");
  const taken = scratch("taken");
  await admin.query(`CREATE DATABASE "${taken}"`);
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: db!.url, scratchName: taken, client }), /the scratch database already exists/, "an existing scratch database is refused");
  await admin.query(`DROP DATABASE "${taken}"`);
  // A dump that cannot read its source: a database that does not exist, with the real password in the URL.
  const missing = new URL(db!.url); missing.pathname = "/x4drill_no_such_source";
  const failed = scratch("failed");
  await assert.rejects(drill.runRestoreDrill({ sourceUrl: missing.toString(), scratchName: failed, client }), (error: Error) => {
    assert.ok(error instanceof drill.RestoreDrillError, `a named drill error, not ${error}`);
    assert.match(error.message, /^pg_dump failed: /, "the dump failure is named");
    noSecrets(error.message, "dump failure");
    return true;
  });
  assert.equal(await exists(failed), false, "a failed dump creates no scratch database");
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
