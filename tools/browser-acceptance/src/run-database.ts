import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";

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
 * name on the PostgreSQL server `server` names: the system identifier read on the fixture's own connection right after
 * its CREATE. The next direct run of a runner with the same
 * prefix and output folder, on that same server, honours it (honourHandedOverDatabases), and so can a person, by the
 * steps in the evidence notes. A handover whose server was never bound (`server: null`) is never honoured
 * automatically.
 */
export interface RunDatabaseRecord { readonly database: string; readonly createdAt: string; readonly dropped?: boolean; readonly handoff?: boolean; readonly server?: string | null; readonly owner?: string; readonly pending?: boolean }

/** How a run's database ended. Only "none", "dropped", "dropped-late" and "verified-absent" prove nothing is left. */
export type RunDatabaseSettlement =
  | { state: "none" }
  | { state: "dropped" | "dropped-late" | "verified-absent"; database: string }
  | { state: "handed-over"; database: string; reason: string }
  | { state: "unresolved"; database: string; reason: string };

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const SERVER = /^[0-9]{1,20}$/;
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
  return adminSession(base, identityOn);
}

/** The system identifier of the server behind one open connection (a client or a pool's own session). */
async function identityOn(client: { query: pg.Client["query"] }): Promise<string> {
  const { rows: [row] } = await (client as pg.Client).query<{ id: string | null }>("SELECT CASE WHEN has_function_privilege('pg_control_system()', 'EXECUTE') THEN (SELECT system_identifier::text FROM pg_control_system()) END AS id");
  if (!row?.id || !SERVER.test(row.id)) throw new Error("the server's system identifier cannot be read");
  return row.id;
}

/** What a run binds to its record right after the CREATE: the creating server, and the secret that proves it created it. */
export interface FixtureBinding { readonly server: string; readonly owner: string }

const ownerMark = (owner: string) => `comms-browser-run sha256:${createHash("sha256").update(owner).digest("hex")}`;

/**
 * Binds the run's own database, on one session of the fixture's own pool (on that very database, so on the server that
 * created it): it reads the server's identity, and stamps the database with the hash of a fresh secret
 * (`COMMENT ON DATABASE`). Only the run holds the secret, in its record; anyone can read the hash, but nobody can turn
 * it back into the secret. Recovery drops a handed-over database only when its record's secret hashes to the stamp the
 * database carries, so a record written by anyone else cannot make a run drop a database it did not create.
 * Pass the result to the record's bindServer right after the fixture is created.
 */
export async function fixtureServer(pool: pg.Pool): Promise<FixtureBinding> {
  const client = await pool.connect();
  try {
    const server = await identityOn(client);
    const owner = randomBytes(32).toString("hex");
    const { rows: [row] } = await client.query<{ name: string }>("SELECT current_database() AS name");
    if (!row || !NAME.test(row.name)) throw new Error("the fixture's database name is not valid");
    await client.query(`COMMENT ON DATABASE "${row.name}" IS '${ownerMark(owner)}'`);
    return { server, owner };
  } finally { client.release(); }
}

/** Reads the server's identity on `client` and refuses unless it is `expected`: a changed or unknown server proves nothing. */
async function sameServer(client: pg.Client, expected: string | null | undefined, what: string): Promise<void> {
  if (typeof expected !== "string" || !SERVER.test(expected)) throw new Error(`${what}: the run database's server identity is missing, so nothing on any server is trusted`);
  const here = await identityOn(client);
  if (here !== expected) throw new Error(`${what}: this connection reaches server ${here}, not ${expected}, where the run database was created`);
}

/**
 * Whether no database of exactly `name` exists on the server where it was created (`server`, its system identifier).
 * The identity is rechecked on the same connection as the catalog read, so an endpoint that now reaches another server
 * can never report the run's database absent: a missing or changed identity throws, which proves nothing.
 */
