import assert from "node:assert/strict";
import test from "node:test";

import {
  M5_CANDIDATE_SOURCES, M5CandidateInputError, candidateLookupIds, checkCandidateDays, m5CandidateSourceSql, placementRef, planCandidateWork,
  readM5CandidateSources, runCandidateWork, type M5CandidateSources, type MappedStore,
} from "../src/m5-candidate.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only.
const hour = (uuid: string, candidate: number, store: number, day: string, extra: Record<string, unknown> = {}) => ({
  candidate_working_hour_uuid: uuid, candidate_id: candidate, store_id: store, date: day,
  start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`, total_time: 3600,
  start_location_lat: "29.3", start_location_long: "47.9", end_location_lat: "29.3", end_location_long: "47.9",
  note: null, status: 1, via: "App", ...extra,
});
const feedback = (uuid: string, candidate: number, store: number, day: string, hourUuid: string | null, status = 1) => ({
  cwlf_uuid: uuid, candidate_id: candidate, store_id: store, date: day, candidate_working_hour_uuid: hourUuid, status,
  note: null, reason: null, is_public: 0, rating: 4, created_by: 55, created_at: `${day} 12:00:00`,
});
const sources = (over: Partial<Record<keyof M5CandidateSources, Record<string, unknown>[]>> = {}): M5CandidateSources => ({
  candidate: [{ candidate_id: 1, store_id: 10, deleted: 0 }, { candidate_id: 2, store_id: 10, deleted: 0 }],
  candidate_working_hour: [hour("h-1", 1, 10, "2026-11-01"), hour("h-2", 2, 10, "2026-11-01")],
  candidate_work_log_feedback: [feedback("f-1", 1, 10, "2026-11-01", "h-1")],
  candidate_working_date: [],
  ...over,
});
const STORES = new Map<string, MappedStore>([["10", { storeId: "s-uuid-10", orgId: "co-10" }], ["20", { storeId: "s-uuid-20", orgId: "co-20" }]]);

test("each candidate table is read with a fixed column list, and no column carries a name, phone, email or password", () => {
  for (const [table, columns] of Object.entries(M5_CANDIDATE_SOURCES)) {
    assert.ok(!columns.some((c) => /pass|token|auth|name|phone|email|civil/.test(c)), table);
    assert.match(m5CandidateSourceSql(table as keyof typeof M5_CANDIDATE_SOURCES), new RegExp(`FROM \`${table}\`$`));
  }
});

test("a read that is not the whole table, unchanged during the read, is refused with a fixed code", async () => {
  const rows = sources();
  const reader = (drift: number, failOn?: string): LegacyReader => {
    let counts = 0;
    return {
      async rows(sql) {
        if (failOn && sql.includes(failOn) && !sql.includes("COUNT(*)")) throw new Error("boom: 29.3,47.9");
        const table = /FROM `([a-z_]+)`$/.exec(sql)![1] as keyof M5CandidateSources;
        if (sql.includes("COUNT(*)")) { counts++; return [{ n: rows[table].length + (counts === 2 ? drift : 0) }]; }
        return rows[table];
      },
    };
  };
  assert.deepEqual(Object.keys(await readM5CandidateSources(reader(0))), Object.keys(M5_CANDIDATE_SOURCES));
  await assert.rejects(readM5CandidateSources(reader(1)), (e: unknown) => e instanceof M5CandidateInputError && e.code === "m5.inputIncomplete");
  await assert.rejects(readM5CandidateSources(reader(0, "candidate_work_log_feedback")),
    (e: unknown) => e instanceof M5CandidateInputError && e.code === "m5.read.candidate_work_log_feedback" && !String(e).includes("29.3"));
});

test("lookups ask for every legacy candidate and store id once, and only well-formed ids", () => {
  const ids = candidateLookupIds(sources({ candidate: [{ candidate_id: 1, store_id: 30, deleted: 0 }, { candidate_id: "x", store_id: 0, deleted: 0 }] }));
  assert.deepEqual(ids, { candidates: ["1", "2"], stores: ["10", "30"] });
});

