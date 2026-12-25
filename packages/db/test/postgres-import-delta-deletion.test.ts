import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 deltas and deletions: what the operator CLI does today when legacy changes between two runs. Hours keep changing
// until the final sync, so this pins the second run after a complete first run, for `candidatework` (legacy
// `candidate_working_hour`, `candidate_work_log_feedback`) and `payhistory` (legacy `transfer`, `transfer_candidate`):
// a new legacy row, a changed one, a hard-deleted one and (pay) a soft-deleted line. For each it pins the receipt's
// counts, the refs the private report names, the legacy totals comparison and the exit code; that nothing already
// stored is changed or deleted, row for row; that every other table is unchanged row for row; and that a third run on
// the same legacy rows changes nothing. It is a characterization of today's CLI, not a change to it.
//
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix dlta_<run>_, where <run> is
// DELTA_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and dropped
// afterwards; its temporary directory is named dlta-<run>- so a harness can sweep what a killed run leaves. Synthetic
// data only: no legacy copy is read and nothing here is a rehearsal on staging. Receipts carry counts and codes only.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (DELTA_LEDGER, set only by the harness, with DELTA_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.DELTA_LEDGER;
if (LEDGER !== undefined && (process.env.DELTA_RUN === undefined || path.basename(LEDGER) !== `${process.env.DELTA_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("DELTA_LEDGER is not this run's ledger");
/**
 * DELTA_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.DELTA_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's admin tag (`<run prefix>admin`), so the harness's sweep can end it by that tag
  // even before its CREATE shows in pg_stat_activity (helpers/run-database-ledger).
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.DELTA_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "DELTA_RUN is a short lower-case token");
const PREFIX = `dlta_${RUN}_`;
const NOW = "2026-12-10T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;
type Mode = "candidatework" | "payhistory";
type Sources = Record<string, Row[]>;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the delta and deletion journeys");
});

// --- candidatework fixtures ---------------------------------------------------------------------
const CAND = "1001", STORE = "501";
const H1 = "c0a17011-0000-4000-8000-000000000001", H2 = "c0a17011-0000-4000-8000-000000000002", H3 = "c0a17011-0000-4000-8000-000000000003", H4 = "c0a17011-0000-4000-8000-000000000004";
const F1 = "f0a17011-0000-4000-8000-000000000001", F3 = "f0a17011-0000-4000-8000-000000000003";
const W1 = "d0a17011-0000-4000-8000-000000000001", W2 = "d0a17011-0000-4000-8000-000000000002", W3 = "d0a17011-0000-4000-8000-000000000003", W4 = "d0a17011-0000-4000-8000-000000000004";
const hour = (uuid: string, day: string, status = 1, extra: Row = {}): Row => ({
  candidate_working_hour_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`,
  total_time: 3600, start_location_lat: "29.3712", start_location_long: "47.9781", end_location_lat: "29.3712", end_location_long: "47.9781", note: null, status, via: "App", ...extra,
});
const feedback = (uuid: string, hourUuid: string, day: string): Row => ({
  cwlf_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, candidate_working_hour_uuid: hourUuid, status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: `${day} 12:00:00`,
});
const dayRow = (uuid: string, day: string, total = 3600): Row => ({ cwd_uuid: uuid, candidate_id: CAND, store_id: STORE, date: day, total_time: total, total_approved: 1, total_pending: 0, total_rejected: 0 });
/** Linked candidate 1001 at mapped store 501: three approved one-hour days in November, two with their own feedback. */
const hours = (): Sources => ({
  candidate: [{ candidate_id: CAND, store_id: STORE, deleted: 0 }],
  candidate_working_hour: [hour(H1, "2026-11-01"), hour(H2, "2026-11-02"), hour(H3, "2026-11-03")],
  candidate_work_log_feedback: [feedback(F1, H1, "2026-11-01"), feedback(F3, H3, "2026-11-03")],
  candidate_working_date: [dayRow(W1, "2026-11-01"), dayRow(W2, "2026-11-02"), dayRow(W3, "2026-11-03")],
});

