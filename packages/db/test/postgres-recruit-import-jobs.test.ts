import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitJobsStore, runMigrations, type RecruitImportJob, type RecruitImportJobInterest } from "@studenthub/db";
import { applicationOutbox, applicationTransitionAllowed, jobAcceptsApplications, jobCandidateDecision, jobStaffDecision } from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { jobAreaKey, jobInterestParents, planJobInterests, planJobs } from "../../../tools/legacy-import/src/recruit-jobs.js";

// Recruit import R7 (0467): the legacy job board becomes read-only history. An imported job sits on the exact imported
// request the run accepted, is never live and carries no free text; an imported interest sits on the exact imported job.
// Nothing is sent. Synthetic rows only: every name and text below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rjob-ops-${randomUUID()}`;
const OPS = [OPS_ORG];
const REF = "c".repeat(64);
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, jobs: PostgresRecruitJobsStore;
let ORG = "", AREA = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rjob-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
  AREA = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at) VALUES($1, 'area', $2, $2, NULL, 'active', $3, $3, now(), now())",
    [AREA, `Import Test Area ${AREA.slice(0, 8)}`, REF]);
  jobs = new PostgresRecruitJobsStore({ pool, staffDecision: (r) => jobStaffDecision(r, OPS), candidateDecision: jobCandidateDecision, acceptsApplications: jobAcceptsApplications,
    transitionAllowed: applicationTransitionAllowed, outbox: applicationOutbox, pageSize: 500 });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rjob-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const staff = () => person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }, { orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
const planRequest = () => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const job = (requestUuid: string, extra: Record<string, unknown> = {}) => ({
  job_uuid: `jb-${randomUUID()}`, request_uuid: requestUuid, area_uuid: "77", position: "Import Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
  compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
  status: 1, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null, description: "never copied", ...extra,
});
const interest = (jobUuid: string, candidate: number, status = "INTERESTED") => ({
  job_interest_uuid: `ji-${randomUUID()}`, job_uuid: jobUuid, candidate_id: candidate, status, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00", notes: "never copied",
});
/** A native job on its own native request, as staff publish one. */
async function nativeJob(status: "active" | "closed") {
  const request = randomUUID(), storeId = randomUUID(), id = randomUUID();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [request, ORG, storeId]);
  await pool.query(`INSERT INTO recruit_jobs(id, request_id, position, status) VALUES($1, $2, 'Native', $3)`, [id, request, status]);
  return id;
}
/** Outbox rows on this file's own company only: other suites write theirs concurrently, so a global count would race. */
const OWN_OUTBOX = "SELECT count(*)::int AS n FROM recruit_outbox o JOIN recruit_requests r ON r.id = o.request_id WHERE r.org_id = $1";
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

/** One imported request with an imported job in each legacy status, and the people for interests 41 to 43. */
async function history() {
  const request = planRequest();
  assert.equal((await store.importRequests([request])).inserted, 1);
  const rows = [job(request.legacyUuid, { status: 1 }), job(request.legacyUuid, { status: 10, area_uuid: 0 }), job(request.legacyUuid, { status: 2 })];
  const plan = planJobs({ job: rows, jobSkills: [{ job_uuid: rows[0]!.job_uuid, skill: "Latte art" }] }, new Map([[request.legacyUuid, request.digest]]), new Map([[jobAreaKey("77"), AREA]]));
  assert.deepEqual(plan.issues, []);
  const people = new Map([["41", await person()], ["42", await person()], ["43", await person()]]);
  return { request, plan, people, active: plan.jobs.find((j) => j.legacyStatus === 1)!, draft: plan.jobs.find((j) => j.legacyStatus === 10)! };
}