test("only a linked candidate and a mapped store import; everything else is reported by ref", () => {
  const src = sources({
    candidate_working_hour: [hour("h-1", 1, 10, "2026-11-01"), hour("h-2", 2, 10, "2026-11-01"), hour("h-3", 1, 99, "2026-11-02"),
      hour("h-4", 1, 10, "2026-11-03", { end_time: null })],
    candidate_work_log_feedback: [feedback("f-1", 1, 10, "2026-11-01", "h-1"), feedback("f-2", 2, 10, "2026-11-01", "h-2"),
      feedback("f-3", 1, 10, "2026-11-01", null, 0), feedback("f-4", 1, 99, "2026-11-02", "h-3")],
  });
  const plan = planCandidateWork(src, new Map([["1", "p1"]]), STORES);
  assert.deepEqual(plan.sessions.map((s) => s.legacyRef), ["cwh:h-1"]);
  assert.deepEqual(plan.issues.work_sessions, [
    { legacyRef: "cwh:h-2", code: "no_person" }, { legacyRef: "cwh:h-3", code: "no_store" }, { legacyRef: "cwh:h-4", code: "open_session" }]);
  assert.deepEqual(plan.decisions.map((d) => [d.legacyRef, d.personId, d.orgId, d.storeId, d.decidedBy, d.legacyDecidedBy]),
    [["cwlf:f-1", "p1", "co-10", "s-uuid-10", null, "contact:55"]]);
  assert.deepEqual(plan.issues.work_decisions, [
    { legacyRef: "cwlf:f-2", code: "no_person" }, { legacyRef: "cwlf:f-3", code: "pending_feedback" }, { legacyRef: "cwlf:f-4", code: "no_store" }]);
  assert.deepEqual(plan.legacyRefs.work_sessions, ["cwh:h-1", "cwh:h-2", "cwh:h-3", "cwh:h-4"]);
  assert.deepEqual(plan.legacyRefs.work_decisions, ["cwlf:f-1", "cwlf:f-2", "cwlf:f-3", "cwlf:f-4"]);
  const text = JSON.stringify(plan.issues);
  assert.ok(!text.includes("29.3") && !text.includes("p1"), "issues carry refs and codes only");
});

test("placements follow where hours were logged; the current store stays open only where the hours end", () => {
  const src = sources({
    candidate: [{ candidate_id: 1, store_id: 20, deleted: 0 }, { candidate_id: 3, store_id: 10, deleted: 0 }, { candidate_id: 4, store_id: 10, deleted: 1 }],
    candidate_working_hour: [hour("a", 1, 10, "2026-10-01"), hour("b", 1, 10, "2026-10-05"), hour("c", 1, 20, "2026-10-10"),
      hour("d", 1, 20, "2026-10-05", { start_time: "2026-10-05 15:00:00", end_time: "2026-10-05 16:00:00" }),
      hour("e", 4, 10, "2026-10-01")],
    candidate_work_log_feedback: [],
  });
  const plan = planCandidateWork(src, new Map([["1", "p1"], ["3", "p3"], ["4", "p4"]]), STORES);
  assert.deepEqual(plan.placements.map((p) => [p.legacyRef, p.personId, p.storeId, p.startDate, p.endDate]), [
    [placementRef("1", "10", "2026-10-01"), "p1", "s-uuid-10", "2026-10-01", "2026-10-09"],
    [placementRef("1", "20", "2026-10-10"), "p1", "s-uuid-20", "2026-10-10", null],
    // A deleted candidate keeps the history and gets no open placement.
    [placementRef("4", "10", "2026-10-01"), "p4", "s-uuid-10", "2026-10-01", "2026-10-01"],
  ]);
  assert.deepEqual(plan.sessions.map((s) => [s.legacyRef, s.placementLegacyRef]), [
    ["cwh:a", placementRef("1", "10", "2026-10-01")], ["cwh:b", placementRef("1", "10", "2026-10-01")], ["cwh:c", placementRef("1", "20", "2026-10-10")],
    ["cwh:e", placementRef("4", "10", "2026-10-01")],
  ]);
  // Store 20 on a day the stretch at 10 already holds: that stretch keeps the day, and this row is reported.
  assert.deepEqual(plan.issues.work_sessions, [{ legacyRef: "cwh:d", code: "two_stores_one_day" }]);
  // Candidate 3 is placed at store 10 with no hours: no start date is made up.
  assert.deepEqual(plan.unplaced, ["candidate:3"]);
  assert.equal(plan.people, 2);
});

