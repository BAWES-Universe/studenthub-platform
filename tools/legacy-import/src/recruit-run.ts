// Recruit import through the operator CLI (`m4 recruit`): the whole recruit chain in one run. This module holds the
// read, the lookups the planners need and the run. It is tested on synthetic rows only, and no run reads a legacy copy.
// Activation on real data still needs the recruit activation gates (immutable source or snapshot proof, reconciliation
// and its own authorization).
//
// - The read: every recruit source table, each whole and counted before and after by its own slice module, then the
//   legacy `staff` table (id, address, deleted flag, hours) for the recruiter resolution. A read that is not the whole,
//   unchanged table refuses the run (`recruit.inputIncomplete`); any other read failure carries a fixed code only.
// - The slices run in chain order: requests, full-timers, suggestions, stories, invitations, applications, interviews,
//   jobs, job interests, checklist steps, checklist ticks. Each slice after the first is planned against only the
//   parents this run accepted: planned, and neither refused nor held as a conflict by the store. A held parent holds its
//   children by the child planners' own codes, and the store refuses children of a parent it does not hold.
// - Lookups go through the M-4 and M-1 id maps only (organizations, people, catalogue items) and the M-5 staff rule.
//   Nothing is created to make a row fit.
// - Every slice is written through `PostgresRecruitImportStore` (insert only, digest-keyed: a re-run writes nothing, a
//   changed row is a conflict, never overwritten) and reconciled with its `reconcile*` method, given the uuids its plan
//   held. No stage, status, outbox row, event or notice is made.
// - The outcome is `complete` when every slice reconciles to its plan (nothing missing, changed, extra, held or edited,
//   and the live rows hold the planned fields) and the store neither refused a row nor met a conflict; `clean` when, in
//   addition, no source row was held or unaccounted. The receipt carries counts and codes only; the private report
//   carries legacy refs per slice and code.

import type { PostgresRecruitImportStore, RecruitImportReconciliation } from "@studenthub/db/recruit";
import type { LegacyReader } from "./twin/journey.js";
import { m5SourceSql, type StaffResolution } from "./m5-staff.js";
import { planRequests, readRecruitRequestSources, requestCompanyIds, requestCounts, requestStaffIds, RECRUIT_REQUEST_REVISION } from "./recruit-requests.js";
import { catalogueKey, fulltimerCounts, fulltimerLookupIds, planFulltimers, readRecruitFulltimerSources, RECRUIT_FULLTIMER_REVISION, type FulltimerCatalogueTable,
  type RecruitFulltimerSources } from "./recruit-fulltimers.js";
import { planSuggestions, readRecruitSuggestionSources, RECRUIT_SUGGESTION_REVISION, suggestionCandidateIds, suggestionCounts, suggestionParents } from "./recruit-suggestions.js";
import { planStories, readRecruitStorySources, RECRUIT_STORY_REVISION, storyAccounting, storyHeldUuids, storyParents, storyStaffIds } from "./recruit-stories.js";
import { invitationCandidateIds, invitationCounts, invitationParents, planInvitations, readRecruitInvitationSources, RECRUIT_INVITATION_REVISION } from "./recruit-invitations.js";
import { applicationCandidateIds, applicationCounts, applicationParents, planApplications, readRecruitApplicationSources, RECRUIT_APPLICATION_REVISION } from "./recruit-applications.js";
import { countRecruitEvaluations, interviewCandidateIds, interviewCounts, interviewParents, planInterviews, readRecruitInterviewSources, RECRUIT_INTERVIEW_REVISION } from "./recruit-interviews.js";
import { jobAreaIds, jobAreaKey, jobCounts, jobInterestCandidateIds, jobInterestParents, planJobInterests, planJobs, readRecruitJobSources, RECRUIT_JOB_REVISION,
  type RecruitJobSources } from "./recruit-jobs.js";
import { checklistCounts, checklistParents, planChecklist, readRecruitChecklistSources, RECRUIT_CHECKLIST_REVISION } from "./recruit-checklist.js";
import { checklistTickCounts, planChecklistTicks, readRecruitChecklistTickSources, RECRUIT_CHECKLIST_TICK_REVISION } from "./recruit-checklist-ticks.js";

type Row = Readonly<Record<string, unknown>>;

