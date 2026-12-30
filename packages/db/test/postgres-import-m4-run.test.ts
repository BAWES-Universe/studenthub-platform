import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { main, m4Writers, M4_ACCESS_HANDOFF_MIGRATION, M4_LAST_WRITE_MIGRATION, M4_REQUIRED_MIGRATION, postgresTarget, WRITER_LOCK_SQL, WRITER_SESSION_LIMITS_SQL, WriterSessionPool, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { CivilIdVault } from "../../profile/src/index.js";
import { legacyCivilIdRef } from "@studenthub/db/import";
import { M4_SOURCES, runM4, planM4, type M4Sources, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic legacy rows only; fresh legacy ids per run so the suite can share a database.

const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:test").digest("hex");
const NOW = "2026-11-23T00:00:00.000Z";
// Synthetic keys, fresh per run: the civil ID key and the separate digest key.
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
let pool: pg.Pool, operator: string;
before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  operator = `import-operator-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
});
after(async () => pool.end());

function legacy(c: number, r: string): M4Sources {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Record<string, unknown>[]>;
  return {
    ...empty,
    mall: [{ mall_uuid: `${r}-m`, mall_name_en: `Mall ${r}` }],
    brand: [{ brand_uuid: `${r}-b`, company_id: c, brand_name_en: `Brand ${r}` }],
    company: [{ company_id: c, parent_company_id: null, company_name: `Company ${c}`, deleted: 0 }, { company_id: c + 1, parent_company_id: c, company_name: `Sub ${c}`, deleted: 0 }],
    store: [{ store_id: c, company_id: c + 1, brand_uuid: null, mall_uuid: `${r}-m`, store_name: "Store A", deleted: 0 },
      { store_id: c + 1, company_id: c, brand_uuid: `${r}-b`, mall_uuid: null, store_name: "Store B", deleted: 0 }],
    contact: [{ contact_uuid: `${r}-p`, contact_name: "Person", contact_email: `${r}@example.com`, deleted: 0 }],
    company_contact: [{ company_contact_uuid: `${r}-l`, contact_uuid: `${r}-p`, company_id: c + 1, allow_access: 0 }],
    candidate: [{ candidate_id: c, deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en", candidate_phone: `+96${c}`, profile_url: `m4-${c}`, candidate_civil_id: String(c), candidate_civil_need_verification: 0,
      candidate_email: `m4-${c}@example.invalid`, candidate_email_verification: 1 }],
  };
}

test("a write run imports every step in order through the real stores; a second run finds everything unchanged", async (t) => {
  const { pool } = await isolatedImportDatabase(URL, "m4direct", (drop) => t.after(drop));
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Operator')", [operator]);
  const invocation = randomUUID();
  await pool.query("INSERT INTO legacy_import_last_write (invocation, status) VALUES ($1,'started')", [invocation]);
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const writers = m4Writers(pool, ACTOR, operator, KEYS);
  const sources = legacy(c, r);
  const run = () => runM4(sources, { writers, invocation, policy: "staffOnly" }, NOW, planM4(sources, "2026-11-23", KEYS.digest));
  const first = await run();
  assert.equal(first.ok, true);
  const by = new Map(first.steps.map((s) => [s.step, s.write]));
  assert.deepEqual([by.get("company")!.inserted, by.get("brand_company")!.inserted, by.get("store")!.inserted, by.get("company_contact")!.inserted, by.get("candidate")!.inserted, by.get("candidate_contact")!.inserted], [2, 1, 2, 1, 1, 1]);
  // The contact step staged the candidate's values: the address only as its keyed HMAC.
  const { rows: [staged] } = await pool.query("SELECT phone, profile_handle, civil_country, civil_number_ciphertext, verified_email_hmac FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [String(c)]);
  assert.deepEqual([staged.phone, staged.profile_handle, staged.civil_country], [`+96${c}`, `m4-${c}`, "KW"]);
  assert.equal(new CivilIdVault(KEYS.civilId).open(legacyCivilIdRef(String(c)), "KW", staged.civil_number_ciphertext), String(c), "the civil ID opens under the run's key");
  assert.equal(staged.verified_email_hmac.length, 32);
  const second = await run();
  assert.equal(second.ok, true);
  assert.ok(second.steps.every((s) => s.write!.inserted === 0 && s.write!.unchanged === s.mapped));

  const { rows } = await pool.query(
    `SELECT s.name AS store, o.name AS org, s.brand_id IS NOT NULL AS branded, s.mall_id IS NOT NULL AS in_mall
       FROM organization_stores s JOIN organizations o ON o.id = s.org_id
      WHERE s.id::text IN (SELECT platform_id FROM legacy_id_maps WHERE legacy_table = 'store' AND legacy_id = ANY($1::text[])) ORDER BY s.name`,
    [[String(c), String(c + 1)]]);
  assert.deepEqual(rows, [{ store: "Store A", org: `Sub ${c}`, branded: false, in_mall: true }, { store: "Store B", org: `Company ${c}`, branded: true, in_mall: false }]);
});

test("the write target is staging only when the database's own marker row says so, and names its target id", async () => {
  // The one test that touches the singleton marker; it leaves the table empty as it found it.
  const target = postgresTarget(URL, ACTOR, operator, KEYS);
  try {
    await pool.query("DELETE FROM legacy_import_target");
    assert.equal(await target.marker(), null);
    for (const bad of ["production", "Staging", ""]) {
      await assert.rejects(pool.query("INSERT INTO legacy_import_target (environment) VALUES ($1)", [bad]), (e: { code?: string }) => e.code === "23514");
    }
    const { rows: [row] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
    assert.match(row!.target_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(await target.marker(), { environment: "staging", targetId: row!.target_id });
    await assert.rejects(pool.query("INSERT INTO legacy_import_target (environment) VALUES ('staging')"), (e: { code?: string }) => e.code === "23505");
    await assert.rejects(pool.query("INSERT INTO legacy_import_target (singleton, environment) VALUES (false, 'staging')"), (e: { code?: string }) => e.code === "23514");
  } finally {
    await pool.query("DELETE FROM legacy_import_target");
    await target.close();
  }
  // A database the importer cannot read the marker from is no target either.
  const elsewhere = postgresTarget(URL.replace(/\/[^/?]+(\?|$)/, "/no_such_database$1"), ACTOR, operator, KEYS);
  try {
    assert.equal(await elsewhere.marker(), null);
    assert.equal(await elsewhere.hasOperator(operator), false);
    assert.equal(await elsewhere.claimWriter(), false);
  } finally { await elsewhere.close(); }
});

test("a write target is schema-ready only once migration 0656 is recorded and the snapshot and contact tables exist, and write-ready once 0665 and its latest-write table exist too", async () => {
  const target = postgresTarget(URL, ACTOR, operator, KEYS);
  try { assert.equal(await target.schemaReady(), true); assert.equal(await target.accessReady(), true); } finally { await target.close(); }
  // An older target: the 0652 marker era, before the people snapshot table.
  const name = `m4_schema_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await pool.query(`CREATE DATABASE ${name}`);
  const old = new pg.Pool({ connectionString: URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`) });
  const older = postgresTarget(URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`), ACTOR, operator, KEYS);
  try {
    assert.equal(await older.schemaReady(), false, "no ledger at all");
    await old.query("CREATE TABLE schema_migrations (version text PRIMARY KEY); INSERT INTO schema_migrations VALUES ('0652_legacy_import_target')");
    assert.equal(await older.schemaReady(), false, "0652 only");
    await old.query("INSERT INTO schema_migrations VALUES ('0653_legacy_candidate_snapshots'), ('0654_legacy_candidate_contacts')");
    await old.query("CREATE TABLE legacy_candidate_snapshots (legacy_candidate_id text PRIMARY KEY); CREATE TABLE legacy_candidate_contacts (legacy_candidate_id text PRIMARY KEY)");
    assert.equal(await older.schemaReady(), false, "0653 and 0654 without the required migration");
    await old.query("DROP TABLE legacy_candidate_snapshots, legacy_candidate_contacts");
    await old.query(`INSERT INTO schema_migrations VALUES ('${M4_REQUIRED_MIGRATION}')`);
    assert.equal(await older.schemaReady(), false, "recorded but the table is missing");
    await old.query("CREATE TABLE legacy_candidate_snapshots (legacy_candidate_id text PRIMARY KEY)");
    assert.equal(await older.schemaReady(), false, "the contact table is missing");
    await old.query("CREATE TABLE legacy_candidate_contacts (legacy_candidate_id text PRIMARY KEY)");
    assert.equal(await older.schemaReady(), true, "keycheck's readiness does not need the latest-write stamp");
    assert.equal(await older.lastWriteReady(), false, "the latest-write stamp (0665) is not migrated, so write is refused");
    await old.query(`INSERT INTO schema_migrations VALUES ('${M4_LAST_WRITE_MIGRATION}')`);
    assert.equal(await older.lastWriteReady(), false, "0665 recorded but its table is missing");
    await old.query("CREATE TABLE legacy_import_last_write (singleton boolean PRIMARY KEY)");
    assert.equal(await older.lastWriteReady(), true);
    assert.equal(await older.accessReady(), false, "the write also needs the access schema");
    await old.query("INSERT INTO schema_migrations VALUES ('0413_legacy_access')");
    assert.equal(await older.accessReady(), false, "0413 alone, without the pointer-only reason (0414), is insufficient");
    await old.query("INSERT INTO schema_migrations VALUES ('0414_legacy_access_pointer_only')");
    assert.equal(await older.accessReady(), false, "0414 without the offer expiry (0415) is insufficient");
    await old.query("INSERT INTO schema_migrations VALUES ('0415_legacy_access_offer_expiry')");
    assert.equal(await older.accessReady(), false, "0415 without the decision recorder (0416) is insufficient");
    await old.query("INSERT INTO schema_migrations VALUES ('0416_legacy_access_decision_recorder')");
    assert.equal(await older.accessReady(), false, "a migration entry without its tables is insufficient");
    // Every prerequisite table present, migrations recorded only through 0415: the required migration alone decides.
    await old.query("DELETE FROM schema_migrations WHERE version = '0416_legacy_access_decision_recorder'");
    for (const table of ["legacy_access_current", "legacy_access_offers", "legacy_access_review", "legacy_access_key", "legacy_access_decisions", "legacy_access_decision_authorizations"])
      await old.query(`CREATE TABLE ${table} (id text PRIMARY KEY)`);
    assert.equal(await older.accessReady(), false, "every access table present but migrations only through 0415: not ready");
    await old.query("INSERT INTO schema_migrations VALUES ('0416_legacy_access_decision_recorder')");
    assert.equal(await older.accessReady(), false, "0416 recorded with every access table, but without the handoff (0417): not ready");
    await old.query("CREATE TABLE legacy_access_handoff (singleton boolean PRIMARY KEY)");
    assert.equal(await older.accessReady(), false, "the handoff table without its migration entry: not ready");
    await old.query(`INSERT INTO schema_migrations VALUES ('${M4_ACCESS_HANDOFF_MIGRATION}')`);
    assert.equal(await older.accessReady(), false, "0416 and 0417 without the successor desk (0418): not ready");
    await old.query("INSERT INTO schema_migrations VALUES ('0418_legacy_access_desk_successor')");
    assert.equal(await older.accessReady(), false, "0418 without the sign-off lock (0419): not ready");
    await old.query("INSERT INTO schema_migrations VALUES ('0419_legacy_access_signoff_lock')");
    assert.equal(await older.accessReady(), false, "0419 without the operator member rule (0420): not ready");
    await old.query("INSERT INTO schema_migrations VALUES ('0420_legacy_access_operator_member')");
    assert.equal(await older.accessReady(), true, "0416 through 0420 recorded with every access table: ready");
  } finally {
    await older.close();
    await old.end();
    await pool.query(`DROP DATABASE IF EXISTS ${name}`);
  }
  const elsewhere = postgresTarget(URL.replace(/\/[^/?]+(\?|$)/, "/no_such_database$1"), ACTOR, operator, KEYS);
  try { assert.equal(await elsewhere.schemaReady(), false); } finally { await elsewhere.close(); }
});

