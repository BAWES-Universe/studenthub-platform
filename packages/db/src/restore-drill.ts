import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { checkRestore, type RestoreCheckReport } from "./restore-check.js";

// X-4 backup restore drill: dump a StudentHub database with pg_dump (custom format), restore the archive into a fresh
// scratch database with pg_restore, time both steps, and compare the copy with its source. The comparison is the
// restore check (per-table row counts, the migration ledger, foreign keys, sequences, audit triggers) plus a checksum of
// every row of a few key tables, so a changed row that keeps the counts equal still fails. Any difference fails the
// drill.
//
// Nothing secret is printed or put on a command line: the connection reaches pg_dump and pg_restore through PG*
// environment variables (or, in exec mode, a container-local socket with no password), the report holds names, counts,
// timings and match flags only (never a row value, a checksum value or a connection string), and a tool's error output
// is scrubbed of the password and of any connection URL before it is reported.
//
// The tools may reach the server another way than the drill's own connection (exec mode runs them in a container the
// operator names), so before the dump and again before the restore the drill proves, through the tools' own connection
// (psql, with the same user, database and transport as the dump or restore), that they see the very database it checked:
// the same server instance (its start time), the same database oid and name, and for the scratch database a random
// marker the drill put on it right after creating it. Any difference refuses the drill before anything is read or
// written through the tools.

/** The key tables checksummed row by row by default. Each must exist in the source; a missing one fails the drill. */
export const DEFAULT_KEY_TABLES = Object.freeze(["schema_migrations", "organizations", "principals", "grants", "authorization_mutation_audit"]);
const SCRATCH_SUFFIX = "_restore_check";
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * How pg_dump and pg_restore are run. `local` runs the binaries in `bin` (or on PATH) with the connection in PG*
 * environment variables. `exec` runs them through a command prefix inside the database's own container (for example
 * `docker compose exec -T platform-postgres`, as the restore runbook does), connecting over its local socket as
 * `user`, with no password.
 */
export type DrillClient = { readonly kind: "local"; readonly bin?: string } | { readonly kind: "exec"; readonly prefix: readonly string[]; readonly user: string };

export interface RestoreDrillOptions {
  readonly sourceUrl: string;
  /** The scratch database to create; it must end in _restore_check, differ from the source and not exist yet. */
  readonly scratchName: string;
  readonly client?: DrillClient;
  readonly keyTables?: readonly string[];
  /** Keep the scratch database after the drill (default: drop it). */
  readonly keepScratch?: boolean;
  readonly now?: () => Date;
  /** For tests only: runs after the restore and before the comparison, with the scratch database's URL. */
  readonly afterRestore?: (scratchUrl: string) => Promise<void>;
}

export interface ChecksumCheck { readonly table: string; readonly present: boolean; readonly rows: number; readonly matches: boolean }
export interface RestoreDrillReport {
  readonly ok: boolean;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly dump: { readonly seconds: number; readonly bytes: number; readonly clientMajor: number; readonly serverMajor: number };
  readonly restore: { readonly seconds: number };
  readonly check: RestoreCheckReport;
  readonly checksums: readonly ChecksumCheck[];
  readonly scratchDropped: boolean;
}

/** A failure before the comparison (a refused target, a tool that failed): named, never with a secret. */
export class RestoreDrillError extends Error {}

function parse(url: string): URL {
  try { return new URL(url); } catch { throw new RestoreDrillError("the source must be a connection URL"); }
}
function databaseOf(url: URL): string {
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!name) throw new RestoreDrillError("the source URL must name its database");
  return name;
}
function withDatabase(url: URL, name: string): string {
  const copy = new URL(url.toString());
  copy.pathname = `/${encodeURIComponent(name)}`;
  return copy.toString();
}
/**
 * Every pool the drill opens: named (application_name studenthub_restore_drill) and with an error listener, so an idle
 * client the server ends (a scratch drop racing a closing pool, an operator's terminate) is dropped by the pool instead
 * of raising an uncaught error.
 */
