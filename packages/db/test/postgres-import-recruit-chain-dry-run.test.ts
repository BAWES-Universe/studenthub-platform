import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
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
import { planStories, storyCounts, storyHeldUuids, storyParents, storyReceipt } from "../../../tools/legacy-import/src/recruit-stories.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// The recruit import chain, end to end, as one dry run: requests, full-timers, suggestions and the stories on them,
// invitations, applications, interviews, jobs and their interests, checklist steps and their ticks. Each slice is planned by its own read-only
// planner (tools/legacy-import/src/recruit-*.ts) from synthetic legacy rows, and each slice after the first is handed
// only the parents the run accepted (planned, and neither refused nor held as a conflict by the store), exactly as the
// planners take them. Every slice is written through PostgresRecruitImportStore and reconciled with its reconcile*
// method. The run changes only the recruit import tables, sends nothing, leaves native requests and cards as they were,
// and a replay changes no row. A changed digest is held as a conflict, and a held parent holds its children all the way
// down the chain. Receipts carry counts and codes only. Synthetic data only: no legacy copy is read.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and proven fresh before any
// write, and dropped afterwards, so the tables it compares whole are its own. Named postgres-* so test:db runs it in
// the serial lane. Stories (S1, migration 0711) hang off the cards the run accepted and their own requests.

const URL = process.env.DATABASE_URL ?? "";
const TODAY = "2026-12-11";
type Row = Record<string, unknown>;

/** The tables the recruit import store writes (packages/db/src/recruit/import-store.ts), and nothing else. */
const IMPORT_TABLES = [
  "public.recruit_checklist_items", "public.recruit_fulltimers", "public.recruit_interviews", "public.recruit_invitations", "public.recruit_job_applications",
  "public.recruit_jobs", "public.recruit_legacy_checklist_ticks", "public.recruit_legacy_stories", "public.recruit_pipeline_cards", "public.recruit_request_applications", "public.recruit_requests",
];
/** Anything that would send, announce or log: none of it may move. */
const SENDS = /outbox|event|notice|notification/;

interface World {
  readonly db: IsolatedImportDatabase;
  readonly store: PostgresRecruitImportStore;
  readonly org: string;
  readonly area: string;
  readonly people: ReadonlyMap<string, string>;
  /** Legacy staff id to principal, seeded here in place of the M-5 staff resolver (not exercised): the recruiter a story names. */
  readonly staff: ReadonlyMap<string, string>;
  readonly nativeRequest: string;
  readonly nativeCard: string;
  /** Strings that must never appear in a receipt: every legacy uuid, person, company, name and text this world uses. */
  readonly secrets: string[];
}

/** A fresh database of this test's own, with an operator, one company, an area, three people and one native request with a native card. */
async function world(t: TestContext, label: string): Promise<World> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  assert.equal(db.own(db.url), db.url);
  const { pool } = db;
  assert.equal((await pool.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, db.name);
  const authz = new PostgresAuthzStore(pool);
  const ops = `chain-ops-${randomUUID()}`, org = `chain-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ops, name: "Operator" }));
  await authz.upsertOrganization(createOrganization({ id: org, name: `Company ${org}`, parentOrgId: ops }));
  const people = new Map<string, string>();
  for (const legacyId of ["41", "42", "43"]) {
    const id = `chain-person-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    await authz.grantMany(id, [{ orgId: ops, role: "candidate", scope: "self" }]);
    people.set(legacyId, id);
  }
  const recruiter = `chain-staff-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: recruiter, pbuuids: [], email: `${recruiter}@example.invalid` }));
  await authz.grantMany(recruiter, [{ orgId: ops, role: "staff", scope: "subtree" }]);
  const area = randomUUID(), ref = "c".repeat(64);
  await pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', $2, $2, NULL, 'active', $3, $3, now(), now())`, [area, `Import Test Area ${area.slice(0, 8)}`, ref]);
  // A native request with a native card, as a company and a recruiter make them: the import must never touch either.
  const storeId = randomUUID(), nativeRequest = randomUUID(), nativeCard = randomUUID();
  await pool.query("INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)", [storeId, org, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status)
    VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [nativeRequest, org, storeId]);
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'contacted')", [nativeCard, nativeRequest, people.get("43")]);
  return { db, store: new PostgresRecruitImportStore({ pool, links: null }), org, area, people, staff: new Map([["9", recruiter]]), nativeRequest, nativeCard,
    secrets: [ops, org, recruiter, ...people.values()] };
}

