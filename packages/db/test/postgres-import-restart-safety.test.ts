import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 synthetic partial-commit recovery for the operator CLI's M-5 writes, on synthetic rows only. It is not a
// host or process restart and not a real import: each journey interrupts the first run in the middle of its write,
// inside this test process, then runs the same command again plainly:
//   - the interrupted run exits 1 with a `failed` receipt naming the steps it could not confirm,
//     the database holds only whole units (a transfer with its child and lines; a placement; a
//     decision with the session link it sets), and no session in the fixture database holds the writer lock;
//   - the plain re-run completes, and the whole database then matches a twin database that ran
//     the same command once without interruption, row for row in every table;
//   - a third run writes nothing: every row of every table is byte-identical before and after.
// The twin comparison leaves out only the columns the database fills from its own clock or a
// sequence (their names are asserted), and writes each work row id the store draws at random as
// that row's legacy ref wherever it appears, because two databases can never agree on those.
// Every other column of every table is compared as text.
// Each run, interrupted or twin, uses a database of its own (helpers/isolated-import-database):
// created, migrated, proven fresh, used by every CLI connection and dropped afterwards. Both
// databases are seeded with the same fixed ids, so the comparison needs no id mapping.
// Test-only: no store or CLI code is changed; the interruption is a wrapped target or the
// termination of the one session that holds the writer lock. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-11T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const GENERATION = "6f1d1d3e-2b0a-4a43-9a51-6a5b3c0d7e11";
const TARGET_ID = "9b0f3c58-7a3e-4c55-8f5e-2d4a1b6c7e90";
const FIX = {
  operator: "import-operator-restart", org7: "pay-org-7-restart", org8: "pay-org-8-restart",
  store10: "0d7c1e52-5b8a-4f0e-9d33-1c2b3a4d5e10", store20: "0d7c1e52-5b8a-4f0e-9d33-1c2b3a4d5e20",
  person1: "pay-person-1-restart", person4: "pay-person-4-restart",
} as const;
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;
/** Holders of the CLI's writer lock in the fixture database only (advisory locks are per database; pg_locks lists the whole server). */
const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const WRITER_HOLDERS_SQL = `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1 AND database = ${THIS_DATABASE}
  AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('legacy-import:m4-writer', 0)`;

const transfer = (id: number, extra: Row = {}): Row => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
const line = (id: number, transferId: number, extra: Row = {}): Row => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
/** 100: one line, complete. 300: a parent with a sub-company child (301) and two lines, the second at store 20. */
const payLegacy = (): Record<string, Row[]> => ({
  transfer: [transfer(100), transfer(300, { total: "43.000", company_total: "60.000", transfer_status: 1 }),
    transfer(301, { parent_transfer_id: 300, company_id: 8, start_date: null, end_date: null, transfer_status: 1 })],
  transfer_candidate: [line(1000, 100), line(3000, 300), line(3001, 300, { candidate_id: 4, store_id: 20, company_id: 8 })],
  contract: [{ contract_uuid: "c-hour", type: "HOURLY" }],
});

