import { randomBytes } from "node:crypto";
import pg from "pg";
import { runMigrations } from "@studenthub/db";

// An import dry run owns singleton state: the legacy_import_target marker and its once-only
// civil key check, the staged contact table promote reads whole, the id maps. So each dry run
// gets a database of its own on the DATABASE_URL server. This helper creates it, registers its
// drop at once (so a failed setup or harness cannot leave it behind), checks that the connection
// really reaches that new, empty database before migrating, migrates it, and checks the import
// tables are fresh. The test's pool and every CLI connection use only the URL this helper made:
// `own` accepts that exact URL and nothing else, and returns the helper's own copy. Nothing is
// deleted anywhere else; teardown drops only the database this call created. Synthetic data only.

const PREFIX = "import_dry_run_";

export interface IsolatedImportDatabase {
  /** Connection string of this run's own database. */
  readonly url: string;
  readonly name: string;
  /** A pool on this run's own database. */
  readonly pool: pg.Pool;
  /**
   * Returns this run's own URL when `url` is exactly it (same server, port, user, database and
   * options); throws otherwise, without connecting. Every CLI connection passes through it.
   */
  own(url: string | undefined): string;
  /** Ends the pool and drops this run's own database, and nothing else. Safe to call twice. */
  drop(): Promise<void>;
}

/**
 * Creates the database. Other suites that need a database of their own (for example the access acceptance journeys)
 * pass their own `prefix`, so the name says which suite made it. `cleanup` registers the drop with the caller's test (for example
 * `(fn) => t.after(fn)`) before the database is created, so nothing after the CREATE can leave it behind.
 * `hooks` (optional), for a caller that binds its database to the server that created it
 * (tools/browser-acceptance/src/run-database.ts recordedRunDatabase().hooks):
 * - `beforeCreate(name)` runs before the CREATE is sent, so the caller can publish its intent to create that exact name.
 *   If it throws, nothing is created.
 * - `afterCreate(pool)` runs once the CREATE has committed and the pool is checked to reach the new, empty database,
 *   before any migration, so a migration that fails afterwards still leaves the database bound.
 * - `beforeDrop(session)` is a precondition the drop runs on its own admin session, after it connects and before it ends
 *   any backend or drops anything. If it throws, the drop changes nothing and rejects with that error.
 */
export interface IsolatedDatabaseHooks {
  readonly beforeCreate?: (name: string) => void;
  readonly afterCreate?: (pool: pg.Pool) => Promise<void>;
  readonly beforeDrop?: (session: pg.Client) => Promise<void>;
}

