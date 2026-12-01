import assert from "node:assert/strict";
import test from "node:test";

import {
  M5_STAFF_SOURCES, M5InputError, m5SourceSql, planStaffWork, readM5StaffSources, resolveStaff, runStaffWork, staffCandidates,
  type M5StaffSources, type StaffMatch, type StaffMatcher,
} from "../src/m5-staff.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only.
const OPERATOR = "root";
const staffRow = (id: number, extra: Record<string, unknown> = {}) => ({ staff_id: id, staff_email: `staff${id}@example.invalid`, deleted: 0, hours_per_day: 8, ...extra });
const session = (uuid: string, staff: number, extra: Record<string, unknown> = {}) =>
  ({ work_session_uuid: uuid, staff_id: staff, total_minutes: 60, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:00:00", ...extra });
const question = (uuid: string) => ({ question_uuid: uuid, question: "What did you do?", created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" });
const answer = (uuid: string, staff: number, q: string) =>
  ({ answer_uuid: uuid, staff_id: staff, question_uuid: q, question: "What did you do?", answer: "Things", created_at: "2026-11-01 09:30:00" });
const sources = (over: Partial<Record<keyof M5StaffSources, Record<string, unknown>[]>> = {}): M5StaffSources => ({
  staff: [staffRow(1), staffRow(2)],
  staff_work_session: [session("s-1", 1), session("s-2", 2)],
  daily_standup_question: [question("q-1")],
  daily_standup_answer: [answer("a-1", 1, "q-1"), answer("a-2", 2, "q-1")],
  ...over,
});

/** A matcher over a fixed list of principals: address, verified, operator staff. */
function matcher(people: { id: string; email: string; verified?: boolean; operator?: boolean }[]): { match: StaffMatcher; seen: string[][] } {
  const seen: string[][] = [];
  const match: StaffMatcher = async (candidates, org) => {
    assert.equal(org, OPERATOR);
    seen.push(candidates.map((c) => c.staffId));
    const out: StaffMatch[] = [];
    for (const c of candidates) {
      for (const p of people) {
        if (p.email.trim().toLowerCase() === c.email.trim().toLowerCase()) {
          out.push({ staffId: c.staffId, principalId: p.id, verified: p.verified ?? true, operatorStaff: p.operator ?? true });
        }
      }
    }
    return out;
  };
  return { match, seen };
}

test("each staff table is read with a fixed column list, and no column carries a password, token or name", () => {
  for (const [table, columns] of Object.entries(M5_STAFF_SOURCES)) {
    assert.ok(!columns.some((c) => /pass|token|auth|name|phone|salary/.test(c)), table);
    assert.match(m5SourceSql(table as keyof typeof M5_STAFF_SOURCES), new RegExp(`FROM \`${table}\`$`));
  }
});

test("a read that is not the whole table, unchanged during the read, is refused", async () => {
  const rows = sources();
  const reader = (drift: number, failOn?: string): LegacyReader => {
    let counts = 0;
    return {
      async rows(sql) {
        if (failOn && sql.includes(failOn) && !sql.includes("COUNT(*)")) throw new Error("boom: staff19@example.invalid");
        const table = /FROM `([a-z_]+)`$/.exec(sql)![1] as keyof M5StaffSources;
        if (sql.includes("COUNT(*)")) { counts++; return [{ n: rows[table].length + (counts === 2 ? drift : 0) }]; }
        return rows[table];
      },
    };
  };
  assert.deepEqual(Object.keys(await readM5StaffSources(reader(0))), Object.keys(M5_STAFF_SOURCES));
  await assert.rejects(readM5StaffSources(reader(1)), (e: unknown) => e instanceof M5InputError && e.code === "m5.inputIncomplete");
  await assert.rejects(readM5StaffSources(reader(0, "daily_standup_answer")), (e: unknown) => e instanceof M5InputError && e.code === "m5.read.daily_standup_answer" && !String(e).includes("@"));
});

test("a staff member resolves only by a verified address and an operator grant, one to one; everything else is reported", async () => {
  const rows = [staffRow(1), staffRow(2), staffRow(3), staffRow(4), staffRow(5), staffRow(6, { deleted: 1 }), staffRow(7, { staff_email: null }),
    staffRow(8, { staff_email: "shared@example.invalid" }), staffRow(9, { staff_email: "SHARED@example.invalid" }), staffRow(10), staffRow(10),
    staffRow(11, { deleted: null }), { staff_id: "x", staff_email: "bad@example.invalid", deleted: 0, hours_per_day: 8 }];
  const { match, seen } = matcher([
    { id: "p1", email: "staff1@example.invalid" },
    { id: "p2", email: "staff2@example.invalid", verified: false },
    { id: "p3", email: "staff3@example.invalid", operator: false },
    { id: "p4a", email: "staff4@example.invalid" }, { id: "p4b", email: "staff4@example.invalid" },
    { id: "p6", email: "staff6@example.invalid" },
    { id: "pshared", email: "shared@example.invalid" },
  ]);
  const { candidates, badIds } = staffCandidates(rows);
  assert.equal(badIds, 1);
  const r = await resolveStaff(candidates, match, OPERATOR);
  assert.deepEqual([...r.principals], [["1", "p1"]]);
  assert.deepEqual(Object.fromEntries(r.unresolved), {
    2: "unresolved", 3: "notOperatorStaff", 4: "ambiguous", 5: "unresolved", 6: "deleted", 7: "unresolved",
    // Two legacy rows to one principal: neither.
    8: "ambiguous", 9: "ambiguous",
    // One id twice in legacy: neither.
    10: "ambiguous",
    // A deleted flag that is not an explicit 0 fails closed.
    11: "deleted",
  });
  // A deleted or addressless row is never sent to the match.
  assert.ok(!seen.flat().some((id) => ["6", "7", "11"].includes(id)));
});

test("the plan reports every row of an unresolved staff member as no_staff and keeps every legacy ref for reconciliation", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const src = sources({ staff_work_session: [session("s-1", 1), session("s-2", 2), session("s-3", 1, { total_minutes: -5 }), session("s-4", 1, { total_minutes: 90 })] });
  const resolution = await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR);
  const plan = planStaffWork(src, resolution);
  assert.deepEqual(plan.sessions.map((s) => [s.legacyRef, s.staffPrincipalId]), [["s-1", "p1"], ["s-4", "p1"]]);
  assert.deepEqual(plan.issues.work_staff_sessions, [{ legacyRef: "s-2", code: "no_staff" }, { legacyRef: "s-3", code: "bad_minutes" }, { legacyRef: "s-4", code: "minutes_mismatch" }]);
  assert.deepEqual(plan.answers.map((a) => a.legacyRef), ["a-1"]);
  assert.deepEqual(plan.issues.work_standup_answers, [{ legacyRef: "a-2", code: "no_staff" }]);
  assert.deepEqual(plan.hours, [{ legacyRef: "staff:1", staffPrincipalId: "p1", hours: 8 }]);
  assert.deepEqual(plan.issues.work_staff_hours_per_day, [{ legacyRef: "staff:2", code: "no_staff" }]);
  assert.deepEqual(plan.legacyRefs.work_staff_sessions, ["s-1", "s-2", "s-3", "s-4"]);
  assert.deepEqual(plan.legacyRefs.work_standup_questions, ["q-1"]);
  const text = JSON.stringify(plan.issues);
  assert.ok(!text.includes("@") && !text.includes("Things"), "issues carry refs and codes only");
});

test("the run writes questions before answers, in batches, and is complete only when nothing is missing, extra or held", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }, { id: "p2", email: "staff2@example.invalid" }]);
  const src = sources();
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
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
      importStandupQuestions: write("work_standup_questions"), importStaffSessions: write("work_staff_sessions"),
      importStandupAnswers: write("work_standup_answers"), importStaffHours: write("work_staff_hours_per_day"),
      reconcileStaffImport: async (table: string, refs: readonly string[], reported: readonly string[] = [], heldRefs: readonly string[] = []) => {
        const here = held.get(table) ?? new Set<string>();
        const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
        const h = refs.filter((r) => here.has(r) && heldRefs.includes(r));
        const extra = [...here].filter((r) => !refs.includes(r));
        return { table: table as never, legacy: refs.length, imported: here.size, missing, skipped, extra, covered: refs.length - missing.length - skipped.length,
          held: h, verified: refs.length - missing.length - skipped.length - h.length, clean: !missing.length && !skipped.length && !extra.length && !h.length };
      },
    };
  };
  const ok = await runStaffWork(fake(), plan);
  assert.deepEqual(calls, ["work_standup_questions:1", "work_staff_sessions:2", "work_standup_answers:2", "work_staff_hours_per_day:2"]);
  assert.equal(ok.clean, true); assert.equal(ok.complete, true);
  assert.equal(ok.tables.work_staff_sessions.inserted, 2);
  held.clear(); calls.length = 0;
  const conflicted = await runStaffWork(fake("s-2"), plan);
  assert.equal(conflicted.complete, false, "a held row is unexplained content");
  assert.deepEqual([conflicted.tables.work_staff_sessions.conflicts, conflicted.tables.work_staff_sessions.held], [1, 1]);
  assert.deepEqual(conflicted.refs.work_staff_sessions.conflicts, ["s-2"]);
  // An unresolved staff member's rows are skipped and explained: complete, not clean.
  held.clear();
  const one = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, matcher([{ id: "p1", email: "staff1@example.invalid" }]).match, OPERATOR));
  const partial = await runStaffWork(fake(), one);
  assert.deepEqual([partial.clean, partial.complete, partial.tables.work_staff_sessions.skipped, partial.tables.work_staff_sessions.issues], [false, true, 1, { no_staff: 1 }]);
});

