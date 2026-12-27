import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, type RecruitImportReconciliation } from "@studenthub/db";
import { planRequests, requestCounts } from "../../../tools/legacy-import/src/recruit-requests.js";
import { fulltimerCounts, planFulltimers } from "../../../tools/legacy-import/src/recruit-fulltimers.js";
import { planSuggestions, suggestionCounts, suggestionParents } from "../../../tools/legacy-import/src/recruit-suggestions.js";
import { invitationCounts, invitationParents, planInvitations } from "../../../tools/legacy-import/src/recruit-invitations.js";
import { applicationCounts, applicationParents, planApplications } from "../../../tools/legacy-import/src/recruit-applications.js";
import { interviewCounts, interviewParents, planInterviews } from "../../../tools/legacy-import/src/recruit-interviews.js";
import { jobAreaKey, jobCounts, jobInterestParents, planJobInterests, planJobs } from "../../../tools/legacy-import/src/recruit-jobs.js";
import { checklistCounts, checklistParents, planChecklist } from "../../../tools/legacy-import/src/recruit-checklist.js";
import { checklistTickCounts, planChecklistTicks } from "../../../tools/legacy-import/src/recruit-checklist-ticks.js";
import { planStories, storyCounts, storyHeldUuids, storyParents } from "../../../tools/legacy-import/src/recruit-stories.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Restart safety for the recruit import chain (the recruit twin of M-7), on synthetic rows only. It is not a host or
// process restart: each journey stops the first chain run part way, inside this test process, then runs the whole
// chain again from the start:
//   - stopped between slices (after suggestions), or inside a batch (one story's or one interview's insert throws an
//     error the store does not map, so that whole batch rolls back), the database holds only the slices that finished,
//     each whole;
//   - the re-run writes the rest, finds every earlier row unchanged, and meets no conflict and no refusal;
//   - the tables of all eleven slices (S1 stories included) then match a twin database that ran the chain once
//     without stopping, row for row;
//   - after the re-run converges, the rows of every other public table (as pg_tables lists them) are what they were
//     before the first run, and a third run changes no row of any public table. Rows only: no schema, sequence or
//     catalog state is compared.
// The twin comparison writes each import row's id, which the store draws at random, as that row's legacy uuid wherever
// it appears, and leaves out only the one column the database fills from its own clock on an imported row (a tick's
// imported_at and a story's imported_at; the names are asserted). Every other column of the import tables is compared as text.
// Each run, stopped or twin, uses a database of its own (helpers/isolated-import-database): created, migrated, proven
// fresh, used for every connection and dropped afterwards. Both are seeded with the same fixed ids. Test-only: no
// planner, store or migration is changed; the stop is the test ending the run, or a wrapped pool connection that
// fails one statement. Named postgres-* so test:db runs it in the serial lane. Stories (S1) hang off the accepted cards,
// with recruiters from a seeded staff map (no M-5 resolver is exercised).

const URL = process.env.DATABASE_URL ?? "";
const TODAY = "2026-12-11";
const OPS = "restart-ops", ORG = "restart-org", AREA = "4f1d6a52-0c1e-4f7a-9d3b-2a8e5c7b9d01";
const PEOPLE = new Map([["41", "restart-person-41"], ["42", "restart-person-42"], ["43", "restart-person-43"]]);
/** Legacy staff id to principal, seeded here in place of the M-5 staff resolver: the recruiter a story names. */
const STAFF = new Map([["9", "restart-staff-9"]]);
type Row = Record<string, unknown>;