const CAND = "1001", GHOST = "1002", STORE = "501";
const CFIX = { org: "cand-org-restart", store: "0d7c1e52-5b8a-4f0e-9d33-1c2b3a4d5501", person: "cand-person-restart", bystander: "cand-bystander-restart" } as const;
const H1 = "c0a11011-0000-4000-8000-000000000001", H2 = "c0a11011-0000-4000-8000-000000000002", H3 = "c0a11011-0000-4000-8000-000000000003";
const F1 = "f0a11011-0000-4000-8000-000000000001", D2 = "f0a11011-0000-4000-8000-000000000002";
const hour = (uuid: string, candidate: string, day: string, status: number): Row => ({
  candidate_working_hour_uuid: uuid, candidate_id: candidate, store_id: STORE, date: day, start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`,
  total_time: 3600, start_location_lat: "29.3712", start_location_long: "47.9781", end_location_lat: "29.3712", end_location_long: "47.9781", note: null, status, via: "App",
});
/** Linked candidate 1001 at mapped store 501: an approved hour with its own feedback, a rejected hour with day feedback. 1002 is not linked. */
const candLegacy = (): Record<string, Row[]> => ({
  candidate: [{ candidate_id: CAND, store_id: STORE, deleted: 0 }, { candidate_id: GHOST, store_id: STORE, deleted: 0 }],
  candidate_working_hour: [hour(H1, CAND, "2026-11-01", 1), hour(H2, CAND, "2026-11-02", 2), hour(H3, GHOST, "2026-11-01", 1)],
  candidate_work_log_feedback: [
    { cwlf_uuid: F1, candidate_id: CAND, store_id: STORE, date: "2026-11-01", candidate_working_hour_uuid: H1, status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: "2026-11-01 12:00:00" },
    { cwlf_uuid: D2, candidate_id: CAND, store_id: STORE, date: "2026-11-02", candidate_working_hour_uuid: null, status: 2, note: null, reason: "Synthetic late reason", is_public: 0, rating: null, created_by: 9, created_at: "2026-11-02 12:00:00" },
  ],
  candidate_working_date: [
    { cwd_uuid: "d0a11011-0000-4000-8000-000000000001", candidate_id: CAND, store_id: STORE, date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 },
    { cwd_uuid: "d0a11011-0000-4000-8000-000000000002", candidate_id: CAND, store_id: STORE, date: "2026-11-02", total_time: 3600, total_approved: 0, total_pending: 0, total_rejected: 1 },
  ],
});

/**
 * A fresh database of its own, seeded with the fixed ids and the staging marker. Pay: two mapped companies and stores, two
 * linked people. Candidate hours: a company with store 501 mapped, a person linked to 1001 and a bystander linked to 1999.
 */
async function seeded(t: TestContext, label: string, kind: "payhistory" | "candidatework" = "payhistory"): Promise<Db> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  const { pool } = db;
  if (kind === "candidatework") {
    for (const id of [FIX.operator, CFIX.org]) await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [id]);
    await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [CFIX.store, CFIX.org, "a".repeat(64)]);
    await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ('store', $1, 'store', $2, 'imported', $3)", [STORE, CFIX.store, "b".repeat(64)]);
    for (const [id, legacyId] of [[CFIX.person, CAND], [CFIX.bystander, "1999"]]) {
      await pool.query("INSERT INTO principals (id) VALUES ($1)", [id]);
      await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacyId, "c".repeat(64)]);
    }
    await pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
    return db;
  }
  for (const id of [FIX.operator, FIX.org7, FIX.org8]) await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [id]);
  for (const [id, org] of [[FIX.store10, FIX.org7], [FIX.store20, FIX.org8]] as const) {
    await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [id, org, "a".repeat(64)]);
  }
  for (const [table, entity, legacyId, platformId] of [["company", "organization", "7", FIX.org7], ["company", "organization", "8", FIX.org8],
    ["store", "store", "10", FIX.store10], ["store", "store", "20", FIX.store20]]) {
    await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)",
      [table, legacyId, entity, platformId, "b".repeat(64)]);
  }
  for (const [id, legacyId] of [[FIX.person1, "1"], [FIX.person4, "4"]]) {
    await pool.query("INSERT INTO principals (id) VALUES ($1)", [id]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [id, legacyId, "c".repeat(64)]);
  }
  await pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  return db;
}

/** The CLI on one database: a refresh report with mirror provenance, a synthetic legacy reader, and `wrap` around each run's target. */
function cli(t: TestContext, db: Db, kind: "payhistory" | "candidatework", sources: () => Record<string, Row[]>) {
  const dir = mkdtempSync(path.join(tmpdir(), `m7-${kind}-`));
  // Its removal is registered as soon as it exists, before any file is written.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-11T01:00:00.000Z", finishedAt: "2026-12-11T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION }, lock, tables: { candidate: 4 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const run = async (wrap: (target: WriteTarget) => WriteTarget = (x) => x) => {
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: FIX.operator,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url, M4_INVOCATION: randomUUID() },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION, markers: 1 }];
        const rows = sources()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      // Every CLI connection is to this database, or the run fails.
      target: (e) => wrap(postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), FIX.operator, null)),
      provenance: () => ({ head: revision, clean: true, artifact }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([kind], d);
    const receipt = JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.receipt.json`), "utf8")) as M4Receipt;
    return { exit, receipt };
  };
  return { run };
}

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}

