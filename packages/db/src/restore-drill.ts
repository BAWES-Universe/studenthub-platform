import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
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
  /** For tests only: runs after the restore and before the comparison, with the scratch database's URL and this run's application name. */
  readonly afterRestore?: (scratchUrl: string, applicationName: string) => Promise<void>;
  /** For tests only: the file the dump is written to (default: a file in the drill's own temporary directory). */
  readonly archiveFile?: string;
  /** The directory the run's temporary archive folder is made in (default: the OS temp directory on the host running the drill). */
  readonly tmpRoot?: string;
  /** For tests only: runs on the create-and-mark session after the scratch database is marked, before the lock is released. */
  readonly afterMark?: (applicationName: string) => Promise<void>;
  /**
   * Called once, before any database work, with this run's opaque id, application name, scratch name and the exact
   * archive path, so an interrupted run can be reconciled (reconcileRestoreDrill) from what was recorded here.
   */
  readonly onStart?: (start: DrillStart) => void;
}

/** What a run records before it starts: everything reconcileRestoreDrill needs to prove what this run owns. */
export interface DrillStart { readonly runId: string; readonly applicationName: string; readonly scratchName: string; readonly archiveFile: string; readonly archiveDir: string }

export interface ChecksumCheck { readonly table: string; readonly present: boolean; readonly rows: number; readonly matches: boolean }
export interface RestoreDrillReport {
  readonly ok: boolean;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly dump: { readonly seconds: number; readonly bytes: number; readonly clientMajor: number; readonly serverMajor: number };
  readonly restore: { readonly seconds: number };
  readonly check: RestoreCheckReport;
  readonly checksums: readonly ChecksumCheck[];
  /** The comparison found no difference (the drill's verdict on the copy). */
  readonly verified: boolean;
  /** This run's opaque id (16 hex); its application name, archive folder and scratch marker all carry it. */
  readonly runId: string;
  /** This run's application name (`studenthub_restore_drill_<run id>`): every session and tool of the run carries it. */
  readonly applicationName: string;
  /** What the drill cleaned up, apart from the verdict: `ok` also needs the cleanup to have succeeded. */
  readonly cleanup: DrillCleanup;
}
/** The scratch database: dropped, kept (--keep, after a finished comparison), never created, or not dropped (a failure, named). The archive: removed or not. */
export interface DrillCleanup { readonly scratch: "dropped" | "kept" | "not_created" | "drop_failed"; readonly archive: "removed" | "remove_failed" }

/**
 * A failure before the comparison ends (a refused target, a tool that failed): named, never with a secret. `cleanup`,
 * once the drill has cleaned up after it, says what was dropped and removed.
 */
export class RestoreDrillError extends Error { cleanup?: DrillCleanup; applicationName?: string; runId?: string }

const RUN_ID = /^[0-9a-f]{16}$/;
const APP_PREFIX = "studenthub_restore_drill_";
const ARCHIVE_PREFIX = "restore-drill-";
/** A scratch database name the drill may create or reconcile: plain, lower-case, ending in _restore_check. */
function checkScratchName(scratch: string): void {
  if (!NAME.test(scratch) || !scratch.endsWith(SCRATCH_SUFFIX)) throw new RestoreDrillError(`the scratch database name must be a plain lower-case name ending in ${SCRATCH_SUFFIX}`);
}
/**
 * A pool client checked out for a guarded step (the advisory lock and the queries it guards run on it). A checked-out
 * client is not covered by its pool's error listener, so it gets its own until release: a reset of that session (the
 * server ending it, a dropped connection) becomes a failed query, and cleanup still runs, instead of an uncaught error
 * that ends the process. A client that saw an error is destroyed on release rather than returned to the pool.
 */
async function guardedSession(pool: pg.Pool): Promise<{ client: pg.PoolClient; release: () => void }> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => { broken = error; };
  client.on("error", onError);
  return { client, release: () => { client.off("error", onError); client.release(broken ?? false); } };
}
/** The comment a run puts on the scratch database it created: the only ownership evidence reconcileRestoreDrill accepts. */
/**
 * The advisory lock both the drill's create-and-mark step and reconcile take on a scratch name (class key below, name
 * hashed), on the server's postgres database, so two reconciles, or a reconcile and a new drill, cannot interleave on
 * one name. It does not cover someone dropping and recreating the database by hand under the same name.
 */
