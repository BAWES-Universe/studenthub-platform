/**
 * How many synthetic rows the volume seeder writes, table by table (release row X-5, "main pages measured at legacy
 * volume").
 *
 * The total is legacy's: the read-only refresh of 20 Nov 2026 counted 865,915 rows in 123 tables (7 `_token` tables
 * left out). That refresh reported totals only, so the split below is an ESTIMATE, not a measurement: it puts most rows
 * where legacy's biggest tables are by construction (one row per worked session, one per pay line) and gives the rest
 * to the tables the measured pages read. When the per-table counts of the refresh are read, replace these numbers and
 * run again; nothing else changes.
 *
 * Every row lands in a table that a measured page reads. Pay appears twice on purpose: once as imported legacy pay
 * history (what /pay shows from day one) and once as native transfers (what the finance pages show after the new
 * system has run as long as legacy did). Sessions take whatever the other tables leave, so the sum is always the total.
 */
export const LEGACY_TOTAL_ROWS = 865_915;

export interface VolumePlan {
  /** Companies under StudentHub (each with a profile row). */
  readonly companies: number;
  readonly stores: number;
  /** People with a principal, a profile and a legacy account link each. */
  readonly people: number;
  /** Education and experience records. */
  readonly profileRecords: number;
  /** One hourly contract and one placement per person, for the first `contracts` people. */
  readonly contracts: number;
  readonly sessions: number;
  readonly decisions: number;
  /** Native transfers, one a month per company, newest first; one invoice per transfer that is not a draft. */
  readonly transfers: number;
  readonly transferLines: number;
  readonly legacyTransfers: number;
  readonly legacyLines: number;
  readonly requests: number;
  readonly pipelineCards: number;
  readonly invitations: number;
  /** The one person who has worked longest, at the largest company: this many of the sessions are theirs. */
  readonly heavySessions: number;
  /** Months of transfers the largest company has, native and legacy each; the heavy person has a line in every one. */
  readonly heavyMonths: number;
}

const ESTIMATE: Omit<VolumePlan, "sessions"> = Object.freeze({
  companies: 800, stores: 2_400, people: 40_000, profileRecords: 30_000, contracts: 24_000, decisions: 60_000,
  transfers: 7_200, transferLines: 72_000, legacyTransfers: 4_800, legacyLines: 60_000,
  requests: 6_000, pipelineCards: 30_000, invitations: 30_000, heavySessions: 1_200, heavyMonths: 48,
});

/** Rows the plan writes per table, by table name. */
export function plannedRows(plan: VolumePlan): Record<string, number> {
  return {
    catalogue_items: 1, organizations: plan.companies + 1, organization_profiles: plan.companies, organization_stores: plan.stores,
    principals: plan.people + STAFF_PRINCIPALS, grants: STAFF_GRANTS, person_profiles: plan.people, legacy_account_links: plan.people,
    candidate_profile_records: plan.profileRecords, pay_contracts: plan.contracts, work_assignments: plan.contracts,
    work_sessions: plan.sessions, work_decisions: plan.decisions, pay_transfers: plan.transfers, pay_transfer_lines: plan.transferLines,
    transfer_invoice: invoicedTransfers(plan), legacy_pay_history_transfers: plan.legacyTransfers, legacy_pay_history_lines: plan.legacyLines,
    recruit_requests: plan.requests, recruit_pipeline_cards: plan.pipelineCards, recruit_invitations: plan.invitations,
  };
}

/** The operator (finance, staff, admin on StudentHub) and the owner of the largest company. */
export const STAFF_PRINCIPALS = 2;
/** Their grants: finance, staff and admin on StudentHub for the operator, org-owner of the largest company for the owner. */
export const STAFF_GRANTS = 4;
/** Each company's newest transfer is a draft (never invoiced); every other one is invoiced. */
export function invoicedTransfers(plan: Pick<VolumePlan, "transfers" | "companies">): number {
  return plan.transfers - plan.companies;
}

/**
 * The plan at `scale` (1 = legacy volume). Every count is scaled and rounded, never below its floor, so a tiny scale
 * still has every kind of row; sessions take the rest of the scaled total.
 */
export function legacyVolumePlan(scale = 1): VolumePlan {
  if (!(scale > 0 && scale <= 10)) throw new Error("volume plan: scale must be above 0 and at most 10");
  const n = (value: number, floor: number) => Math.max(floor, Math.round(value * scale));
  const companies = n(ESTIMATE.companies, 3), people = n(ESTIMATE.people, 20);
  const stores = Math.max(companies, n(ESTIMATE.stores, 6));
  // Every store has a contracted person, so every company has staff for its pay lines.
  const contracts = Math.min(people, Math.max(stores, n(ESTIMATE.contracts, 10)));
  const heavyMonths = n(ESTIMATE.heavyMonths, 3);
  // The largest company has heavyMonths transfers; every other company at least two (a draft and an invoiced one).
  const transfers = Math.max(heavyMonths + (companies - 1) * 2, n(ESTIMATE.transfers, 6));
  const base = {
    companies, stores, people, profileRecords: n(ESTIMATE.profileRecords, 10), contracts,
    decisions: n(ESTIMATE.decisions, 10), transfers, transferLines: Math.max(transfers + heavyMonths, n(ESTIMATE.transferLines, 20)),
    legacyTransfers: Math.max(heavyMonths + companies - 1, n(ESTIMATE.legacyTransfers, 3)), legacyLines: Math.max(heavyMonths * 2, n(ESTIMATE.legacyLines, 10)),
    requests: n(ESTIMATE.requests, 4), pipelineCards: n(ESTIMATE.pipelineCards, 8), invitations: n(ESTIMATE.invitations, 8),
    heavySessions: n(ESTIMATE.heavySessions, 5), heavyMonths,
  };
  const others = Object.entries(plannedRows({ ...base, sessions: 0 })).reduce((sum, [table, rows]) => table === "work_sessions" ? sum : sum + rows, 0);
  const sessions = Math.round(LEGACY_TOTAL_ROWS * scale) - others;
  // Each contracted person's newest session is pending and never decided, so the decided sessions need `decisions`
  // sessions beyond one per contract; person 1 also needs all of `heavySessions`.
  if (sessions < contracts + Math.max(base.decisions, base.heavySessions)) throw new Error("volume plan: scale too small for the session floor");
  return Object.freeze({ ...base, sessions });
}