// --- payhistory fixtures ------------------------------------------------------------------------
const transfer = (id: number, extra: Row = {}): Row => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m at 2.000 an hour, bonus 5.000 less 0.500 commission: 21.500.
const line = (id: number, transferId: number, extra: Row = {}): Row => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
/** Complete transfers 100 (October), 200 (November, two lines) and 300 (September), all company 7, linked person 1, mapped store 10. */
const pay = (): Sources => ({
  transfer: [transfer(100), transfer(200, { total: "43.000", company_total: "60.000", start_date: "2026-11-01", end_date: "2026-11-30 23:59:59" }),
    transfer(300, { start_date: "2026-09-01", end_date: "2026-09-30 23:59:59" })],
  transfer_candidate: [line(1000, 100), line(2000, 200), line(2001, 200), line(3000, 300)],
  contract: [{ contract_uuid: "c-hour", type: "HOURLY" }],
});

/** A fresh database of the journey's own: the operator, company 7 with store 10 (pay) or a company with store 501 (hours), and the linked person. */
async function isolated(t: TestContext, mode: Mode) {
  const db = await ownDatabase(mode === "candidatework" ? "cw" : "pay", (drop) => t.after(drop), PREFIX);
  const { pool } = db;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM work_sessions) AS s, (SELECT count(*)::int FROM legacy_pay_history_transfers) AS h")).rows,
    [{ p: 0, s: 0, h: 0 }], "the journey's own database starts with no person, session or pay history");
  const operator = `import-operator-${randomUUID()}`, org = `dlta-org-${randomUUID()}`, store = randomUUID(), person = `dlta-person-${randomUUID()}`;
  for (const id of [operator, org]) await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [id]);
  await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [store, org, "a".repeat(64)]);
  const maps = mode === "candidatework" ? [["store", "store", STORE, store]] : [["company", "organization", "7", org], ["store", "store", "10", store]];
  for (const [table, entity, legacyId, platformId] of maps) {
    await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, legacyId, entity, platformId, "b".repeat(64)]);
  }
  await pool.query("INSERT INTO principals (id) VALUES ($1)", [person]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [person, mode === "candidatework" ? CAND : "1", "c".repeat(64)]);
  return Object.assign(db, { operator, org, store, person });
}

/** A staging-marked target, a refresh report with mirror provenance, the CLI's deps over the current synthetic rows, and the files it wrote. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, mode: Mode, sourcesOf: () => Sources) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), `dlta-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-10T01:00:00.000Z", finishedAt: "2026-12-10T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 4 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const deps = (): CliDeps => ({
    env: { ...env, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      const rows = sourcesOf()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
      return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
    } }),
    // Every CLI connection is to the journey's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, WRITER_SESSION_LIMITS_SQL),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${mode}.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main([mode], d);
    return { exit, receipt: file(d, "receipt") as M4Receipt, report: () => file(d, "report") as Record<string, any> };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((name) => name.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, receipts };
}

/** Every public table (pg_tables), each as its rows' whole text, sorted. */
async function snapshot(pool: IsolatedImportDatabase["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The tables whose rows differ between two snapshots, and for each the rows added and removed. */
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = new Set(before[t] ?? []), b = new Set(after[t] ?? []);
    const added = [...b].filter((r) => !a.has(r)), removed = [...a].filter((r) => !b.has(r));
    if (added.length || removed.length) out[t] = { added, removed };
  }
  return out;
}

/** Baseline run (complete), legacy changes, second run, third run on the same rows: the journey checks what each returns. */
async function journey(t: TestContext, mode: Mode, change: (s: Sources) => Sources) {
  const db = await isolated(t, mode);
  let sources = mode === "candidatework" ? hours() : pay();
  const h = await harness(t, db, mode, () => sources);
  const baseline = await h.run();
  assert.deepEqual([baseline.exit, baseline.receipt.status], [0, "ok"], "the baseline run completes");
  const section = (r: M4Receipt) => (mode === "candidatework" ? r.candidateWork : r.payHistory) as any;
  assert.equal(section(baseline.receipt).complete, true, "the baseline run is complete");
  assert.equal(section(baseline.receipt).legacyTotals.clean, true, "the baseline legacy totals are clean");
  const stored = await snapshot(db.pool);
  sources = change(sources);
  const second = await h.run();
  const afterSecond = await snapshot(db.pool);
  const third = await h.run();
  const afterThird = await snapshot(db.pool);
  return { db, baseline, second, third, stored, afterSecond, afterThird, section, receipts: h.receipts };
}