/** A fake work store over a map of legacy refs per table, as the store holds them. */
function store(held = new Map<string, Set<string>>()) {
  const write = (table: string) => async (rows: readonly { legacyRef: string }[]) => {
    const set = held.get(table) ?? new Set<string>(); held.set(table, set);
    let inserted = 0, unchanged = 0;
    for (const r of rows) { if (set.has(r.legacyRef)) unchanged++; else { set.add(r.legacyRef); inserted++; } }
    return { inserted, unchanged, updated: 0, conflicts: [], refused: [] };
  };
  return {
    held,
    importStandupQuestions: write("work_standup_questions"), importStaffSessions: write("work_staff_sessions"),
    importStandupAnswers: write("work_standup_answers"), importStaffHours: write("work_staff_hours_per_day"),
    reconcileStaffImport: async (table: string, refs: readonly string[], reported: readonly string[] = [], heldRefs: readonly string[] = []) => {
      const here = held.get(table) ?? new Set<string>();
      const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
      const h = refs.filter((r) => here.has(r) && heldRefs.includes(r)), covered = refs.filter((r) => here.has(r)).length;
      const extra = [...here].filter((r) => !refs.includes(r));
      return { table: table as never, legacy: refs.length, imported: here.size, missing, skipped, extra,
        covered, held: h, verified: covered - h.length, clean: !missing.length && !skipped.length && !extra.length && !h.length };
    },
  };
}