test("RECRUIT_IMPORT_JOBS: jobs and interests are read-only history with legacy's own status; never live, no free text, nothing sent", async () => {
  const h = await history();
  const outbox = await count(OWN_OUTBOX, [ORG]);
  const r = await store.importJobs(h.plan.jobs);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [3, 0, [], []]);
  const stored = (await pool.query(`SELECT status, legacy_status, area_id, description, compensation_description, created_by_principal_id AS by, skills, position,
    to_char(available_from, 'YYYY-MM-DD') AS from_day, updated_at FROM recruit_jobs WHERE legacy_job_uuid = ANY($1::text[]) ORDER BY legacy_status`, [h.plan.jobs.map((j) => j.legacyUuid)])).rows;
  assert.deepEqual(stored.map((s) => [s.status, s.legacy_status, s.area_id, s.description, s.compensation_description, s.by, s.position, s.from_day]), [
    ["closed", 1, AREA, null, null, null, "Import Test Barista", "2024-03-01"], ["closed", 2, AREA, null, null, null, "Import Test Barista", "2024-03-01"],
    ["draft", 10, null, null, null, null, "Import Test Barista", "2024-03-01"],
  ]);
  assert.deepEqual(stored[0].skills, ["Latte art"]);
  // Interests on the jobs this run accepted.
  const interests = planJobInterests([interest(h.active.legacyUuid, 41), interest(h.active.legacyUuid, 42, "SHORTLISTED"), interest(h.draft.legacyUuid, 43, "REJECTED")],
    h.people, jobInterestParents(h.plan.jobs));
  assert.deepEqual(interests.issues, []);
  const ri = await store.importJobInterests(interests.interests);
  assert.deepEqual([ri.inserted, ri.unchanged, ri.conflicts, ri.refused], [3, 0, [], []]);
  const apps = (await pool.query(`SELECT status, legacy_status, note, decided_by_principal_id AS by, decided_at FROM recruit_job_applications
    WHERE legacy_job_interest_uuid = ANY($1::text[]) ORDER BY legacy_status`, [interests.interests.map((x) => x.legacyUuid)])).rows;
  assert.deepEqual(apps.map((a) => [a.status, a.legacy_status, a.note, a.by, a.decided_at?.toISOString() ?? null]), [
    ["interested", "INTERESTED", null, null, null], ["rejected", "REJECTED", null, null, "2024-03-03T08:00:00.000Z"], ["shortlisted", "SHORTLISTED", null, null, "2024-03-03T08:00:00.000Z"],
  ]);
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // Re-runs are unchanged; another digest for a stored uuid is held, never overwritten.
  assert.equal((await store.importJobs(h.plan.jobs)).unchanged, 3);
  assert.equal((await store.importJobInterests(interests.interests)).unchanged, 3);
  const moved: RecruitImportJob = { ...h.active, digest: "9".repeat(64), position: "Moved" };
  assert.deepEqual((await store.importJobs([moved])).conflicts, [{ legacyUuid: moved.legacyUuid, existingDigest: h.active.digest, incomingDigest: "9".repeat(64) }]);
  const rec = await store.reconcileJobs(h.plan.jobs);
  assert.deepEqual([rec.legacy, rec.present, rec.missing, rec.changed, rec.held, rec.edited, rec.liveMatchesPlan], [3, 3, [], [], [], [], true]);
  const reci = await store.reconcileJobInterests(interests.interests);
  assert.deepEqual([reci.legacy, reci.present, reci.missing, reci.changed, reci.edited, reci.liveMatchesPlan], [3, 3, [], [], [], true]);
  assert.deepEqual((await store.reconcileJobs(h.plan.jobs, rec.extra)).extra, []);
  // A plan whose parent digest drifted from the stored parent reads as edited, never as a match.
  const driftJobs = h.plan.jobs.map((j) => j.legacyUuid === h.active.legacyUuid ? { ...j, requestDigest: "6".repeat(64) } : j);
  assert.deepEqual((await store.reconcileJobs(driftJobs)).edited, [h.active.legacyUuid], "a job reconciles against its parent request's digest");
  const driftInterests = interests.interests.map((x, i) => i === 0 ? { ...x, jobDigest: "6".repeat(64) } : x);
  assert.deepEqual((await store.reconcileJobInterests(driftInterests)).edited, [interests.interests[0]!.legacyUuid], "an interest reconciles against its parent job's digest");
});