test("the run writes placements before sessions before decisions, and is complete only when nothing is missing, extra or held", async () => {
  const plan = planCandidateWork(sources(), new Map([["1", "p1"], ["2", "p2"]]), STORES);
  const calls: string[] = [];
  const held = new Map<string, Set<string>>();
  const fake = (conflict?: string) => {
    const write = (table: string) => async (rows: readonly { legacyRef: string }[]) => {
      calls.push(`${table}:${rows.length}`);
      const set = held.get(table) ?? new Set<string>(); held.set(table, set);
      for (const r of rows) set.add(r.legacyRef);
      return { inserted: rows.filter((r) => r.legacyRef !== conflict).length, unchanged: 0, updated: 0,
        conflicts: rows.filter((r) => r.legacyRef === conflict).map((r) => ({ legacyRef: r.legacyRef, existingDigest: "a".repeat(64), incomingDigest: "b".repeat(64) })), refused: [] };
    };
    return {
      importPlacements: write("work_assignments"), importSessions: write("work_sessions"), importDecisions: write("work_decisions"),
      reconcileCandidateImport: async (table: string, refs: readonly string[], reported: readonly string[] = [], heldRefs: readonly string[] = []) => {
        const here = held.get(table) ?? new Set<string>();
        const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
        const h = refs.filter((r) => here.has(r) && heldRefs.includes(r));
        return { table: table as never, legacy: refs.length, imported: here.size, missing, skipped, extra: [], covered: refs.length - missing.length - skipped.length,
          held: h, verified: refs.length - missing.length - skipped.length - h.length, clean: !missing.length && !skipped.length && !h.length };
      },
    };
  };
  const ok = await runCandidateWork(fake(), plan);
  assert.deepEqual(calls, ["work_assignments:2", "work_sessions:2", "work_decisions:1"]);
  assert.deepEqual([ok.clean, ok.complete], [true, true]);
  held.clear();
  const conflicted = await runCandidateWork(fake("cwh:h-2"), plan);
  assert.equal(conflicted.complete, false, "a held row is unexplained content");
  assert.deepEqual(conflicted.refs.work_sessions.conflicts, ["cwh:h-2"]);
  held.clear();
  const partial = await runCandidateWork(fake(), planCandidateWork(sources(), new Map([["1", "p1"]]), STORES));
  assert.deepEqual([partial.clean, partial.complete, partial.tables.work_sessions.skipped, partial.tables.work_sessions.issues], [false, true, 1, { no_person: 1 }]);
});

test("a session at an unmapped store still ends the stretch before it, so mapping that store later moves no placement", () => {
  const src = sources({
    candidate: [{ candidate_id: 1, store_id: 10, deleted: 0 }],
    candidate_working_hour: [hour("a", 1, 10, "2026-10-01"), hour("x", 1, 30, "2026-10-05"), hour("b", 1, 10, "2026-10-10")],
    candidate_work_log_feedback: [],
  });
  const before = planCandidateWork(src, new Map([["1", "p1"]]), STORES);
  assert.deepEqual(before.placements.map((p) => [p.legacyRef, p.startDate, p.endDate]), [
    [placementRef("1", "10", "2026-10-01"), "2026-10-01", "2026-10-04"], [placementRef("1", "10", "2026-10-10"), "2026-10-10", null]]);
  assert.deepEqual(before.issues.work_sessions, [{ legacyRef: "cwh:x", code: "no_store" }]);
  const mapped = new Map([...STORES, ["30", { storeId: "s-uuid-30", orgId: "co-30" }]]);
  const after = planCandidateWork(src, new Map([["1", "p1"]]), mapped);
  const keep = (plan: typeof before) => plan.placements.filter((p) => p.storeId === "s-uuid-10").map((p) => [p.legacyRef, p.startDate, p.endDate]);
  assert.deepEqual(keep(after), keep(before), "the mapped store's placements are unchanged");
  assert.deepEqual(after.issues.work_sessions, []);
});

