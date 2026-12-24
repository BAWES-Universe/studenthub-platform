import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { isolatedImportDatabase } from "./helpers/isolated-import-database.js";

// isolatedImportDatabase hands its drop to the caller before it sends CREATE DATABASE. With a `given` name, the CREATE
// can fail because a database of that name already exists (42P04). That database is not the run's, so the drop must
// leave it in place. A CREATE that succeeds keeps the drop armed (the positive control, so "left in place" is not
// vacuous).

const URL = process.env.DATABASE_URL;
const PREFIX = "isolation_exist_";

function admin(): pg.Client {
  const u = new globalThis.URL(URL!); u.pathname = "/postgres";
  return new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
}
async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = admin();
  await client.connect();
  try { return (await client.query<T>(text, values)).rows; } finally { await client.end(); }
}
const exists = async (name: string) => (await sql("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length === 1;
const fresh = () => `${PREFIX}run_t${process.pid}_${randomBytes(6).toString("hex")}`;

test("ISOLATION_EXISTING_NAME_SURVIVES a given name that already exists fails with 42P04, and the registered drop leaves that database alone", async (t) => {
  const name = fresh();
  await sql(`CREATE DATABASE "${name}"`);
  t.after(() => sql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  await sql(`COMMENT ON DATABASE "${name}" IS 'someone else''s'`);
  const drops: Array<() => Promise<void>> = [];
  await assert.rejects(isolatedImportDatabase(URL, "run", (drop) => drops.push(drop), PREFIX, name), (error: { code?: string }) => error.code === "42P04");
  assert.equal(drops.length, 1, "the drop was handed over before the CREATE");
  await drops[0]!();
  assert.equal(await exists(name), true, "the existing database survives the drop");
  const [comment] = await sql<{ c: string | null }>("SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1", [name]);
  assert.equal(comment?.c, "someone else's", "and it is the same database, untouched");
});

test("ISOLATION_CREATED_NAME_DROPPED positive control: a given name the run created is dropped by the same registered drop", async (t) => {
  const name = fresh();
  t.after(() => sql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  const log = console.log; console.log = () => {};
  let drop: (() => Promise<void>) | undefined;
  try { await isolatedImportDatabase(URL, "run", (d) => { drop = d; }, PREFIX, name); } finally { console.log = log; }
  assert.equal(await exists(name), true, "the run created it");
  await drop!();
  assert.equal(await exists(name), false, "and its drop removed it");
});
