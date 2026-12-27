import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

/**
 * For a runner started by a supervisor such as comms-close-control.mjs: the exact database name the supervisor picked
 * (COMMS_BROWSER_RUN_DATABASE) and a callback that records positive evidence of ownership once this run's CREATE DATABASE
 * has committed (it writes the name to the new file COMMS_BROWSER_RUN_DATABASE_OWNED). The supervisor drops the database
 * only with that evidence. Without a supervisor both are undefined and the runner names its own database as before.
 * Spread the result after the prefix: isolatedImportDatabase(base, label, cleanup, prefix, ...supervisedRunDatabase()).
 */
export function supervisedRunDatabase(env: NodeJS.ProcessEnv = process.env): [given?: string, created?: (name: string) => void] {
  const given = env.COMMS_BROWSER_RUN_DATABASE || undefined;
  const owned = env.COMMS_BROWSER_RUN_DATABASE_OWNED || undefined;
  if (!given) {
    if (owned) throw new Error("COMMS_BROWSER_RUN_DATABASE_OWNED needs COMMS_BROWSER_RUN_DATABASE");
    return [];
  }
  if (!owned) throw new Error("COMMS_BROWSER_RUN_DATABASE needs COMMS_BROWSER_RUN_DATABASE_OWNED");
  // "wx": the file must be new, so evidence left by anything else can never be taken for this run's.
  return [given, (name: string) => { if (name !== given) throw new Error("the created database is not the given one"); writeFileSync(owned, name, { flag: "wx" }); }];
}

/** What a run's record holds: its database's exact name, when its CREATE committed, and whether its own drop succeeded. */
/**
 * What a run's record holds: its database's exact name, when its CREATE committed, and whether the run's own drop was
 * proved. `dropped: false` means only that no drop was proved; it does not guarantee that the database still exists.
 * `handoff: true` means the run could not prove the drop before it exited, and hands the database over by this exact
 * name on the PostgreSQL server `server` names (its system identifier): the next direct run of a runner with the same
 * prefix and output folder, on that same server, honours it (honourHandedOverDatabases), and so can a person, by the
 * steps in the evidence notes. A handover whose server could not be identified (`server: null`) is never honoured
 * automatically.
 */
export interface RunDatabaseRecord { readonly database: string; readonly createdAt: string; readonly dropped?: boolean; readonly handoff?: boolean; readonly server?: string | null }

/** How a run's database ended. Only "none", "dropped", "dropped-late" and "verified-absent" prove nothing is left. */
export type RunDatabaseSettlement =
  | { state: "none" }
  | { state: "dropped" | "dropped-late" | "verified-absent"; database: string }
  | { state: "handed-over"; database: string; reason: string };

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const reason = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0].slice(0, 200);

/** Settles as `work` does, or rejects once `ms` passes; the timer is cleared as soon as the race settles. */
async function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms); })]);
  } finally { clearTimeout(timer); }
}

/**
 * One admin session to the server of `base`, bounded on the client side; `end` never hangs. It connects to the
 * maintenance database `postgres` on that server, as the isolation helper's drop does, so an unavailable base database
 * cannot stop a check or a drop that only needs the server.
 */