export const SCRATCH_LOCK_CLASS = 0x58344452;
async function tryScratchLock(session: pg.PoolClient, scratch: string): Promise<boolean> {
  const { rows: [row] } = await session.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok", [SCRATCH_LOCK_CLASS, scratch]);
  return row!.ok;
}
async function releaseScratchLock(session: pg.PoolClient, scratch: string): Promise<void> {
  await session.query("SELECT pg_advisory_unlock($1, hashtext($2))", [SCRATCH_LOCK_CLASS, scratch]);
}
function ownerMarker(runId: string): string { return `studenthub restore drill run ${runId} `; }

/**
 * The source URL with any application_name removed: pg lets a URL's application_name win over the pool's own, which
 * would hide the run's sessions under another name.
 */
function parse(url: string): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new RestoreDrillError("the source must be a connection URL"); }
  parsed.searchParams.delete("application_name");
  return parsed;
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
 * Every pool the drill opens: named with the run's own application name (studenthub_restore_drill_<id>) and with an error listener, so an idle
 * client the server ends (a scratch drop racing a closing pool, an operator's terminate) is dropped by the pool instead
 * of raising an uncaught error.
 */
function drillPool(connectionString: string, app: string, extra: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 1, application_name: app, ...extra });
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

/** The client tools' environment in local mode (exported so the suite can check it in any client mode). */
export function connectionEnv(url: URL, database: string, app: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PG")) delete env[key];
  // The same server the drill's own pools reach: a ?host= (or ?port=) in the URL overrides its authority, as pg does.
  env.PGHOST = url.searchParams.get("host") || url.hostname.replace(/^\[|\]$/g, "") || "localhost";
  const port = url.searchParams.get("port") || url.port;
  if (port) env.PGPORT = port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGDATABASE = database;
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  env.PGAPPNAME = app;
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
    // With an output file, the result waits for the file to be fully written as well as for the tool to exit. A write
    // that fails (ENOSPC, EFBIG, ...) stops draining the tool's output, so the tool is killed and its streams closed, and
    // the run fails with the write error: a clean exit afterwards never makes it a success.
    let writeError: string | undefined;
    const written = io.toFile ? new Promise<void>((ok) => {
      const file = createWriteStream(io.toFile!);
      file.on("finish", ok);
      file.on("error", (error: NodeJS.ErrnoException) => {
        writeError = `writing the archive failed (${error.code ?? "error"})`;
        child.stdout!.unpipe(file);
        child.kill("SIGKILL");
        child.stdout!.destroy(); child.stderr!.destroy(); child.stdin?.destroy();
        ok();
      });
      child.stdout!.pipe(file);
    }) : Promise.resolve();
    if (!io.toFile) child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 8_192) stderr += chunk.toString(); });
    // With an input file, its stream is kept and destroyed when the tool closes or fails (a tool that exits early would
    // otherwise leave the file open), and the result waits for the stream to close.
    const input = io.fromFile ? createReadStream(io.fromFile) : undefined;
    const inputClosed = input ? new Promise<void>((ok) => input.once("close", () => ok())) : Promise.resolve();
    if (input) {
      input.on("error", () => child.stdin!.destroy());
      child.stdin!.on("error", () => undefined);
      input.pipe(child.stdin!);
    }
    const finish = (result: Run) => { input?.destroy(); void Promise.all([written, inputClosed]).then(() => done(result)); };
    child.on("error", (error) => finish({ code: null, stdout, stderr: error.message }));
    child.on("close", (code) => { void written.then(() => finish(writeError ? { code: null, stdout, stderr: writeError } : { code, stdout, stderr })); });
  });
}

/**
 * The --dbname value for exec mode: a conninfo string with the database and the run's application name, since a
 * container exec does not forward the caller's PGAPPNAME. It never holds a password. Both parts are checked names.
 */
