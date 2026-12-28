import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { PostgresWorkImportStore, PostgresWorkLegacyHoursTotals } from "@studenthub/db/work";
import { compareLegacyHours, readLegacyHours, type LegacyHoursReport, type StoredHoursTotals } from "../../work/src/legacy-hours-totals.js";
import { planCandidateWork, runCandidateWork, type CandidateWorkOutcome, type M5CandidateSources } from "../../../tools/legacy-import/src/m5-candidate.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 candidate hours, reconciled to legacy totals. Synthetic legacy candidate_working_hour rows are planned and written
// by the importer's own planner and run through the work lane's import store (all unchanged), then two independent
// readings are compared per (legacy candidate, legacy store, month, status): legacy's raw rows as legacy's readers sum
// them (packages/work readLegacyHours), and the imported sessions totalled back from PostgreSQL
// (PostgresWorkLegacyHoursTotals). Every row the store does not hold is a named gap, every difference between legacy's
// total_time and the stored times is a named adjustment, and anything else unequal is unexplained. The suite runs in a
// database of its own (helpers/isolated-import-database), dropped afterwards. Nothing reads a legacy copy.

const BASE_URL = process.env.DATABASE_URL ?? "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, pool: pg.Pool;
let reads: PostgresWorkLegacyHoursTotals;
const person1 = `ht-person1-${randomUUID()}`, person2 = `ht-person2-${randomUUID()}`;
const orgA = `ht-orgA-${randomUUID()}`, orgB = `ht-orgB-${randomUUID()}`;
const store10 = randomUUID(), store20 = randomUUID();

const hour = (uuid: string, candidate: number | null, store: number, start: string, end: string | null, total: number | null, status: number) => ({
  candidate_working_hour_uuid: uuid, candidate_id: candidate, store_id: store, date: start.slice(0, 10), start_time: start, end_time: end, total_time: total,
  start_location_lat: "29.3", start_location_long: "47.9", end_location_lat: "29.3", end_location_long: "47.9", note: null, status, via: "App",
});
// Candidates 1 and 2 linked, 3 never linked; stores 10 and 20 mapped, 30 not. Times are legacy's, in Kuwait.
const HOURS = [
  hour("h01", 1, 10, "2026-10-05 09:00:00", "2026-10-05 11:00:00", 7200, 1),
  hour("h02", 1, 10, "2026-10-06 09:00:00", "2026-10-06 10:30:00", 5400, 0),
  hour("h03", 1, 10, "2026-10-07 09:00:00", "2026-10-07 10:00:00", null, 1),   // legacy never filled total_time
  hour("h04", 1, 10, "2026-10-08 09:00:00", "2026-10-08 10:00:00", 3000, 2),   // total_time 10 minutes short
  hour("h05", 1, 10, "2026-11-02 09:00:00", "2026-11-02 12:00:00", 10800, 1),
  hour("h12", 1, 10, "2026-10-31 23:30:00", "2026-11-01 00:30:00", 3600, 1),   // runs past midnight into November
  hour("h06", 3, 10, "2026-10-05 09:00:00", "2026-10-05 10:00:00", 3600, 1),   // never linked
  hour("h07", 2, 30, "2026-10-05 09:00:00", "2026-10-05 10:00:00", 3600, 1),   // store never mapped
  hour("h08", 2, 20, "2026-10-06 09:00:00", null, null, 0),                    // still open
  hour("h09", 2, 20, "2026-10-07 09:00:00", "2026-10-07 09:30:00", 1800, 1),   // two rows share one id
  hour("h09", 2, 20, "2026-10-07 10:00:00", "2026-10-07 10:30:00", 1800, 1),
  hour("h10a", 2, 20, "2026-10-10 09:00:00", "2026-10-10 10:00:00", 3600, 1),  // hours at two stores on one day
  hour("h10b", 2, 10, "2026-10-10 11:00:00", "2026-10-10 12:00:00", 3600, 1),
  hour("h11", 2, 20, "2026-10-12 08:00:00", "2026-10-12 09:00:00", 3600, 1),
  hour("h13", null, 20, "2026-10-12 08:00:00", "2026-10-12 09:00:00", 3600, 1), // no candidate at all
  hour("h14", 2, 20, "2026-10-13 10:00:00", "2026-10-13 09:50:00", 600, 1),    // ends before it starts
];
/** The rows with a readable key: what is left once the row without a candidate is disposed of. */
const USABLE = HOURS.filter((h) => h.candidate_working_hour_uuid !== "h13");
const SOURCES = {
  candidate: [{ candidate_id: 1, store_id: 10, deleted: 0 }, { candidate_id: 2, store_id: 20, deleted: 0 }],
  candidate_working_hour: HOURS, candidate_work_log_feedback: [], candidate_working_date: [],
} as unknown as M5CandidateSources;
const LINKS = new Map<string, string>(), STORES = new Map<string, { storeId: string; orgId: string }>();
let outcome: CandidateWorkOutcome;
/** The rows the run did not write, with the importer's codes: the importer also reports codes on rows it writes. */
let held: { legacyRef: string; code: string }[];