async function adminSession<T>(base: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const maintenance = new URL(base);
  maintenance.pathname = "/postgres";
  const client = new pg.Client({ connectionString: maintenance.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  client.on("error", () => undefined);
  await client.connect();
  try { return await run(client); } finally {
    await bounded(client.end(), 5_000, "closing the admin session").catch(() => (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy());
  }
}

/**
 * The identity of the PostgreSQL server of `base`: its cluster's system identifier, which differs between clusters even
 * on the same host and port. Throws if it cannot be read (pg_control_system needs its EXECUTE privilege).
 */
export async function serverIdentity(base: string): Promise<string> {
  return adminSession(base, async (client) => {
    const { rows: [row] } = await client.query<{ id: string | null }>("SELECT CASE WHEN has_function_privilege('pg_control_system()', 'EXECUTE') THEN (SELECT system_identifier::text FROM pg_control_system()) END AS id");
    if (!row?.id || !/^[0-9]{1,20}$/.test(row.id)) throw new Error("the server's system identifier cannot be read");
    return row.id;
  });
}

/** Whether no database of exactly `name` exists on the server of `base` (one catalog read, bounded). */
export async function databaseAbsent(base: string, name: string): Promise<boolean> {
  if (!NAME.test(name)) throw new Error(`run database name is not valid: ${name}`);
  return adminSession(base, async (client) => (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount === 0);
}

/**
 * Honours the handovers that earlier direct runs left in `output`: for every `run-database-*.json` record there that says
 * `handoff: true`, is not marked dropped, was handed over on this same server (its `server` is this server's system
 * identifier), and names a database starting with `<prefix>run_` (the runners' own label), it drops exactly that name (ending
 * its backends first) and checks that it is gone, then rewrites the record with `dropped: true`. Nothing is chosen by
 * prefix alone: a database without such a record is never touched. A record that cannot be read is left as it is. It
 * returns the names it dropped; a drop that fails throws, naming the database, so the run stops before it starts.
 */
export async function honourHandedOverDatabases(output: string, base: string, prefix: string): Promise<string[]> {
  if (!/^[a-z][a-z0-9_]{0,23}$/.test(prefix)) throw new Error("run database prefix is not valid");
  let names: string[];
  try { names = readdirSync(output).filter((file) => /^run-database-[A-Za-z0-9-]{1,40}\.json$/.test(file)).sort(); } catch { return []; }
  const honoured: string[] = [];
  let here: string | undefined; // read once, and only when a record asks for it
  for (const file of names) {
    const at = path.join(output, file);
    let record: RunDatabaseRecord;
    try { record = JSON.parse(readFileSync(at, "utf8")); } catch { continue; }
    if (record?.handoff !== true || record.dropped === true || typeof record.database !== "string") continue;
    const name = record.database;
    if (!NAME.test(name) || !name.startsWith(`${prefix}run_`)) continue; // the runners' label is "run"
    // A handover belongs to the server it was made on: the same output folder may be used against another server.
    if (typeof record.server !== "string") continue;
    here ??= await serverIdentity(base);
    if (record.server !== here) continue;
    try {
      await adminSession(base, async (client) => {
        await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        if ((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) throw new Error("it still exists after the drop");
      });
    } catch (error) { throw new Error(`the handed-over run database ${name} (${file}) could not be dropped: ${reason(error)}`); }
    const temporary = `${at}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...record, dropped: true, handoff: false }) + "\n", { flag: "wx" });
    renameSync(temporary, at);
    honoured.push(name);
  }
  return honoured;
}

/**
 * The run's own record of its database, for recovery after an interrupted run. `onCreated` (pass it to
 * isolatedImportDatabase with `given`) writes `run-database-<tag>.json`, a new file (flag "wx") in the output folder,
 * the moment the run's CREATE DATABASE commits, after any supervisor's ownership evidence. `markDropped` notes that the
 * run's own drop succeeded, and `finish` (a cleanup step that runs after the drop) rewrites the record with
 * `dropped: true` or `false`. A record not marked dropped is the evidence that a database of exactly that name is the
 * run's; a database without one is not provably the run's and is reported, never dropped by its prefix. Nothing is
 * ever removed.
 *
 * The record belongs to this run only once its own exclusive write succeeded: if a file of that name already exists,
 * onCreated throws and `finish` leaves that file alone. `finish` writes a new temporary file and renames it over the
 * record, so an interruption leaves the last readable record, never a truncated one. Use:
 *
 *   const record = recordedRunDatabase(output, TAG);
 *   cleanups.push(() => record.finish());
 *   db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop)), prefix, record.given, record.onCreated);
 *   // after the bounded cleanup, before the report:
 *   const settled = await record.settle(DROP_SETTLE_MS, (name) => databaseAbsent(base, name), () => serverIdentity(base));
 */
export function recordedRunDatabase(output: string, tag: string, env: NodeJS.ProcessEnv = process.env) {
  if (!/^[A-Za-z0-9-]{1,40}$/.test(tag)) throw new Error("run database record: bad tag");
  const [given, supervisedCreated] = supervisedRunDatabase(env);
  const file = path.join(output, `run-database-${tag}.json`);
  let record: RunDatabaseRecord | undefined, dropped = false, handoff = false, pending: Promise<void> | undefined, serverId: string | null = null;
  return {
    given,
    file,
    onCreated(name: string): void {
      supervisedCreated?.(name);
      const candidate: RunDatabaseRecord = { database: name, createdAt: new Date().toISOString() };
      mkdirSync(output, { recursive: true });
      writeFileSync(file, JSON.stringify(candidate) + "\n", { flag: "wx" });
      record = candidate; // only once the exclusive write succeeded is the file this run's
    },
    markDropped(): void { dropped = true; },
    get dropped(): boolean { return dropped; },
    /**
     * The cleanup step for the helper's drop. It starts the drop once and keeps its promise, so a bound that ends the
     * wait does not end the run's hold on the drop: `settle` waits on the same promise. The drop is proved when it
     * resolves (the helper's DROP DATABASE IF EXISTS committed).
     */
    dropStep(drop: () => Promise<void>): () => Promise<void> {
      return () => { pending ??= Promise.resolve().then(drop).then(() => { dropped = true; }); return pending; };
    },
    /**
     * Run after the bounded cleanup, before the report: the run never exits claiming its database is gone without
     * proof. A drop already proved settles at once. Otherwise it waits up to `waitMs` more for the drop still in flight;
     * if that does not prove it, it checks the catalog for the exact name (`absent`, bounded by what is left of
     * `waitMs`, at least 10 s). Without proof the record is marked `handoff: true`, which hands the database over by its
     * exact name. The record is rewritten in every case.
     */
    async settle(waitMs: number, absent: (name: string) => Promise<boolean>, server?: () => Promise<string>): Promise<RunDatabaseSettlement> {
      if (!Number.isSafeInteger(waitMs) || waitMs <= 0) throw new Error("settle bound must be a positive whole number of milliseconds");
      if (!record) return { state: "none" };
      const database = record.database;
      let outcome: RunDatabaseSettlement;
      if (dropped) outcome = { state: "dropped", database };
      else {
        const deadline = Date.now() + waitMs;
        let why = "the drop never started";
        if (pending) {
          try { await bounded(pending, waitMs, "the run database drop"); } catch (error) { why = reason(error); }
        }
        if (dropped) outcome = { state: "dropped-late", database };
        else {
          try {
            if (await bounded(absent(database), Math.max(10_000, deadline - Date.now()), "the catalog check")) { dropped = true; outcome = { state: "verified-absent", database }; }
            else outcome = { state: "handed-over", database, reason: `${why}; the database still exists` };
          } catch (error) { outcome = { state: "handed-over", database, reason: `${why}; the catalog check failed: ${reason(error)}` }; }
        }
      }
      handoff = outcome.state === "handed-over";
      // A handover names the server it was made on; without that identity it is never honoured automatically.
      if (handoff) {
        try { serverId = server ? await bounded(server(), 15_000, "reading the server identity") : null; } catch { serverId = null; }
      }
      this.finish();
      return outcome;
    },
    finish(): void {
      if (!record) return;
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ ...record, dropped, ...(handoff ? { handoff, server: serverId } : {}) }) + "\n", { flag: "wx" });
      renameSync(temporary, file);
    },
  };
}