function execDbname(database: string, app: string): string { return `dbname=${conninfoValue(database)} application_name=${app}`; }
/** A conninfo value in single quotes, with backslash and single quote escaped, so any database name (spaces included) survives. */
export function conninfoValue(value: string): string { return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`; }

function tool(client: DrillClient, name: "pg_dump" | "pg_restore" | "psql"): string[] {
  if (client.kind === "exec") return [...client.prefix, name];
  return [client.bin ? path.join(client.bin, name) : name];
}

/** Dumps, restores into a fresh scratch database, times both, and compares; the report says ok only when nothing differs. */
/** Server instance, database oid and name, and the database's comment: what both sides must agree on. */
// Hashed on the server, so the value has no whitespace that psql's output handling could change (a comment ending in
// spaces would otherwise compare unequal).
const IDENTITY_SQL = "SELECT md5(d.datname || '|' || d.oid::text || '|' || extract(epoch FROM pg_postmaster_start_time())::text || '|' || coalesce(shobj_description(d.oid, 'pg_database'), '')) AS identity FROM pg_database d WHERE d.datname = ";

/** The identity of `database` through the tools' own connection (psql run the way the dump or restore runs). */
async function toolIdentity(client: DrillClient, url: URL, database: string, password: string, app: string): Promise<string> {
  const args = ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", `${IDENTITY_SQL}current_database()`];
  const result = client.kind === "exec"
    ? await run([...tool(client, "psql"), ...args, "--username", client.user, "--dbname", execDbname(database, app)], connectionEnv(url, database, app))
    : await run([...tool(client, "psql"), ...args], connectionEnv(url, database, app));
  if (result.code !== 0) throw new RestoreDrillError(`psql failed: ${scrub(result.stderr, password) || `exit ${result.code}`}`);
  // Only psql's record terminator is removed; the value itself is a hex digest.
  return result.stdout.replace(/\r?\n$/, "");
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
  checkScratchName(scratch);
  if (scratch === source) throw new RestoreDrillError("the scratch database must differ from the source");
  if (client.kind === "exec" && (client.prefix.length === 0 || !client.user)) throw new RestoreDrillError("exec mode needs a command prefix and a database user");
  const keyTables = [...(options.keyTables ?? DEFAULT_KEY_TABLES)];
  for (const table of keyTables) if (!NAME.test(table)) throw new RestoreDrillError(`not a plain table name: ${table}`);
  const password = decodeURIComponent(url.password);
  const scratchUrl = withDatabase(url, scratch);

  const runId = randomBytes(8).toString("hex");
  const app = `${APP_PREFIX}${runId}`;
  const dir = mkdtempSync(path.join(options.tmpRoot ?? tmpdir(), `${ARCHIVE_PREFIX}${runId}-`));
  const archive = options.archiveFile ?? path.join(dir, "drill.dump");
  try { options.onStart?.({ runId, applicationName: app, scratchName: scratch, archiveFile: archive, archiveDir: dir }); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  const admin = drillPool(withDatabase(url, "postgres"), app);
  let created = false;
  let finished = false;
  let report: Omit<RestoreDrillReport, "ok" | "cleanup"> | undefined;
  let failure: unknown;
  try {
    const started = clock();
    const server = await admin.query<{ v: string }>("SELECT current_setting('server_version_num') AS v").catch((error: unknown) => {
      throw new RestoreDrillError(`cannot reach the source server: ${scrub(error instanceof Error ? error.message : "unknown error", password)}`);
    });
    const serverMajor = Math.floor(Number(server.rows[0]!.v) / 10_000);
    const version = await run([...tool(client, "pg_dump"), "--version"], connectionEnv(url, source, app));
    const clientMajor = Number(/(\d+)(?:\.\d+)+/.exec(version.stdout)?.[1] ?? NaN);
    if (version.code !== 0 || !Number.isInteger(clientMajor)) throw new RestoreDrillError(`pg_dump --version failed: ${scrub(version.stderr, password) || `exit ${version.code}`}`);
    if (clientMajor < serverMajor) throw new RestoreDrillError(`pg_dump ${clientMajor} is older than the server (${serverMajor}); use client tools at or above the server's major version`);
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [scratch]);
    if (exists.rowCount) throw new RestoreDrillError("the scratch database already exists; choose a new name");

    // The dump tool must see the source this drill checked, on the same server instance.
    const sourceIdentity = await ownIdentity(admin, source);
    if (!sourceIdentity) throw new RestoreDrillError("the source database is not on the server");
    if (await toolIdentity(client, url, source, password, app) !== sourceIdentity) {
      throw new RestoreDrillError("the dump tool does not see the source database this drill checked; refusing before the dump");
    }
    const dumpArgs = ["--format=custom", "--no-owner", "--no-privileges"];
    const dumpStarted = clock();
    const dumped = client.kind === "exec"
      ? await run([...tool(client, "pg_dump"), ...dumpArgs, "--username", client.user, "--dbname", execDbname(source, app)], connectionEnv(url, source, app), { toFile: archive })
      : await run([...tool(client, "pg_dump"), ...dumpArgs], connectionEnv(url, source, app), { toFile: archive });
    const dumpEnded = clock();
    if (dumped.code !== 0) throw new RestoreDrillError(`pg_dump failed: ${scrub(dumped.stderr, password) || `exit ${dumped.code}`}`);
    const bytes = statSync(archive).size;

    // Create and mark under the scratch-name lock, on one session, so no reconcile can act on the name in between.
    const { client: session, release } = await guardedSession(admin);
    try {
      if (!await tryScratchLock(session, scratch)) throw new RestoreDrillError("another restore drill or reconcile is using this scratch name; try again or choose a new name");
      try {
        await session.query(`CREATE DATABASE ${ident(scratch)} TEMPLATE template0`);
        created = true;
    // A fresh marker on the new scratch database, carrying the run id and a random part: the restore tool must see exactly
    // this database, or nothing is restored, and it is the run's evidence of ownership for reconcileRestoreDrill.
        await session.query(`COMMENT ON DATABASE ${ident(scratch)} IS '${ownerMarker(runId)}${randomBytes(16).toString("hex")}'`);
        if (options.afterMark) await options.afterMark(app);
      } finally { await releaseScratchLock(session, scratch).catch(() => undefined); }
    } finally { release(); }
    const scratchIdentity = await ownIdentity(admin, scratch);
    if (!scratchIdentity || await toolIdentity(client, url, scratch, password, app) !== scratchIdentity) {
      throw new RestoreDrillError("the restore tool does not see the scratch database this drill created; refusing before the restore");
    }
    const restoreArgs = ["--exit-on-error", "--no-owner", "--no-privileges"];
    const restoreStarted = clock();
    const restored = client.kind === "exec"
      ? await run([...tool(client, "pg_restore"), ...restoreArgs, "--username", client.user, "--dbname", execDbname(scratch, app)], connectionEnv(url, scratch, app), { fromFile: archive })
      : await run([...tool(client, "pg_restore"), ...restoreArgs, "--dbname", scratch, archive], connectionEnv(url, scratch, app));
    const restoreEnded = clock();
    if (restored.code !== 0) throw new RestoreDrillError(`pg_restore failed: ${scrub(restored.stderr, password) || `exit ${restored.code}`}`);

    if (options.afterRestore) await options.afterRestore(scratchUrl, app);
    const check = await checkRestore(url.toString(), scratchUrl, { scratchSuffix: SCRATCH_SUFFIX, now: clock, applicationName: app });
    const checksums = await compareKeyTables(url.toString(), scratchUrl, keyTables, app);
    const verified = check.ok && checksums.every((c) => c.present && c.matches);
    finished = true;
    report = {
      verified, runId, applicationName: app, startedAt: started.toISOString(), endedAt: clock().toISOString(),
      dump: { seconds: seconds(dumpStarted, dumpEnded), bytes, clientMajor, serverMajor },
      restore: { seconds: seconds(restoreStarted, restoreEnded) },
      check, checksums,
    };
  } catch (error) {
    failure = error;
  }
  // Cleanup always runs and is reported apart from the verdict. A drill that failed before its comparison finished
  // never keeps its scratch database, even with keepScratch.
  let scratchState: DrillCleanup["scratch"] = created ? "dropped" : "not_created";
  if (created && options.keepScratch && finished) scratchState = "kept";
  else if (created) {
    try { await dropScratch(admin, scratch); } catch { scratchState = "drop_failed"; }
  }
  let archiveState: DrillCleanup["archive"] = "removed";
  try { rmSync(dir, { recursive: true, force: true }); } catch { archiveState = "remove_failed"; }
  await admin.end().catch(() => undefined);
  const cleanup: DrillCleanup = { scratch: scratchState, archive: archiveState };
  if (failure !== undefined || !report) {
    const error = failure instanceof RestoreDrillError ? failure
      : new RestoreDrillError(`the drill failed: ${scrub(failure instanceof Error ? failure.message : "unknown error", password)}`);
    error.cleanup = cleanup;
    error.applicationName = app;
    error.runId = runId;
    throw error;
  }
  const cleanupOk = scratchState !== "drop_failed" && archiveState === "removed";
  return { ...report, ok: report.verified && cleanupOk, cleanup };
}