/** No receipt carries a ref, person, organization, store, amount, place or time. */
function noPrivate(receipts: () => { name: string; text: string }[], values: string[]) {
  for (const f of receipts()) for (const v of values) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
}


// --- candidatework journeys ---------------------------------------------------------------------
const CW_PRIVATE = (db: { person: string; org: string; store: string }) => [db.person, db.org, db.store, H1, H2, H3, H4, F1, F3, W1, W2, W3, W4, "cwh:", "cwlf:", "29.3712", "47.9781", "2026-11"];
type CwTable = "work_assignments" | "work_sessions" | "work_decisions";
/** [legacy, inserted, unchanged, updated, conflicts, skipped, missing, extra, held] per table, and nothing refused or flagged. */
function cwCounts(c: any): Record<CwTable, number[]> {
  for (const t of ["work_assignments", "work_sessions", "work_decisions"] as const) assert.deepEqual([c.tables[t].refused, c.tables[t].issues, c.tables[t].unaccounted], [{}, {}, 0], `${t}: nothing refused, flagged or unaccounted`);
  return Object.fromEntries((["work_assignments", "work_sessions", "work_decisions"] as const).map((t) => { const x = c.tables[t]; return [t, [x.legacy, x.inserted, x.unchanged, x.updated, x.conflicts, x.skipped, x.missing, x.extra, x.held]]; })) as Record<CwTable, number[]>;
}
/** The report's refs per table: conflicts, missing, skipped, extra and held, only where any. */
function cwRefs(report: any): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const [t, refs] of Object.entries<any>(report.tables)) for (const k of ["conflicts", "missing", "skipped", "extra", "held"]) if (refs[k].length) (out[t] ??= {})[k] = refs[k];
  return out;
}
const NOVEMBER = { legacyCandidateId: CAND, legacyStoreId: STORE, month: "2026-11", status: "approved" };
/** A run's counts with this run's inserts folded into unchanged: what a later run on the same rows should report. */
function settled(section: any): any {
  const copy = structuredClone(section);
  for (const x of [...Object.values<any>(copy.tables ?? {}), ...(copy.write ? [copy.write] : [])]) { x.unchanged += x.inserted; x.inserted = 0; }
  return copy;
}
/** Third run, same legacy rows: the same exit, nothing inserted, the same counts otherwise, and no row in any table changes. */
function sameAgain(j: Awaited<ReturnType<typeof journey>>) {
  assert.deepEqual([j.third.exit, j.third.receipt.status], [j.second.exit, j.second.receipt.status], "a third run on the same legacy rows exits the same way");
  assert.deepEqual(j.section(j.third.receipt), settled(j.section(j.second.receipt)), "a third run inserts nothing and reports the same counts otherwise");
  assert.deepEqual(diff(j.afterSecond, j.afterThird), {}, "a third run changes no row in any table");
}

test("DELTA_CW_NEW a new legacy hour for the linked candidate is inserted, nothing already stored changes, and the totals stay clean", async (t) => {
  const j = await journey(t, "candidatework", (s) => ({ ...s, candidate_working_hour: [...s.candidate_working_hour!, hour(H4, "2026-11-04")], candidate_working_date: [...s.candidate_working_date!, dayRow(W4, "2026-11-04")] }));
  const c = j.section(j.second.receipt);
  assert.deepEqual([j.second.exit, j.second.receipt.status, c.complete, c.clean], [0, "ok", true, true], "the second run completes clean");
  assert.deepEqual(cwCounts(c), { work_assignments: [1, 0, 1, 0, 0, 0, 0, 0, 0], work_sessions: [4, 1, 3, 0, 0, 0, 0, 0, 0], work_decisions: [2, 0, 2, 0, 0, 0, 0, 0, 0] }, "one session inserted, the rest unchanged");
  assert.deepEqual(cwRefs(j.second.report()), {}, "the report names no conflict, missing, extra or held ref");
  assert.deepEqual([c.days, c.legacyTotals], [{ compared: 4, notCompared: 0, drift: {}, clean: true }, { keys: 1, matching: 1, gaps: {}, unexplained: 0, unreadable: 0, unusable: 0, clean: true }]);
  const d = diff(j.stored, j.afterSecond);
  assert.deepEqual(Object.keys(d), ["public.work_sessions"], "only work_sessions changed");
  assert.deepEqual([d["public.work_sessions"]!.removed, d["public.work_sessions"]!.added.length], [[], 1], "one row added, none removed or changed");
  assert.ok(d["public.work_sessions"]!.added[0]!.includes(`cwh:${H4}`), "the added row is the new hour");
  sameAgain(j);
  noPrivate(j.receipts, CW_PRIVATE(j.db));
});

