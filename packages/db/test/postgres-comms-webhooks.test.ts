import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresWebhooksStore } from "@studenthub/db/comms";

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresWebhooksStore, admin: string, other: string;
const AT = new Date("2026-12-04T09:00:00Z"), LATER = new Date("2026-12-04T10:30:00Z");

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  store = new PostgresWebhooksStore({ pool });
  admin = `hook-${randomUUID()}`; other = `hook-${randomUUID()}`;
  for (const id of [admin, other]) await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await pool.query("UPDATE principals SET display_name = CASE id WHEN $1 THEN 'Huda Admin' ELSE 'Omar Admin' END WHERE id IN ($1, $2)", [admin, other]);
});
after(async () => { await store.close(); await pool.end(); });

const endpoint = () => `https://hooks.example.com/${randomUUID()}`;
const row = async (id: string) => (await store.list()).find(r => r.id === id)!;

test("COMMS_WEBHOOKS create then list: version 1, who and when in Kuwait time, live before removed", async () => {
  const url = endpoint();
  const made = await store.create({ event: "Ticket Added", endpoint: url, method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const r = await row(made.id);
  assert.deepEqual(r, { id: made.id, event: "Ticket Added", endpoint: url, method: "POST", version: 1, removed: false,
    createdAt: "2026-12-04 12:00", updatedAt: "2026-12-04 12:00", createdBy: "Huda Admin", updatedBy: "Huda Admin", legacyId: null });
  const gone = await store.create({ event: "Ticket Added", endpoint: endpoint(), method: "PUT" }, admin, AT);
  assert.ok("id" in gone);
  assert.equal(await store.remove(gone.id, 1, admin, AT), true);
  const list = await store.list(), firstRemoved = list.findIndex(w => w.removed);
  assert.ok(list.slice(firstRemoved).every(w => w.removed), "removed ones after every live one");
});

test("COMMS_WEBHOOKS one live webhook per event and endpoint; a removed one frees the pair", async () => {
  const url = endpoint();
  const first = await store.create({ event: "Request Created", endpoint: url, method: "POST" }, admin, AT);
  assert.ok("id" in first);
  assert.deepEqual(await store.create({ event: "Request Created", endpoint: url, method: "PUT" }, admin, AT), { refused: "duplicate" }, "the method does not make it another webhook");
  assert.ok("id" in await store.create({ event: "Request Updated", endpoint: url, method: "POST" }, admin, AT), "another event to the same endpoint is fine");
  // Editing another webhook onto the same pair is refused the same way.
  const second = await store.create({ event: "Request Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in second);
  assert.deepEqual(await store.update(second.id, 1, { event: "Request Created", endpoint: url, method: "POST" }, admin, LATER), { refused: "duplicate" });
  assert.equal((await row(second.id)).version, 1, "nothing written");
  assert.equal(await store.remove(first.id, 1, admin, LATER), true);
  assert.ok("id" in await store.create({ event: "Request Created", endpoint: url, method: "POST" }, admin, LATER), "free again once removed");
});

test("COMMS_WEBHOOKS an edit or removal names its version: a stale one is refused and writes nothing", async () => {
  const made = await store.create({ event: "Transfer Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const url = endpoint();
  assert.equal(await store.update(made.id, 1, { event: "Transfer Updated", endpoint: url, method: "PUT" }, other, LATER), true);
  const r = await row(made.id);
  assert.deepEqual([r.event, r.endpoint, r.method, r.version, r.updatedAt], ["Transfer Updated", url, "PUT", 2, "2026-12-04 13:30"]);
  assert.deepEqual([r.createdBy, r.updatedBy], ["Huda Admin", "Omar Admin"], "the editor is recorded");
  // A second admin's form still says version 1.
  assert.deepEqual(await store.update(made.id, 1, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "stale" });
  assert.deepEqual(await store.remove(made.id, 1, admin, LATER), { refused: "stale" });
  assert.equal((await row(made.id)).event, "Transfer Updated", "the newer change stands");
  assert.equal(await store.remove(made.id, 2, admin, LATER), true);
  assert.deepEqual(await store.update(made.id, 3, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "removed" });
  assert.deepEqual(await store.remove(made.id, 3, admin, LATER), { refused: "removed" });
  const ghost = randomUUID();
  assert.deepEqual(await store.update(ghost, 1, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "unknown" });
  assert.deepEqual(await store.remove("not-a-uuid", 1, admin, LATER), { refused: "unknown" });
  assert.deepEqual(await store.update(made.id, 0, { event: "Transfer Locked", endpoint: url, method: "POST" }, admin, LATER), { refused: "removed" }, "a bad version is never written");
});

test("COMMS_WEBHOOKS the table keeps its rules whoever writes: no delete, removed rows frozen, one version step, https only", async () => {
  const made = await store.create({ event: "Story Created", endpoint: endpoint(), method: "POST" }, admin, AT);
  assert.ok("id" in made);
  const refused = async (sql: string, params: unknown[]) => assert.rejects(pool.query(sql, params), (e: { code?: string }) => e.code === "23514", sql);
  await refused("DELETE FROM comms_webhooks WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET event = 'Story Updated' WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET event = 'Story Updated', version = version + 2 WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET created_at = now(), version = version + 1 WHERE id = $1", [made.id]);
  await refused("UPDATE comms_webhooks SET created_by_principal_id = $2, version = version + 1 WHERE id = $1", [made.id, other]);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'http://hooks.example.com/x', 'POST')", []);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'https://u:p@hooks.example.com/x', 'POST')", []);
  await refused("INSERT INTO comms_webhooks(id, event, endpoint, method) VALUES (gen_random_uuid(), 'Story Created', 'https://hooks.example.com/x', 'GET')", []);
  assert.equal(await store.remove(made.id, 1, admin, LATER), true);
  await refused("UPDATE comms_webhooks SET endpoint = 'https://hooks.example.com/y', version = version + 1 WHERE id = $1", [made.id]);
  // Removing the principal who set it up clears the name and changes nothing else.
  const gone = `hook-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: gone, pbuuids: [], email: `${gone}@example.invalid` }));
  await pool.query("UPDATE principals SET display_name = 'Left Admin' WHERE id = $1", [gone]);
  const theirs = await store.create({ event: "Story Updated", endpoint: endpoint(), method: "POST" }, gone, AT);
  assert.ok("id" in theirs);
  assert.equal(await store.remove(theirs.id, 1, gone, LATER), true);
  await pool.query("DELETE FROM principals WHERE id = $1", [gone]);
  const r = await row(theirs.id);
  assert.deepEqual([r.createdBy, r.updatedBy, r.version, r.removed], [null, null, 2, true]);
  assert.equal((await pool.query("SELECT removed_by_principal_id FROM comms_webhooks WHERE id = $1", [theirs.id])).rows[0].removed_by_principal_id, null);
});