test("a row imported before that no longer qualifies is held, never verified: the old row stays and the run is not complete", async () => {
  const src = sources();
  const both = matcher([{ id: "p1", email: "staff1@example.invalid" }, { id: "p2", email: "staff2@example.invalid" }]).match;
  const db = store();
  const first = await runStaffWork(db, planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, both, OPERATOR)));
  assert.equal(first.complete, true);
  // Staff 2 has since lost the operator grant: their rows are no longer written, but the earlier ones remain.
  const one = matcher([{ id: "p1", email: "staff1@example.invalid" }, { id: "p2", email: "staff2@example.invalid", operator: false }]).match;
  const again = await runStaffWork(db, planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, one, OPERATOR)));
  assert.deepEqual([again.clean, again.complete], [false, false]);
  for (const [table, ref] of [["work_staff_sessions", "s-2"], ["work_standup_answers", "a-2"], ["work_staff_hours_per_day", "staff:2"]] as const) {
    assert.deepEqual(again.refs[table].held, [ref], table);
    assert.equal(again.tables[table].verified, 1, `${table}: only the still-qualifying row verifies`);
  }
  assert.ok(db.held.get("work_staff_sessions")!.has("s-2"), "nothing is deleted");
  // A non-blocking rule (imported anyway) is never held.
  const mismatch = sources({ staff_work_session: [session("s-1", 1, { total_minutes: 90 }), session("s-2", 2)] });
  const m = await runStaffWork(store(), planStaffWork(mismatch, await resolveStaff(staffCandidates(mismatch.staff).candidates, both, OPERATOR)));
  assert.deepEqual([m.tables.work_staff_sessions.held, m.tables.work_staff_sessions.issues, m.complete], [0, { minutes_mismatch: 1 }, true]);
});