function drillPool(connectionString: string, extra: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 1, application_name: "studenthub_restore_drill", ...extra });
  pool.on("error", () => undefined);
  return pool;
}
const ident = (value: string): string => `"${value.replaceAll('"', '""')}"`;
const seconds = (from: Date, to: Date) => Math.max(0, (to.getTime() - from.getTime()) / 1000);

/** Removes the password and every connection URL from a tool's error text, and keeps its first three lines. */
export function scrub(text: string, password: string): string {
  let out = text.replace(/postgres(?:ql)?:\/\/\S+/g, "[connection URL]");
  if (password) out = out.split(password).join("[password]");
  return out.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 3).join(" | ");
}

function connectionEnv(url: URL, database: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PG")) delete env[key];
  env.PGHOST = url.hostname.replace(/^\[|\]$/g, "") || "localhost";
  if (url.port) env.PGPORT = url.port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGDATABASE = database;
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  env.PGAPPNAME = "studenthub_restore_drill";
  return env;
}

interface Run { readonly code: number | null; readonly stdout: string; readonly stderr: string }
/** Runs one tool; stdout goes to `toFile` when given, stdin comes from `fromFile` when given. */
function run(command: readonly string[], env: NodeJS.ProcessEnv, io: { toFile?: string; fromFile?: string } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { env, stdio: [io.fromFile ? "pipe" : "ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let settled = false;
    const done = (result: Run) => { if (!settled) { settled = true; resolve(result); } };
    // With an output file, the result waits for the file to be fully written as well as for the tool to exit.
    const written = io.toFile ? new Promise<void>((ok) => { const file = createWriteStream(io.toFile!); file.on("finish", ok); file.on("error", () => ok()); child.stdout!.pipe(file); }) : Promise.resolve();
    if (!io.toFile) child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 8_192) stderr += chunk.toString(); });
    if (io.fromFile) { const input = createReadStream(io.fromFile); input.on("error", () => child.stdin!.destroy()); child.stdin!.on("error", () => undefined); input.pipe(child.stdin!); }
    child.on("error", (error) => done({ code: null, stdout, stderr: error.message }));
    child.on("close", (code) => { void written.then(() => done({ code, stdout, stderr })); });
  });
}

function tool(client: DrillClient, name: "pg_dump" | "pg_restore" | "psql"): string[] {
  if (client.kind === "exec") return [...client.prefix, name];
  return [client.bin ? path.join(client.bin, name) : name];
}

/** Dumps, restores into a fresh scratch database, times both, and compares; the report says ok only when nothing differs. */
/** Server instance, database oid and name, and the database's comment: what both sides must agree on. */
const IDENTITY_SQL = "SELECT d.datname || '|' || d.oid::text || '|' || extract(epoch FROM pg_postmaster_start_time())::text || '|' || coalesce(shobj_description(d.oid, 'pg_database'), '') AS identity FROM pg_database d WHERE d.datname = ";

/** The identity of `database` through the tools' own connection (psql run the way the dump or restore runs). */
async function toolIdentity(client: DrillClient, url: URL, database: string, password: string): Promise<string> {
  const args = ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", `${IDENTITY_SQL}current_database()`];
  const result = client.kind === "exec"
    ? await run([...tool(client, "psql"), ...args, "--username", client.user, "--dbname", database], connectionEnv(url, database))
    : await run([...tool(client, "psql"), ...args], connectionEnv(url, database));
  if (result.code !== 0) throw new RestoreDrillError(`psql failed: ${scrub(result.stderr, password) || `exit ${result.code}`}`);
  return result.stdout.trim();
}
/** The same identity through the drill's own connection. */
async function ownIdentity(admin: pg.Pool, database: string): Promise<string | undefined> {
  const { rows } = await admin.query<{ identity: string }>(`${IDENTITY_SQL}$1`, [database]);
  return rows[0]?.identity;
}

