import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import pg from "pg";

// For mutation harnesses that run an acceptance suite in a child `node --test`: the harness, not the child, owns each
// run's database. It picks the exact name before it spawns and hands it to the suite in ACCEPTANCE_RUN_DATABASE (the
// suite passes it to helpers/isolated-import-database). The runner starts in a process group of its own, so on a
// timeout the whole tree (the runner and any test worker it left behind) is killed and reaped. Then that one database
// is dropped by its exact name, whatever happened in the run. Nothing is swept by prefix.

const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** A fresh name for one run: `<prefix><label>_h<harness pid>_<12 hex>`, as the isolation helper accepts it. */
export function runDatabaseName(prefix, label) {
  const name = `${prefix}${label}_h${process.pid}_${randomBytes(6).toString("hex")}`;
  if (!NAME.test(name)) throw new Error(`run database name is not valid: ${name}`);
  return name;
}

/** The live (non-zombie) members of a process group. On Linux this reads /proc; elsewhere it falls back to kill(-pgid, 0). */
function groupMembers(pgid) {
  if (existsSync("/proc/self/stat")) {
    const alive = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat;
      try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; } // gone meanwhile
      // Fields after the command, which is in parentheses and may hold spaces: state, ppid, pgrp, ...
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === pgid && state !== "Z" && state !== "X") alive.push(Number(entry));
    }
    return alive;
  }
  try { process.kill(-pgid, 0); return [pgid]; } catch (error) { if (error.code === "ESRCH") return []; throw error; }
}

/** Kills every process of the group and waits until none is left; throws if one survives ten seconds. */
export async function reapGroup(pgid) {
  for (const deadline = Date.now() + 10_000; ;) {
    try { process.kill(-pgid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const left = groupMembers(pgid);
    if (!left.length) return;
    if (Date.now() > deadline) throw new Error(`process group ${pgid} still has ${left.join(", ")} after SIGKILL`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Runs `args` under the current node in a process group of its own. On a timeout the group is killed; either way the
 * group is reaped before this resolves. The result has spawnSync's shape (error, signal, status, stdout, stderr); a
 * timeout sets `error` (ETIMEDOUT), so it never counts as a kill.
 */
export function runGroup(args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false, spawnError;
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } }, timeoutMs);
    child.on("error", (error) => { spawnError = error; });
    // 'close' waits for the pipes too, so a worker that still holds them keeps the run open until the timeout kills it.
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const done = () => resolve({ error: spawnError ?? (timedOut ? Object.assign(new Error(`timed out after ${timeoutMs} ms`), { code: "ETIMEDOUT" }) : undefined),
        signal: timedOut ? (signal ?? "SIGKILL") : signal, status, stdout, stderr, timedOut });
      if (child.pid === undefined) return done();
      reapGroup(child.pid).then(done, reject);
    });
  });
}

/** An admin connection on the DATABASE_URL server, in its `postgres` database. */
function admin() {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = "/postgres";
  // connectionTimeoutMillis bounds the connect and query_timeout bounds each query on this side; statement_timeout only
  // asks the server, which a hung connection never answers.
  return new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000, statement_timeout: 30_000 });
}
/** Ends the client within five seconds; if its end() has not settled by then, the socket is destroyed. */
async function endWithin(client) {
  let timer;
  const settled = await Promise.race([
    client.end().then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
  ]);
  clearTimeout(timer);
  if (!settled) client.connection?.stream?.destroy();
}
export async function databaseExists(name) {
  const client = admin();
  await client.connect();
  try { return (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount === 1; } finally { await endWithin(client); }
}

/** Backends on the database itself, or actively running exactly `CREATE DATABASE "<name>"` (nothing after the quote). */
export const BACKENDS_OF = `SELECT pid FROM pg_stat_activity
  WHERE pid <> pg_backend_pid()
    AND (datname = $1 OR (state = 'active' AND strpos(query, $2) = 1 AND length(rtrim(query, ' ;')) = length($2)))`;

/**
 * Drops exactly `name`. A CREATE DATABASE for it that a killed client sent may still be running on the server and
 * could commit after a plain DROP, so every backend on that database or running that CREATE is ended first, until
 * none is left; then the database is dropped and checked gone.
 */
export async function dropRunDatabase(name) {
  if (!NAME.test(name)) throw new Error(`run database name is not valid: ${name}`);
  const client = admin();
  await client.connect();
  try {
    // The literal statement isolated-import-database sends. Compared with strpos (never LIKE, where `_` is a wildcard)
    // and only on active backends, so an idle session whose last query named this database is left alone.
    const creating = `CREATE DATABASE "${name}"`;
    for (const deadline = Date.now() + 10_000; ;) {
      const { rows } = await client.query(BACKENDS_OF, [name, creating]);
      if (!rows.length) break;
      if (Date.now() > deadline) throw new Error(`backends of ${name} did not end: ${rows.map((r) => r.pid).join(", ")}`);
      await client.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [rows.map((r) => r.pid)]);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    if ((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) throw new Error(`${name} still exists after the drop`);
  } finally { await endWithin(client); }
}

/**
 * One owned run of an acceptance suite: a fresh database name, the child run in its own process group, and in finally
 * the exact drop. The result carries the name it used. A failed cleanup fails the harness.
 */
export async function ownedRun({ prefix, label, args, timeoutMs }) {
  const database = runDatabaseName(prefix, label);
  let result;
  try {
    result = await runGroup(args, { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, timeoutMs);
  } finally {
    await dropRunDatabase(database);
  }
  return { ...result, database };
}