before(async () => {
  // A mutation harness names the database before it spawns this run (ACCEPTANCE_RUN_DATABASE), so it can drop it if this run never ends.
  db = await isolatedImportDatabase(BASE_URL, "hourtotals", (drop) => { dropDb = drop; }, "hour_totals_acceptance_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM work_sessions) AS s, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows,
    [{ s: 0, m: 0 }], "the suite's own database starts with no work session and no legacy id map");
  for (const id of [person1, person2]) await pool.query("INSERT INTO principals(id) VALUES ($1)", [id]);
  for (const [legacy, id] of [["1", person1], ["2", person2]] as const) {
    await pool.query("INSERT INTO legacy_account_links(principal_id,legacy_candidate_id,linked_by_ref,method) VALUES ($1,$2,$3,'legacy_login')", [id, legacy, "c".repeat(64)]);
    LINKS.set(legacy, id);
  }
  for (const id of [orgA, orgB]) await pool.query("INSERT INTO organizations(id,name) VALUES ($1,$1)", [id]);
  for (const [legacy, id, org] of [["10", store10, orgA], ["20", store20, orgB]] as const) {
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES ($1,$2,'Synthetic shop',$3,$3)", [id, org, "a".repeat(64)]);
    await pool.query("INSERT INTO legacy_id_maps(legacy_table,legacy_id,entity,platform_id,outcome,digest) VALUES ('store',$1,'store',$2,'imported',$3)", [legacy, id, "b".repeat(64)]);
    STORES.set(legacy, { storeId: id, orgId: org });
  }
  outcome = await runCandidateWork(new PostgresWorkImportStore(pool, { links: null }), planCandidateWork(SOURCES, LINKS, STORES));
  const accepted = new Set(outcome.acceptedSessions);
  held = Object.entries(outcome.refs.work_sessions.issues).flatMap(([code, refs]) => (refs ?? []).filter((r) => !accepted.has(r)).map((legacyRef) => ({ legacyRef, code })));
  // An hour logged in StudentHub itself, after the import: not legacy history, so never in these totals.
  await pool.query(`INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by)
    SELECT $1, a.id, a.person_principal_id, a.org_id, a.store_id, '2026-10-20', '2026-10-20 06:00:00+00', '2026-10-20 07:00:00+00', 'manual', 'pending', a.person_principal_id
    FROM work_assignments a WHERE a.person_principal_id = $2 AND a.store_id = $3`, [randomUUID(), person1, store10]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM work_sessions WHERE source = 'manual'")).rows[0].n, 1, "one hour logged natively");
  reads = new PostgresWorkLegacyHoursTotals({ pool });
});
after(async () => { await dropDb?.(); });

const key = (candidate: string | null, store: string | null, month: string, status: StoredHoursTotals["key"]["status"]) =>
  ({ legacyCandidateId: candidate, legacyStoreId: store, month, status });
const t = (sessions: number, seconds: number) => ({ sessions, seconds, minutes: Math.floor(seconds / 60) });
const report = async (h = held): Promise<LegacyHoursReport> => compareLegacyHours(readLegacyHours(HOURS, LINKS, STORES), await reads.totals(), h);
const row = (r: LegacyHoursReport, k: ReturnType<typeof key>) => r.keys.find((x) => JSON.stringify(x.key) === JSON.stringify(k));

test("HOURS_MATCH legacy's hours and the imported sessions agree per candidate, store, month and status once gaps and adjustments are named", async () => {
  // The importer's own view: what it wrote, and what it held.
  assert.deepEqual([...outcome.acceptedSessions].sort(), ["cwh:h01", "cwh:h02", "cwh:h03", "cwh:h04", "cwh:h05", "cwh:h11", "cwh:h12"], "the importer writes the seven sessions it can");

  // The work store, totalled back from PostgreSQL, by itself.
  assert.deepEqual(await reads.totals(), [
    { key: key("1", "10", "2026-10", "approved"), totals: { sessions: 3, seconds: 14400 } },
    { key: key("1", "10", "2026-10", "pending"), totals: { sessions: 1, seconds: 5400 } },
    { key: key("1", "10", "2026-10", "rejected"), totals: { sessions: 1, seconds: 3600 } },
    { key: key("1", "10", "2026-11", "approved"), totals: { sessions: 1, seconds: 10800 } },
    { key: key("2", "20", "2026-10", "approved"), totals: { sessions: 1, seconds: 3600 } },
  ], "the stored hours: start to end, a session past midnight in its start's month");

  // Legacy's raw rows, as legacy's readers sum them.
  const legacy = readLegacyHours(HOURS, LINKS, STORES);
  assert.equal(legacy.unusable, 1, "a row with no candidate is counted, never totalled");
  assert.deepEqual(legacy.rows.find((r) => r.legacyRef === "cwh:h12")?.key, key("1", "10", "2026-10", "approved"), "a session is in its start's Kuwait month");
  assert.deepEqual(legacy.rows.find((r) => r.legacyRef === "cwh:h03")?.legacySeconds, 0, "a null total_time adds nothing to legacy's sum");

  const r = await report();
  assert.deepEqual(r.unexplained, [], "no unexplained difference");
  assert.deepEqual(r.unreadable, [], "every stored total reads");
  assert.equal(r.unusable, 1, "the row without a candidate is counted");
  // That row can never be reconciled, so only with it set aside (as an operator disposition would) is the comparison clean.
  const disposed = compareLegacyHours(readLegacyHours(USABLE, LINKS, STORES), await reads.totals(), held);
  assert.equal(disposed.clean, true, "the comparison is clean");
  assert.deepEqual(row(r, key("1", "10", "2026-10", "approved")), { key: key("1", "10", "2026-10", "approved"), legacy: t(3, 10800), gaps: t(0, 0),
    totalTimeAdjustment: -3600, expected: t(3, 14400), stored: t(3, 14400), matches: true }, "candidate 1's approved October: legacy's sum, the null total named, the store's times");
  assert.deepEqual(row(r, key("1", "10", "2026-10", "rejected")), { key: key("1", "10", "2026-10", "rejected"), legacy: t(1, 3000), gaps: t(0, 0),
    totalTimeAdjustment: -600, expected: t(1, 3600), stored: t(1, 3600), matches: true }, "a short total_time is an adjustment, the stored time is the session's");
});

test("HOURS_GAPS_NAMED every row the work store does not hold is a named gap by reason, never a silent mismatch", async () => {
  const r = await report();
  assert.deepEqual(r.gaps, {
    bad_row: { sessions: 1, seconds: 600 },
    duplicate_ref: { sessions: 2, seconds: 3600 },
    "held:two_stores_one_day": { sessions: 2, seconds: 7200 },
    no_person: { sessions: 1, seconds: 3600 },
    no_store: { sessions: 1, seconds: 3600 },
    open_session: { sessions: 1, seconds: 0 },
    total_time_differs: { sessions: 2, seconds: -4200 },
  }, "each gap by reason, with its rows and seconds");
  assert.deepEqual(row(r, key("3", "10", "2026-10", "approved"))?.matches, true, "an unlinked candidate's hours are legacy's, named, and expected nowhere");
  // Without the importer's held list, the rows only the importer can explain are unexplained, not hidden.
  const bare = await report([]);
  assert.equal(bare.clean, false, "without the importer's reasons the comparison is not clean");
  assert.deepEqual(bare.unexplained, [key("2", "10", "2026-10", "approved"), key("2", "20", "2026-10", "approved")], "the importer's holds surface as unexplained keys");
  // The fixture's row with no candidate is counted, and keeps a comparison that otherwise agrees from being clean.
  const alone = compareLegacyHours(readLegacyHours([HOURS.find((h) => h.candidate_working_hour_uuid === "h13")!], LINKS, STORES), [], []);
  assert.deepEqual([alone.unexplained, alone.unusable, alone.clean], [[], 1, false], "a row without a readable key is never clean");
});

test("HOURS_DRIFT stored seconds that differ, or a store mapped from two legacy stores, are unexplained", async () => {
  // Dates and totals legacy's columns cannot hold: year 0000 is unusable, year 0050 stays 0050 (never 1950), and a
  // total_time outside the 32-bit column is a bad row.
  const odd = readLegacyHours([
    hour("o1", 1, 10, "0000-01-01 09:00:00", "0000-01-01 10:00:00", 3600, 1),
    hour("o2", 1, 10, "0050-01-01 09:00:00", "0050-01-01 10:00:00", 3600, 1),
    hour("o3", 1, 10, "2026-12-01 09:00:00", "2026-12-01 10:00:00", 2147483648, 1),
  ], LINKS, STORES);
  assert.deepEqual(odd.rows.filter((r) => r.legacyRef !== "cwh:o1").map((r) => `${r.legacyRef} ${r.key.month} ${r.gap ?? "-"}`), ["cwh:o2 0050-01 -", "cwh:o3 2026-12 bad_row"],
    "year 0050 is read as written, and a total_time past the 32-bit column is a bad row");
  assert.equal(odd.unusable, 1, "a start in year 0000 is unusable");
  const shifted = compareLegacyHours(readLegacyHours(HOURS, LINKS, STORES), (await reads.totals()).map((s) =>
    JSON.stringify(s.key) === JSON.stringify(key("1", "10", "2026-11", "approved")) ? { ...s, totals: { ...s.totals, seconds: s.totals.seconds - 60 } } : s), held);
  assert.deepEqual(shifted.unexplained, [key("1", "10", "2026-11", "approved")], "a minute missing from the stored seconds alone is unexplained");
  // A second legacy store mapped to store 10: its sessions can no longer be read back to one legacy store.
  await pool.query("INSERT INTO legacy_id_maps(legacy_table,legacy_id,entity,platform_id,outcome,digest) VALUES ('store','11','store',$1,'merged',$2)", [store10, "b".repeat(64)]);
  const ambiguous = compareLegacyHours(readLegacyHours(USABLE, LINKS, STORES), await reads.totals(), held);
  assert.equal(ambiguous.clean, false, "an ambiguous store map is never clean");
  assert.deepEqual(ambiguous.unexplained.filter((k) => k.legacyStoreId === null).map((k) => `${k.month} ${k.status}`),
    ["2026-10 approved", "2026-10 pending", "2026-10 rejected", "2026-11 approved"], "a store mapped from two legacy stores reads as no store, and never matches by chance");
});