test("DELTA_CW_CHANGED a changed legacy hour is held as a conflict and not overwritten; its key is unexplained and the run exits 3", async (t) => {
  const j = await journey(t, "candidatework", (s) => ({ ...s, candidate_working_hour: s.candidate_working_hour!.map((x) => x.candidate_working_hour_uuid === H2 ? { ...x, end_time: "2026-11-02 11:00:00", total_time: 7200 } : x) }));
  const c = j.section(j.second.receipt);
  assert.deepEqual([j.second.exit, j.second.receipt.status, c.complete, c.clean], [3, "incomplete", false, false], "the changed hour leaves the run incomplete (exit 3)");
  assert.deepEqual(cwCounts(c), { work_assignments: [1, 0, 1, 0, 0, 0, 0, 0, 0], work_sessions: [3, 0, 2, 0, 1, 0, 0, 0, 1], work_decisions: [2, 0, 2, 0, 0, 0, 0, 0, 0] }, "the changed session is a conflict and held");
  assert.deepEqual(cwRefs(j.second.report()), { work_sessions: { conflicts: [`cwh:${H2}`], held: [`cwh:${H2}`] } }, "the report names exactly the changed hour");
  assert.deepEqual(c.days, { compared: 3, notCompared: 0, drift: { missing_here: 1 }, clean: false }, "the held session's day is not read back");
  assert.deepEqual(c.legacyTotals, { keys: 1, matching: 0, gaps: {}, unexplained: 1, unreadable: 0, unusable: 0, clean: false });
  assert.deepEqual(j.second.report().legacyTotals.unexplained, [NOVEMBER], "the changed hour's key is the unexplained one");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed");
  sameAgain(j);
  noPrivate(j.receipts, CW_PRIVATE(j.db));
});

test("DELTA_CW_DELETED_HOUR an hour hard-deleted from legacy stays stored, unchanged, and is reported as extra; its key is unexplained and the run exits 3", async (t) => {
  const j = await journey(t, "candidatework", (s) => ({ ...s, candidate_working_hour: s.candidate_working_hour!.filter((x) => x.candidate_working_hour_uuid !== H2) }));
  const c = j.section(j.second.receipt);
  assert.deepEqual([j.second.exit, j.second.receipt.status, c.complete, c.clean], [3, "incomplete", false, false], "the deleted hour leaves the run incomplete (exit 3)");
  assert.deepEqual(cwCounts(c), { work_assignments: [1, 0, 1, 0, 0, 0, 0, 0, 0], work_sessions: [2, 0, 2, 0, 0, 0, 0, 1, 0], work_decisions: [2, 0, 2, 0, 0, 0, 0, 0, 0] }, "the deleted hour is extra, not missing or held");
  assert.equal(c.tables.work_sessions.imported, 3, "all three sessions are still stored");
  assert.deepEqual(cwRefs(j.second.report()), { work_sessions: { extra: [`cwh:${H2}`] } }, "the report names exactly the deleted hour");
  assert.deepEqual(c.days, { compared: 3, notCompared: 0, drift: { missing_here: 1 }, clean: false }, "legacy's day row for the deleted hour finds no accepted session");
  assert.deepEqual(c.legacyTotals, { keys: 1, matching: 0, gaps: {}, unexplained: 1, unreadable: 0, unusable: 0, clean: false });
  assert.deepEqual(j.second.report().legacyTotals.unexplained, [NOVEMBER], "the deleted hour's key is the unexplained one");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed or was deleted");
  sameAgain(j);
  noPrivate(j.receipts, CW_PRIVATE(j.db));
});

