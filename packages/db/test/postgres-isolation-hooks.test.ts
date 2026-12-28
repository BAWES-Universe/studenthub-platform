import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { isolatedImportDatabase } from "./helpers/isolated-import-database.js";

// isolatedImportDatabase's hooks, in the order a caller that binds its database relies on: `beforeCreate` before the
// CREATE is sent (the database does not exist yet), `afterCreate` once the CREATE committed and before any migration (the
// database exists and holds no table), and `beforeDrop` on the drop's own session before it ends or drops anything.

const URL = process.env.DATABASE_URL;
const PREFIX = "isolation_hooks_";

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  const u = new globalThis.URL(URL!); u.pathname = "/postgres";
  const client = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  await client.connect();
  try { return (await client.query<T>(text, values)).rows; } finally { await client.end(); }
}
const exists = async (name: string) => (await sql("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length === 1;
const fresh = () => `${PREFIX}run_t${process.pid}_${randomBytes(6).toString("hex")}`;
const quiet = async <T>(work: () => Promise<T>): Promise<T> => { const log = console.log; console.log = () => {}; try { return await work(); } finally { console.log = log; } };

test("ISOLATION_HOOKS_ORDER intent before the CREATE, binding after it and before migrations, the precondition before the drop", async (t) => {
  const name = fresh();
  t.after(() => sql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  const seen: string[] = [];
  let drop: (() => Promise<void>) | undefined;
  const db = await quiet(() => isolatedImportDatabase(URL, "run", (d) => { drop = d; }, PREFIX, name, undefined, undefined, {
    beforeCreate: (intended) => { assert.equal(intended, name); seen.push("beforeCreate"); },
    afterCreate: async (pool) => {
      const [row] = (await pool.query<{ db: string; tables: number }>("SELECT current_database() AS db, (SELECT count(*)::int FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')) AS tables")).rows;
      seen.push(`afterCreate ${row?.db === name} tables=${row?.tables}`);
    },
    beforeDrop: async (session) => { seen.push(`beforeDrop exists=${(await session.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount}`); },
  }));
  const [{ tables } = { tables: 0 }] = (await db.pool.query<{ tables: number }>("SELECT count(*)::int AS tables FROM pg_tables WHERE schemaname = 'public'")).rows;
  assert.ok(tables > 0, "the database was migrated after the binding hook");
  await drop!();
  assert.deepEqual(seen, ["beforeCreate", "afterCreate true tables=0", "beforeDrop exists=1"]);
  assert.equal(await exists(name), false);
});

test("ISOLATION_HOOKS_REFUSE an intent that cannot be published creates nothing; a failed binding keeps the drop armed; a failed precondition drops nothing", async (t) => {
  const refused = fresh();
  t.after(() => sql(`DROP DATABASE IF EXISTS "${refused}" WITH (FORCE)`));
  await assert.rejects(quiet(() => isolatedImportDatabase(URL, "run", () => undefined, PREFIX, refused, undefined, undefined, { beforeCreate: () => { throw new Error("no intent"); } })), /no intent/);
  assert.equal(await exists(refused), false, "nothing was created");

  const unbound = fresh();
  t.after(() => sql(`DROP DATABASE IF EXISTS "${unbound}" WITH (FORCE)`));
  let drop: (() => Promise<void>) | undefined;
  await assert.rejects(quiet(() => isolatedImportDatabase(URL, "run", (d) => { drop = d; }, PREFIX, unbound, undefined, undefined, {
    afterCreate: async () => { throw new Error("cannot bind"); },
    beforeDrop: async () => { throw new Error("not proved ours"); },
  })), /cannot bind/);
  assert.equal(await exists(unbound), true, "the CREATE committed before the binding failed");
  await assert.rejects(drop!(), /not proved ours/);
  assert.equal(await exists(unbound), true, "a refused precondition leaves the database in place");
});

test("ISOLATION_HOOKS_NOT_SENT a CREATE never sent drops nothing: an intent that fails leaves an existing given name and its sessions alone", async (t) => {
  const existing = fresh();
  await sql(`CREATE DATABASE "${existing}"`);
  t.after(() => sql(`DROP DATABASE IF EXISTS "${existing}" WITH (FORCE)`));
  await sql(`COMMENT ON DATABASE "${existing}" IS 'someone else''s'`);
  // A session of the database's real owner, which a terminate would end.
  const u = new globalThis.URL(URL!); u.pathname = `/${existing}`;
  const holder = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  holder.on("error", () => undefined);
  await holder.connect();
  t.after(() => holder.end().catch(() => undefined));
  let drop: (() => Promise<void>) | undefined;
  let precondition = 0;
  await assert.rejects(quiet(() => isolatedImportDatabase(URL, "run", (d) => { drop = d; }, PREFIX, existing, undefined, undefined, {
    beforeCreate: () => { throw Object.assign(new Error("EEXIST: the intent file is already there"), { code: "EEXIST" }); },
    beforeDrop: async () => { precondition++; },
  })), /EEXIST/);
  await drop!();
  assert.equal(precondition, 0, "the drop never opened its admin session");
  assert.equal(await exists(existing), true, "the existing database is still there");
  const [comment] = await sql<{ c: string | null }>("SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1", [existing]);
  assert.equal(comment?.c, "someone else's", "and it is the same database");
  assert.equal((await holder.query("SELECT 1 AS one")).rows[0]?.one, 1, "its owner's session was not ended");
});