/** Every planner revision a run is bound to, for the private report. */
export const RECRUIT_RUN_REVISIONS = {
  requests: RECRUIT_REQUEST_REVISION, fulltimers: RECRUIT_FULLTIMER_REVISION, suggestions: RECRUIT_SUGGESTION_REVISION, stories: RECRUIT_STORY_REVISION,
  invitations: RECRUIT_INVITATION_REVISION, applications: RECRUIT_APPLICATION_REVISION, interviews: RECRUIT_INTERVIEW_REVISION, jobs: RECRUIT_JOB_REVISION,
  steps: RECRUIT_CHECKLIST_REVISION, ticks: RECRUIT_CHECKLIST_TICK_REVISION,
} as const;

/** The slices in write order. A failure from the first write on leaves every slice unconfirmed. */
export const RECRUIT_SLICES = ["requests", "fulltimers", "suggestions", "stories", "invitations", "applications", "interviews", "jobs", "interests", "steps", "ticks"] as const;
export type RecruitSlice = typeof RECRUIT_SLICES[number];

// --- The read ----------------------------------------------------------------------------------

export interface RecruitSources {
  readonly requests: readonly Row[];
  readonly fulltimers: RecruitFulltimerSources;
  readonly suggestions: readonly Row[];
  readonly stories: readonly Row[];
  readonly invitations: readonly Row[];
  readonly applications: readonly Row[];
  readonly interviews: readonly Row[];
  /** Legacy evaluations name no interview: counted and held, never read whole or imported. */
  readonly evaluations: number;
  readonly jobs: RecruitJobSources;
  readonly steps: readonly Row[];
  readonly ticks: readonly Row[];
  /** Legacy `staff` (id, address, deleted flag, hours), for the recruiter resolution only. */
  readonly staff: readonly Row[];
}

export type RecruitRunInputCode = "recruit.inputIncomplete" | `recruit.read.${string}`;
/** Thrown with a fixed code only: a reader error could carry values. */
export class RecruitRunInputError extends Error {
  constructor(readonly code: RecruitRunInputCode) { super(code); this.name = "RecruitRunInputError"; }
}
const FIXED_CODE = /^recruit\.(inputIncomplete|read\.[a-z_]{1,40})$/;
async function slice<T>(read: () => Promise<T>, fallback: RecruitRunInputCode): Promise<T> {
  try { return await read(); } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new RecruitRunInputError(typeof code === "string" && FIXED_CODE.test(code) ? code as RecruitRunInputCode : fallback);
  }
}
const STAFF_COUNT_SQL = "SELECT JSON_OBJECT('n', COUNT(*)) FROM `staff`";
async function staffCount(reader: LegacyReader): Promise<number> {
  let rows: readonly Row[];
  try { rows = await reader.rows(STAFF_COUNT_SQL, []); } catch { throw new RecruitRunInputError("recruit.inputIncomplete"); }
  const n = rows.length === 1 ? Number(rows[0]!.n) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new RecruitRunInputError("recruit.inputIncomplete");
  return n;
}
/** Reads `staff` whole; refuses unless the read has as many rows as the table had before and after it. */
async function readStaff(reader: LegacyReader): Promise<readonly Row[]> {
  const before = await staffCount(reader);
  let rows: readonly Row[];
  try { rows = await reader.rows(m5SourceSql("staff"), []); } catch { throw new RecruitRunInputError("recruit.read.staff"); }
  const after = await staffCount(reader);
  if (rows.length !== before || after !== before) throw new RecruitRunInputError("recruit.inputIncomplete");
  return rows;
}

/** Reads every recruit source in chain order, then `staff`. Each read is its slice module's own, whole and counted. */
export async function readRecruitSources(reader: LegacyReader): Promise<RecruitSources> {
  const requests = await slice(() => readRecruitRequestSources(reader), "recruit.read.request");
  const fulltimers = await slice(() => readRecruitFulltimerSources(reader), "recruit.read.fulltimer");
  const suggestions = await slice(() => readRecruitSuggestionSources(reader), "recruit.read.suggestion");
  const stories = await slice(() => readRecruitStorySources(reader), "recruit.read.story");
  const invitations = await slice(() => readRecruitInvitationSources(reader), "recruit.read.invitation");
  const applications = await slice(() => readRecruitApplicationSources(reader), "recruit.read.request_application");
  const interviews = await slice(() => readRecruitInterviewSources(reader), "recruit.read.request_interview");
  const evaluations = await slice(() => countRecruitEvaluations(reader), "recruit.read.interview_evaluation");
  const jobs = await slice(() => readRecruitJobSources(reader), "recruit.read.job");
  const steps = await slice(() => readRecruitChecklistSources(reader), "recruit.read.request_checklist");
  const ticks = await slice(() => readRecruitChecklistTickSources(reader), "recruit.read.note_ticks");
  const staff = await readStaff(reader);
  return { requests, fulltimers, suggestions, stories, invitations, applications, interviews, evaluations, jobs, steps, ticks, staff };
}

