// Recruit R2: staff work a request through a pipeline.
//
// Legacy stories (common/models/Story.php) carry an integer status any save can
// set, and the request status flips as a side effect of story saves (RC-F3,
// RC-F4). Here the stage list and its transitions are explicit, the request
// status follows the pipeline in `requestStatusAfterPipeline` and nowhere else,
// and "placed" hands over to the work lane's placement exactly once.

import type { RecruitGrantRow, RequestStatus } from "./requests.js";

export const PIPELINE_STAGES = ["suggested", "contacted", "interviewing", "offered", "placed", "withdrawn"] as const;
export type PipelineStage = typeof PIPELINE_STAGES[number];

/** Exactly these moves are allowed; placed and withdrawn are final. */
export const PIPELINE_TRANSITIONS: readonly (readonly [PipelineStage, PipelineStage])[] = Object.freeze([
  ["suggested", "contacted"],
  ["suggested", "withdrawn"],
  ["contacted", "interviewing"],
  ["contacted", "offered"],
  ["contacted", "withdrawn"],
  ["interviewing", "offered"],
  ["interviewing", "withdrawn"],
  ["offered", "placed"],
  ["offered", "withdrawn"],
]);

export function pipelineTransitionAllowed(from: PipelineStage, to: PipelineStage): boolean {
  return PIPELINE_TRANSITIONS.some(([a, b]) => a === from && b === to);
}

/** Stages a cancelled request withdraws; placed cards stay as they are. */
export const OPEN_PIPELINE_STAGES: readonly PipelineStage[] = Object.freeze(["suggested", "contacted", "interviewing", "offered"]);

/** Requests accept new cards only while open or filling. */
export function requestAcceptsCards(status: RequestStatus): boolean {
  return status === "open" || status === "filling";
}

export type PipelineEvent = { readonly kind: "card_added" } | { readonly kind: "placed"; readonly placedCount: number; readonly headcount: number };

/**
 * The one place the pipeline moves a request: the first card on an open request
 * makes it filling; reaching the headcount in placed cards makes a filling request
 * filled. A request already past that status is left alone (null).
 */
export function requestStatusAfterPipeline(status: RequestStatus, event: PipelineEvent): RequestStatus | null {
  if (event.kind === "card_added") return status === "open" ? "filling" : null;
  return status === "filling" && event.placedCount >= event.headcount ? "filled" : null;
}

const covers = (rows: readonly RecruitGrantRow[], roles: readonly string[], operators: readonly string[]) =>
  rows.some((row) => roles.includes(row.role) && row.scope === "subtree" && operators.includes(row.org_id));

/** Staff and admin on an operator organization assign a recruiter to a request. */
export function pipelineAssignDecision(rows: readonly RecruitGrantRow[], operators: readonly string[]): boolean {
  return covers(rows, ["staff", "admin"], operators);
}

/** A lead is an admin on an operator organization. */
export function pipelineLeadDecision(rows: readonly RecruitGrantRow[], operators: readonly string[]): boolean {
  return covers(rows, ["admin"], operators);
}

/** A recruiter is a person holding recruiter or staff on an operator organization, subtree scope (the work lane's placement requires it). */
export function pipelineRecruiterEligible(rows: readonly RecruitGrantRow[], operators: readonly string[]): boolean {
  return covers(rows, ["recruiter", "staff"], operators);
}

/**
 * Only the request's assigned recruiter or a lead adds or moves a card. The assignment alone is not enough: the
 * assigned recruiter must still hold a recruiter grant, so revoking it ends their authority over the request too.
 */
export function pipelineAuthority(principalId: string, assignedRecruiterId: string | null, isLead: boolean, isRecruiter: boolean): boolean {
  return isLead || (isRecruiter && assignedRecruiterId !== null && assignedRecruiterId === principalId);
}

export function parsePipelineStage(value: unknown): PipelineStage | undefined {
  return typeof value === "string" && (PIPELINE_STAGES as readonly string[]).includes(value) ? value as PipelineStage : undefined;
}

/**
 * What a legacy suggestion recorded (common/models/Suggestion.php: 1 suggested, 2 rejected, 3 accepted). The company's
 * acceptance is not a hire (hires go through invitations and work) and not an offer: an imported card shows it in the
 * "offered" column only as a read-only record labelled "Accepted by company" (0463). A rejection shows as withdrawn,
 * labelled "Rejected by company". Legacy 0 was never sent to the company, so it is held, not shown as suggested.
 */