/** The columns the database fills from its own clock or a sequence, per public table. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ t: string; cols: string[] }>(`SELECT format('%I.%I', table_schema, table_name) AS t, array_agg(column_name::text ORDER BY column_name) AS cols
    FROM information_schema.columns WHERE table_schema = 'public'
      AND (is_identity = 'YES' OR column_default ~* '(now\\(\\)|clock_timestamp\\(\\)|current_timestamp|transaction_timestamp|statement_timestamp|localtimestamp|nextval\\()')
    GROUP BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.cols.filter((c) => !(KEPT[r.t] ?? []).includes(c))]));
}
/** Defaulted columns the import fills from legacy, so they stay in the comparison: a decision's legacy decision time. */
const KEPT: Record<string, string[]> = { "public.work_decisions": ["decided_at"] };

/** The work rows' ids, which the work store draws at random when it inserts, each with the legacy ref of its row. */
const GENERATED_IDS_SQL = `SELECT id::text AS id, legacy_ref AS ref FROM work_assignments WHERE legacy_ref IS NOT NULL
  UNION ALL SELECT id::text, legacy_ref FROM work_sessions WHERE legacy_ref IS NOT NULL
  UNION ALL SELECT id::text, legacy_ref FROM work_decisions WHERE legacy_ref IS NOT NULL`;

/**
 * Every public table's rows as text, without the clock- and sequence-filled columns, and with each
 * randomly drawn work id written as its row's legacy ref wherever it appears (the row's own id, a
 * session's placement or decision, a decision's sessions): what two databases can agree on.
 */
async function comparable(pool: pg.Pool): Promise<Record<string, string[]>> {
  const skip = await generatedColumns(pool);
  const { rows: ids } = await pool.query<{ id: string; ref: string }>(GENERATED_IDS_SQL);
  const named = (text: string) => ids.reduce((acc, x) => acc.replaceAll(x.id, `<${x.ref}>`), text);
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [skip[t] ?? []])).rows.map((x) => named(x.r)).sort()] as const)));
}

/** Run 2 matches the twin in every table, and run 3 changes no byte of any row. */
async function convergedAndStill(db: Db, twin: Record<string, string[]>, third: () => Promise<void>) {
  const mine = await comparable(db.pool);
  assert.deepEqual(Object.keys(mine), Object.keys(twin), "the same tables");
  for (const n of Object.keys(twin)) assert.deepEqual(mine[n], twin[n], `${n} matches the uninterrupted twin row for row`);
  const before = await exact(db.pool);
  await third();
  assert.deepEqual(await exact(db.pool), before, "a third run changes no row in any table, clock columns included");
}

/**
 * The intended writer: the one session in the fixture database that holds the CLI's writer lock, once it waits on a
 * row lock while running a statement that matches `pattern`. `beforeKill` runs at that moment; then the session is
 * terminated, and the result says whether termination succeeded and the session is gone.
 */
async function terminateWriterWhenBlocked(pool: pg.Pool, pattern: RegExp, beforeKill: () => Promise<void> = async () => undefined) {
  for (let i = 0; i < 400; i++) {
    const { rows } = await pool.query<{ pid: number; query: string; waiting: boolean }>(`SELECT a.pid, a.query, a.wait_event_type = 'Lock' AND a.state = 'active' AS waiting
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
      WHERE a.datname = current_database() AND l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = ${THIS_DATABASE}
        AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('legacy-import:m4-writer', 0)`);
    assert.ok(rows.length <= 1, "at most one session holds the writer lock");
    const w = rows[0];
    if (w?.waiting && pattern.test(w.query)) {
      await beforeKill();
      const { rows: [done] } = await pool.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [w.pid]);
      let gone = false;
      for (let j = 0; j < 200 && !gone; j++) {
        gone = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [w.pid])).rowCount === 0;
        if (!gone) await new Promise((r) => setTimeout(r, 10));
      }
      return { query: w.query.trim().slice(0, 40), terminated: done!.ok, gone };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the writer never waited on the held row");
}

const writerHolders = async (pool: pg.Pool) => (await pool.query<{ n: number }>(WRITER_HOLDERS_SQL)).rows[0]!.n;
/**
 * A CLI child that just exited may still hold its session lock while its backend leaves, so one pg_locks read can race
 * the teardown: poll until no holder is left, within a short deadline (5 s), and return the last count.
 */