/** The tables the recruit import store writes, each with the column that holds its legacy uuid. */
const IMPORT_TABLES: Record<string, string> = {
  "public.recruit_checklist_items": "legacy_uuid", "public.recruit_fulltimers": "legacy_fulltimer_uuid", "public.recruit_interviews": "legacy_interview_uuid",
  "public.recruit_invitations": "legacy_invitation_uuid", "public.recruit_job_applications": "legacy_job_interest_uuid", "public.recruit_jobs": "legacy_job_uuid",
  "public.recruit_legacy_checklist_ticks": "legacy_note_uuid", "public.recruit_legacy_stories": "legacy_story_uuid", "public.recruit_pipeline_cards": "legacy_suggestion_uuid",
  "public.recruit_request_applications": "legacy_application_uuid", "public.recruit_requests": "legacy_request_uuid",
};
/** On an imported row, the only column the database fills from its own clock: every other time comes from legacy. */
const CLOCK_ONLY: Record<string, string[]> = { "public.recruit_legacy_checklist_ticks": ["imported_at"], "public.recruit_legacy_stories": ["imported_at"] };

/** The same synthetic legacy rows on every call: two requests, each with children in every slice. */
function legacy() {
  const R1 = "rq-restart-1", R2 = "rq-restart-2", F1 = "ft-restart-1", A1 = "ap-restart-1", A2 = "ap-restart-2", J1 = "jb-restart-1", J2 = "jb-restart-2";
  const C1 = "rc-restart-1", C2 = "rc-restart-2";
  const request = (uuid: string, title: string): Row => ({
    request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: title, request_job_description: "Front till",
    request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
    request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
  });
  return {
    requests: [request(R1, "Import Test Cashier"), request(R2, "Import Test Barista")],
    fulltimers: [{
      fulltimer_uuid: F1, fulltimer_name: "Import Test Fulltimer Restart", fulltimer_phone: "+96550000042", fulltimer_email: null, nationality_id: 0, country_id: 0, university_id: 0,
      fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null, fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1,
      fulltimer_driving_license: 2, fulltimer_current_salary: null, fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf",
      fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: "2024-03-02 10:00:00",
    }] as Row[],
    suggestions: [
      { suggestion_uuid: "sg-restart-1", request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" },
      { suggestion_uuid: "sg-restart-2", request_uuid: R1, candidate_id: null, fulltimer_uuid: F1, suggestion_status: 3, suggestion_datetime: "2024-03-02 11:00:00" },
      { suggestion_uuid: "sg-restart-3", request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, suggestion_status: 2, suggestion_datetime: "2024-03-02 12:00:00" },
    ] as Row[],
    // One story on each card: a recruiter in the seeded staff map (as a number and as digits), and none.
    stories: [
      { story_uuid: "st-restart-1", request_uuid: R1, suggestion_uuid: "sg-restart-1", staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 2, is_old: 0,
        story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" },
      { story_uuid: "st-restart-2", request_uuid: R1, suggestion_uuid: "sg-restart-2", staff_id: null, story_status: 0, story_time_spent: null, number_of_employees: null, is_old: 1,
        story_created_at: "2024-03-02 11:30:00", story_last_updated_at: null },
      { story_uuid: "st-restart-3", request_uuid: R2, suggestion_uuid: "sg-restart-3", staff_id: "9", story_status: "5", story_time_spent: "45", number_of_employees: "1", is_old: null,
        story_created_at: "2024-03-02 12:30:00", story_last_updated_at: "2024-03-04 08:00:00" },
    ] as Row[],
    invitations: [R1, R2].map((r, i) => ({
      invitation_uuid: `iv-restart-${i + 1}`, request_uuid: r, candidate_id: i ? 41 : 42, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00",
    })) as Row[],
    applications: [
      { application_uuid: A1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { application_uuid: A2, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, status: 2, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ] as Row[],
    interviews: [
      { request_interview_uuid: "in-restart-1", request_uuid: R1, application_uuid: A1, candidate_id: 41, fulltimer_uuid: null, status: 1,
        interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
      { request_interview_uuid: "in-restart-2", request_uuid: R2, application_uuid: A2, candidate_id: 42, fulltimer_uuid: null, status: 0,
        interview_at: "2024-03-05 14:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
    ] as Row[],
    jobs: [[J1, R1, 1], [J2, R2, 2]].map(([j, r, s]) => ({
      job_uuid: j, request_uuid: r, area_uuid: "77", position: "Import Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: s, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null, description: "never copied",
    })) as Row[],
    interests: [
      { job_interest_uuid: "ji-restart-1", job_uuid: J1, candidate_id: 43, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", notes: "never copied" },
      { job_interest_uuid: "ji-restart-2", job_uuid: J2, candidate_id: 41, status: "SHORTLISTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", notes: "never copied" },
    ] as Row[],
    steps: [
      { request_checklist_uuid: C1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" },
      { request_checklist_uuid: C2, is_require: 0, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 12:00:00" },
    ] as Row[],
    notes: [
      { note_uuid: "nt-restart-1", request_uuid: R1, request_checklist_uuid: C1, note_text: "Secret note text", note_type: "call" },
      { note_uuid: "nt-restart-2", request_uuid: R2, request_checklist_uuid: C2, note_text: "Another secret note", note_type: "call" },
    ] as Row[],
  };
}
type Sources = ReturnType<typeof legacy>;
/** Strings that must never appear in a receipt. */
const SECRETS = ["restart-", ORG, OPS, ...PEOPLE.values(), ...STAFF.values(), "Import Test", "Front till", "KWD an hour", "never copied", "secret", "+96550000042", "cv/test.pdf"];

/** A fresh database of this test's own, seeded with the same fixed ids every time: the operator, one company, three people and one area. */
async function seeded(t: TestContext, label: string): Promise<IsolatedImportDatabase> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  assert.equal(db.own(db.url), db.url);
  assert.equal((await db.pool.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, db.name);
  const authz = new PostgresAuthzStore(db.pool);
  await authz.upsertOrganization(createOrganization({ id: OPS, name: "Operator" }));
  await authz.upsertOrganization(createOrganization({ id: ORG, name: "Company Restart", parentOrgId: OPS }));
  for (const id of PEOPLE.values()) {
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    await authz.grantMany(id, [{ orgId: OPS, role: "candidate", scope: "self" }]);
  }
  for (const id of STAFF.values()) {
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    await authz.grantMany(id, [{ orgId: OPS, role: "staff", scope: "subtree" }]);
  }
  await db.pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', 'Import Test Area Restart', 'Import Test Area Restart', NULL, 'active', $2, $2, now(), now())`, [AREA, "c".repeat(64)]);
  return db;
}

interface Write { readonly inserted: number; readonly unchanged: number; readonly conflicts: readonly { readonly legacyUuid: string }[]; readonly refused: readonly { readonly legacyUuid: string; readonly code: string }[] }
const accepted = <T extends { readonly legacyUuid: string }>(planned: readonly T[], w: Write) => {
  const out = new Set([...w.conflicts, ...w.refused].map((x) => x.legacyUuid));
  return planned.filter((p) => !out.has(p.legacyUuid));
};
const reported = (issues: readonly { readonly legacyRef: string }[]) => issues.map((i) => i.legacyRef.slice(i.legacyRef.indexOf(":") + 1));
const tally = (w: Write) => {
  const refused: Record<string, number> = {};
  for (const r of w.refused) refused[r.code] = (refused[r.code] ?? 0) + 1;
  return { inserted: w.inserted, unchanged: w.unchanged, conflicts: w.conflicts.length, refused };
};
const recCounts = (r: RecruitImportReconciliation) => ({
  missing: r.missing.length, changed: r.changed.length, extra: r.extra.length, held: r.held.length, edited: r.edited.length,
  receiptMatchesPlan: r.receiptMatchesPlan, liveMatchesPlan: r.liveMatchesPlan,
});
const SLICES = ["requests", "fulltimers", "suggestions", "stories", "invitations", "applications", "interviews", "jobs", "interests", "steps", "ticks"] as const;
type Slice = typeof SLICES[number];
class Stopped extends Error {}

/** One chain run, slice by slice, each fed only the parents the run accepted; `stopAfter` ends the run once that slice is written. */
async function chain(store: PostgresRecruitImportStore, s: Sources, stopAfter?: Slice) {
  const writes: Partial<Record<Slice, Write>> = {};
  const done = (k: Slice, w: Write) => { writes[k] = w; if (k === stopAfter) throw new Stopped(`stopped after ${k}`); };
  const requests = planRequests(s.requests, new Map([["7", ORG]]), { principals: new Map() });
  done("requests", await store.importRequests(requests.requests));
  const okRequests = accepted(requests.requests, writes.requests!);
  const requestMap = new Map(okRequests.map((r) => [r.legacyUuid, r.digest]));
  const fulltimers = planFulltimers({ fulltimer: s.fulltimers, fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [] }, new Map(), TODAY);
  done("fulltimers", await store.importFulltimers(fulltimers.fulltimers));
  const suggestions = planSuggestions(s.suggestions, PEOPLE, suggestionParents(okRequests, accepted(fulltimers.fulltimers, writes.fulltimers!)));
  done("suggestions", await store.importSuggestions(suggestions.suggestions));
  const stories = planStories(s.stories, storyParents(accepted(suggestions.suggestions, writes.suggestions!)), requestMap, { principals: STAFF });
  done("stories", await store.importStories(stories.stories));
  const invitations = planInvitations(s.invitations, PEOPLE, invitationParents(okRequests));
  done("invitations", await store.importInvitations(invitations.invitations));
  const applications = planApplications(s.applications, PEOPLE, applicationParents(okRequests));
  done("applications", await store.importApplications(applications.applications));
  const interviews = planInterviews(s.interviews, PEOPLE, interviewParents(accepted(applications.applications, writes.applications!)));
  done("interviews", await store.importInterviews(interviews.interviews));
  const jobs = planJobs({ job: s.jobs, jobSkills: [] }, requestMap, new Map([[jobAreaKey("77"), AREA]]));
  done("jobs", await store.importJobs(jobs.jobs));
  const interests = planJobInterests(s.interests, PEOPLE, jobInterestParents(accepted(jobs.jobs, writes.jobs!)));
  done("interests", await store.importJobInterests(interests.interests));
  const steps = planChecklist(s.steps);
  done("steps", await store.importChecklist(steps.steps));
  const ticks = planChecklistTicks(s.notes, requestMap, checklistParents(accepted(steps.steps, writes.steps!)));
  done("ticks", await store.importChecklistTicks(ticks.ticks));

  const plans = { requests, fulltimers, suggestions, stories, invitations, applications, interviews, jobs, interests, steps, ticks };
  const recs = {
    requests: await store.reconcileRequests(requests.requests, reported(requests.issues)),
    fulltimers: await store.reconcileFulltimers(fulltimers.fulltimers, reported(fulltimers.issues)),
    suggestions: await store.reconcileSuggestions(suggestions.suggestions, reported(suggestions.issues)),
    stories: await store.reconcileStories(stories.stories, storyHeldUuids(stories)),
    invitations: await store.reconcileInvitations(invitations.invitations, reported(invitations.issues)),
    applications: await store.reconcileApplications(applications.applications, reported(applications.issues)),
    interviews: await store.reconcileInterviews(interviews.interviews, reported(interviews.issues)),
    jobs: await store.reconcileJobs(jobs.jobs, reported(jobs.issues)),
    interests: await store.reconcileJobInterests(interests.interests, reported(interests.issues)),
    steps: await store.reconcileChecklist(steps.steps, reported(steps.issues)),
    ticks: await store.reconcileChecklistTicks(ticks.ticks, reported(ticks.issues)),
  };
  const issues = Object.fromEntries(SLICES.map((k) => [k, (plans[k] as { issues: readonly { code: string }[] }).issues.map((i) => i.code)]));
  const receipt = {
    plan: { requests: requestCounts(requests), fulltimers: fulltimerCounts(fulltimers), suggestions: suggestionCounts(suggestions), stories: storyCounts(stories), invitations: invitationCounts(invitations),
      applications: applicationCounts(applications), interviews: interviewCounts(interviews), jobs: jobCounts(jobs, interests), steps: checklistCounts(steps), ticks: checklistTickCounts(ticks) },
    write: Object.fromEntries(SLICES.map((k) => [k, tally(writes[k]!)])),
    reconciliation: Object.fromEntries(SLICES.map((k) => [k, recCounts(recs[k])])),
  };
  return { issues, receipt };
}
const SIZES: Record<Slice, number> = { requests: 2, fulltimers: 1, suggestions: 3, stories: 3, invitations: 2, applications: 2, interviews: 2, jobs: 2, interests: 2, steps: 2, ticks: 2 };
const CLEAN = { missing: 0, changed: 0, extra: 0, held: 0, edited: 0, receiptMatchesPlan: true, liveMatchesPlan: true };

/** Every public table's rows as text, every column, sorted. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The import tables' rows as two databases can agree on them: each random id written as its row's legacy uuid, the clock-only column left out. */
async function comparable(pool: pg.Pool): Promise<Record<string, string[]>> {
  const ids = (await pool.query<{ id: string; ref: string }>(Object.entries(IMPORT_TABLES)
    .map(([t, c]) => `SELECT id::text AS id, ${c} AS ref FROM ${t} WHERE ${c} IS NOT NULL`).join(" UNION ALL "))).rows;
  const named = (text: string) => ids.reduce((acc, x) => acc.replaceAll(x.id, `<${x.ref}>`), text);
  return Object.fromEntries(await Promise.all(Object.keys(IMPORT_TABLES).sort().map(async (t) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [CLOCK_ONLY[t] ?? []])).rows.map((x) => named(x.r)).sort()] as const)));
}
const counts = async (pool: pg.Pool) => Object.fromEntries(await Promise.all(Object.keys(IMPORT_TABLES).sort().map(async (t) =>
  [t, (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n] as const)));
const without = (all: Record<string, string[]>, drop: readonly string[]) => Object.fromEntries(Object.entries(all).filter(([t]) => !drop.includes(t)));

/** A twin database that ran the chain once, uninterrupted: the import tables as they should end. */
async function twin(t: TestContext, label: string) {
  const db = await seeded(t, label);
  const run = await chain(new PostgresRecruitImportStore({ pool: db.pool, links: null }), legacy());
  assert.deepEqual(run.receipt.write, Object.fromEntries(SLICES.map((k) => [k, { inserted: SIZES[k], unchanged: 0, conflicts: 0, refused: {} }])), "the twin writes every slice whole");
  // The clock-only column really is the one the import does not fill from legacy, and it is the only one left out.
  const { rows } = await db.pool.query<{ t: string; c: string }>(`SELECT format('%I.%I', table_schema, table_name) AS t, column_name::text AS c FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND column_default ~* 'clock_timestamp|now\\(' ORDER BY 1, 2`, [Object.keys(IMPORT_TABLES).map((x) => x.slice(7))]);
  assert.ok(rows.some((r) => r.t === "public.recruit_legacy_checklist_ticks" && r.c === "imported_at"), "a tick's import time is clock-filled");
  assert.ok(rows.some((r) => r.t === "public.recruit_legacy_stories" && r.c === "imported_at"), "a story's import time is clock-filled");
  return comparable(db.pool);
}

/** The re-run after a stop: earlier slices unchanged, the rest written, no conflict or refusal, every slice clean; then it matches the twin and a third run is still. */
async function restartConverges(db: IsolatedImportDatabase, store: PostgresRecruitImportStore, finished: readonly Slice[], seed: Record<string, string[]>, expected: Record<string, string[]>) {
  const second = await chain(store, legacy());
  assert.deepEqual(second.issues, Object.fromEntries(SLICES.map((k) => [k, []])), "the re-run plans every slice whole");
  assert.deepEqual(second.receipt.write, Object.fromEntries(SLICES.map((k) => [k, finished.includes(k)
    ? { inserted: 0, unchanged: SIZES[k], conflicts: 0, refused: {} } : { inserted: SIZES[k], unchanged: 0, conflicts: 0, refused: {} }])),
  "the re-run finds the finished slices unchanged, writes the rest, and meets no conflict or refusal");
  assert.deepEqual(second.receipt.reconciliation, Object.fromEntries(SLICES.map((k) => [k, CLEAN])), "after the re-run every slice reconciles clean");
  const mine = await comparable(db.pool);
  for (const n of Object.keys(expected)) assert.deepEqual(mine[n], expected[n], `${n} matches the uninterrupted twin row for row`);
  assert.deepEqual(without(await exact(db.pool), Object.keys(IMPORT_TABLES)), seed, "every other table is as it was before the first run");
  const before = await exact(db.pool);
  const third = await chain(store, legacy());
  assert.deepEqual(third.receipt.write, Object.fromEntries(SLICES.map((k) => [k, { inserted: 0, unchanged: SIZES[k], conflicts: 0, refused: {} }])), "a third run writes nothing");
  assert.deepEqual(await exact(db.pool), before, "a third run changes no row in any table, clock columns included");
  countsOnly(second.receipt);
  countsOnly(third.receipt);
}

function countsOnly(receipt: unknown) {
  const text = JSON.stringify(receipt).toLowerCase();
  for (const s of SECRETS) assert.ok(!text.includes(s.toLowerCase()), "a receipt carries a ref, a name or a text");
  const walk = (v: unknown, at: string): void => {
    if (typeof v === "number") return assert.ok(Number.isInteger(v) && v >= 0, at);
    if (typeof v === "boolean") return;
    if (typeof v === "string") return assert.match(v, /^[a-z_]+$/, at);
    assert.ok(v && typeof v === "object" && !Array.isArray(v), at);
    // A raw legacy story status (0 to 7) is the one key that is not a word: only under byLegacyStatus.
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) { assert.match(k, at.endsWith(".byLegacyStatus") ? /^[0-7]$/ : /^[A-Za-z_]+$/, at); walk(x, `${at}.${k}`); }
  };
  walk(receipt, "receipt");
}

/** A pool whose connections fail the one statement `fails` picks, with an error the store does not map; everything else passes through. */
function failingOn(pool: pg.Pool, fails: (sql: string, params: readonly unknown[]) => boolean): pg.Pool {
  const wrap = (client: pg.PoolClient) => new Proxy(client, {
    get(target, key) {
      if (key === "query") {
        return (sql: unknown, params?: unknown[]) => typeof sql === "string" && fails(sql, params ?? [])
          ? Promise.reject(new Error("interrupted inside the batch"))
          : (target.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params);
      }
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return async () => wrap(await target.connect());
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

test("RECRUIT_RESTART_BETWEEN_SLICES: a run stopped after suggestions leaves the finished slices whole and nothing else, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const expected = await twin(t, "rrtwina");
  const db = await seeded(t, "rrbetween");
  const seed = without(await exact(db.pool), Object.keys(IMPORT_TABLES));
  const store = new PostgresRecruitImportStore({ pool: db.pool, links: null });
  await assert.rejects(chain(store, legacy(), "suggestions"), (e) => e instanceof Stopped && e.message === "stopped after suggestions");
  assert.deepEqual(await counts(db.pool), {
    "public.recruit_checklist_items": 0, "public.recruit_fulltimers": 1, "public.recruit_interviews": 0, "public.recruit_invitations": 0, "public.recruit_job_applications": 0,
    "public.recruit_jobs": 0, "public.recruit_legacy_checklist_ticks": 0, "public.recruit_legacy_stories": 0, "public.recruit_pipeline_cards": 3, "public.recruit_request_applications": 0,
    "public.recruit_requests": 2,
  }, "the stopped run holds exactly the finished slices");
  const mine = await comparable(db.pool);
  for (const n of ["public.recruit_requests", "public.recruit_fulltimers", "public.recruit_pipeline_cards"]) {
    assert.deepEqual(mine[n], expected[n], `${n} already matches the twin after the stop`);
  }
  await restartConverges(db, store, ["requests", "fulltimers", "suggestions"], seed, expected);
});

test("RECRUIT_RESTART_INSIDE_BATCH: an interview insert that fails part way rolls back that whole batch, keeps every earlier slice whole, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const expected = await twin(t, "rrtwinb");
  const db = await seeded(t, "rrinside");
  const seed = without(await exact(db.pool), Object.keys(IMPORT_TABLES));
  // The second interview's insert fails, after the first interview's insert has run in the same transaction.
  let attempts = 0;
  const failing = failingOn(db.pool, (sql, params) => sql.includes("INSERT INTO recruit_interviews") && params.includes("in-restart-2") && ++attempts > 0);
  const firstInsert: string[] = [];
  const watching = failingOn(failing, (sql, params) => { if (sql.includes("INSERT INTO recruit_interviews")) firstInsert.push(String(params.find((p) => String(p).startsWith("in-restart-")))); return false; });
  await assert.rejects(chain(new PostgresRecruitImportStore({ pool: watching, links: null }), legacy()), (e) => (e as Error).message === "interrupted inside the batch");
  assert.deepEqual([firstInsert, attempts], [["in-restart-1", "in-restart-2"], 1], "the first interview was inserted before the second one failed");
  assert.deepEqual(await counts(db.pool), {
    "public.recruit_checklist_items": 0, "public.recruit_fulltimers": 1, "public.recruit_interviews": 0, "public.recruit_invitations": 2, "public.recruit_job_applications": 0,
    "public.recruit_jobs": 0, "public.recruit_legacy_checklist_ticks": 0, "public.recruit_legacy_stories": 3, "public.recruit_pipeline_cards": 3, "public.recruit_request_applications": 2,
    "public.recruit_requests": 2,
  }, "the failed batch left no interview, and every slice before it is whole");
  await restartConverges(db, new PostgresRecruitImportStore({ pool: db.pool, links: null }), ["requests", "fulltimers", "suggestions", "stories", "invitations", "applications"], seed, expected);
});

test("RECRUIT_RESTART_INSIDE_STORIES: a story insert that fails part way rolls back the whole story batch, keeps the cards and every earlier slice whole, and a plain re-run converges on an uninterrupted twin", { timeout: 180_000 }, async (t) => {
  const expected = await twin(t, "rrtwinc");
  const db = await seeded(t, "rrstories");
  const seed = without(await exact(db.pool), Object.keys(IMPORT_TABLES));
  // The second story's insert fails, after the first story's insert has run in the same transaction.
  const inserts: string[] = [];
  const failing = failingOn(db.pool, (sql, params) => {
    if (!sql.includes("INSERT INTO recruit_legacy_stories")) return false;
    inserts.push(String(params.find((p) => String(p).startsWith("st-restart-"))));
    return params.includes("st-restart-2");
  });
  await assert.rejects(chain(new PostgresRecruitImportStore({ pool: failing, links: null }), legacy()), (e) => (e as Error).message === "interrupted inside the batch");
  assert.deepEqual(inserts, ["st-restart-1", "st-restart-2"], "the first story was inserted before the second one failed");
  assert.deepEqual(await counts(db.pool), {
    "public.recruit_checklist_items": 0, "public.recruit_fulltimers": 1, "public.recruit_interviews": 0, "public.recruit_invitations": 0, "public.recruit_job_applications": 0,
    "public.recruit_jobs": 0, "public.recruit_legacy_checklist_ticks": 0, "public.recruit_legacy_stories": 0, "public.recruit_pipeline_cards": 3, "public.recruit_request_applications": 0,
    "public.recruit_requests": 2,
  }, "the failed story batch left no story, and every slice before it is whole");
  await restartConverges(db, new PostgresRecruitImportStore({ pool: db.pool, links: null }), ["requests", "fulltimers", "suggestions"], seed, expected);
});