export interface ReconcileOptions {
  /** A connection URL on the drill's server (only its server and credentials are used). */
  readonly sourceUrl: string;
  /** The run id the interrupted run recorded at its start. */
  readonly runId: string;
  /** The scratch name that run was given. */
  readonly scratchName: string;
  /** Where that run made its archive folder (default: the OS temp directory on this host). */
  readonly tmpRoot?: string;
  /** For tests only: runs on the reconcile session right after it takes the scratch-name lock. */
  readonly afterLock?: () => Promise<void>;
}
/**
 * What reconciling found and did. A scratch database is dropped only when it carries this run's own marker, is still
 * the same database (oid and marker) right before the drop, and has no other session: the drop is plain, never FORCE.
 * One that is missing the marker (another run's, one that existed before the run and was refused, or one the run
 * created but stopped before marking) is `not_owned` and left alone. `drop_blocked` means another session holds it;
 * `changed` means it was replaced between the check and the drop (by oid and marker; a manual drop and recreate under
 * the same name between that re-read and the DROP stays outside this guarantee); `locked` means another reconcile or a
 * drill creating that name holds the scratch-name lock; `unchecked` means the server step failed (see
 * `errors`). The host's archive folders are handled even when the server step fails.
 */
export interface ReconcileReport {
  readonly runId: string;
  /** Sessions with the run's exact application name: ended (terminated and confirmed gone) and still left. */
  readonly sessions: { readonly ended: number; readonly left: number } | "unchecked";
  readonly scratch: "dropped" | "not_found" | "not_owned" | "drop_blocked" | "changed" | "locked" | "unchecked";
  /** The run's archive folders on this host: removed, and ones that could not be removed. */
  readonly archive: { readonly removed: number; readonly failed: number } | "unchecked";
  /** Named failures, never with a secret. */
  readonly errors: readonly string[];
}