// --- Lookups -----------------------------------------------------------------------------------

/** What the planners look up: organizations (M-4), people (M-1), catalogue items (M-4), and the legacy staff ids to resolve (M-5). */
export interface RecruitLookupIds {
  readonly companies: readonly string[];
  readonly candidates: readonly string[];
  readonly catalogue: readonly { readonly table: FulltimerCatalogueTable; readonly legacyId: string }[];
  readonly staff: readonly string[];
}
const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
export function recruitLookupIds(sources: RecruitSources): RecruitLookupIds {
  const candidates = new Set([...suggestionCandidateIds(sources.suggestions), ...invitationCandidateIds(sources.invitations), ...applicationCandidateIds(sources.applications),
    ...interviewCandidateIds(sources.interviews), ...jobInterestCandidateIds(sources.jobs.jobInterest)]);
  const catalogue = new Map(fulltimerLookupIds(sources.fulltimers).map((x) => [catalogueKey(x.table, x.legacyId), x]));
  for (const id of jobAreaIds(sources.jobs.job)) catalogue.set(catalogueKey("area", id), { table: "area", legacyId: id });
  return {
    companies: requestCompanyIds(sources.requests),
    candidates: [...candidates].sort(byNumber),
    catalogue: [...catalogue.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, x]) => x),
    staff: [...new Set([...requestStaffIds(sources.requests), ...storyStaffIds(sources.stories)])].sort(byNumber),
  };
}

export interface RecruitLookups {
  /** Legacy company id to the platform organization (M-4 organization map). */
  readonly companies: ReadonlyMap<string, string>;
  /** Legacy candidate id to the platform person (the sign-in link, `legacy_account_links`). */
  readonly people: ReadonlyMap<string, string>;
  /** `<table>:<legacy id>` to the platform catalogue item (M-4 catalogue map), for full-timers and job areas. */
  readonly catalogue: ReadonlyMap<string, string>;
  /** Legacy staff id to principal (M-5 staff rule). */
  readonly staff: Pick<StaffResolution, "principals">;
}

// --- The run -----------------------------------------------------------------------------------

export type RecruitStore = Pick<PostgresRecruitImportStore,
  "importRequests" | "importFulltimers" | "importSuggestions" | "importStories" | "importInvitations" | "importApplications" | "importInterviews" | "importJobs"
  | "importJobInterests" | "importChecklist" | "importChecklistTicks" | "reconcileRequests" | "reconcileFulltimers" | "reconcileSuggestions" | "reconcileStories"
  | "reconcileInvitations" | "reconcileApplications" | "reconcileInterviews" | "reconcileJobs" | "reconcileJobInterests" | "reconcileChecklist" | "reconcileChecklistTicks">;

interface Write { readonly inserted: number; readonly unchanged: number; readonly conflicts: readonly { readonly legacyUuid: string }[]; readonly refused: readonly { readonly legacyUuid: string; readonly code: string }[] }
interface Issue { readonly legacyRef: string; readonly code: string }

