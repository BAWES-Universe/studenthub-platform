import { randomBytes } from "node:crypto";
import pg from "pg";
import { runMigrations } from "@studenthub/db";

// An import dry run owns singleton state: the legacy_import_target marker and its once-only
// civil key check, the staged contact table promote reads whole, the id maps. So each dry run
// gets a database of its own, created here from the server DATABASE_URL names, migrated, and
// proven fresh before any write: the test's pool and every CLI connection use this database
// only (`own` refuses any other URL), nothing is deleted anywhere else, and teardown drops only
// the database this call created. Synthetic data only.

const PREFIX = "import_dry_run_";

export interface IsolatedImportDatabase {
  /** Connection string of this run's own database. */
  readonly url: string;
  readonly name: string;
  /** A pool on this run's own database. */
  readonly pool: pg.Pool;
  /** Throws unless `url` names this run's own database: every CLI connection passes through it. */
  own(url: string | undefined): string;
  /** Ends the pool and drops this run's own database, and nothing else. */
  drop(): Promise<void>;
}

const databaseOf = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));

export async function isolatedImportDatabase(base: string | undefined, label: string): Promise<IsolatedImportDatabase> {
  if (!base) throw new Error("DATABASE_URL is required to run the db suite");
  if (!/^[a-z0-9]{1,12}$/.test(label)) throw new Error("isolation: bad label");
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
  const admin = new pg.Client({ connectionString: at("postgres") });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE "${name}"`); } finally { await admin.end(); }
  const url = at(name);
  const pool = new pg.Pool({ connectionString: url });
  const drop = async () => {
    await pool.end().catch(() => undefined);
    if (!name.startsWith(PREFIX)) throw new Error("isolation: refusing to drop a database this run did not create");
    const a = new pg.Client({ connectionString: at("postgres") });
    await a.connect();
    try {
      await a.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
      await a.query(`DROP DATABASE IF EXISTS "${name}"`);
    } finally { await a.end(); }
  };
  try {
    await runMigrations(pool);
    // Fresh, before any write: this database, no marker, nothing staged, nothing mapped.
    const { rows: [r] } = await pool.query<{ db: string; markers: number; contacts: number; maps: number; snapshots: number }>(
      `SELECT current_database() AS db, (SELECT count(*)::int FROM legacy_import_target) AS markers,
              (SELECT count(*)::int FROM legacy_candidate_contacts) AS contacts, (SELECT count(*)::int FROM legacy_id_maps) AS maps,
              (SELECT count(*)::int FROM legacy_candidate_snapshots) AS snapshots`);
    if (r?.db !== name || r.markers || r.contacts || r.maps || r.snapshots) throw new Error("isolation: the database is not fresh");
  } catch (error) { await drop(); throw error; }
  return {
    url, name, pool, drop,
    own: (u) => {
      if (!u || databaseOf(u) !== name) throw new Error("isolation: a connection outside this run's own database");
      return u;
    },
  };
}