test("DELTA_CW_DELETED_FEEDBACK feedback deleted from legacy stays stored, unchanged, and is reported as extra; the hour totals stay clean but the run exits 3", async (t) => {
  const j = await journey(t, "candidatework", (s) => ({ ...s, candidate_work_log_feedback: s.candidate_work_log_feedback!.filter((x) => x.cwlf_uuid !== F3) }));
  const c = j.section(j.second.receipt);
  assert.deepEqual([j.second.exit, j.second.receipt.status, c.complete, c.clean], [3, "incomplete", false, false], "the deleted feedback leaves the run incomplete (exit 3)");
  assert.deepEqual(cwCounts(c), { work_assignments: [1, 0, 1, 0, 0, 0, 0, 0, 0], work_sessions: [3, 0, 3, 0, 0, 0, 0, 0, 0], work_decisions: [1, 0, 1, 0, 0, 0, 0, 1, 0] }, "the deleted feedback's decision is extra");
  assert.deepEqual(cwRefs(j.second.report()), { work_decisions: { extra: [`cwlf:${F3}`] } }, "the report names exactly the deleted feedback");
  assert.deepEqual([c.days.clean, c.legacyTotals], [true, { keys: 1, matching: 1, gaps: {}, unexplained: 0, unreadable: 0, unusable: 0, clean: true }],
    "hours and days still match: feedback carries no hours, so only the extra decision keeps the run incomplete");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed or was deleted, the session keeps its decision");
  sameAgain(j);
  noPrivate(j.receipts, CW_PRIVATE(j.db));
});

// --- payhistory journeys ------------------------------------------------------------------------
const PAY_PRIVATE = (db: { person: string; org: string; store: string }) => [db.person, db.org, db.store, "lht:", "lhl:", "21.500", "22.500", "43.000", "44.000", "2026-08", "2026-09", "2026-10", "2026-11"];
const CLEAN_RECON = {
  transfers: { missing: 0, extra: 0, changed: 0, duplicated: 0, childrenDiffer: 0 },
  lines: { missing: 0, extra: 0, changed: 0, duplicated: 0, badAmount: 0, amountDiffers: 0, settlementDiffers: 0, groupingDiffers: 0 },
};
const recon = (transfers: Record<string, number>, lines: Record<string, number>) => ({ transfers: { ...CLEAN_RECON.transfers, ...transfers }, lines: { ...CLEAN_RECON.lines, ...lines } });
/** The report's reconciliation refs, only where any. */
function payRefs(report: any): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const side of ["transfers", "lines"]) for (const [k, v] of Object.entries<string[]>(report.reconciliation[side])) if (v.length) (out[side] ??= {})[k] = v;
  return out;
}
const lt = (keys: number, matching: number, unexplained: number, extra: { gaps?: Record<string, number>; excludedLines?: number } = {}) =>
  ({ keys, matching, gaps: extra.gaps ?? {}, unexplained, unreadable: 0, excluded: { transfers: 0, lines: extra.excludedLines ?? 0 }, orphanLines: 0, unusable: { transfers: 0, lines: 0 }, clean: unexplained === 0 });
const periodKey = (month: "09" | "11", end: string) => ({ legacyCompanyId: "7", periodStart: `2026-${month}-01`, periodEnd: `2026-${month}-${end}`, status: "complete" });
const plan = (transfers: number, lines: number, extra: { heldTransfers?: Record<string, number>; excluded?: number } = {}) =>
  ({ transfers, lines, settledLines: lines, held: { transfers: extra.heldTransfers ?? {}, lines: {} }, tracked: {}, excluded: extra.excluded ?? 0, excludedUnaccounted: 0, unaccounted: { transfers: 0, lines: 0 } });
function payShape(c: any) {
  return { plan: c.plan, write: c.write, reconciliation: { transfers: c.reconciliation.transfers, lines: c.reconciliation.lines }, flags: [c.reconciliation.totalsAgree, c.reconciliation.storeMatchesPlan, c.reconciliation.sourceComplete], legacyTotals: c.legacyTotals, done: [c.complete, c.clean] };
}