export async function isolatedImportDatabase(base: string | undefined, label: string, cleanup: (drop: () => Promise<void>) => void, prefix = PREFIX, given?: string, onCreated?: (name: string) => void, adminApplicationName?: string, hooks: IsolatedDatabaseHooks = {}): Promise<IsolatedImportDatabase> {
  if (!base) throw new Error("DATABASE_URL is required to run the db suite");
  if (!/^[a-z0-9]{1,12}$/.test(label)) throw new Error("isolation: bad label");
  if (!/^[a-z][a-z0-9_]{0,23}_$/.test(prefix)) throw new Error("isolation: bad prefix");
  // `given`: a name a mutation harness picked before it spawned this run (helpers/owned-run-database.mjs), so the harness
  // can drop exactly it even when this process never reaches its after hook. It must be this prefix and label's own
  // name; a CREATE of a name that already exists fails, so an existing database is never reused.
  if (given !== undefined && (!given.startsWith(`${prefix}${label}_`) || !/^[a-z0-9_]{1,63}$/.test(given))) throw new Error("isolation: bad given name");
  // `adminApplicationName`: a tag for the connection that sends the CREATE, so a supervisor can end that backend by its
  // tag even before the statement shows in pg_stat_activity (helpers/run-database-ledger.mjs). It is set on the client
  // config, and any application_name in the base URL is taken off the admin URL, since the URL's would win.
  if (adminApplicationName !== undefined && !/^[a-z][a-z0-9_]{0,62}$/.test(adminApplicationName)) throw new Error("isolation: bad admin tag");
  const name = given ?? `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
  const url = at(name);
  // The pool opens no connection until its first query, so it and the drop exist before the database does.
  const pool = new pg.Pool({ connectionString: url });
  // `drop` terminates the database's backends; a pooled connection still closing then errors, and
  // pg-pool re-emits that on the pool, which is uncaught without a listener.
  pool.on("error", () => undefined);
  let dropped = false;
  // Set when the CREATE failed because a database of this name already exists (42P04). That database is not this run's,
  // so the drop handed over below must leave it alone. Any other outcome of the CREATE, success or an uncertain failure
  // (a lost connection, a timeout), keeps the drop armed: the CREATE may have committed.
  let notOurs = false;
  // Set just before the CREATE statement is sent. Until then nothing can have been created, so the drop only closes the
  // pool: it never ends a backend of, or drops, a database of this name (a `given` name may be someone else's).
  let sent = false;
  // Settles once the CREATE below has committed or failed; a drop called earlier waits for it, so it cannot run
  // DROP DATABASE IF EXISTS before a CREATE that then commits.
  let created!: () => void;
  const creating = new Promise<void>((resolve) => { created = resolve; });
  const drop = async () => {
    if (dropped) return;
    dropped = true;
    await creating;
    if (notOurs || !sent) { await pool.end().catch(() => undefined); return; }
    await pool.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: at("postgres") });
    await a.connect();
    try {
      if (hooks.beforeDrop) await hooks.beforeDrop(a); // nothing below runs unless the caller's precondition holds on this session
      // pg-pool's end() resolves once its clients are told to end, not once their sessions are gone, so a pool the
      // suite just closed (a login store, a gateway runtime) can still hold a session here. Give those up to two
      // seconds to leave on their own: a session terminated while its client is still ending raises 57P01 on a pool
      // the suite cannot reach, which fails the run as an uncaught exception. Only sessions still left are terminated.
      for (const deadline = Date.now() + 2_000; Date.now() < deadline;) {
        const { rows: [left] } = await a.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
        if (!left?.n) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await a.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
      await a.query(`DROP DATABASE IF EXISTS "${name}"`);
    } finally { await a.end(); }
  };
  // The drop is handed over before the CREATE is sent: a signal that ends the run after the CREATE commits but before
  // this function returns still leaves the caller a drop for it. Dropping by name with IF EXISTS is a no-op when the
  // CREATE never committed.
  cleanup(drop);
  const adminUrl = new URL(at("postgres"));
  if (adminApplicationName) adminUrl.searchParams.delete("application_name");
  const admin = new pg.Client({ connectionString: adminUrl.toString(), ...(adminApplicationName ? { application_name: adminApplicationName } : {}) });
  // A session ended while idle (by a supervisor's sweep) reports on the client as an error event; with no listener that
  // throws from the socket's data handler, possibly before `onCreated` below has run. A failed query still rejects.
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    try {
      hooks.beforeCreate?.(name); // the caller's intent is on record before the statement is sent
      sent = true; // from here the CREATE may commit, whatever this client then hears
      await admin.query(`CREATE DATABASE "${name}"`);
      // `onCreated`: positive evidence for a supervisor that this run's CREATE committed, so the database is the run's.
      // It is called once, right after the commit and before anything else, the end() below included, can fail. A
      // failed CREATE never reaches it.
      onCreated?.(name);
    } finally { await admin.end(); }
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === "42P04") notOurs = true;
    throw error;
  } finally { created(); }

  // Before migrating: the pool reaches the database just created, and it holds no table yet.
  const { rows: [target] } = await pool.query<{ db: string; tables: number }>(
    "SELECT current_database() AS db, (SELECT count(*)::int FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')) AS tables");
  if (target?.db !== name || target.tables !== 0) throw new Error("isolation: the target is not the new, empty database");
  if (hooks.afterCreate) await hooks.afterCreate(pool); // bound before any migration can fail
  await runMigrations(pool);
  // After migrating: no marker, nothing staged, nothing mapped, no snapshot.
  const { rows: [r] } = await pool.query<{ db: string; markers: number; contacts: number; maps: number; snapshots: number }>(
    `SELECT current_database() AS db, (SELECT count(*)::int FROM legacy_import_target) AS markers,
            (SELECT count(*)::int FROM legacy_candidate_contacts) AS contacts, (SELECT count(*)::int FROM legacy_id_maps) AS maps,
            (SELECT count(*)::int FROM legacy_candidate_snapshots) AS snapshots`);
  if (r?.db !== name || r.markers || r.contacts || r.maps || r.snapshots) throw new Error("isolation: the database is not fresh");
  return {
    url, name, pool, drop,
    own: (u) => {
      if (u !== url) throw new Error("isolation: a connection outside this run's own database");
      return url;
    },
  };
}

/** For the tests' negative checks: `url` with one part changed (another host, port, user or option), same database name. */
export function variantsOf(url: string): string[] {
  const out: string[] = [];
  const v = (f: (u: URL) => void) => { const u = new URL(url); f(u); out.push(u.toString()); };
  v((u) => { u.hostname = u.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1"; });
  v((u) => { u.port = String(Number(u.port || 5432) + 1); });
  v((u) => { u.username = `${u.username || "postgres"}x`; });
  v((u) => { u.searchParams.set("options", "-c search_path=other"); });
  return out;
}