async function writerHoldersAfterExit(pool: pg.Pool, deadlineMs = 5_000): Promise<number> {
  const until = Date.now() + deadlineMs;
  let n = await writerHolders(pool);
  while (n !== 0 && Date.now() < until) { await new Promise((r) => setTimeout(r, 50)); n = await writerHolders(pool); }
  return n;
}
const PAY_MODEL = ["public.legacy_pay_history_children", "public.legacy_pay_history_lines", "public.legacy_pay_history_transfers"];
const payUnits = async (pool: pg.Pool) => {
  const { rows } = await pool.query<{ ref: string; children: number; lines: number }>(`SELECT t.legacy_ref AS ref,
      (SELECT count(*)::int FROM legacy_pay_history_children c WHERE c.transfer_ref = t.legacy_ref) AS children,
      (SELECT count(*)::int FROM legacy_pay_history_lines l WHERE l.transfer_ref = t.legacy_ref) AS lines
    FROM legacy_pay_history_transfers t ORDER BY 1`);
  const { rows: [orphans] } = await pool.query<{ n: number }>(`SELECT ((SELECT count(*) FROM legacy_pay_history_lines l WHERE NOT EXISTS (SELECT 1 FROM legacy_pay_history_transfers t WHERE t.legacy_ref = l.transfer_ref))
    + (SELECT count(*) FROM legacy_pay_history_children c WHERE NOT EXISTS (SELECT 1 FROM legacy_pay_history_transfers t WHERE t.legacy_ref = c.transfer_ref)))::int AS n`);
  return { units: rows, orphans: orphans!.n };
};
/** A whole transfer as the plan has it: 100 has one line, 300 its child and two lines. */
const WHOLE: Record<string, { children: number; lines: number }> = { "lht:100": { children: 0, lines: 1 }, "lht:300": { children: 1, lines: 2 } };

/** The twin: the same command once, uninterrupted, on a database of its own; its comparable snapshot. */
async function payTwin(t: TestContext) {
  const twin = await seeded(t, "m7paytwin");
  const c = cli(t, twin, "payhistory", payLegacy);
  const once = await c.run();
  assert.deepEqual([once.exit, once.receipt.status, once.receipt.payHistory!.write], [0, "ok", { inserted: 2, unchanged: 0, conflicts: 0, refused: {} }]);
  assert.deepEqual((await payUnits(twin.pool)).units.map((u) => u.ref), ["lht:100", "lht:300"]);
  return await comparable(twin.pool);
}

/** Run 2 converges on the twin and run 3 writes nothing; shared by both pay journeys. */
async function payConverges(db: Db, c: ReturnType<typeof cli>, twin: Record<string, string[]>, rerunWrite: unknown) {
  const second = await c.run();
  assert.deepEqual([second.exit, second.receipt.status, second.receipt.code], [0, "ok", undefined], "the plain re-run completes");
  assert.deepEqual(second.receipt.payHistory!.write, rerunWrite);
  assert.equal(second.receipt.payHistory!.reconciliation.storeMatchesPlan, true);
  assert.equal(second.receipt.payHistory!.complete, true);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  await convergedAndStill(db, twin, async () => {
    const third = await c.run();
    assert.deepEqual([third.exit, third.receipt.status, third.receipt.payHistory!.write], [0, "ok", { inserted: 0, unchanged: 2, conflicts: 0, refused: {} }]);
  });
}