test("DELTA_PAY_NEW a new legacy transfer is inserted whole, nothing already stored changes, and the totals stay clean", async (t) => {
  const j = await journey(t, "payhistory", (s) => ({ ...s, transfer: [...s.transfer!, transfer(400, { start_date: "2026-08-01", end_date: "2026-08-31 23:59:59" })], transfer_candidate: [...s.transfer_candidate!, line(4000, 400)] }));
  assert.deepEqual([j.second.exit, j.second.receipt.status], [0, "ok"]);
  assert.deepEqual(payShape(j.section(j.second.receipt)), { plan: plan(4, 5), write: { inserted: 1, unchanged: 3, conflicts: 0, refused: {} }, reconciliation: CLEAN_RECON, flags: [true, true, true], legacyTotals: lt(4, 4, 0), done: [true, true] });
  assert.deepEqual([payRefs(j.second.report()), j.second.report().held, j.second.report().excluded], [{}, { transfers: [], lines: [] }, []], "the report names nothing");
  const d = diff(j.stored, j.afterSecond);
  assert.deepEqual(Object.keys(d).sort(), ["public.legacy_pay_history_lines", "public.legacy_pay_history_transfers"], "only the read model's transfers and lines changed");
  for (const [table, ref] of [["public.legacy_pay_history_transfers", "lht:400"], ["public.legacy_pay_history_lines", "lhl:4000"]] as const) {
    assert.deepEqual([d[table]!.removed, d[table]!.added.length], [[], 1], `${table}: one row added, none removed or changed`);
    assert.ok(d[table]!.added[0]!.includes(ref), `${table}: the added row is ${ref}`);
  }
  sameAgain(j);
  noPrivate(j.receipts, PAY_PRIVATE(j.db));
});

test("DELTA_PAY_CHANGED_LINE a changed line amount holds its transfer as a conflict and overwrites nothing; its key is unexplained and the run exits 3", async (t) => {
  const j = await journey(t, "payhistory", (s) => ({ ...s, transfer: s.transfer!.map((x) => x.transfer_id === 200 ? { ...x, total: "44.000" } : x),
    transfer_candidate: s.transfer_candidate!.map((x) => x.tc_id === 2001 ? { ...x, bonus: "6.000", candidate_total: "22.500" } : x) }));
  assert.deepEqual([j.second.exit, j.second.receipt.status], [3, "incomplete"], "the changed line leaves the run incomplete (exit 3)");
  assert.deepEqual(payShape(j.section(j.second.receipt)), { plan: plan(3, 4), write: { inserted: 0, unchanged: 2, conflicts: 1, refused: {} },
    reconciliation: recon({ changed: 1 }, { changed: 1, amountDiffers: 1 }), flags: [false, false, true], legacyTotals: lt(3, 2, 1), done: [false, false] }, "the changed line: plan, write, reconciliation and legacy totals");
  const report = j.second.report();
  assert.deepEqual(report.write.conflicts.map((x: { legacyRef: string }) => x.legacyRef), ["lht:200"], "the report names the conflicting transfer");
  assert.deepEqual(payRefs(report), { transfers: { changed: ["lht:200"] }, lines: { changed: ["lhl:2001"], amountDiffers: ["lhl:2001"] } }, "and exactly the changed line");
  assert.deepEqual(report.legacyTotals.unexplained, [periodKey("11", "30")], "the changed transfer's key is the unexplained one");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed");
  sameAgain(j);
  noPrivate(j.receipts, PAY_PRIVATE(j.db));
});

test("DELTA_PAY_DELETED_TRANSFER a transfer hard-deleted from legacy stays stored, unchanged, and it and its line are reported as extra; its key is unexplained and the run exits 3", async (t) => {
  const j = await journey(t, "payhistory", (s) => ({ ...s, transfer: s.transfer!.filter((x) => x.transfer_id !== 300), transfer_candidate: s.transfer_candidate!.filter((x) => x.transfer_id !== 300) }));
  assert.deepEqual([j.second.exit, j.second.receipt.status], [3, "incomplete"], "the deleted transfer leaves the run incomplete (exit 3)");
  assert.deepEqual(payShape(j.section(j.second.receipt)), { plan: plan(2, 3), write: { inserted: 0, unchanged: 2, conflicts: 0, refused: {} },
    reconciliation: recon({ extra: 1 }, { extra: 1 }), flags: [false, false, true], legacyTotals: lt(3, 2, 1), done: [false, false] }, "the deleted transfer: plan, write, reconciliation and legacy totals");
  const report = j.second.report();
  assert.deepEqual(payRefs(report), { transfers: { extra: ["lht:300"] }, lines: { extra: ["lhl:3000"] } }, "the report names exactly the deleted transfer and its line");
  assert.deepEqual(report.legacyTotals.unexplained, [periodKey("09", "30")], "the deleted transfer's key is the unexplained one");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed or was deleted");
  sameAgain(j);
  noPrivate(j.receipts, PAY_PRIVATE(j.db));
});