/**
 * Cleans up after an interrupted drill, only from evidence that run left: sessions with its exact application name,
 * the scratch database only if its comment carries the run's marker, and archive folders named for the run id. Run
 * it only after the drill's own process has exited. The server step and the host step fail apart, and both outcomes
 * are reported.
 */
export async function reconcileRestoreDrill(options: ReconcileOptions): Promise<ReconcileReport> {
  const url = parse(options.sourceUrl);
  const runId = options.runId;
  const scratch = options.scratchName;
  if (!RUN_ID.test(runId)) throw new RestoreDrillError("the run id must be the 16 hex characters the drill printed at its start");
  checkScratchName(scratch);
  const password = decodeURIComponent(url.password);
  const app = `${APP_PREFIX}${runId}`;
  const errors: string[] = [];
  let sessions: ReconcileReport["sessions"] = "unchecked";
  let scratchState: ReconcileReport["scratch"] = "unchecked";
  const admin = drillPool(withDatabase(url, "postgres"), `${APP_PREFIX}reconcile`);
  try {
    await admin.query("SELECT 1").catch((error: unknown) => {
      throw new RestoreDrillError(`cannot reach the server: ${scrub(error instanceof Error ? error.message : "unknown error", password)}`);
    });
    sessions = await endRunSessions(admin, app);
    if (sessions.left) errors.push(`${sessions.left} session(s) named ${app} did not end`);
    // The ownership check and the drop run under the scratch-name lock, on one session: a second reconcile or a new
    // drill on the same name waits its turn (reported as `locked` here) instead of interleaving.
    const { client: session, release } = await guardedSession(admin);
    try {
      if (!await tryScratchLock(session, scratch)) scratchState = "locked";
      else {
        try {
          if (options.afterLock) await options.afterLock();
          const marked = await scratchMarker(session, scratch);
          if (!marked) scratchState = "not_found";
          else if (!marked.marker?.startsWith(ownerMarker(runId))) scratchState = "not_owned";
          else scratchState = await dropOwnedScratch(session, scratch, marked);
        } finally { await releaseScratchLock(session, scratch).catch(() => undefined); }
      }
    } finally { release(); }
  } catch (error) {
    errors.push(error instanceof RestoreDrillError ? error.message : `the server step failed: ${scrub(error instanceof Error ? error.message : "unknown error", password)}`);
  } finally {
    await admin.end().catch(() => undefined);
  }
  let archive: ReconcileReport["archive"] = "unchecked";
  try {
    const root = options.tmpRoot ?? tmpdir();
    const dirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith(`${ARCHIVE_PREFIX}${runId}-`));
    let removed = 0;
    for (const entry of dirs) {
      try { rmSync(path.join(root, entry.name), { recursive: true, force: true }); removed++; } catch { /* counted below */ }
    }
    archive = { removed, failed: dirs.length - removed };
    if (archive.failed) errors.push(`${archive.failed} archive folder(s) could not be removed`);
  } catch (error) {
    errors.push(`the archive step failed: ${error instanceof Error ? (error as NodeJS.ErrnoException).code ?? "error" : "error"}`);
  }
  return { runId, sessions, scratch: scratchState, archive, errors };
}