test("two open sessions for one person and day are both held for disposition, whatever order legacy returns them in", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const open = (uuid: string, at: string) => session(uuid, 1, { total_minutes: null, created_at: `2026-11-01 ${at}` });
  const outcome = async (rows: Record<string, unknown>[]) => {
    const src = sources({ staff: [staffRow(1)], staff_work_session: rows, daily_standup_answer: [] });
    const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
    return { written: plan.sessions.map((s) => s.legacyRef), issues: plan.issues.work_staff_sessions };
  };
  const forward = await outcome([open("o-1", "09:00:00"), open("o-2", "13:00:00"), session("c-1", 1)]);
  const backward = await outcome([session("c-1", 1), open("o-2", "13:00:00"), open("o-1", "09:00:00")]);
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward, { written: ["c-1"], issues: [{ legacyRef: "o-1", code: "open_twice" }, { legacyRef: "o-2", code: "open_twice" }] });
  // One open session on a day is imported open, as legacy showed it.
  assert.deepEqual((await outcome([open("o-1", "09:00:00")])).written, ["o-1"]);
});

test("an id that cannot be a reference is counted, never prefixed into one; an id two rows share is held for both", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const src = sources({
    staff: [staffRow(1)],
    staff_work_session: [session("s-1", 1), session("", 1), { ...session("x", 1), work_session_uuid: null }, session("bad id", 1), session("d-1", 1), session("d-1", 1, { created_at: "2026-11-02 09:00:00" })],
    daily_standup_answer: [],
  });
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
  assert.equal(plan.unaccounted.work_staff_sessions, 3);
  assert.deepEqual(plan.legacyRefs.work_staff_sessions, ["s-1", "d-1", "d-1"]);
  assert.deepEqual(plan.sessions.map((s) => s.legacyRef), ["s-1"]);
  assert.deepEqual(plan.issues.work_staff_sessions, [{ legacyRef: "d-1", code: "duplicate_ref" }, { legacyRef: "d-1", code: "duplicate_ref" }]);
  const out = await runStaffWork(store(), plan);
  assert.deepEqual([out.tables.work_staff_sessions.unaccounted, out.tables.work_staff_sessions.clean, out.complete], [3, false, false]);
  assert.ok(!JSON.stringify(out.tables).includes("bad id"), "no raw id in the counts");
});

test("hours rows use the canonical staff id: a malformed id is counted, a shared id is held for both, and the run is not complete", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }, { id: "p3", email: "staff3@example.invalid" }]);
  // "x", 0, null and "1.5" are no staff id at all.
  const src = sources({
    staff: [staffRow(1), staffRow(3), staffRow(3, { staff_email: "staff3@example.invalid" }), { ...staffRow(9), staff_id: "x" }, { ...staffRow(9), staff_id: 0 },
      { ...staffRow(9), staff_id: null }, { ...staffRow(9), staff_id: "1.5" }],
    staff_work_session: [], daily_standup_answer: [],
  });
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
  assert.equal(plan.unaccounted.work_staff_hours_per_day, 4);
  assert.deepEqual(plan.legacyRefs.work_staff_hours_per_day, ["staff:1", "staff:3", "staff:3"]);
  assert.deepEqual(plan.hours, [{ legacyRef: "staff:1", staffPrincipalId: "p1", hours: 8 }]);
  assert.deepEqual(plan.issues.work_staff_hours_per_day, [{ legacyRef: "staff:3", code: "duplicate_ref" }, { legacyRef: "staff:3", code: "duplicate_ref" }]);
  assert.ok(!plan.legacyRefs.work_staff_hours_per_day.some((r) => /staff:(x|0|null|1\.5)$/.test(r)), "no generic fallback reference");
  const out = await runStaffWork(store(), plan);
  assert.deepEqual([out.tables.work_staff_hours_per_day.unaccounted, out.tables.work_staff_hours_per_day.clean, out.complete], [4, false, false]);
});