test("M-7 synthetic partial-commit recovery, payhistory: a writer session terminated mid-transaction leaves no part of any transfer, releases the writer lock in the fixture database, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const twin = await payTwin(t);
  const db = await seeded(t, "m7paykill");
  const c = cli(t, db, "payhistory", payLegacy);
  // The columns left out of the twin comparison are the clock-filled ones; in the read model, imported_at only.
  const skip = await generatedColumns(db.pool);
  assert.deepEqual(PAY_MODEL.map((n) => skip[n] ?? []), [[], ["imported_at"], ["imported_at"]]);
  const before = await exact(db.pool);

  // Run 1: a second session holds store 20's row, so the insert of transfer 300's lines (the last
  // statement of its unit, after transfer 100 and 300's own row and child) waits on it inside the
  // open import transaction. The writer session is then terminated there, as a crash would.
  const blocker = new pg.Client({ connectionString: db.url });
  blocker.on("error", () => undefined);
  t.after(() => blocker.end().catch(() => undefined));
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT 1 FROM organization_stores WHERE id = $1 FOR UPDATE", [FIX.store20]);
  let inserted: string[] = [];
  const kill = () => terminateWriterWhenBlocked(db.pool, /^\s*INSERT INTO legacy_pay_history_lines/, async () => {
    // Inside that transaction transfer 100 and 300's row are already written; from outside nothing is visible yet.
    inserted = (await db.pool.query<{ ref: string }>("SELECT legacy_ref AS ref FROM legacy_pay_history_transfers")).rows.map((x) => x.ref);
  }).finally(() => blocker.query("ROLLBACK"));
  let killer: ReturnType<typeof kill> | undefined;
  const first = await c.run((target) => ({ ...target, payHistory: () => {
    const store = target.payHistory();
    return { stored: () => store.stored(), importTransfers: (ts, lc) => { killer = kill(); return store.importTransfers(ts, lc); } };
  } }));
  let killedAt;
  try { killedAt = await killer; } finally { await blocker.end(); }
  assert.deepEqual({ ...killedAt, inserted }, { query: "INSERT INTO legacy_pay_history_lines (le", terminated: true, gone: true, inserted: [] },
    "the writer-lock holder was terminated while 300's lines waited, and its session is gone; nothing was committed yet");
  assert.deepEqual([first.exit, first.receipt.status, first.receipt.code, first.receipt.unconfirmed], [1, "failed", "m4.writerLost", ["legacy_pay_history"]]);
  assert.equal(first.receipt.payHistory, undefined, "a failed run reports no counts");
  assert.deepEqual(await payUnits(db.pool), { units: [], orphans: 0 }, "the whole transaction died with the session: no transfer, child or line");
  assert.deepEqual(await exact(db.pool), before, "no table changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await payConverges(db, c, twin, { inserted: 2, unchanged: 0, conflicts: 0, refused: {} });
});

test("M-7 synthetic partial-commit recovery, payhistory: a store call that fails after committing its first transfer leaves that transfer whole, releases the writer lock in the fixture database, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const twin = await payTwin(t);
  const db = await seeded(t, "m7paypart");
  const c = cli(t, db, "payhistory", payLegacy);
  const before = await exact(db.pool);

  // Run 1: the store commits the plan's first transfer as its own call, then the write fails.
  let committed: string[] = [];
  const first = await c.run((target) => ({ ...target, payHistory: () => {
    const store = target.payHistory();
    return { stored: () => store.stored(), importTransfers: async (ts, lc) => {
      const r = await store.importTransfers(ts.slice(0, 1), lc);
      committed = ts.slice(0, 1).map((x) => x.legacyRef);
      assert.equal(r.inserted, 1);
      throw new Error("interrupted after the first transfer");
    } };
  } }));
  assert.deepEqual([first.exit, first.receipt.status, first.receipt.code, first.receipt.unconfirmed], [1, "failed", "m5pay.write", ["legacy_pay_history"]]);
  assert.equal(first.receipt.payHistory, undefined);
  assert.equal(committed.length, 1);
  const held = await payUnits(db.pool);
  assert.deepEqual(held, { units: [{ ref: committed[0]!, ...WHOLE[committed[0]!]! }], orphans: 0 }, "exactly the committed transfer, whole");
  const after = await exact(db.pool);
  assert.deepEqual(Object.keys(after).filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])).sort(),
    PAY_MODEL.filter((n) => committed[0] === "lht:300" || n !== "public.legacy_pay_history_children"), "only the read model changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await payConverges(db, c, twin, { inserted: 1, unchanged: 1, conflicts: 0, refused: {} });
});