export async function runRestoreDrill(options: RestoreDrillOptions): Promise<RestoreDrillReport> {
  const clock = options.now ?? (() => new Date());
  const client = options.client ?? { kind: "local" };
  const url = parse(options.sourceUrl);
  const source = databaseOf(url);
  const scratch = options.scratchName;
  // The target is checked before anything runs.
  if (!NAME.test(scratch) || !scratch.endsWith(SCRATCH_SUFFIX)) throw new RestoreDrillError(`the scratch database name must be a plain lower-case name ending in ${SCRATCH_SUFFIX}`);
  if (scratch === source) throw new RestoreDrillError("the scratch database must differ from the source");
  if (client.kind === "exec" && (client.prefix.length === 0 || !client.user)) throw new RestoreDrillError("exec mode needs a command prefix and a database user");
  const keyTables = [...(options.keyTables ?? DEFAULT_KEY_TABLES)];
  for (const table of keyTables) if (!NAME.test(table)) throw new RestoreDrillError(`not a plain table name: ${table}`);
  const password = decodeURIComponent(url.password);
  const scratchUrl = withDatabase(url, scratch);

  const admin = drillPool(withDatabase(url, "postgres"));
  const dir = mkdtempSync(path.join(tmpdir(), "restore-drill-"));
  let created = false;
  let dropped = false;
  let finished = false;
  try {
    const started = clock();
    const server = await admin.query<{ v: string }>("SELECT current_setting('server_version_num') AS v").catch((error: unknown) => {
      throw new RestoreDrillError(`cannot reach the source server: ${scrub(error instanceof Error ? error.message : "unknown error", password)}`);
    });
    const serverMajor = Math.floor(Number(server.rows[0]!.v) / 10_000);
    const version = await run([...tool(client, "pg_dump"), "--version"], connectionEnv(url, source));
    const clientMajor = Number(/(\d+)(?:\.\d+)+/.exec(version.stdout)?.[1] ?? NaN);
    if (version.code !== 0 || !Number.isInteger(clientMajor)) throw new RestoreDrillError(`pg_dump --version failed: ${scrub(version.stderr, password) || `exit ${version.code}`}`);
    if (clientMajor < serverMajor) throw new RestoreDrillError(`pg_dump ${clientMajor} is older than the server (${serverMajor}); use client tools at or above the server's major version`);
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [scratch]);
    if (exists.rowCount) throw new RestoreDrillError("the scratch database already exists; choose a new name");

    // The dump tool must see the source this drill checked, on the same server instance.
    const sourceIdentity = await ownIdentity(admin, source);
    if (!sourceIdentity) throw new RestoreDrillError("the source database is not on the server");
    if (await toolIdentity(client, url, source, password) !== sourceIdentity) {
      throw new RestoreDrillError("the dump tool does not see the source database this drill checked; refusing before the dump");
    }
    const archive = path.join(dir, "drill.dump");
    const dumpArgs = ["--format=custom", "--no-owner", "--no-privileges"];
    const dumpStarted = clock();
    const dumped = client.kind === "exec"
      ? await run([...tool(client, "pg_dump"), ...dumpArgs, "--username", client.user, "--dbname", source], connectionEnv(url, source), { toFile: archive })
      : await run([...tool(client, "pg_dump"), ...dumpArgs], connectionEnv(url, source), { toFile: archive });
    const dumpEnded = clock();
    if (dumped.code !== 0) throw new RestoreDrillError(`pg_dump failed: ${scrub(dumped.stderr, password) || `exit ${dumped.code}`}`);
    const bytes = statSync(archive).size;

    await admin.query(`CREATE DATABASE ${ident(scratch)} TEMPLATE template0`);
    created = true;
    // A fresh random marker on the new scratch database: the restore tool must see exactly this database, or nothing is restored.
    await admin.query(`COMMENT ON DATABASE ${ident(scratch)} IS 'studenthub restore drill ${randomBytes(16).toString("hex")}'`);
    const scratchIdentity = await ownIdentity(admin, scratch);
    if (!scratchIdentity || await toolIdentity(client, url, scratch, password) !== scratchIdentity) {
      throw new RestoreDrillError("the restore tool does not see the scratch database this drill created; refusing before the restore");
    }
    const restoreArgs = ["--exit-on-error", "--no-owner", "--no-privileges"];
    const restoreStarted = clock();
    const restored = client.kind === "exec"
      ? await run([...tool(client, "pg_restore"), ...restoreArgs, "--username", client.user, "--dbname", scratch], connectionEnv(url, scratch), { fromFile: archive })
      : await run([...tool(client, "pg_restore"), ...restoreArgs, "--dbname", scratch, archive], connectionEnv(url, scratch));
    const restoreEnded = clock();
    if (restored.code !== 0) throw new RestoreDrillError(`pg_restore failed: ${scrub(restored.stderr, password) || `exit ${restored.code}`}`);

    if (options.afterRestore) await options.afterRestore(scratchUrl);
    const check = await checkRestore(options.sourceUrl, scratchUrl, { scratchSuffix: SCRATCH_SUFFIX, now: clock });
    const checksums = await compareKeyTables(options.sourceUrl, scratchUrl, keyTables);
    const ok = check.ok && checksums.every((c) => c.present && c.matches);
    finished = true;
    if (!options.keepScratch) { await dropScratch(admin, scratch); dropped = true; }
    return {
      ok, startedAt: started.toISOString(), endedAt: clock().toISOString(),
      dump: { seconds: seconds(dumpStarted, dumpEnded), bytes, clientMajor, serverMajor },
      restore: { seconds: seconds(restoreStarted, restoreEnded) },
      check, checksums, scratchDropped: dropped,
    };
  } finally {
    try {
      // A drill that failed before its report never leaves its scratch database behind, even with keepScratch.
      if (created && !dropped && !finished) await dropScratch(admin, scratch);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await admin.end();
    }
  }
}