test("a day with hours at two stores keeps the store that continues the day before, or is held; source order and store ids never decide", () => {
  const plan = (rows: Record<string, unknown>[], stores = STORES) => {
    const p = planCandidateWork(sources({ candidate: [{ candidate_id: 1, store_id: 10, deleted: 0 }], candidate_working_hour: rows, candidate_work_log_feedback: [] }),
      new Map([["1", "p1"]]), stores);
    return { placements: p.placements.map((x) => [x.storeId, x.startDate, x.endDate]), written: p.sessions.map((x) => x.legacyRef).sort(), issues: p.issues.work_sessions };
  };
  // A continuing stretch at the higher-sorting store 20, with a competing session at 10 on day 5.
  const rows = [hour("a", 1, 20, "2026-10-01"), hour("b", 1, 20, "2026-10-05"), hour("c", 1, 10, "2026-10-05", { start_time: "2026-10-05 15:00:00", end_time: "2026-10-05 16:00:00" }),
    hour("d", 1, 10, "2026-10-08")];
  const forward = plan(rows), backward = plan([...rows].reverse());
  assert.deepEqual(forward, backward, "source order does not decide");
  assert.deepEqual(forward.placements, [["s-uuid-20", "2026-10-01", "2026-10-07"], ["s-uuid-10", "2026-10-08", null]]);
  assert.deepEqual(forward.written, ["cwh:a", "cwh:b", "cwh:d"], "the continuing stretch keeps its session");
  assert.deepEqual(forward.issues, [{ legacyRef: "cwh:c", code: "two_stores_one_day" }]);
  // The same shape with the store ids swapped keeps the continuing store too.
  const swapped = new Map([["20", STORES.get("10")!], ["10", STORES.get("20")!]]);
  assert.deepEqual(plan(rows, swapped).written, ["cwh:a", "cwh:b", "cwh:d"]);
  // A first day with two stores has nothing to continue: it is held, splits the stretches, and credits no store.
  const held = plan([hour("x", 1, 10, "2026-10-01"), hour("y", 1, 20, "2026-10-01", { start_time: "2026-10-01 15:00:00", end_time: "2026-10-01 16:00:00" }), hour("z", 1, 10, "2026-10-03")]);
  assert.deepEqual(held.placements, [["s-uuid-10", "2026-10-03", null]]);
  assert.deepEqual(held.issues, [{ legacyRef: "cwh:x", code: "two_stores_one_day" }, { legacyRef: "cwh:y", code: "two_stores_one_day" }]);
});

test("a row this run does not write is held where its target exists: a decision that became pending never verifies", async () => {
  const links = new Map([["1", "p1"], ["2", "p2"]]);
  const held = new Map<string, Set<string>>();
  const db = {
    ...Object.fromEntries((["importPlacements:work_assignments", "importSessions:work_sessions", "importDecisions:work_decisions"] as const).map((k) => {
      const [method, table] = k.split(":") as [string, string];
      return [method, async (rows: readonly { legacyRef: string }[]) => {
        const set = held.get(table) ?? new Set<string>(); held.set(table, set);
        let inserted = 0, unchanged = 0;
        for (const r of rows) { if (set.has(r.legacyRef)) unchanged++; else { set.add(r.legacyRef); inserted++; } }
        return { inserted, unchanged, updated: 0, conflicts: [], refused: [] };
      }];
    })),
    reconcileCandidateImport: async (table: string, refs: readonly string[], reported: readonly string[] = [], heldRefs: readonly string[] = []) => {
      const here = held.get(table) ?? new Set<string>();
      const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
      const h = refs.filter((r) => here.has(r) && heldRefs.includes(r)), covered = refs.filter((r) => here.has(r)).length;
      return { table: table as never, legacy: refs.length, imported: here.size, missing, skipped, extra: [...here].filter((r) => !refs.includes(r)),
        covered, held: h, verified: covered - h.length, clean: !missing.length && !skipped.length && !h.length };
    },
  } as unknown as Parameters<typeof runCandidateWork>[0];
  const first = await runCandidateWork(db, planCandidateWork(sources(), links, STORES));
  assert.equal(first.complete, true);
  const pending = sources({ candidate_work_log_feedback: [feedback("f-1", 1, 10, "2026-11-01", "h-1", 0)] });
  const again = await runCandidateWork(db, planCandidateWork(pending, links, STORES));
  assert.deepEqual([again.refs.work_decisions.held, again.tables.work_decisions.verified, again.complete], [["cwlf:f-1"], 0, false]);
  assert.ok(held.get("work_decisions")!.has("cwlf:f-1"), "nothing is deleted");
});