test("RECRUIT_IMPORT_JOB_PARENTS: bound to the exact request and job the run accepted; one per person and job; never mixed with native rows", async () => {
  const h = await history();
  const fresh = (extra: Partial<RecruitImportJob> = {}): RecruitImportJob => ({ ...h.active, legacyUuid: `jb-${randomUUID()}`, ...extra });
  const refusal = async (row: RecruitImportJob) => (await store.importJobs([row])).refused.map((x) => x.code);
  assert.deepEqual(await refusal(fresh({ requestUuid: `rq-${randomUUID()}` })), ["no_request"]);
  assert.deepEqual(await refusal(fresh({ requestDigest: "8".repeat(64) })), ["request_not_accepted"]);
  assert.deepEqual(await refusal(fresh({ digest: "x" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ status: "draft" })), ["invalid"]);
  assert.deepEqual(await refusal(fresh({ areaId: randomUUID() })), ["invalid"]);
  assert.equal((await store.importJobs([h.active])).inserted, 1);
  const p = planJobInterests([interest(h.active.legacyUuid, 41)], h.people, jobInterestParents([h.active])).interests[0]!;
  const freshI = (extra: Partial<RecruitImportJobInterest> = {}): RecruitImportJobInterest => ({ ...p, legacyUuid: `ji-${randomUUID()}`, ...extra });
  const refusalI = async (row: RecruitImportJobInterest) => (await store.importJobInterests([row])).refused.map((x) => x.code);
  assert.deepEqual(await refusalI(freshI({ jobUuid: h.draft.legacyUuid })), ["no_job"]);
  assert.deepEqual(await refusalI(freshI({ jobDigest: "8".repeat(64) })), ["job_not_accepted"]);
  assert.deepEqual(await refusalI(freshI({ principalId: `missing-${randomUUID()}` })), ["no_person"]);
  assert.deepEqual(await refusalI(freshI({ status: "rejected", legacyStatus: "REJECTED" })), ["invalid"]);
  const mixed = await store.importJobInterests([freshI({ status: "rejected", legacyStatus: "SHORTLISTED", legacyUpdatedAt: "2024-03-03T08:00:00.000Z" }), p]);
  assert.deepEqual([mixed.inserted, mixed.refused.map((x) => x.code)], [1, ["invalid"]]);
  assert.deepEqual(await refusalI(freshI()), ["interest_conflict"]);
  // Native and imported rows never mix, by any writer.
  const native = randomUUID(), storeId = randomUUID(), nativeJob = randomUUID(), jobId = (await pool.query("SELECT id FROM recruit_jobs WHERE legacy_job_uuid = $1", [h.active.legacyUuid])).rows[0].id;
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [native, ORG, storeId]);
  await assert.rejects(pool.query(`INSERT INTO recruit_jobs(id, request_id, position, status, legacy_job_uuid, legacy_digest, legacy_status) VALUES($1, $2, 'x', 'closed', $3, $4, 1)`,
    [randomUUID(), native, `jb-${randomUUID()}`, "7".repeat(64)]), /sits only on an imported request/);
  await pool.query(`INSERT INTO recruit_jobs(id, request_id, position, status) VALUES($1, $2, 'Native', 'active')`, [nativeJob, native]);
  await assert.rejects(pool.query(`INSERT INTO recruit_job_applications(id, job_id, person_principal_id, legacy_job_interest_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, $4, $5, 'INTERESTED')`,
    [randomUUID(), nativeJob, h.people.get("42"), `ji-${randomUUID()}`, "7".repeat(64)]), /sits only on an imported job/);
  await assert.rejects(pool.query(`INSERT INTO recruit_job_applications(id, job_id, person_principal_id) VALUES($1, $2, $3)`, [randomUUID(), jobId, h.people.get("43")]), /takes no new application/);
  // An imported job is never active and carries no free text.
  await assert.rejects(pool.query(`INSERT INTO recruit_jobs(id, request_id, position, status, legacy_job_uuid, legacy_digest, legacy_status) VALUES($1, (SELECT request_id FROM recruit_jobs WHERE id = $2), 'x', 'active', $3, $4, 1)`,
    [randomUUID(), jobId, `jb-${randomUUID()}`, "7".repeat(64)]), (e) => (e as { constraint?: string }).constraint === "recruit_jobs_legacy_shape");
  await assert.rejects(pool.query(`INSERT INTO recruit_jobs(id, request_id, position, status, description, legacy_job_uuid, legacy_digest, legacy_status) VALUES($1, (SELECT request_id FROM recruit_jobs WHERE id = $2), 'x', 'closed', 'text', $3, $4, 2)`,
    [randomUUID(), jobId, `jb-${randomUUID()}`, "7".repeat(64)]), (e) => (e as { constraint?: string }).constraint === "recruit_jobs_legacy_shape");
});

