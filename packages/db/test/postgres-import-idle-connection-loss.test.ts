import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { postgresTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase } from "./helpers/isolated-import-database.js";

// The server ending an idle pooled connection must not crash the process. pg-pool removes the
// connection and re-emits its error on the pool, which is an uncaught exception unless the pool
// listens. That happened on CI (main 14a3e58, db-mutation-checks 3): a test's `drop` terminated the
// isolated database's backends while a pooled connection was still closing. Both the operator
// CLI's target pool and the isolation helper's pool must survive it, and the target must keep
// answering on a fresh connection.

const URL = process.env.DATABASE_URL;

async function terminate(database: string): Promise<number> {
  const u = new globalThis.URL(URL!); u.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ n: number }>(
      "SELECT count(*) FILTER (WHERE ended)::int AS n FROM (SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()) t", [database]);
    return rows[0]!.n;
  } finally { await admin.end(); }
}

const settle = () => new Promise((r) => setTimeout(r, 300));

test("IDLE_CONNECTION_LOSS: a terminated idle connection is not an uncaught exception, and the target reconnects", async (t) => {
  let dropDb: (() => Promise<void>) | undefined;
  // The drop is registered before migrating, so a failed migration still drops the database; it is idempotent.
  const db = await isolatedImportDatabase(URL, "idleloss", (d) => { dropDb = d; t.after(() => d()); });
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => { uncaught.push(e); };
  process.on("uncaughtException", onUncaught);
  t.after(() => { process.off("uncaughtException", onUncaught); });
  const target = postgresTarget(db.own(db.url), "c".repeat(64), "idle-loss-operator", null);
  try {
    assert.equal(await target.marker(), null, "the target reads its own fresh database (no marker yet)");
    assert.equal((await db.pool.query("SELECT 1 AS one")).rows[0].one, 1);
    assert.ok(await terminate(db.name) >= 2, "the server ended an idle connection in each pool");
    await settle();
    assert.deepEqual(uncaught, [], "no uncaught exception from either pool");
    assert.equal(await target.marker(), null, "the target answers again on a fresh connection");
    assert.equal(await target.schemaReady(), true, "and still sees the migrated schema");
  } finally {
    try { await target.close(); } finally { await dropDb?.(); }
  }
  await settle();
  assert.deepEqual(uncaught, [], "closing and dropping raise nothing either");
});