test("an id that cannot be a reference is counted, never prefixed; an id two rows share is reported for both; unlinked people at a store are counted", () => {
  const src = sources({
    candidate: [{ candidate_id: 1, store_id: 10, deleted: 0 }, { candidate_id: 2, store_id: 10, deleted: 0 }, { candidate_id: 3, store_id: 10, deleted: 1 }],
    candidate_working_hour: [hour("h-1", 1, 10, "2026-11-01"), hour("", 1, 10, "2026-11-02"), { ...hour("n", 1, 10, "2026-11-03"), candidate_working_hour_uuid: null },
      hour("bad id", 1, 10, "2026-11-04"), hour("cwh:x", 1, 10, "2026-11-05"), hour("d", 1, 10, "2026-11-06"), hour("d", 1, 10, "2026-11-07")],
    candidate_work_log_feedback: [feedback("", 1, 10, "2026-11-01", "h-1")],
  });
  const plan = planCandidateWork(src, new Map([["1", "p1"]]), STORES);
  assert.deepEqual(plan.unaccounted, { work_assignments: 0, work_sessions: 4, work_decisions: 1 });
  assert.deepEqual(plan.legacyRefs.work_sessions, ["cwh:d", "cwh:d", "cwh:h-1"]);
  assert.deepEqual(plan.issues.work_sessions, [{ legacyRef: "cwh:d", code: "duplicate_ref" }, { legacyRef: "cwh:d", code: "duplicate_ref" }]);
  assert.deepEqual(plan.unplacedUnlinked, ["candidate:2"], "a deleted candidate is not at a store now");
  assert.ok(!JSON.stringify(plan.issues).includes("bad id"));
});

test("a day decision waits for every hour row that started that day, even one the mapper refuses whose date column says another day", () => {
  const links = new Map([["1", "p1"], ["2", "p2"]]);
  // h-bad started on 3 November but ends before it starts, and its date column says 4 November.
  const rows = sources({
    candidate_working_hour: [hour("h-ok", 1, 10, "2026-11-03"),
      hour("h-bad", 1, 10, "2026-11-03", { date: "2026-11-04", end_time: "2026-11-03 08:00:00" })],
    candidate_work_log_feedback: [feedback("d-3", 1, 10, "2026-11-03", null)],
  });
  const plan = planCandidateWork(rows, links, STORES);
  assert.deepEqual(plan.dayGroups.get("cwlf:d-3"), ["cwh:h-bad", "cwh:h-ok"], "the refused sibling is in its start day's group");
  assert.deepEqual(plan.sessions.map((s) => s.legacyRef), ["cwh:h-ok"]);
  // A start that cannot be read still counts under its raw date column.
  const unreadable = planCandidateWork(sources({
    candidate_working_hour: [hour("h-ok", 1, 10, "2026-11-03"), hour("h-x", 1, 10, "2026-11-03", { start_time: "never" })],
    candidate_work_log_feedback: [feedback("d-3", 1, 10, "2026-11-03", null)],
  }), links, STORES);
  assert.deepEqual(unreadable.dayGroups.get("cwlf:d-3"), ["cwh:h-ok", "cwh:h-x"]);
});