test("the operator parent must exist in the target database", async () => {
  const target = postgresTarget(URL, ACTOR, operator, KEYS);
  try {
    assert.equal(await target.hasOperator(operator), true);
    assert.equal(await target.hasOperator(`absent-${randomUUID()}`), false);
  } finally { await target.close(); }
});

// Advisory locks are per database while pg_locks spans the cluster: only this database's holder.
const WRITER_PID_SQL = `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('legacy-import:m4-writer', 0)`;

test("every checkout of the writer session pool is the lock-holding session, fenced, and a broken release ends it", async (t) => {
  const { pool, url } = await isolatedImportDatabase(URL, "m4fence", (drop) => t.after(drop));
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Operator')", [operator]);
  const invocation = randomUUID();
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const target = postgresTarget(url, ACTOR, operator, KEYS);
  try {
    assert.equal(await target.claimWriter(), true);
    const { rows: [holder] } = await pool.query<{ pid: number }>(WRITER_PID_SQL);
    // A non-empty import through the session-bound writers, then the backend each checkout uses.
    await target.recordWrite(invocation, "started");
    const sources = legacy(c, r);
    const report = await runM4(sources, { writers: target.writers(), invocation, policy: await target.accessPolicy() },
      NOW, planM4(sources, "2026-11-23", KEYS.digest));
    assert.equal(report.ok, true);
    assert.ok(report.steps.some((s) => (s.write?.inserted ?? 0) > 0));
    const client = await pool.connect();
    try {
      const { rows: [lockPid] } = await client.query<{ pid: number }>(WRITER_PID_SQL);
      assert.equal(lockPid!.pid, holder!.pid, "the same session still holds the lock after every batch");
    } finally { client.release(); }
    assert.equal(await target.stillHeld(), true);
    assert.equal(target.lost(), false);
  } finally { await target.close(); }

  const side = new pg.Pool({ connectionString: url, max: 1 });
  const session = await side.connect();
  try {
    assert.equal((await session.query<{ held: boolean }>(WRITER_LOCK_SQL)).rows[0]!.held, true);
    const { rows: [own] } = await session.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const writer = new WriterSessionPool(session);
    for (let i = 0; i < 3; i++) {
      const checkout = await writer.connect();
      assert.equal((await checkout.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid, own!.pid);
      checkout.release();
    }
    assert.equal(((await writer.query("SELECT pg_backend_pid() AS pid")) as { rows: { pid: number }[] }).rows[0]!.pid, own!.pid);
    // One checkout at a time; a store that releases the session as broken ends all further writes.
    const held = await writer.connect();
    await assert.rejects(writer.connect(), (e: Error) => e.message === "m4.writerSessionBusy");
    held.release(new Error("broken"));
    assert.equal(writer.lost, true);
    await assert.rejects(writer.connect(), (e: Error) => e.message === "m4.writerLost");
    writer.close();
  } finally {
    try { session.release(true); } catch { /* already released */ }
    await side.end();
  }
  const next = postgresTarget(url, ACTOR, operator, KEYS);
  try { assert.equal(await next.claimWriter(), true); } finally { await next.close(); }
});

test("the fence fails closed when the live session no longer holds the writer lock, whatever else it holds", async () => {
  const side = new pg.Pool({ connectionString: URL, max: 1 });
  const session = await side.connect();
  try {
    assert.equal((await session.query<{ held: boolean }>(WRITER_LOCK_SQL)).rows[0]!.held, true);
    // Another bigint advisory lock on the same session must not pass for the writer lock.
    await session.query("SELECT pg_advisory_lock(424242)");
    const writer = new WriterSessionPool(session);
    assert.equal(await writer.fence(), true);
    await session.query("SELECT pg_advisory_unlock(hashtextextended('legacy-import:m4-writer', 0))");
    assert.equal(await writer.fence(), false);
    assert.equal(writer.lost, true);
    await assert.rejects(writer.connect(), (e: Error) => e.message === "m4.writerLost");
  } finally {
    // Destroying the session also drops any lock it still holds, even after a failed assertion.
    try { session.release(true); } catch { /* already released */ }
    await side.end();
  }
});

test("a lost lock session mid-write: no later batch runs, the attempt fails with writerLost and the lock is free", async () => {
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const dir = mkdtempSync(path.join(tmpdir(), "m4-lost-"));
  const sources = legacy(c, r);
  await pool.query("DELETE FROM legacy_import_target");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-11-23T01:00:00.000Z", finishedAt: "2026-11-23T01:05:00.000Z", totalRows: 1 }));
  const revision = "a".repeat(40), artifact = "e".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: URL, ...KEY_ENV,
  };
  let killed: number | undefined;
  const deps = (invocation: string, extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: invocation },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => sources[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
    target: (e) => {
      const real = postgresTarget(e.M4_DATABASE_URL!, ACTOR, operator, KEYS);
      return { ...real, writers: () => {
        const w = real.writers();
        // After the (non-empty) companies batch commits, the lock session is terminated.
        return { ...w, brandLinks: async (rows) => {
          const { rows: [holder] } = await pool.query<{ pid: number }>(WRITER_PID_SQL);
          killed = holder!.pid;
          await pool.query("SELECT pg_terminate_backend($1)", [killed]);
          return w.brandLinks(rows);
        } };
      } };
    },
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  try {
    assert.equal(await main(["keycheck"], deps(randomUUID())), 0);
    const planInvocation = randomUUID();
    assert.equal(await main(["plan"], deps(planInvocation)), 0);
    const plan = (JSON.parse(readFileSync(path.join(dir, "out", `${planInvocation}.plan.receipt.json`), "utf8")) as M4Receipt).plan!;
    const invocation = randomUUID();
    assert.equal(await main(["write"], deps(invocation, { M4_EXPECTED_PLAN: plan })), 1);
    assert.ok(killed);
    const receipt = JSON.parse(readFileSync(path.join(dir, "out", `${invocation}.write.receipt.json`), "utf8")) as M4Receipt;
    assert.deepEqual([receipt.status, receipt.code], ["failed", "m4.writerLost"]);
    assert.equal(receipt.steps.at(-1)!.step, "company");
    assert.equal(receipt.steps.at(-1)!.write!.inserted, 2);
    assert.deepEqual(receipt.unconfirmed, ["brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
    // The companies committed before the loss; nothing after it was written.
    const mapped = async (table: string, ids: string[]) => (await pool.query("SELECT 1 FROM legacy_id_maps WHERE legacy_table = $1 AND legacy_id = ANY($2::text[])", [table, ids])).rowCount;
    assert.equal(await mapped("company", [String(c), String(c + 1)]), 2);
    assert.equal(await mapped("brand_company", [`${r}-b`]), 0);
    assert.equal(await mapped("store", [String(c), String(c + 1)]), 0);
    assert.equal(await mapped("company_contact", [`${r}-l`]), 0);
    // The server released the lock with the session: a new writer can take it.
    const next = postgresTarget(URL, ACTOR, operator, KEYS);
    try { assert.equal(await next.claimWriter(), true); } finally { await next.close(); }
  } finally {
    await pool.query("DELETE FROM legacy_import_target");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one writer per target database: a second writer is refused until the first has closed", async () => {
  const first = postgresTarget(URL, ACTOR, operator, KEYS), second = postgresTarget(URL, ACTOR, operator, KEYS);
  try {
    assert.equal(await first.claimWriter(), true);
    assert.equal(await first.claimWriter(), true);
    assert.equal(await second.claimWriter(), false);
    // The lock is the session's own: batch transactions on other connections do not release it.
    await first.writers().companies([]);
    assert.equal(await second.claimWriter(), false);
    await first.close();
    assert.equal(await second.claimWriter(), true);
  } finally {
    // Both, whatever failed: an unclosed first target would keep the lock and the process alive.
    await Promise.allSettled([first.close(), second.close()]);
  }
});

test("waits on the writer session are bounded: a batch blocked by another transaction fails instead of waiting", async () => {
  assert.match(WRITER_SESSION_LIMITS_SQL, /lock_timeout = '60s'.*statement_timeout = '15min'.*idle_in_transaction_session_timeout = '15min'/);
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  // The same limits statement, with a lock wait short enough for a test.
  const target = postgresTarget(URL, ACTOR, operator, KEYS, WRITER_SESSION_LIMITS_SQL.replace("'60s'", "'300ms'"));
  const blocker = await pool.connect();
  try {
    assert.equal(await target.claimWriter(), true);
    // Another transaction holds the id-map key the companies batch must insert.
    await blocker.query("BEGIN");
    await blocker.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ('company', $1, 'organization', $2, 'imported', $3)",
      [String(c), randomUUID(), "0".repeat(64)]);
    const started = Date.now();
    const sources = legacy(c, r);
    await assert.rejects(runM4(sources, { writers: target.writers(), invocation: randomUUID(), policy: await target.accessPolicy() },
      NOW, planM4(sources, "2026-11-23", KEYS.digest)), (e: { code?: string }) => e.code === "55P03");
    assert.ok(Date.now() - started < 20_000);
    // The batch rolled back; the session and its lock are still good for the terminal receipt.
    assert.equal(await target.stillHeld(), true);
    assert.equal((await pool.query("SELECT 1 FROM legacy_id_maps WHERE legacy_table = 'company' AND legacy_id = $1", [String(c + 1)])).rowCount, 0);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
    await target.close();
  }
});

test("civil ID key: keycheck provisions the target once; a well-formed wrong key writes nothing; the right key stages, replays and opens", async (t) => {
  // A database of its own: the write's M-7 check reads the whole id map, so rows earlier tests imported into the
  // shared database would read as gone from this test's legacy rows.
  const db = await isolatedImportDatabase(URL, "m4key", (drop) => t.after(drop));
  const pool = db.pool;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const dir = mkdtempSync(path.join(tmpdir(), "m4-key-"));
  const sources = legacy(c, r);
  await pool.query("DELETE FROM legacy_import_target");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-11-23T01:00:00.000Z", finishedAt: "2026-11-23T01:05:00.000Z", totalRows: 1 }));
  const revision = "a".repeat(40), artifact = "e".repeat(64);
  const wrongKey = randomBytes(32).toString("base64");
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => sources[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL!), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const receipt = (d: CliDeps, kind: string) => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.receipt.json`), "utf8")) as M4Receipt;
  const staged = async () => (await pool.query("SELECT 1 FROM legacy_id_maps WHERE legacy_table = 'company' AND legacy_id = $1", [String(c)])).rowCount;
  try {
    // Before provisioning, no write; then provisioned once under the right key.
    const p = deps();
    assert.equal(await main(["plan"], p), 0);
    const plan = receipt(p, "plan").plan!;
    const early = deps({ M4_EXPECTED_PLAN: plan });
    assert.equal(await main(["write"], early), 2);
    assert.deepEqual([receipt(early, "write").code, await staged()], ["civilKey", 0]);
    assert.equal(await main(["keycheck"], deps()), 0);
    const { rows: [set] } = await pool.query("SELECT civil_key_check, civil_key_check_version FROM legacy_import_target");
    assert.ok(set.civil_key_check.length > 32);
    assert.equal(await main(["keycheck"], deps()), 0, "the same key is confirmed");
    const other = deps({ M4_CIVIL_ID_ENCRYPTION_KEY: wrongKey });
    assert.equal(await main(["keycheck"], other), 2);
    assert.equal(receipt(other, "keycheck").code, "civilKey");
    assert.deepEqual((await pool.query("SELECT civil_key_check FROM legacy_import_target")).rows[0].civil_key_check, set.civil_key_check, "never replaced");
    await assert.rejects(pool.query("UPDATE legacy_import_target SET civil_key_check = NULL, civil_key_check_version = NULL, civil_key_check_set_at = NULL"), (e: { code?: string }) => e.code === "23514");
    // A well-formed wrong key: refused before any step, nothing written.
    const wrong = deps({ M4_EXPECTED_PLAN: plan, M4_CIVIL_ID_ENCRYPTION_KEY: wrongKey });
    assert.equal(await main(["write"], wrong), 2);
    assert.deepEqual([receipt(wrong, "write").code, receipt(wrong, "write").steps.length, await staged()], ["civilKey", 0, 0]);
    // The right key: every step written, the civil ID opens, and a replay is unchanged.
    assert.equal(await main(["write"], deps({ M4_EXPECTED_PLAN: plan })), 0);
    const { rows: [row] } = await pool.query("SELECT civil_number_ciphertext FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [String(c)]);
    assert.equal(new CivilIdVault(KEYS.civilId).open(legacyCivilIdRef(String(c)), "KW", row.civil_number_ciphertext), String(c));
    const replay = deps({ M4_EXPECTED_PLAN: plan });
    assert.equal(await main(["write"], replay), 0);
    assert.ok(receipt(replay, "write").steps.every((s) => s.write!.inserted === 0));
    // promote: consumes the accepted write (the replay), then a linked person gets the staged values.
    const person = `m4-promote-${randomUUID()}`;
    await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Test Person', $2)", [person, `M4-${c}@example.invalid`]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person, String(c), "a".repeat(64)]);
    const accepted = { M4_ACCEPTED_WRITE: replay.env.M4_INVOCATION!, M4_EXPECTED_PLAN: plan };
    const wrongPromote = deps({ ...accepted, M4_CIVIL_ID_ENCRYPTION_KEY: wrongKey });
    assert.equal(await main(["promote"], wrongPromote), 2);
    assert.equal(receipt(wrongPromote, "promote").code, "civilKey");
    const wrongDigest = deps({ ...accepted, M4_CONTACT_DIGEST_KEY: randomBytes(32).toString("base64") });
    assert.equal(await main(["promote"], wrongDigest), 2);
    assert.equal(receipt(wrongDigest, "promote").code, "digestKey");
    // A staged row the accepted write did not stage is not its input: refused. This database is this test's own and
    // starts empty, so the test seeds one unrelated staged contact itself, then removes it before promoting.
    const unrelated = String(c + 500);
    await pool.query("INSERT INTO legacy_candidate_contacts (legacy_candidate_id, profile_handle, digest) VALUES ($1, $2, $3)", [unrelated, `unrelated-${r}`, "b".repeat(64)]);
    const mixed = deps(accepted);
    assert.equal(await main(["promote"], mixed), 2);
    assert.equal(receipt(mixed, "promote").code, "stagedInput");
    assert.equal((await pool.query("SELECT 1 FROM legacy_contact_promotions")).rowCount, 0, "a refused promote promotes nothing");
    await pool.query("DELETE FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [unrelated]);
    const promoted = deps(accepted);
    assert.equal(await main(["promote"], promoted), 0);
    const counted = receipt(promoted, "promote");
    assert.deepEqual([counted.status, counted.acceptedWrite, counted.plan], ["ok", accepted.M4_ACCEPTED_WRITE, plan]);
    assert.ok(counted.promotion!.promoted >= 1 && (counted.promotion!.email.promoted ?? 0) >= 1);
    const { rows: [mine] } = await pool.query("SELECT phone, civil_id, email FROM legacy_contact_promotions WHERE principal_id = $1", [person]);
    assert.deepEqual(mine, { phone: "promoted", civil_id: "promoted", email: "promoted" });
    const { rows: [civil] } = await pool.query("SELECT number_ciphertext FROM person_civil_ids WHERE principal_id = $1", [person]);
    assert.equal(new CivilIdVault(KEYS.civilId).open(person, "KW", civil.number_ciphertext), String(c), "re-sealed to the principal");
    assert.equal((await pool.query("SELECT 1 FROM principal_email_verifications WHERE principal_id = $1 AND verified AND source = 'legacy_import'", [person])).rowCount, 1);
    const rerun = deps(accepted);
    assert.equal(await main(["promote"], rerun), 0);
    assert.equal(receipt(rerun, "promote").promotion!.promoted, 0, "a re-run finds nothing pending");
    for (const file of readdirSync(path.join(dir, "out"))) {
      const text = readFileSync(path.join(dir, "out", file), "utf8");
      assert.ok(![wrongKey, KEY_ENV.M4_CIVIL_ID_ENCRYPTION_KEY, KEY_ENV.M4_CONTACT_DIGEST_KEY, `+96${c}`].some((v) => text.includes(v)), file);
    }
  } finally {
    await pool.query("ALTER TABLE legacy_import_target DISABLE TRIGGER legacy_import_target_civil_key_check_once");
    await pool.query("DELETE FROM legacy_import_target");
    await pool.query("ALTER TABLE legacy_import_target ENABLE TRIGGER legacy_import_target_civil_key_check_once");
    rmSync(dir, { recursive: true, force: true });
  }
});