/** One slice's counts: what was planned and held, what the store did, and how it reconciles. Counts and booleans only. */
export interface RecruitSliceCounts {
  readonly planned: number;
  readonly issues: Readonly<Record<string, number>>;
  readonly inserted: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly refused: Readonly<Record<string, number>>;
  readonly missing: number;
  readonly changed: number;
  readonly extra: number;
  readonly held: number;
  readonly edited: number;
  readonly receiptMatchesPlan: boolean;
  readonly liveMatchesPlan: boolean;
}
/** One slice's legacy refs by code, for the private report only. */
export interface RecruitSliceRefs {
  readonly issues: Readonly<Record<string, readonly string[]>>;
  readonly conflicts: readonly string[];
  readonly refused: Readonly<Record<string, readonly string[]>>;
  readonly missing: readonly string[]; readonly changed: readonly string[]; readonly extra: readonly string[]; readonly held: readonly string[]; readonly edited: readonly string[];
}
export interface RecruitOutcome {
  readonly slices: Readonly<Record<RecruitSlice, RecruitSliceCounts>>;
  /** Rows no plan could key (no usable uuid), per slice. */
  readonly unaccounted: Readonly<Record<string, number>>;
  /** Legacy evaluations, all held (they name no interview). */
  readonly evaluationsHeld: number;
  /** The story slice's own source accounting. */
  readonly stories: { readonly sourceRows: number; readonly planned: number; readonly heldRows: number; readonly unaccounted: number; readonly balanced: boolean };
  readonly refs: Readonly<Record<RecruitSlice, RecruitSliceRefs>>;
  readonly complete: boolean;
  readonly clean: boolean;
}

/** The rows the store accepted: planned, and neither refused nor held as a conflict. Only these become the next slice's parents. */
const accepted = <T extends { readonly legacyUuid: string }>(planned: readonly T[], w: Write) => {
  const out = new Set([...w.conflicts, ...w.refused].map((x) => x.legacyUuid));
  return planned.filter((p) => !out.has(p.legacyUuid));
};
/** A plan issue's uuid (its ref without the slice prefix): reported to reconciliation, never planned. */
const reported = (issues: readonly Issue[]) => [...new Set(issues.map((i) => i.legacyRef.slice(i.legacyRef.indexOf(":") + 1)))];
const sorted = (xs: Iterable<string>) => [...xs].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const group = <T>(xs: readonly T[], key: (x: T) => string, value: (x: T) => string) => {
  const out: Record<string, string[]> = {};
  for (const x of xs) (out[key(x)] ??= []).push(value(x));
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]));
};
const tally = (o: Readonly<Record<string, readonly string[]>>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.length]));