export async function databaseAbsent(base: string, name: string, server: string | null | undefined): Promise<boolean> {
  if (!NAME.test(name)) throw new Error(`run database name is not valid: ${name}`);
  return adminSession(base, async (client) => {
    await sameServer(client, server, "the catalog check");
    return (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount === 0;
  });
}

/**
 * Honours the handovers that earlier direct runs left in `output`: for every `run-database-*.json` record there that says
 * `handoff: true`, is not marked dropped, records the server that created its database (`server`, read on the fixture's
 * own connection) and is reached on that same server now (rechecked on the connection that drops), and names a database starting with `<prefix>run_` (the runners' own label), it drops exactly that name (ending
 * its backends first) and checks that it is gone, then rewrites the record with `dropped: true`. Nothing is chosen by
 * prefix alone: a database without such a record is never touched. A record that cannot be read is left as it is. It
 * returns the names it dropped; a drop that fails throws, naming the database, so the run stops before it starts.
 */
export async function honourHandedOverDatabases(output: string, base: string, prefix: string): Promise<string[]> {
  if (!/^[a-z][a-z0-9_]{0,23}$/.test(prefix)) throw new Error("run database prefix is not valid");
  let names: string[];
  try { names = readdirSync(output).filter((file) => /^run-database-[A-Za-z0-9-]{1,40}\.json$/.test(file)).sort(); } catch { return []; }
  const honoured: string[] = [];
  for (const file of names) {
    const at = path.join(output, file);
    let record: RunDatabaseRecord;
    try { record = JSON.parse(readFileSync(at, "utf8")); } catch { continue; }
    if (record?.handoff !== true || record.dropped === true || typeof record.database !== "string") continue;
    const name = record.database;
    if (!NAME.test(name) || !name.startsWith(`${prefix}run_`)) continue; // the runners' label is "run"
    // A handover belongs to the server that created its database. Without a recorded identity it is left for a person.
    if (typeof record.server !== "string" || !SERVER.test(record.server)) continue;
    // And to its creator: the secret that hashes to the stamp the run put on its database. Without it, left for a person.
    if (typeof record.owner !== "string" || !/^[0-9a-f]{64}$/.test(record.owner)) continue;
    const server = record.server, mark = ownerMark(record.owner);
    let elsewhere = false;
    try {
      await adminSession(base, async (client) => {
        // The identity is rechecked on the very connection that drops: an endpoint that now reaches another server
        // leaves the record and that server alone.
        if ((await identityOn(client)) !== server) { elsewhere = true; return; }
        // On the same connection: the database must carry this record's creator stamp. The comment is read and the drop
        // made on one session, and FORCE ends every other session first.
        const { rows: [stamp] } = await client.query<{ mark: string | null }>("SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1", [name]);
        if (stamp && stamp.mark !== mark) { elsewhere = true; return; }
        if (!stamp) return; // already gone on its creating server: nothing to end or drop
        await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        if ((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) throw new Error("it still exists after the drop");
      });
    } catch (error) { throw new Error(`the handed-over run database ${name} (${file}) could not be dropped: ${reason(error)}`); }
    if (elsewhere) continue;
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
 *   const absent = (name, server) => databaseAbsent(base, name, server);
 *   db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, absent)), prefix, record.given, record.onCreated, undefined, record.hooks);
 *   // record.hooks: the intent is published before the CREATE, and the binding made right after it, before migrations.
 *   // after the bounded cleanup, before the report:
 *   const settled = await record.settle(DROP_SETTLE_MS, absent);
 */
export function recordedRunDatabase(output: string, tag: string, env: NodeJS.ProcessEnv = process.env) {
  if (!/^[A-Za-z0-9-]{1,40}$/.test(tag)) throw new Error("run database record: bad tag");
  const [given, supervisedCreated] = supervisedRunDatabase(env);
  const file = path.join(output, `run-database-${tag}.json`);
  let record: RunDatabaseRecord | undefined, dropped = false, handoff = false, pending: Promise<void> | undefined;
  let intended: string | undefined; // the name this run published its intent to create, once its exclusive write succeeded
  const write = (value: RunDatabaseRecord) => {
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx" });
    renameSync(temporary, file);
  };
  const binder = ({ server, owner }: FixtureBinding): void => {
    if (!record) throw new Error("run database record: bindServer before the CREATE committed");
    if (!SERVER.test(server)) throw new Error("run database record: bad server identity");
    if (!/^[0-9a-f]{64}$/.test(owner)) throw new Error("run database record: bad owner secret");
    if (record.server !== undefined) throw new Error("run database record: the server is already bound");
    record = { ...record, server, owner };
    write({ ...record, dropped });
  };
  return {
    given,
    file,
    /**
     * Publishes the run's intent before its CREATE is sent: a new file (flag "wx") naming the database, with
     * `pending: true`. A run killed while the CREATE's result is pending leaves this record, which reports that a
     * database of exactly that name may exist and is not proved the run's. It is never a reason to drop anything:
     * recovery acts only on records with `handoff: true`, and those only come from a run that committed and bound.
     */
    intent(name: string): void {
      if (intended !== undefined || record) throw new Error("run database record: the intent is already published");
      mkdirSync(output, { recursive: true });
      writeFileSync(file, JSON.stringify({ database: name, createdAt: new Date().toISOString(), pending: true }) + "\n", { flag: "wx" });
      intended = name; // only once the exclusive write succeeded is the file this run's
    },
    onCreated(name: string): void {
      supervisedCreated?.(name);
      const candidate: RunDatabaseRecord = { database: name, createdAt: new Date().toISOString() };
      if (intended === undefined) {
        mkdirSync(output, { recursive: true });
        writeFileSync(file, JSON.stringify(candidate) + "\n", { flag: "wx" });
      } else {
        if (intended !== name) throw new Error("run database record: the created database is not the intended one");
        write(candidate); // this run's own file, published before the CREATE: the commit replaces the intent
      }
      record = candidate; // only once this run's write succeeded is the file this run's
    },
    markDropped(): void { dropped = true; },
    /**
     * Records the identity of the server that created the run's database (fixtureServer, on the fixture's own pool),
     * right after the CREATE. Every later check and recovery compares against it; a record without it is never trusted.
     */
    bindServer(binding: FixtureBinding): void { binder(binding); },
    /** isolatedImportDatabase's hooks: intent before the CREATE, binding right after it, the precondition before the drop. */
    get hooks() { return { beforeCreate: (name: string) => this.intent(name), afterCreate: this.bindFixture, beforeDrop: this.beforeDrop }; },
    /** Binds the fixture on its own pool (fixtureServer, then bindServer), for isolatedImportDatabase's `afterCreate`. */
    bindFixture: async (pool: pg.Pool): Promise<void> => { binder(await fixtureServer(pool)); },
    get server(): string | undefined { return record?.server ?? undefined; },
    /**
     * The drop's precondition, for isolatedImportDatabase's `beforeDrop`: it runs on the drop's own admin session before
     * that session ends a backend or drops anything. Once the CREATE committed, the record's binding must be there, the
     * session must reach the creating server, and the database must carry the creator's stamp (or be gone already).
     * Otherwise it throws, so the drop changes nothing and the run hands its database over. With an intent published and
     * no committed record (a sent CREATE whose outcome is unknown) it also throws, so the drop changes nothing.
     */
    beforeDrop: async (session: pg.Client): Promise<void> => {
      if (!record) {
        // An intent published but no committed record: the CREATE was sent and its outcome is unknown. The database may
        // exist and is not proved the run's, so the drop is refused; settle reports it unresolved, and the pending record
        // stays for investigation.
        if (intended !== undefined) throw new Error("the drop: the run database's CREATE has an unknown outcome and no bound ownership record, so nothing is dropped");
        return; // no intent either: nothing was sent for this run, so there is nothing of ours to guard
      }
      if (typeof record.server !== "string" || typeof record.owner !== "string") throw new Error("the drop: the run database's binding is missing, so nothing is dropped");
      await sameServer(session, record.server, "the drop");
      const { rows: [stamp] } = await session.query<{ mark: string | null }>("SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1", [record.database]);
      if (stamp && stamp.mark !== ownerMark(record.owner)) throw new Error("the drop: the database does not carry this run's creator stamp, so nothing is dropped");
    },
    get dropped(): boolean { return dropped; },
    /**
     * The cleanup step for the helper's drop. It starts the drop once and keeps its promise, so a bound that ends the
     * wait does not end the run's hold on the drop: `settle` waits on the same promise. The helper's drop returning is
     * not proof by itself: it opens its own session and drops by name, so on an endpoint that now reaches another server
     * it returns normally while the run's database survives. The drop is proved only when `absent` (databaseAbsent,
     * which rechecks the creating server on its own connection) then finds the name gone. Before the CREATE committed
     * there is nothing to prove.
     */
    dropStep(drop: () => Promise<void>, absent: (name: string, server: string | undefined) => Promise<boolean>): () => Promise<void> {
      return () => {
        pending ??= Promise.resolve().then(drop).then(async () => {
          if (!record) return;
          if (!(await absent(record.database, record.server ?? undefined))) throw new Error("the drop returned, but the database is still there on its creating server");
          dropped = true;
        });
        return pending;
      };
    },
    /**
     * Run after the bounded cleanup, before the report: the run never exits claiming its database is gone without
     * proof. A drop already proved settles at once. Otherwise it waits up to `waitMs` more for the drop still in flight;
     * if that does not prove it, it checks the catalog for the exact name (`absent`, bounded by what is left of
     * `waitMs`, at least 10 s). Without proof the record is marked `handoff: true`, which hands the database over by its
     * exact name. The record is rewritten in every case.
     */
    async settle(waitMs: number, absent: (name: string, server: string | undefined) => Promise<boolean>): Promise<RunDatabaseSettlement> {
      if (!Number.isSafeInteger(waitMs) || waitMs <= 0) throw new Error("settle bound must be a positive whole number of milliseconds");
      // A published intent with no committed record: the CREATE was sent (or about to be) and its outcome is unknown. The
      // database may exist, and is not proved the run's, so the run reports it and its pending record stays as evidence;
      // nothing is dropped on it.
      if (!record) return intended === undefined ? { state: "none" } : { state: "unresolved", database: intended, reason: "the CREATE's outcome is unknown; its pending record is left for investigation" };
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
            if (await bounded(absent(database, record.server ?? undefined), Math.max(10_000, deadline - Date.now()), "the catalog check")) { dropped = true; outcome = { state: "verified-absent", database }; }
            else outcome = { state: "handed-over", database, reason: `${why}; the database still exists` };
          } catch (error) { outcome = { state: "handed-over", database, reason: `${why}; the catalog check failed: ${reason(error)}` }; }
          // The drop in flight may have finished while the catalog check ran or closed its session: that is proof too.
          // (The run still fails: its drop step already ran past the cleanup bound.)
          if (dropped && outcome.state === "handed-over") outcome = { state: "dropped-late", database };
        }
      }
      handoff = outcome.state === "handed-over";
      this.finish();
      return outcome;
    },
    finish(): void {
      if (!record) return;
      // A handover always says which server it belongs to; `null` when none was bound, which only a person resolves.
      write({ ...record, dropped, ...(handoff ? { handoff, server: record.server ?? null } : {}) });
    },
  };
}