test("a target row legacy no longer has is extra: the table is not clean and the run is not complete", async () => {
  const both = matcher([{ id: "p1", email: "staff1@example.invalid" }, { id: "p2", email: "staff2@example.invalid" }]).match;
  const src = sources({ staff_work_session: [] });
  const db = store(new Map([["work_staff_sessions", new Set(["gone-1"])]]));
  const out = await runStaffWork(db, planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, both, OPERATOR)));
  assert.deepEqual([out.tables.work_staff_sessions.legacy, out.tables.work_staff_sessions.extra, out.tables.work_staff_sessions.clean, out.clean, out.complete], [0, 1, false, false, false]);
});

test("an unresolved staff member is reported next to a rule the row breaks; an answer goes only with a question planned this run", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const src = sources({
    staff_work_session: [session("s-1", 1), session("s-2", 2, { total_minutes: -5 })],
    daily_standup_question: [question("q-1"), question("q-dup"), question("q-dup")],
    daily_standup_answer: [answer("a-1", 1, "q-1"), answer("a-2", 2, "q-1"), { ...answer("a-3", 2, "q-1"), answer: "" }, answer("a-gone", 1, "q-deleted"), answer("a-dup", 1, "q-dup")],
    staff: [staffRow(1), staffRow(2, { hours_per_day: 99 })],
  });
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
  assert.deepEqual(plan.issues.work_staff_sessions, [{ legacyRef: "s-2", code: "bad_minutes" }, { legacyRef: "s-2", code: "no_staff" }]);
  assert.deepEqual(plan.issues.work_staff_hours_per_day, [{ legacyRef: "staff:2", code: "bad_hours" }, { legacyRef: "staff:2", code: "no_staff" }]);
  // A question legacy deleted, or one held as a duplicate, takes no answer: the same on a fresh target and an old one.
  assert.deepEqual(plan.answers.map((a) => a.legacyRef), ["a-1"]);
  assert.deepEqual(plan.issues.work_standup_answers.filter((i) => i.code === "no_question"), [{ legacyRef: "a-dup", code: "no_question" }, { legacyRef: "a-gone", code: "no_question" }]);
  assert.ok(plan.issues.work_standup_answers.some((i) => i.legacyRef === "a-3" && i.code === "no_staff"));
  assert.equal(plan.issues.work_standup_answers.filter((i) => i.legacyRef === "a-2" && i.code === "no_staff").length, 1, "no_staff once per row");
});

test("an open session whose ref another row repeats still counts: neither open session that day is written", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const open = (uuid: string, at: string) => session(uuid, 1, { total_minutes: null, created_at: `2026-11-01 ${at}` });
  const src = sources({ staff_work_session: [open("o-1", "09:00:00"), open("d-1", "13:00:00"), session("d-1", 1, { created_at: "2026-10-30 09:00:00" })], daily_standup_answer: [] });
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
  assert.deepEqual(plan.sessions, []);
  assert.deepEqual(plan.issues.work_staff_sessions, [{ legacyRef: "d-1", code: "duplicate_ref" }, { legacyRef: "d-1", code: "duplicate_ref" }, { legacyRef: "o-1", code: "open_twice" }]);
});

test("every closed session is written before any open one, across batches", async () => {
  const { match } = matcher([{ id: "p1", email: "staff1@example.invalid" }]);
  const open = session("o-1", 1, { total_minutes: null, created_at: "2026-11-02 09:00:00" });
  const closed = Array.from({ length: 501 }, (_, i) => session(`c-${i}`, 1, { created_at: `2026-0${1 + (i % 9)}-${String(1 + (i % 28)).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00:00`, updated_at: null }));
  const src = sources({ staff_work_session: [open, ...closed], daily_standup_answer: [] });
  const plan = planStaffWork(src, await resolveStaff(staffCandidates(src.staff).candidates, match, OPERATOR));
  assert.equal(plan.sessions[0]?.endedAt, null, "the plan lists the open session first");
  const db = store();
  const batches: (string | null)[][] = [];
  const write = db.importStaffSessions;
  await runStaffWork({ ...db, importStaffSessions: async (rows) => { batches.push(rows.map((r) => r.endedAt)); return write(rows); } }, plan);
  assert.ok(batches.length >= 2, "more than one batch");
  assert.ok(batches.slice(0, -1).every((b) => b.every((e) => e !== null)), "no open session before the last batch");
  assert.equal(batches.at(-1)!.at(-1), null, "the open session comes last");
});