/** Runs the chain, slice by slice; each slice after the first is planned against only the parents this run accepted. */
export async function runRecruitChain(store: RecruitStore, sources: RecruitSources, lookups: RecruitLookups, today: string): Promise<RecruitOutcome> {
  const areas = new Map([...lookups.catalogue].filter(([k]) => k.startsWith("area:")).map(([k, v]) => [jobAreaKey(k.slice(5)), v]));

  const requests = planRequests(sources.requests, lookups.companies, lookups.staff);
  const requestsW = await store.importRequests(requests.requests);
  const okRequests = accepted(requests.requests, requestsW);
  const requestMap = new Map(okRequests.map((r) => [r.legacyUuid, r.digest]));
  const fulltimers = planFulltimers(sources.fulltimers, lookups.catalogue, today);
  const fulltimersW = await store.importFulltimers(fulltimers.fulltimers);
  const suggestions = planSuggestions(sources.suggestions, lookups.people, suggestionParents(okRequests, accepted(fulltimers.fulltimers, fulltimersW)));
  const suggestionsW = await store.importSuggestions(suggestions.suggestions);
  const stories = planStories(sources.stories, storyParents(accepted(suggestions.suggestions, suggestionsW)), requestMap, lookups.staff);
  const storiesW = await store.importStories(stories.stories);
  const invitations = planInvitations(sources.invitations, lookups.people, invitationParents(okRequests));
  const invitationsW = await store.importInvitations(invitations.invitations);
  const applications = planApplications(sources.applications, lookups.people, applicationParents(okRequests));
  const applicationsW = await store.importApplications(applications.applications);
  const interviews = planInterviews(sources.interviews, lookups.people, interviewParents(accepted(applications.applications, applicationsW)));
  const interviewsW = await store.importInterviews(interviews.interviews);
  const jobs = planJobs({ job: sources.jobs.job, jobSkills: sources.jobs.jobSkills }, requestMap, areas);
  const jobsW = await store.importJobs(jobs.jobs);
  const interests = planJobInterests(sources.jobs.jobInterest, lookups.people, jobInterestParents(accepted(jobs.jobs, jobsW)));
  const interestsW = await store.importJobInterests(interests.interests);
  const steps = planChecklist(sources.steps);
  const stepsW = await store.importChecklist(steps.steps);
  const ticks = planChecklistTicks(sources.ticks, requestMap, checklistParents(accepted(steps.steps, stepsW)));
  const ticksW = await store.importChecklistTicks(ticks.ticks);

  const recs: Record<RecruitSlice, RecruitImportReconciliation> = {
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
  const plans: Record<RecruitSlice, { readonly planned: number; readonly issues: readonly Issue[] }> = {
    requests: { planned: requests.requests.length, issues: requests.issues }, fulltimers: { planned: fulltimers.fulltimers.length, issues: fulltimers.issues },
    suggestions: { planned: suggestions.suggestions.length, issues: suggestions.issues }, stories: { planned: stories.stories.length, issues: stories.issues },
    invitations: { planned: invitations.invitations.length, issues: invitations.issues }, applications: { planned: applications.applications.length, issues: applications.issues },
    interviews: { planned: interviews.interviews.length, issues: interviews.issues }, jobs: { planned: jobs.jobs.length, issues: jobs.issues },
    interests: { planned: interests.interests.length, issues: interests.issues }, steps: { planned: steps.steps.length, issues: steps.issues },
    ticks: { planned: ticks.ticks.length, issues: ticks.issues },
  };
  const writes: Record<RecruitSlice, Write> = { requests: requestsW, fulltimers: fulltimersW, suggestions: suggestionsW, stories: storiesW, invitations: invitationsW,
    applications: applicationsW, interviews: interviewsW, jobs: jobsW, interests: interestsW, steps: stepsW, ticks: ticksW };

  const refs = {} as Record<RecruitSlice, RecruitSliceRefs>;
  const slices = {} as Record<RecruitSlice, RecruitSliceCounts>;
  for (const k of RECRUIT_SLICES) {
    const w = writes[k], r = recs[k];
    refs[k] = { issues: group(plans[k].issues, (i) => i.code, (i) => i.legacyRef), conflicts: sorted(w.conflicts.map((c) => c.legacyUuid)),
      refused: group(w.refused, (x) => x.code, (x) => x.legacyUuid), missing: sorted(r.missing), changed: sorted(r.changed), extra: sorted(r.extra), held: sorted(r.held),
      edited: sorted(r.edited) };
    slices[k] = { planned: plans[k].planned, issues: tally(refs[k].issues), inserted: w.inserted, unchanged: w.unchanged, conflicts: w.conflicts.length,
      refused: tally(refs[k].refused), missing: r.missing.length, changed: r.changed.length, extra: r.extra.length, held: r.held.length, edited: r.edited.length,
      receiptMatchesPlan: r.receiptMatchesPlan, liveMatchesPlan: r.liveMatchesPlan };
  }
  const unaccounted: Record<string, number> = {
    requests: requests.unaccounted, fulltimers: fulltimers.unaccounted.fulltimers, fulltimerListRows: fulltimers.unaccounted.listRows, suggestions: suggestions.unaccounted,
    stories: stories.unaccounted, invitations: invitations.unaccounted, applications: applications.unaccounted, interviews: interviews.unaccounted, jobs: jobs.unaccounted,
    interests: interests.unaccounted, steps: steps.unaccounted, ticks: ticks.unaccounted,
  };
  const accounting = storyAccounting(stories);
  const complete = RECRUIT_SLICES.every((k) => slices[k].receiptMatchesPlan && slices[k].liveMatchesPlan && slices[k].conflicts === 0
    && Object.keys(slices[k].refused).length === 0) && accounting.balanced;
  const clean = complete && sources.evaluations === 0 && RECRUIT_SLICES.every((k) => Object.keys(slices[k].issues).length === 0)
    && Object.values(unaccounted).every((n) => n === 0);
  return {
    slices, unaccounted, evaluationsHeld: sources.evaluations,
    stories: { sourceRows: accounting.sourceRows, planned: accounting.planned, heldRows: accounting.heldRows, unaccounted: accounting.unaccounted, balanced: accounting.balanced },
    refs, complete, clean,
  };
}

/** The plan counts each slice module publishes, for the evidence: counts and codes only. */
export const recruitPlanCountFunctions = { requestCounts, fulltimerCounts, suggestionCounts, invitationCounts, applicationCounts, interviewCounts, jobCounts, checklistCounts, checklistTickCounts };
