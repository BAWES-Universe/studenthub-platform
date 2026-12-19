import assert from "node:assert/strict";
import pg from "pg";
import { databaseExists, dropRunDatabase, runDatabaseName } from "./owned-run-database.mjs";

// Harness control for dropRunDatabase: it ends only the backends of the one run database. Two bystanders are set up
// on the same server: a neighbouring database whose name differs from the target only where the target has an
// underscore (a LIKE wildcard), with one session connected to it and the idle session that created it; and an idle
// session whose last query was exactly the target's CREATE DATABASE. The old LIKE lookup, which also read idle
// sessions, selects the bystander sessions (checked, so the control is not vacuous); the drop must end none of them,
// leave the neighbour in place, and still drop the target.

const OLD_LOOKUP = "SELECT pid FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND (datname = $1 OR query LIKE $2)";

function client(database) {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
  c.on("error", () => undefined); // a terminated bystander must fail the assertion below, not crash the harness
  return c;
}
const pidOf = async (c) => (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
const alive = async (c) => { try { await c.query("SELECT 1"); return true; } catch { return false; } };

export async function assertDropSparesNeighbours(prefix, label) {
  const target = runDatabaseName(prefix, label);
  const cut = target.lastIndexOf("_");
  const neighbour = `${target.slice(0, cut)}x${target.slice(cut + 1)}`;
  assert.notEqual(neighbour, target);
  const neighbourCreator = client("postgres");
  const targetCreator = client("postgres");
  const observer = client("postgres");
  let onNeighbour;
  await Promise.all([neighbourCreator.connect(), targetCreator.connect(), observer.connect()]);
  try {
    // Pids first: each session's last query must stay its CREATE DATABASE.
    const creators = [await pidOf(neighbourCreator), await pidOf(targetCreator)];
    await neighbourCreator.query(`CREATE DATABASE "${neighbour}"`);
    await targetCreator.query(`CREATE DATABASE "${target}"`);
    onNeighbour = client(neighbour);
    await onNeighbour.connect();
    const bystanders = [...creators, await pidOf(onNeighbour)];
    const states = (await observer.query("SELECT pid, state FROM pg_stat_activity WHERE pid = ANY($1::int[])", [bystanders])).rows;
    assert.equal(states.length, 3, "every bystander session is listed");
    assert.ok(states.every((r) => r.state === "idle"), "every bystander session is idle");
    const old = (await observer.query(OLD_LOOKUP, [target, `CREATE DATABASE "${target}"%`])).rows.map((r) => r.pid);
    assert.ok(old.includes(bystanders[0]) && old.includes(bystanders[1]), "the old LIKE lookup would have ended both creator sessions");

    await dropRunDatabase(target);

    assert.equal(await databaseExists(target), false, "the target is dropped");
    assert.equal(await databaseExists(neighbour), true, "the neighbouring database is left in place");
    for (const [name, c] of [["the neighbour's creator", neighbourCreator], ["the target's idle creator", targetCreator], ["the session on the neighbour", onNeighbour]]) {
      assert.equal(await alive(c), true, `${name} is not ended`);
    }
  } finally {
    // Drop first: end() on a session the server already ended may never settle.
    try { await observer.query(`DROP DATABASE IF EXISTS "${neighbour}" WITH (FORCE)`); await observer.query(`DROP DATABASE IF EXISTS "${target}" WITH (FORCE)`); }
    finally {
      await observer.end();
      const settle = (c) => Promise.race([c.end().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
      await Promise.all([onNeighbour, neighbourCreator, targetCreator].filter(Boolean).map(settle));
    }
  }
}