async function dropScratch(admin: pg.Pool, scratch: string): Promise<void> {
  // A closed pool's sessions can still be leaving (pg-pool's end() resolves first): give them up to 2 s before FORCE ends them.
  for (let i = 0; i < 40; i++) {
    const { rows: [left] } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [scratch]);
    if (!left!.n) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await admin.query(`DROP DATABASE IF EXISTS ${ident(scratch)} WITH (FORCE)`);
}

/** Row count and a whole-table checksum on each side; the report keeps only whether they match. */
async function compareKeyTables(sourceUrl: string, scratchUrl: string, tables: readonly string[]): Promise<ChecksumCheck[]> {
  const sourcePool = drillPool(sourceUrl, { options: "-c default_transaction_read_only=on" });
  const scratchPool = drillPool(scratchUrl);
  try {
    const out: ChecksumCheck[] = [];
    for (const table of tables) {
      const [a, b] = await Promise.all([digest(sourcePool, table), digest(scratchPool, table)]);
      out.push({ table, present: a !== undefined && b !== undefined, rows: a?.rows ?? -1, matches: a !== undefined && b !== undefined && a.rows === b.rows && a.hash === b.hash });
    }
    return out;
  } finally {
    await Promise.allSettled([sourcePool.end(), scratchPool.end()]);
  }
}

async function digest(pool: pg.Pool, table: string): Promise<{ rows: number; hash: string } | undefined> {
  const present = await pool.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 AND table_type = 'BASE TABLE'", [table]);
  if (!present.rowCount) return undefined;
  const { rows: [row] } = await pool.query<{ n: string; h: string | null }>(`SELECT count(*)::text AS n, md5(string_agg(t::text, E'\\n' ORDER BY t::text)) AS h FROM public.${ident(table)} t`);
  return { rows: Number(row!.n), hash: row!.h ?? "" };
}

export function formatRestoreDrillSummary(report: RestoreDrillReport): string {
  const counts = report.check.tables.filter((t) => !t.matches).length;
  const sums = report.checksums.filter((c) => !c.present || !c.matches).map((c) => c.table);
  return `restore drill ${report.ok ? "PASS" : "FAIL"}: dump ${report.dump.seconds.toFixed(3)}s (${report.dump.bytes} bytes, pg_dump ${report.dump.clientMajor} on server ${report.dump.serverMajor}), restore ${report.restore.seconds.toFixed(3)}s, check ${report.check.ok ? "PASS" : "FAIL"} (${report.check.tables.length} tables, ${counts} count differences), key-table checksums ${sums.length ? `differ: ${sums.join(", ")}` : `match (${report.checksums.length})`}`;
}