const WORK = ["public.work_assignments", "public.work_decisions", "public.work_sessions"];
type CandCounts = Record<"work_assignments" | "work_sessions" | "work_decisions", [inserted: number, unchanged: number]>;
const candWrite = (r: M4Receipt): CandCounts => {
  const x = r.candidateWork!.tables;
  return { work_assignments: [x.work_assignments.inserted, x.work_assignments.unchanged], work_sessions: [x.work_sessions.inserted, x.work_sessions.unchanged],
    work_decisions: [x.work_decisions.inserted, x.work_decisions.unchanged] };
};
/** Placements, sessions (with the legacy ref of the decision each links to) and decisions (with how many sessions each names), by legacy ref. */
const candUnits = async (pool: pg.Pool) => ({
  placements: (await pool.query<{ ref: string }>("SELECT legacy_ref AS ref FROM work_assignments ORDER BY 1")).rows.map((x) => x.ref),
  sessions: (await pool.query<{ ref: string; decision: string | null }>(`SELECT s.legacy_ref AS ref, d.legacy_ref AS decision FROM work_sessions s
    LEFT JOIN work_decisions d ON d.id = s.decision_id ORDER BY 1`)).rows,
  decisions: (await pool.query<{ ref: string; sessions: number }>("SELECT legacy_ref AS ref, cardinality(session_ids) AS sessions FROM work_decisions ORDER BY 1")).rows,
});
const PLACE = `place:${CAND}:${STORE}:2026-11-01`;
const CAND_DONE = {
  placements: [PLACE],
  sessions: [{ ref: `cwh:${H1}`, decision: `cwlf:${F1}` }, { ref: `cwh:${H2}`, decision: `cwlf:${D2}` }],
  decisions: [{ ref: `cwlf:${F1}`, sessions: 1 }, { ref: `cwlf:${D2}`, sessions: 1 }],
};

async function candTwin(t: TestContext) {
  const twin = await seeded(t, "m7candtwin", "candidatework");
  const c = cli(t, twin, "candidatework", candLegacy);
  const once = await c.run();
  assert.deepEqual([once.exit, once.receipt.status], [0, "ok"]);
  assert.deepEqual(candWrite(once.receipt), { work_assignments: [1, 0], work_sessions: [2, 0], work_decisions: [2, 0] });
  assert.deepEqual(await candUnits(twin.pool), CAND_DONE);
  return await comparable(twin.pool);
}

async function candConverges(db: Db, c: ReturnType<typeof cli>, twin: Record<string, string[]>, rerun: CandCounts) {
  const second = await c.run();
  assert.deepEqual([second.exit, second.receipt.status, second.receipt.code], [0, "ok", undefined], "the plain re-run completes");
  assert.deepEqual(candWrite(second.receipt), rerun);
  assert.deepEqual([second.receipt.candidateWork!.complete, second.receipt.candidateWork!.days.clean], [true, true]);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "run 2 released the writer lock in the fixture database");
  assert.deepEqual(await candUnits(db.pool), CAND_DONE);
  await convergedAndStill(db, twin, async () => {
    const third = await c.run();
    assert.deepEqual([third.exit, third.receipt.status], [0, "ok"]);
    assert.deepEqual(candWrite(third.receipt), { work_assignments: [0, 1], work_sessions: [0, 2], work_decisions: [0, 2] });
  });
}