test("a session goes only under a placement this run accepted; a held placement's sessions are reported and its person is not counted", async () => {
  const plan = planCandidateWork(sources(), new Map([["1", "p1"], ["2", "p2"]]), STORES);
  const heldPlacement = plan.placements.find((p) => p.personId === "p1")!.legacyRef;
  const stored = new Map<string, Set<string>>([["work_sessions", new Set(["cwh:h-1"])]]);
  const sent: Record<string, string[]> = {};
  const write = (table: string) => async (rows: readonly { legacyRef: string }[]) => {
    (sent[table] ??= []).push(...rows.map((r) => r.legacyRef));
    const set = stored.get(table) ?? new Set<string>(); stored.set(table, set);
    const conflicts = rows.filter((r) => r.legacyRef === heldPlacement).map((r) => ({ legacyRef: r.legacyRef, existingDigest: "a".repeat(64), incomingDigest: "b".repeat(64) }));
    for (const r of rows) if (r.legacyRef !== heldPlacement) set.add(r.legacyRef);
    return { inserted: rows.length - conflicts.length, unchanged: 0, updated: 0, conflicts, refused: [] };
  };
  const db = {
    importPlacements: write("work_assignments"), importSessions: write("work_sessions"), importDecisions: write("work_decisions"),
    reconcileCandidateImport: async (table: string, refs: readonly string[], reported: readonly string[] = [], heldRefs: readonly string[] = []) => {
      const here = stored.get(table) ?? new Set<string>();
      const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
      const h = refs.filter((r) => here.has(r) && heldRefs.includes(r)), covered = refs.filter((r) => here.has(r)).length;
      return { table: table as never, legacy: refs.length, imported: here.size, missing, skipped, extra: [], covered, held: h, verified: covered - h.length,
        clean: !missing.length && !skipped.length && !h.length };
    },
  } as unknown as Parameters<typeof runCandidateWork>[0];
  const out = await runCandidateWork(db, plan);
  assert.deepEqual(sent.work_sessions, ["cwh:h-2"], "h-1 is not written under the held placement");
  assert.deepEqual(out.refs.work_sessions.issues, { placement_not_accepted: ["cwh:h-1"] });
  assert.deepEqual(out.refs.work_sessions.held, ["cwh:h-1"], "the session an earlier run wrote is held, never verified");
  assert.equal(out.tables.work_sessions.missing, 0, "a held session is not counted missing");
  assert.deepEqual(out.refs.work_decisions.issues, { session_not_accepted: ["cwlf:f-1"] });
  assert.equal(out.people, 1, "only the person whose placement was accepted is counted");
  assert.equal(out.complete, false);
});