test("DELTA_PAY_SOFT_DELETED_LINE a line soft-deleted in legacy, with its transfer's totals lowered to match, is excluded and reported as extra, its transfer held as a conflict; nothing stored changes and the run exits 3", async (t) => {
  const j = await journey(t, "payhistory", (s) => ({ ...s, transfer: s.transfer!.map((x) => x.transfer_id === 200 ? { ...x, total: "21.500", company_total: "30.000" } : x),
    transfer_candidate: s.transfer_candidate!.map((x) => x.tc_id === 2001 ? { ...x, deleted: 1 } : x) }));
  assert.deepEqual([j.second.exit, j.second.receipt.status], [3, "incomplete"], "the soft-deleted line leaves the run incomplete (exit 3)");
  assert.deepEqual(payShape(j.section(j.second.receipt)), { plan: plan(3, 3, { excluded: 1 }), write: { inserted: 0, unchanged: 2, conflicts: 1, refused: {} },
    reconciliation: recon({ changed: 1 }, { extra: 1 }), flags: [false, false, true], legacyTotals: lt(3, 2, 1, { excludedLines: 1 }), done: [false, false] }, "the soft-deleted line: plan, write, reconciliation and legacy totals");
  const report = j.second.report();
  assert.deepEqual([report.excluded, report.held], [[{ legacyRef: "lhl:2001", code: "deleted" }], { transfers: [], lines: [] }], "the soft-deleted line is excluded as deleted");
  assert.deepEqual(report.write.conflicts.map((x: { legacyRef: string }) => x.legacyRef), ["lht:200"], "its transfer is the conflict");
  assert.deepEqual(payRefs(report), { transfers: { changed: ["lht:200"] }, lines: { extra: ["lhl:2001"] } }, "the stored line is extra");
  assert.deepEqual(report.legacyTotals.unexplained, [periodKey("11", "30")], "the transfer's key is the unexplained one");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed or was deleted");
  sameAgain(j);
  noPrivate(j.receipts, PAY_PRIVATE(j.db));
});

test("DELTA_PAY_SOFT_DELETED_LINE_STALE_TOTAL a line soft-deleted in legacy while its transfer keeps the old totals holds the transfer as totals_differ; both lines show as extra, nothing stored changes and the run exits 3", async (t) => {
  const j = await journey(t, "payhistory", (s) => ({ ...s, transfer_candidate: s.transfer_candidate!.map((x) => x.tc_id === 2001 ? { ...x, deleted: 1 } : x) }));
  assert.deepEqual([j.second.exit, j.second.receipt.status], [3, "incomplete"], "the soft-deleted line with stale totals leaves the run incomplete (exit 3)");
  assert.deepEqual(payShape(j.section(j.second.receipt)), { plan: plan(2, 2, { heldTransfers: { totals_differ: 1 }, excluded: 1 }), write: { inserted: 0, unchanged: 2, conflicts: 0, refused: {} },
    reconciliation: recon({ extra: 1 }, { extra: 2 }), flags: [false, false, false], legacyTotals: lt(3, 2, 1, { gaps: { totals_differ: 1 }, excludedLines: 1 }), done: [false, false] }, "the soft-deleted line with stale totals: plan, write, reconciliation and legacy totals");
  const report = j.second.report();
  assert.deepEqual([report.excluded, report.held], [[{ legacyRef: "lhl:2001", code: "deleted" }], { transfers: [{ legacyRef: "lht:200", code: "totals_differ" }], lines: [] }]);
  assert.deepEqual(payRefs(report), { transfers: { extra: ["lht:200"] }, lines: { extra: ["lhl:2000", "lhl:2001"] } }, "the held transfer and both its stored lines are extra");
  assert.deepEqual(report.legacyTotals.unexplained, [periodKey("11", "30")], "the held transfer's key stays unexplained despite the named gap");
  assert.deepEqual(diff(j.stored, j.afterSecond), {}, "row for row, nothing in any table changed or was deleted");
  sameAgain(j);
  noPrivate(j.receipts, PAY_PRIVATE(j.db));
});