test("M-7 synthetic partial-commit recovery, candidatework: a writer session terminated inside the sessions transaction keeps the committed placement, leaves no session or decision, releases the writer lock in the fixture database, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const twin = await candTwin(t);
  const db = await seeded(t, "m7candkill", "candidatework");
  const c = cli(t, db, "candidatework", candLegacy);
  // Left out of the twin comparison in the work tables: the clock-filled columns only (the random ids are written as legacy refs instead).
  const skip = await generatedColumns(db.pool);
  const leftOut = WORK.map((n) => skip[n] ?? []);
  const before = await exact(db.pool);

  // Run 1: placements commit; then a second session holds the new placement's row, so the first session insert
  // (which must share-lock its placement) waits inside the sessions transaction, and the writer session is terminated there.
  const blocker = new pg.Client({ connectionString: db.url });
  blocker.on("error", () => undefined);
  t.after(() => blocker.end().catch(() => undefined));
  await blocker.connect();
  let killer: ReturnType<typeof terminateWriterWhenBlocked> | undefined;
  let killedAt: Awaited<ReturnType<typeof terminateWriterWhenBlocked>> | undefined;
  try {
    const first = await c.run((target) => ({ ...target, workImport: (links) => {
      const store = target.workImport(links);
      return { ...store,
        importPlacements: (r) => store.importPlacements(r),
        importSessions: async (r) => {
          await blocker.query("BEGIN");
          await blocker.query("SELECT 1 FROM work_assignments WHERE legacy_ref = $1 FOR UPDATE", [PLACE]);
          killer = terminateWriterWhenBlocked(db.pool, /^\s*INSERT INTO work_sessions/).finally(() => blocker.query("ROLLBACK"));
          return store.importSessions(r);
        },
        importDecisions: (r) => store.importDecisions(r) };
    } }));
    killedAt = await killer;
    assert.match(killedAt!.query, /^INSERT INTO work_sessions/);
    assert.deepEqual([killedAt!.terminated, killedAt!.gone], [true, true], "the writer-lock holder was terminated and its session is gone");
    assert.deepEqual([first.exit, first.receipt.status, first.receipt.code], [1, "failed", "m4.writerLost"]);
    assert.deepEqual(first.receipt.unconfirmed, ["work_assignments", "work_sessions", "work_decisions"], "every work table listed as unconfirmed");
    assert.equal(first.receipt.candidateWork, undefined, "a failed run reports no counts");
  } finally { await blocker.end(); }
  assert.deepEqual(await candUnits(db.pool), { placements: [PLACE], sessions: [], decisions: [] }, "the committed placement whole; no session or decision");
  const after = await exact(db.pool);
  assert.deepEqual(Object.keys(after).filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), ["public.work_assignments"], "only the placement table changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "no session in the fixture database holds the writer lock");

  await candConverges(db, c, twin, { work_assignments: [0, 1], work_sessions: [2, 0], work_decisions: [2, 0] });
  assert.deepEqual(leftOut, [["created_at", "updated_at"], [], ["created_at", "status_changed_at", "updated_at"]], "named for the evidence");
  const { rows: decided } = await db.pool.query<{ ref: string; at: string }>("SELECT legacy_ref AS ref, to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS at FROM work_decisions ORDER BY 1");
  assert.equal(decided.length, 2);
  assert.ok(decided.every((d) => d.at.startsWith("2026-11-0")), "decided_at is the legacy time, so it is compared");
});

test("M-7 synthetic partial-commit recovery, candidatework: a decisions call that fails after committing its first decision leaves that decision and its session link whole, releases the writer lock in the fixture database, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const twin = await candTwin(t);
  const db = await seeded(t, "m7candpart", "candidatework");
  const c = cli(t, db, "candidatework", candLegacy);
  const before = await exact(db.pool);

  // Run 1: placements and sessions commit; the decisions store commits the first decision as its own call, then the write fails.
  let committed: string[] = [];
  const first = await c.run((target) => ({ ...target, workImport: (links) => {
    const store = target.workImport(links);
    return { ...store,
      importPlacements: (r) => store.importPlacements(r),
      importSessions: (r) => store.importSessions(r),
      importDecisions: async (r) => {
        const done = await store.importDecisions(r.slice(0, 1));
        committed = r.slice(0, 1).map((x) => x.legacyRef);
        assert.equal(done.inserted, 1);
        throw new Error("interrupted after the first decision");
      } };
  } }));
  assert.deepEqual([first.exit, first.receipt.status, first.receipt.code], [1, "failed", "m5.candidate.write"]);
  assert.deepEqual(first.receipt.unconfirmed, ["work_assignments", "work_sessions", "work_decisions"]);
  assert.equal(committed.length, 1);
  const linked = CAND_DONE.sessions.map((x) => x.decision === committed[0] ? x : { ...x, decision: null });
  assert.deepEqual(await candUnits(db.pool), { placements: CAND_DONE.placements, sessions: linked, decisions: CAND_DONE.decisions.filter((d) => d.ref === committed[0]) },
    "the committed decision whole, its session linked to it, the other session undecided");
  const after = await exact(db.pool);
  assert.deepEqual(Object.keys(after).filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), WORK, "only the work tables changed");
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the failed run released the writer lock in the fixture database");

  await candConverges(db, c, twin, { work_assignments: [0, 1], work_sessions: [0, 2], work_decisions: [1, 1] });
});