export type LegacySuggestionStatus = "suggested" | "rejected_by_company" | "accepted_by_company";
/** The stages an imported suggestion is shown in. */
export type LegacySuggestionStage = Extract<PipelineStage, "suggested" | "withdrawn" | "offered">;
export const LEGACY_SUGGESTION_STATUSES: Readonly<Record<1 | 2 | 3, { readonly stage: LegacySuggestionStage; readonly status: LegacySuggestionStatus }>> = Object.freeze({
  1: { stage: "suggested", status: "suggested" },
  2: { stage: "withdrawn", status: "rejected_by_company" },
  3: { stage: "offered", status: "accepted_by_company" },
});
export function legacySuggestionStage(value: number):
  | { kind: "mapped"; stage: LegacySuggestionStage; status: LegacySuggestionStatus; legacyStatus: 1 | 2 | 3 }
  | { kind: "held"; code: "pending_not_sent" }
  | { kind: "unmapped"; value: number } {
  if (value === 1 || value === 2 || value === 3) return { kind: "mapped", ...LEGACY_SUGGESTION_STATUSES[value], legacyStatus: value };
  if (value === 0) return { kind: "held", code: "pending_not_sent" };
  return { kind: "unmapped", value };
}

// ---- Views --------------------------------------------------------------

export interface PipelineCardRow {
  readonly id: string; readonly person_principal_id: string | null; readonly fulltimer_id?: string | null; readonly person_name: string | null; readonly stage: PipelineStage; readonly updated_at: string | Date;
  /** Set on an imported card only (0463): legacy's own suggestion status, and when the suggestion was created. */
  readonly legacy_status?: number | null; readonly legacy_at?: string | Date | null;
}
export interface PipelineEventRow { readonly card_id: string; readonly from_stage: PipelineStage | null; readonly to_stage: PipelineStage; readonly actor_name: string | null; readonly at: string | Date }
export interface PipelineCardView {
  readonly cardId: string; readonly personId: string | null; readonly fulltimerId: string | null; readonly personName: string | null; readonly stage: PipelineStage;
  readonly allowedMoves: readonly PipelineStage[]; readonly history: readonly { from: PipelineStage | null; to: PipelineStage; actor: string | null; at: string }[];
  /**
   * Present on an imported card only, so a native card keeps its shape: legacy's status, and when legacy created the
   * suggestion (suggestion_datetime is the row's creation time, not when the company decided). Read-only, no move.
   */
  readonly imported?: { readonly status: LegacySuggestionStatus; readonly suggestedAt: string | null };
}

const iso = (value: string | Date) => (value instanceof Date ? value : new Date(value)).toISOString();

/**
 * Cards grouped in stage order, each with its own history oldest first; moves only for those who may move.
 * "placed" is offered only where it can succeed: never on a closed request, and for a person card only once a
 * work placement is wired (a full-timer needs none).
 */
export function pipelineView(cards: readonly PipelineCardRow[], events: readonly PipelineEventRow[], canMove: boolean, place: { readonly requestClosed: boolean; readonly people: boolean } = { requestClosed: false, people: true }): Readonly<Record<PipelineStage, readonly PipelineCardView[]>> {
  const placeable = (card: PipelineCardRow) => !place.requestClosed && (card.person_principal_id === null || place.people);
  const byCard = new Map<string, PipelineEventRow[]>();
  for (const event of events) byCard.set(event.card_id, [...(byCard.get(event.card_id) ?? []), event]);
  const out = Object.fromEntries(PIPELINE_STAGES.map((stage) => [stage, [] as PipelineCardView[]])) as Record<PipelineStage, PipelineCardView[]>;
  for (const card of cards) {
    const legacy = card.legacy_status === 1 || card.legacy_status === 2 || card.legacy_status === 3 ? LEGACY_SUGGESTION_STATUSES[card.legacy_status] : null;
    out[card.stage].push({
      cardId: card.id, personId: card.person_principal_id, fulltimerId: card.fulltimer_id ?? null, personName: card.person_name, stage: card.stage,
      ...(legacy ? { imported: { status: legacy.status, suggestedAt: card.legacy_at ? iso(card.legacy_at) : null } } : {}),
      allowedMoves: canMove && !legacy ? PIPELINE_TRANSITIONS.filter(([from, to]) => from === card.stage && (to !== "placed" || placeable(card))).map(([, to]) => to) : [],
      history: (byCard.get(card.id) ?? []).sort((a, b) => iso(a.at).localeCompare(iso(b.at)))
        .map((e) => ({ from: e.from_stage, to: e.to_stage, actor: e.actor_name, at: iso(e.at) })),
    });
  }
  return out;
}