/** Synthetic legacy rows for the whole chain: two requests, each with children in every slice. Every uuid is unique per call. */
function legacy(w: World) {
  const u = (p: string) => `${p}-${randomUUID()}`;
  const R1 = u("rq"), R2 = u("rq"), F1 = u("ft"), A1 = u("ap"), A2 = u("ap"), J1 = u("jb"), J2 = u("jb"), C1 = u("rc"), C2 = u("rc");
  const S1 = u("sg"), S2 = u("sg"), S3 = u("sg");
  const ftName = `Import Test Fulltimer ${randomUUID()}`;
  const request = (uuid: string, title: string): Row => ({
    request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: title, request_job_description: "Front till",
    request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
    request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
  });
  const sources = {
    requests: [request(R1, "Import Test Cashier"), request(R2, "Import Test Barista")],
    fulltimers: [{
      fulltimer_uuid: F1, fulltimer_name: ftName, fulltimer_phone: "+96550000041", fulltimer_email: null, nationality_id: 0, country_id: 0, university_id: 0,
      fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null, fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1,
      fulltimer_driving_license: 2, fulltimer_current_salary: null, fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf",
      fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: null,
    }] as Row[],
    suggestions: [
      { suggestion_uuid: S1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" },
      { suggestion_uuid: S2, request_uuid: R1, candidate_id: null, fulltimer_uuid: F1, suggestion_status: 3, suggestion_datetime: "2024-03-02 11:00:00" },
      { suggestion_uuid: S3, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, suggestion_status: 2, suggestion_datetime: "2024-03-02 12:00:00" },
    ] as Row[],
    // One story on each card: a recruiter in the seeded staff map, none, and raw values kept opaque.
    stories: [
      { story_uuid: u("st"), request_uuid: R1, suggestion_uuid: S1, staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 2, is_old: 0,
        story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" },
      { story_uuid: u("st"), request_uuid: R1, suggestion_uuid: S2, staff_id: null, story_status: 0, story_time_spent: null, number_of_employees: null, is_old: 1,
        story_created_at: "2024-03-02 11:30:00", story_last_updated_at: null },
      { story_uuid: u("st"), request_uuid: R2, suggestion_uuid: S3, staff_id: "9", story_status: "5", story_time_spent: "45", number_of_employees: "1", is_old: null,
        story_created_at: "2024-03-02 12:30:00", story_last_updated_at: "2024-03-04 08:00:00" },
    ] as Row[],
    invitations: [R1, R2].map((r, i) => ({
      invitation_uuid: u("iv"), request_uuid: r, candidate_id: i ? 41 : 42, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00",
    })) as Row[],
    applications: [
      { application_uuid: A1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { application_uuid: A2, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, status: 2, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ] as Row[],
    interviews: [
      { request_interview_uuid: u("in"), request_uuid: R1, application_uuid: A1, candidate_id: 41, fulltimer_uuid: null, status: 1,
        interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
      { request_interview_uuid: u("in"), request_uuid: R2, application_uuid: A2, candidate_id: 42, fulltimer_uuid: null, status: 0,
        interview_at: "2024-03-05 14:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
    ] as Row[],
    jobs: [[J1, R1, 1], [J2, R2, 2]].map(([j, r, s]) => ({
      job_uuid: j, request_uuid: r, area_uuid: "77", position: "Import Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: s, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null, description: "never copied",
    })) as Row[],
    interests: [
      { job_interest_uuid: u("ji"), job_uuid: J1, candidate_id: 43, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", notes: "never copied" },
      { job_interest_uuid: u("ji"), job_uuid: J2, candidate_id: 41, status: "SHORTLISTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", notes: "never copied" },
    ] as Row[],
    steps: [
      { request_checklist_uuid: C1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" },
      { request_checklist_uuid: C2, is_require: 0, created_at: "2021-11-26 10:00:00", updated_at: null },
    ] as Row[],
    notes: [
      { note_uuid: u("nt"), request_uuid: R1, request_checklist_uuid: C1, note_text: "Secret note text", note_type: "call" },
      { note_uuid: u("nt"), request_uuid: R2, request_checklist_uuid: C2, note_text: "Another secret note", note_type: "call" },
    ] as Row[],
  };
  const uuids = [R1, R2, F1, A1, A2, J1, J2, C1, C2, ...sources.suggestions.map((r) => r.suggestion_uuid), ...sources.invitations.map((r) => r.invitation_uuid),
    ...sources.interviews.map((r) => r.request_interview_uuid), ...sources.interests.map((r) => r.job_interest_uuid), ...sources.notes.map((r) => r.note_uuid), ...sources.stories.map((r) => r.story_uuid)] as string[];
  w.secrets.push(...uuids, ftName, "+96550000041", "Import Test", "Front till", "KWD an hour", "never copied", "secret", "cv/test.pdf");
  return { R1, R2, A1, J1, C2, S1, sources };
}
type Sources = ReturnType<typeof legacy>["sources"];

interface Write { readonly inserted: number; readonly unchanged: number; readonly conflicts: readonly { readonly legacyUuid: string }[]; readonly refused: readonly { readonly legacyUuid: string; readonly code: string }[] }
/** The rows the store accepted: planned, and neither refused nor held as a conflict. Only these become the next slice's parents. */
const accepted = <T extends { readonly legacyUuid: string }>(planned: readonly T[], w: Write) => {
  const out = new Set([...w.conflicts, ...w.refused].map((x) => x.legacyUuid));
  return planned.filter((p) => !out.has(p.legacyUuid));
};
/** A plan issue's uuid (its ref without the slice prefix): reported to reconciliation, never planned. */
const reported = (issues: readonly { readonly legacyRef: string }[]) => issues.map((i) => i.legacyRef.slice(i.legacyRef.indexOf(":") + 1));
const tally = (w: Write) => {
  const refused: Record<string, number> = {};
  for (const r of w.refused) refused[r.code] = (refused[r.code] ?? 0) + 1;
  return { inserted: w.inserted, unchanged: w.unchanged, conflicts: w.conflicts.length, refused };
};
const recCounts = (r: RecruitImportReconciliation) => ({
  legacy: r.legacy, present: r.present, missing: r.missing.length, changed: r.changed.length, extra: r.extra.length, held: r.held.length,
  edited: r.edited.length, archived: r.archived.length, receiptMatchesPlan: r.receiptMatchesPlan, liveMatchesPlan: r.liveMatchesPlan,
});

/** One run of the chain, slice by slice, each fed only the parents the run accepted. */
async function chain(w: World, s: Sources) {
  const { store } = w;
  const requests = planRequests(s.requests, new Map([["7", w.org]]), { principals: new Map() });
  const requestsW = await store.importRequests(requests.requests);
  const okRequests = accepted(requests.requests, requestsW);
  const requestMap = new Map(okRequests.map((r) => [r.legacyUuid, r.digest]));

  const fulltimers = planFulltimers({ fulltimer: s.fulltimers, fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [] }, new Map(), TODAY);
  const fulltimersW = await store.importFulltimers(fulltimers.fulltimers);
  const okFulltimers = accepted(fulltimers.fulltimers, fulltimersW);

  const suggestions = planSuggestions(s.suggestions, w.people, suggestionParents(okRequests, okFulltimers));
  const suggestionsW = await store.importSuggestions(suggestions.suggestions);
  const stories = planStories(s.stories, storyParents(accepted(suggestions.suggestions, suggestionsW)), requestMap, { principals: w.staff });
  const storiesW = await store.importStories(stories.stories);
  const invitations = planInvitations(s.invitations, w.people, invitationParents(okRequests));
  const invitationsW = await store.importInvitations(invitations.invitations);
  const applications = planApplications(s.applications, w.people, applicationParents(okRequests));
  const applicationsW = await store.importApplications(applications.applications);
  const interviews = planInterviews(s.interviews, w.people, interviewParents(accepted(applications.applications, applicationsW)));
  const interviewsW = await store.importInterviews(interviews.interviews);
  const jobs = planJobs({ job: s.jobs, jobSkills: [] }, requestMap, new Map([[jobAreaKey("77"), w.area]]));
  const jobsW = await store.importJobs(jobs.jobs);
  const interests = planJobInterests(s.interests, w.people, jobInterestParents(accepted(jobs.jobs, jobsW)));
  const interestsW = await store.importJobInterests(interests.interests);
  const steps = planChecklist(s.steps);
  const stepsW = await store.importChecklist(steps.steps);
  const ticks = planChecklistTicks(s.notes, requestMap, checklistParents(accepted(steps.steps, stepsW)));
  const ticksW = await store.importChecklistTicks(ticks.ticks);

  const plans = { requests, fulltimers, suggestions, stories, invitations, applications, interviews, jobs, interests, steps, ticks };
  const writes = { requests: requestsW, fulltimers: fulltimersW, suggestions: suggestionsW, stories: storiesW, invitations: invitationsW, applications: applicationsW,
    interviews: interviewsW, jobs: jobsW, interests: interestsW, steps: stepsW, ticks: ticksW };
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
  const receipt = {
    plan: { requests: requestCounts(requests), fulltimers: fulltimerCounts(fulltimers), suggestions: suggestionCounts(suggestions), stories: storyCounts(stories), invitations: invitationCounts(invitations),
      applications: applicationCounts(applications), interviews: interviewCounts(interviews), jobs: jobCounts(jobs, interests), steps: checklistCounts(steps), ticks: checklistTickCounts(ticks) },
    write: Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, tally(v)])),
    reconciliation: Object.fromEntries(Object.entries(recs).map(([k, v]) => [k, recCounts(v)])),
    // The story receipt as an operator would see it: source accounting, the store's counts, complete and clean.
    stories: storyReceipt(stories, recs.stories),
  };
  return { plans, writes, recs, receipt };
}
type Run = Awaited<ReturnType<typeof chain>>;

/** Every public table of this test's own database, each one's row count and a digest of its whole rows. */
async function snapshot(w: World) {
  const { pool } = w.db;
  const { rows } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const tables = rows.map((x) => x.t);
  for (const t of IMPORT_TABLES) assert.ok(tables.includes(t), t);
  return Object.fromEntries(await Promise.all(tables.map(async (t) => [t,
    (await pool.query<{ n: number; digest: string }>(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${t} x`)).rows[0]!] as const)));
}
const changedTables = (a: Awaited<ReturnType<typeof snapshot>>, b: Awaited<ReturnType<typeof snapshot>>) =>
  Object.keys(b).filter((t) => a[t]!.n !== b[t]!.n || a[t]!.digest !== b[t]!.digest).sort();
const wholeRows = async (w: World, tables: readonly string[]) => Object.fromEntries(await Promise.all(tables.map(async (t) =>
  [t, (await w.db.pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
const nativeRows = async (w: World) => ({
  request: (await w.db.pool.query<{ r: string }>("SELECT x::text AS r FROM recruit_requests x WHERE id = $1", [w.nativeRequest])).rows.map((x) => x.r),
  card: (await w.db.pool.query<{ r: string }>("SELECT x::text AS r FROM recruit_pipeline_cards x WHERE id = $1", [w.nativeCard])).rows.map((x) => x.r),
});

/** A receipt is counts, booleans and codes only: no legacy uuid, person, company, name or text, at any depth. */
function countsOnly(receipt: unknown, secrets: readonly string[]) {
  const text = JSON.stringify(receipt);
  for (const s of secrets) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), "a receipt carries a ref, a name or a text");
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

const SLICES = ["requests", "fulltimers", "suggestions", "stories", "invitations", "applications", "interviews", "jobs", "interests", "steps", "ticks"] as const;
const planned = (run: Run) => ({
  requests: run.plans.requests.requests, fulltimers: run.plans.fulltimers.fulltimers, suggestions: run.plans.suggestions.suggestions, stories: run.plans.stories.stories,
  invitations: run.plans.invitations.invitations, applications: run.plans.applications.applications, interviews: run.plans.interviews.interviews,
  jobs: run.plans.jobs.jobs, interests: run.plans.interests.interests, steps: run.plans.steps.steps, ticks: run.plans.ticks.ticks,
});
const issues = (run: Run) => Object.fromEntries(SLICES.map((k) => [k, (run.plans[k] as { issues: readonly { legacyRef: string; code: string }[] }).issues.map((i) => i.code)]));

test("RECRUIT_CHAIN_DRY_RUN: the whole recruit chain imports and reconciles clean, changes only the recruit import tables, sends nothing, leaves native rows alone, and a replay changes no row", async (t) => {
  const w = await world(t, "rchain");
  const { sources } = legacy(w);
  const native = await nativeRows(w);
  assert.equal(native.request.length, 1, "the native request exists");
  assert.equal(native.card.length, 1, "the native card exists");
  const before = await snapshot(w);
  const sends = Object.keys(before).filter((n) => SENDS.test(n));
  assert.ok(sends.includes("public.recruit_outbox"), "the outbox is among the tables that must not move");

  const first = await chain(w, sources);
  // Every slice planned whole, with no issue, and written whole.
  assert.deepEqual(issues(first), Object.fromEntries(SLICES.map((k) => [k, []])), "every slice planned whole, with no issue");
  const sizes = { requests: 2, fulltimers: 1, suggestions: 3, stories: 3, invitations: 2, applications: 2, interviews: 2, jobs: 2, interests: 2, steps: 2, ticks: 2 };
  assert.deepEqual(Object.fromEntries(SLICES.map((k) => [k, planned(first)[k].length])), sizes, "every slice planned at its full size");
  assert.deepEqual(first.receipt.write, Object.fromEntries(SLICES.map((k) => [k, { inserted: sizes[k], unchanged: 0, conflicts: 0, refused: {} }])), "every slice written whole");
  // Every slice reconciles clean: the receipt matches the plan and the live rows hold the planned fields.
  for (const k of SLICES) {
    assert.deepEqual(first.receipt.reconciliation[k], { legacy: sizes[k], present: sizes[k], missing: 0, changed: 0, extra: 0, held: 0, edited: 0, archived: 0,
      receiptMatchesPlan: true, liveMatchesPlan: true }, `${k} reconciles clean`);
  }
  assert.deepEqual(first.recs.requests.recruiterForgotten, [], "no recruiter forgotten");
  // Stories: every source row planned, none held or unaccounted, the store holding exactly the plan; raw statuses counted as they are.
  assert.deepEqual(first.receipt.stories, {
    counts: { planned: 3, issues: {}, unaccounted: 0, byLegacyStatus: { 0: 1, 2: 1, 5: 1 } },
    accounting: { sourceRows: 3, planned: 3, heldRows: 0, unaccounted: 0, balanced: true, sourceComplete: true },
    store: { present: 3, missing: 0, changed: 0, extra: 0, held: 0, edited: 0 }, complete: true, clean: true,
  }, "the story receipt is complete and clean");
  assert.deepEqual(first.plans.stories.stories.map((r) => r.recruiterPrincipalId).sort(), [null, w.staff.get("9"), w.staff.get("9")].sort(), "a story's recruiter comes from the seeded staff map");

  // Only the recruit import tables changed, each by exactly the rows the run planned; nothing sent, announced or logged.
  const after = await snapshot(w);
  for (const n of sends) assert.deepEqual(after[n], before[n], `nothing sent, announced or logged: ${n}`);
  assert.deepEqual(changedTables(before, after), IMPORT_TABLES, "only the recruit import tables changed");
  const added = Object.fromEntries(IMPORT_TABLES.map((n) => [n, after[n]!.n - before[n]!.n]));
  assert.deepEqual(added, {
    "public.recruit_checklist_items": 2, "public.recruit_fulltimers": 1, "public.recruit_interviews": 2, "public.recruit_invitations": 2, "public.recruit_job_applications": 2,
    "public.recruit_jobs": 2, "public.recruit_legacy_checklist_ticks": 2, "public.recruit_legacy_stories": 3, "public.recruit_pipeline_cards": 3, "public.recruit_request_applications": 2, "public.recruit_requests": 2,
  }, "each import table gained exactly the planned rows");
  // The native request keeps its status and the native card its stage, byte for byte.
  assert.deepEqual(await nativeRows(w), native, "native request status and native card stage unchanged");

  // A replay of the same legacy rows writes nothing: every row unchanged, every table identical row for row.
  const whole = await wholeRows(w, Object.keys(after));
  const replay = await chain(w, sources);
  assert.deepEqual(replay.receipt.write, Object.fromEntries(SLICES.map((k) => [k, { inserted: 0, unchanged: sizes[k], conflicts: 0, refused: {} }])), "replay: every row unchanged, nothing written");
  assert.deepEqual(replay.receipt.reconciliation, first.receipt.reconciliation, "replay reconciles as the first run did");
  assert.deepEqual(await wholeRows(w, Object.keys(after)), whole, "replay: every table identical row for row");

  // Receipts carry counts and codes only.
  countsOnly(first.receipt, w.secrets);
  countsOnly(replay.receipt, w.secrets);
});

test("RECRUIT_CHAIN_HELD: a changed request is held as a conflict and holds its children down the chain; a changed child is held too; nothing is overwritten", async (t) => {
  const w = await world(t, "rchainheld");
  const l = legacy(w);
  const first = await chain(w, l.sources);
  assert.ok(SLICES.every((k) => first.recs[k].receiptMatchesPlan && first.recs[k].liveMatchesPlan), "the first run reconciles clean");
  assert.deepEqual(issues(first), Object.fromEntries(SLICES.map((k) => [k, []])), "the first run plans every slice whole");

  // Legacy then changed R1's title, R2's interview status and R2's story status, and added new children on R1 in each
  // child slice: among them a story on the new suggestion and another on R1's first-run card.
  const u = (p: string) => `${p}-${randomUUID()}`;
  const A3 = u("ap"), J3 = u("jb"), S4 = u("sg");
  const s = l.sources;
  const changed: Sources = {
    ...s,
    requests: s.requests.map((r) => r.request_uuid === l.R1 ? { ...r, request_position_title: "Import Test Cashier, renamed" } : r),
    suggestions: [...s.suggestions, { suggestion_uuid: S4, request_uuid: l.R1, candidate_id: 43, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 13:00:00" }],
    stories: [...s.stories.map((r) => r.request_uuid === l.R2 ? { ...r, story_status: 6 } : r),
      { ...s.stories[0]!, story_uuid: u("st"), suggestion_uuid: S4 }, { ...s.stories[0]!, story_uuid: u("st"), suggestion_uuid: l.S1 }],
    invitations: [...s.invitations, { ...s.invitations[0]!, invitation_uuid: u("iv"), candidate_id: 43 }],
    applications: [...s.applications, { ...s.applications[0]!, application_uuid: A3, candidate_id: 43 }],
    interviews: [...s.interviews.map((r) => r.request_uuid === l.R2 ? { ...r, status: 1 } : r),
      { ...s.interviews[0]!, request_interview_uuid: u("in"), application_uuid: A3, candidate_id: 43 }],
    jobs: [...s.jobs, { ...s.jobs[0]!, job_uuid: J3 }],
    interests: [...s.interests, { ...s.interests[0]!, job_interest_uuid: u("ji"), job_uuid: J3 }],
    notes: [...s.notes, { note_uuid: u("nt"), request_uuid: l.R1, request_checklist_uuid: l.C2 }],
  };
  w.secrets.push(A3, J3, ...changed.suggestions.map((r) => r.suggestion_uuid as string), ...changed.invitations.map((r) => r.invitation_uuid as string),
    ...changed.interviews.map((r) => r.request_interview_uuid as string), ...changed.interests.map((r) => r.job_interest_uuid as string), ...changed.notes.map((r) => r.note_uuid as string),
    ...changed.stories.map((r) => r.story_uuid as string));

  const before = await snapshot(w);
  const whole = await wholeRows(w, Object.keys(before));
  const second = await chain(w, changed);

  // R1 is held as a conflict carrying both digests; R2 is unchanged.
  const r1Old = first.plans.requests.requests.find((r) => r.legacyUuid === l.R1)!.digest;
  const r1New = second.plans.requests.requests.find((r) => r.legacyUuid === l.R1)!.digest;
  assert.notEqual(r1New, r1Old);
  assert.deepEqual(second.writes.requests.conflicts, [{ legacyUuid: l.R1, existingDigest: r1Old, incomingDigest: r1New }], "R1 is held as a conflict carrying both digests");
  assert.deepEqual([second.writes.requests.inserted, second.writes.requests.unchanged, second.writes.requests.refused], [0, 1, []], "R2 is unchanged");
  // So every R1 child is held by its planner, down the chain: the interviews on R1's applications, the interest on R1's jobs.
  assert.deepEqual(issues(second), {
    requests: [], fulltimers: [], steps: [],
    suggestions: ["no_request", "no_request", "no_request"], stories: ["unresolved_card", "unresolved_card", "unresolved_card", "unresolved_card"], invitations: ["no_request", "no_request"], applications: ["no_request", "no_request"],
    interviews: ["no_application", "no_application"], jobs: ["no_request", "no_request"], interests: ["no_job", "no_job"],
    ticks: ["unresolved_request", "unresolved_request"],
  }, "every R1 child is held by its planner, down the chain");
  // R2's interview changed status: held as a conflict, never overwritten. Every other R2 child is unchanged.
  const n2 = l.sources.interviews.find((r) => r.request_uuid === l.R2)!.request_interview_uuid as string;
  assert.deepEqual(second.writes.interviews.conflicts.map((c) => c.legacyUuid), [n2], "R2's changed interview is held as a conflict");
  const st2 = l.sources.stories.find((r) => r.request_uuid === l.R2)!.story_uuid as string;
  assert.deepEqual(second.writes.stories.conflicts.map((c) => c.legacyUuid), [st2], "R2's changed story is held as a conflict");
  assert.deepEqual(second.receipt.write, {
    requests: { inserted: 0, unchanged: 1, conflicts: 1, refused: {} }, fulltimers: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} },
    suggestions: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} }, stories: { inserted: 0, unchanged: 0, conflicts: 1, refused: {} },
    invitations: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} }, applications: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} }, interviews: { inserted: 0, unchanged: 0, conflicts: 1, refused: {} },
    jobs: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} }, interests: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} },
    steps: { inserted: 0, unchanged: 2, conflicts: 0, refused: {} }, ticks: { inserted: 0, unchanged: 1, conflicts: 0, refused: {} },
  }, "the second run writes nothing new");
  // Reconciliation names what is held: R1 changed; R1's first-run children reported and kept, not verified; R2's interview changed.
  assert.deepEqual(second.recs.requests.changed, [l.R1], "reconciliation names R1 changed");
  assert.deepEqual(second.recs.interviews.changed, [n2], "reconciliation names R2's interview changed");
  assert.deepEqual(second.recs.stories.changed, [st2], "reconciliation names R2's story changed");
  const heldFirstRun = { suggestions: 2, stories: 2, invitations: 1, applications: 1, interviews: 1, jobs: 1, interests: 1, ticks: 1 };
  for (const [k, n] of Object.entries(heldFirstRun) as [keyof typeof heldFirstRun, number][]) {
    assert.equal(second.recs[k].held.length, n, `reported first-run children are kept and held: ${k}`);
    assert.equal(second.recs[k].receiptMatchesPlan, false, `a slice with held children does not match its plan: ${k}`);
  }
  // The story receipt is not complete: rows are held and the store does not hold exactly the plan.
  assert.deepEqual([second.receipt.stories.accounting, second.receipt.stories.complete, second.receipt.stories.clean],
    [{ sourceRows: 5, planned: 1, heldRows: 4, unaccounted: 0, balanced: true, sourceComplete: false }, false, false], "the story receipt with held rows is neither complete nor clean");
  // Nothing at all was written: every table identical row for row.
  assert.deepEqual(changedTables(before, await snapshot(w)), [], "the second run changes no table");
  assert.deepEqual(await wholeRows(w, Object.keys(before)), whole, "the second run: every table identical row for row");

  // The store holds the line on its own too: a run that hands children the plan's parents, not the accepted ones,
  // gets every new R1 child refused (and the interview on the refused application refused with it), and every
  // R1 child of the first run held as a conflict. Still nothing is written.
  const { store } = w;
  const requests = second.plans.requests.requests, requestMap = new Map(requests.map((r) => [r.legacyUuid, r.digest]));
  const sg = planSuggestions(changed.suggestions, w.people, suggestionParents(requests, second.plans.fulltimers.fulltimers));
  const sgW = await store.importSuggestions(sg.suggestions);
  const st = planStories(changed.stories, storyParents(sg.suggestions), requestMap, { principals: w.staff });
  const iv = planInvitations(changed.invitations, w.people, invitationParents(requests));
  const ap = planApplications(changed.applications, w.people, applicationParents(requests));
  const apW = await store.importApplications(ap.applications);
  const ins = planInterviews(changed.interviews, w.people, interviewParents(ap.applications));
  const jb = planJobs({ job: changed.jobs, jobSkills: [] }, requestMap, new Map([[jobAreaKey("77"), w.area]]));
  const jbW = await store.importJobs(jb.jobs);
  const ji = planJobInterests(changed.interests, w.people, jobInterestParents(jb.jobs));
  const tk = planChecklistTicks(changed.notes, requestMap, checklistParents(second.plans.steps.steps));
  const naive = { suggestions: tally(sgW), stories: tally(await store.importStories(st.stories)), invitations: tally(await store.importInvitations(iv.invitations)),
    applications: tally(apW), interviews: tally(await store.importInterviews(ins.interviews)), jobs: tally(jbW), interests: tally(await store.importJobInterests(ji.interests)),
    ticks: tally(await store.importChecklistTicks(tk.ticks)) };
  assert.deepEqual(naive, {
    suggestions: { inserted: 0, unchanged: 1, conflicts: 2, refused: { request_not_accepted: 1 } },
    stories: { inserted: 0, unchanged: 0, conflicts: 3, refused: { card_not_accepted: 1, no_card: 1 } },
    invitations: { inserted: 0, unchanged: 1, conflicts: 1, refused: { request_not_accepted: 1 } },
    applications: { inserted: 0, unchanged: 1, conflicts: 1, refused: { request_not_accepted: 1 } },
    interviews: { inserted: 0, unchanged: 0, conflicts: 2, refused: { no_application: 1 } },
    jobs: { inserted: 0, unchanged: 1, conflicts: 1, refused: { request_not_accepted: 1 } },
    interests: { inserted: 0, unchanged: 1, conflicts: 1, refused: { no_job: 1 } },
    ticks: { inserted: 0, unchanged: 1, conflicts: 1, refused: { request_not_accepted: 1 } },
  }, "the store refuses children on a parent it holds");
  assert.deepEqual(await wholeRows(w, Object.keys(before)), whole, "the plan's parents write nothing either");

  countsOnly(second.receipt, w.secrets);
  countsOnly(naive, w.secrets);
});