test("RECRUIT_IMPORT_JOB_READ_ONLY: history the person and staff read; off the board, never applied to, edited or decided", async () => {
  const h = await history();
  await store.importJobs(h.plan.jobs);
  const interests = planJobInterests([interest(h.active.legacyUuid, 41), interest(h.active.legacyUuid, 42, "SHORTLISTED")], h.people, jobInterestParents(h.plan.jobs)).interests;
  await store.importJobInterests(interests);
  const jobId = (await pool.query("SELECT id FROM recruit_jobs WHERE legacy_job_uuid = $1", [h.active.legacyUuid])).rows[0].id as string;
  const draftId = (await pool.query("SELECT id FROM recruit_jobs WHERE legacy_job_uuid = $1", [h.draft.legacyUuid])).rows[0].id as string;
  const applicant = h.people.get("41")!, other = h.people.get("43")!, lead = await staff();
  // The board never lists them; the person sees their own imported application as history.
  assert.equal((await jobs.board(other, { q: null, applied: false, page: 1 }))!.jobs.some((j) => j.id === jobId || j.id === draftId), false);
  const mine = (await jobs.board(applicant, { q: null, applied: true, page: 1 }))!.jobs.find((j) => j.id === jobId)!;
  assert.deepEqual([mine.status, mine.application_status, mine.imported, mine.legacy_status], ["closed", "interested", true, 1]);
  assert.equal(await jobs.get(other, jobId), null);
  // No one applies, edits or decides; nothing is sent.
  const outbox = await count(OWN_OUTBOX, [ORG]);
  assert.deepEqual(await jobs.apply(other, jobId, null), { kind: "job_closed" });
  assert.deepEqual(await jobs.apply(other, draftId, null), { kind: "not_found" });
  const staffJob = (await jobs.get(lead, jobId))!.job;
  assert.deepEqual([staffJob.imported, staffJob.legacy_status, staffJob.description], [true, 1, null]);
  assert.deepEqual(await jobs.update(lead, jobId, { requestId: staffJob.request_id, areaId: null, position: "Edited", positionAr: null, description: null, descriptionAr: null, hoursPerDay: null,
    daysPerWeek: null, compensationType: null, compensationAmount: null, compensationDescription: null, compensationDescriptionAr: null, minAge: null, maxAge: null, gender: "any",
    availableFrom: null, availableTo: null, status: "active", skills: [] }), { kind: "request_locked" });
  const list = (await jobs.applications(lead, jobId))!;
  assert.deepEqual(list.map((a) => [a.status, a.imported, a.legacy_status]).sort(), [["interested", true, "INTERESTED"], ["shortlisted", true, "SHORTLISTED"]]);
  const open = list.find((a) => a.status === "interested")!.id;
  assert.deepEqual(await jobs.decide(lead, open, "shortlisted"), { kind: "refused", status: "interested" });
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // Native lists and legacy history never mix: a legacy-active job (stored closed) is not a native closed job.
  const nativeClosed = await nativeJob("closed"), nativeActive = await nativeJob("active");
  const ids = async (filter: { status: "draft" | "active" | "closed" | null; history: boolean }) => (await jobs.staffList(lead, { requestId: null, ...filter }))!.map((j) => j.id);
  const closed = await ids({ status: "closed", history: false }), all = await ids({ status: null, history: false }), drafts = await ids({ status: "draft", history: false });
  assert.ok(closed.includes(nativeClosed) && all.includes(nativeClosed) && all.includes(nativeActive), "native lists keep native jobs");
  assert.equal([...closed, ...all, ...drafts].some((id) => id === jobId || id === draftId), false, "native lists never carry imported jobs");
  const legacy = (await jobs.staffList(lead, { status: null, requestId: null, history: true }))!;
  assert.ok(legacy.every((j) => j.imported && j.legacy_status !== null) && !legacy.some((j) => j.id === nativeClosed || j.id === nativeActive), "the history view lists only imported jobs");
  const onRequest = (await pool.query<{ id: string }>("SELECT id FROM recruit_jobs WHERE request_id = $1", [staffJob.request_id])).rows.map((r) => r.id).sort();
  assert.equal(onRequest.length, 3);
  assert.deepEqual((await jobs.staffList(lead, { status: null, requestId: staffJob.request_id, history: true }))!.map((j) => j.id).sort(), onRequest, "the history view lists imported jobs");
  assert.deepEqual(await jobs.staffList(lead, { status: null, requestId: staffJob.request_id, history: false }), []);
  assert.equal(await jobs.staffList(other, { status: null, requestId: null, history: true }), null);
  // No writer changes them, by any column; the reconcile sees a change made with the rules off.
  for (const [sql, id] of [["UPDATE recruit_jobs SET status = 'active' WHERE id = $1", jobId], ["UPDATE recruit_jobs SET legacy_job_uuid = NULL, legacy_digest = NULL, legacy_status = NULL WHERE id = $1", jobId],
    ["UPDATE recruit_job_applications SET status = 'shortlisted', decided_at = now() WHERE id = $1", open], ["UPDATE recruit_job_applications SET legacy_job_interest_uuid = NULL WHERE id = $1", open]] as const) {
    await assert.rejects(pool.query(sql, [id]), /read-only|provenance/, sql);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE recruit_jobs SET hours_per_day = 2 WHERE id = $1", [jobId]);
    await client.query("UPDATE recruit_job_applications SET created_at = '2024-05-01T00:00:00Z' WHERE id = $1", [open]);
    await client.query("COMMIT");
  } finally { client.release(); }
  assert.deepEqual((await store.reconcileJobs(h.plan.jobs)).edited, [h.active.legacyUuid]);
  assert.deepEqual((await store.reconcileJobInterests(interests)).edited, [interests.find((x) => x.status === "interested")!.legacyUuid]);
});