test("day totals compare legacy days of linked candidates at mapped stores with the sessions the store reads back, per status", async () => {
  const day = (uuid: string, candidate: number, store: number, date: string, time: number, a: number, p: number, r: number) =>
    ({ cwd_uuid: uuid, candidate_id: candidate, store_id: store, date, total_time: time, total_approved: a, total_pending: p, total_rejected: r });
  const rows = sources({
    candidate_working_hour: [hour("h-1", 1, 10, "2026-11-01"), hour("h-1b", 1, 10, "2026-11-01", { start_time: "2026-11-01 11:00:00", end_time: "2026-11-01 11:30:00", total_time: 1800, status: 2 }),
      hour("h-3", 1, 10, "2026-11-03"), hour("h-2", 2, 10, "2026-11-01")],
    candidate_working_date: [day("w-1", 1, 10, "2026-11-01", 5400, 1, 0, 1), day("w-2", 1, 10, "2026-11-02", 600, 0, 1, 0),
      day("w-9", 9, 10, "2026-11-01", 60, 1, 0, 0), day("w-u", 1, 99, "2026-11-01", 60, 1, 0, 0), day("w-x", 1, 10, "not a date", 60, 1, 0, 0),
      { ...day("w-n", 1, 10, "2026-11-01", 60, 1, 0, 0), candidate_id: null },
      // No usable day id, an id two rows share, and shape-valid non-dates: none is compared.
      day("", 1, 10, "2026-11-06", 60, 1, 0, 0), { ...day("x", 1, 10, "2026-11-06", 60, 1, 0, 0), cwd_uuid: undefined },
      day("w-d", 1, 10, "2026-11-07", 60, 1, 0, 0), day("w-d", 1, 10, "2026-11-08", 60, 1, 0, 0),
      day("w-31", 1, 10, "2026-02-31", 60, 1, 0, 0), day("w-13", 1, 10, "2026-13-01", 60, 1, 0, 0),
      // Store 20 appears only in the day table: it is still looked up, mapped and compared.
      day("w-20", 1, 20, "2026-11-05", 900, 1, 0, 0)],
  });
  assert.ok(candidateLookupIds(rows).stores.includes("20"), "a store only the day table names is looked up");
  const plan = planCandidateWork(rows, new Map([["1", "p1"], ["2", "p2"]]), STORES);
  assert.deepEqual([plan.days.map((d) => d.cwd_uuid), plan.daysNotCompared], [["w-1", "w-2", "w-20"], 10], "unlinked, unmapped, unusable or shared ids and non-dates are counted, not compared");
  const asked: string[][] = [];
  const store = { candidateSessionTotals: async (refs: readonly string[]) => {
    asked.push([...refs]);
    const back: Record<string, { workDate: string; status: "approved" | "pending" | "rejected"; seconds: number }> = {
      "cwh:h-1": { workDate: "2026-11-01", status: "approved", seconds: 3600 }, "cwh:h-1b": { workDate: "2026-11-01", status: "rejected", seconds: 1800 },
      "cwh:h-3": { workDate: "2026-11-03", status: "approved", seconds: 3600 },
    };
    return refs.filter((r) => back[r]).map((legacyRef) => ({ legacyRef, ...back[legacyRef]! }));
  } };
  // h-2 was declined by this run (say, held): it is not read back even though the store would return it.
  const { counts, drift } = await checkCandidateDays(store, plan, ["cwh:h-3", "cwh:h-1", "cwh:h-1b", "cwh:h-1", "cwh:unknown"]);
  assert.deepEqual(asked, [["cwh:h-1", "cwh:h-1b", "cwh:h-3"]], "only sessions this run accepted are read back, once each");
  assert.deepEqual(drift.map((d) => [d.legacyId, d.workDate, d.field]),
    [["w-2", "2026-11-02", "missing_here"], [null, "2026-11-03", "missing_in_legacy"], ["w-20", "2026-11-05", "missing_here"]],
    "1 November matches across statuses; a legacy day with nothing here and a day here legacy lacks are both listed");
  assert.deepEqual(counts, { compared: 3, notCompared: 10, drift: { missing_here: 2, missing_in_legacy: 1 }, clean: false });
});

test("a session day whose legacy row is held out for its id is not reported missing in legacy", async () => {
  const day = (uuid: string, date: string) =>
    ({ cwd_uuid: uuid, candidate_id: 1, store_id: 10, date, total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 });
  const plan = planCandidateWork(sources({
    candidate_working_hour: [hour("h-a", 1, 10, "2026-11-01"), hour("h-b", 1, 10, "2026-11-02"), hour("h-c", 1, 10, "2026-11-03")],
    candidate_working_date: [day("", "2026-11-01"), day("w-s", "2026-11-02"), day("w-s", "2026-11-02")],
  }), new Map([["1", "p1"]]), STORES);
  const back = (r: string) => ({ legacyRef: r, workDate: `2026-11-0${{ "cwh:h-a": 1, "cwh:h-b": 2, "cwh:h-c": 3 }[r]}`, status: "approved" as const, seconds: 3600 });
  const { counts, drift } = await checkCandidateDays({ candidateSessionTotals: async (refs) => refs.map(back) }, plan, ["cwh:h-a", "cwh:h-b", "cwh:h-c"]);
  assert.deepEqual(drift.map((d) => [d.workDate, d.field]), [["2026-11-03", "missing_in_legacy"]],
    "blank and shared ids hold their days out without calling them absent; a day legacy really lacks is still listed");
  assert.deepEqual([counts.compared, counts.notCompared], [0, 3]);
});