/** Terminates the sessions with exactly this application name and counts only those confirmed gone. */
async function endRunSessions(admin: pg.Pool, app: string): Promise<{ ended: number; left: number }> {
  const { rows } = await admin.query<{ pid: number; ok: boolean }>("SELECT pid, pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [app]);
  const signalled = rows.filter((r) => r.ok).map((r) => r.pid);
  let present: number[] = signalled;
  for (let i = 0; i < 40 && present.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    present = (await admin.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])", [signalled])).rows.map((r) => r.pid);
  }
  const { rows: [still] } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [app]);
  return { ended: signalled.length - present.length, left: still!.n };
}

async function scratchMarker(admin: pg.Pool | pg.PoolClient, scratch: string): Promise<{ oid: string; marker: string | null } | undefined> {
  const { rows: [db] } = await admin.query<{ oid: string; marker: string | null }>("SELECT oid::text AS oid, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1", [scratch]);
  return db;
}

/** Drops a scratch database this run owns: still the same one (oid and marker) right before, with a plain DROP that any other session blocks. */
async function dropOwnedScratch(admin: pg.Pool | pg.PoolClient, scratch: string, owned: { oid: string; marker: string | null }): Promise<"dropped" | "drop_blocked" | "changed"> {
  const now = await scratchMarker(admin, scratch);
  if (!now || now.oid !== owned.oid || now.marker !== owned.marker) return "changed";
  try {
    await admin.query(`DROP DATABASE ${ident(scratch)}`);
    return "dropped";
  } catch (error) {
    if ((error as { code?: string }).code === "55006") return "drop_blocked";
    throw error;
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
async function compareKeyTables(sourceUrl: string, scratchUrl: string, tables: readonly string[], app: string): Promise<ChecksumCheck[]> {
  const sourcePool = drillPool(sourceUrl, app, { options: "-c default_transaction_read_only=on" });
  const scratchPool = drillPool(scratchUrl, app);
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
  // A multiset hash: the sums of the two 64-bit halves of each row's md5, so no single value holds the whole table and
  // row order does not matter, while a changed, missing or duplicated row changes the sums.
  const { rows: [row] } = await pool.query<{ n: string; h: string | null }>(`SELECT count(*)::text AS n, sum(('x' || substr(r.h, 1, 16))::bit(64)::bigint::numeric)::text || ':' || sum(('x' || substr(r.h, 17, 16))::bit(64)::bigint::numeric)::text AS h FROM (SELECT md5(t::text) AS h FROM public.${ident(table)} t) r`);
  return { rows: Number(row!.n), hash: row!.h ?? "" };
}

export function formatRestoreDrillSummary(report: RestoreDrillReport): string {
  const counts = report.check.tables.filter((t) => !t.matches).length;
  const sums = report.checksums.filter((c) => !c.present || !c.matches).map((c) => c.table);
  return `restore drill ${report.ok ? "PASS" : "FAIL"} (${report.applicationName}): dump ${report.dump.seconds.toFixed(3)}s (${report.dump.bytes} bytes, pg_dump ${report.dump.clientMajor} on server ${report.dump.serverMajor}), restore ${report.restore.seconds.toFixed(3)}s, check ${report.check.ok ? "PASS" : "FAIL"} (${report.check.tables.length} tables, ${counts} count differences), key-table checksums ${sums.length ? `differ: ${sums.join(", ")}` : `match (${report.checksums.length})`}; cleanup: scratch ${report.cleanup.scratch}, archive ${report.cleanup.archive}`;
}
