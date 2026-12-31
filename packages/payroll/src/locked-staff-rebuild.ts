/** F2 locked rebuild for the staff Generate action: the authoritative batch the
 * generation store appends, computed from rows the reads hold until COMMIT.
 * It neither authorizes nor persists; PostgresGenerationStore does both.
 */
import { createHash } from "node:crypto";
import { RateResolutionError, resolveEffectiveRate } from "../../pay-contracts/src/resolution.js";
import type { PayContract } from "../../pay-contracts/src/types.js";
import type { PayableInput, PayableLineage, PayableWorkSource } from "../../work/src/payable.js";
import { acknowledgedWorkBasis, type FinalizedRoot, type LineClaim, type Period } from "./generation.js";
import type { GenerationValuationPort, ValuedGenerationBatch } from "./generation-valuation.js";
import { buildScopedStaffGeneration } from "./staff-generation.js";

/** What the rebuild reads, all on one client inside the store's transaction (PostgresLockedGenerationReads). */
export interface LockedStaffReads {
  transfer(id: string): Promise<{ readonly companyId: string; readonly period: Period; readonly currencyCode: string; readonly status: string; readonly deleted: boolean } | undefined>;
  payableInputs(orgId: string, period: Period): Promise<readonly PayableInput[]>;
  lineage(rootIds: readonly string[]): Promise<readonly PayableLineage[]>;
  claims(personIds: readonly string[]): Promise<readonly LineClaim[]>;
  /** Paid history: these roots wherever paid, and these people's paid roots at this company whatever their sessions are now. */
  finalizedRoots(rootIds: readonly string[], personIds: readonly string[], companyId: string): Promise<readonly FinalizedRoot[]>;
  /** Of these roots, the ones Finance has decided as late hours, at any version of their Work. */
  settledRoots(rootIds: readonly string[]): Promise<readonly string[]>;
  legacyPayOverlaps(personIds: readonly string[], period: Period): Promise<readonly string[]>;
  /** Late hours of the company that no decision covers at their current Work: new ones, and settled ones that changed since (`previous`). */
  lateHours(companyId: string): Promise<readonly { readonly personId: string; readonly contractId: string; readonly period: Period; readonly rootId: string; readonly previous: unknown }[]>;
  contracts(ids: readonly string[]): Promise<readonly { readonly contract: PayContract; readonly currencyCode: string | null }[]>;
}
/** The store refuses adjustment plans, so a review need is reported as blocked instead. */
export type LockedStaffBatch = Omit<ValuedGenerationBatch, "adjustmentReviews"> & { readonly adjustmentReviews: readonly never[] };

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const lineRoots = (line: { readonly calculation: unknown }): string[] => {
  const roots = (line.calculation as { provenance?: { roots?: unknown } }).provenance?.roots;
  return Array.isArray(roots) ? roots.filter((r): r is string => typeof r === "string") : [];
};

/** A contract's whole rate-bearing state; any change gives a new revision, so a preview can't commit stale rates. */
function contractRevision(c: PayContract, currencyCode: string): string {
  return hash(["f2-contract-rate-v1", c.id, c.candidateId, c.companyId, c.storeId, c.startDate, c.endDate ?? null, currencyCode,
    c.transferCost, c.status, c.terms, c.updatedAt, c.deletedAt ?? null]);
}

/**
 * One actor's rebuild, shaped as LockedGenerationRebuild: `(client, transferId, batchKey)`.
 * The same function makes the read-only preview, so its key and revision are the ones commit checks.
 */
export function lockedStaffRebuild<C>(actorId: string, open: (client: C) => LockedStaffReads) {
  if (!actorId) throw Error("invalid_staff_generation_scope");
  return async (client: C, transferId: string, _batchKey?: string): Promise<LockedStaffBatch> => {
    const reads = open(client);
    const transfer = await reads.transfer(transferId);
    if (!transfer) throw Error("not_found");
    if (transfer.status !== "draft" || transfer.deleted) throw Error("generation_transfer_not_draft");
    const orgId = transfer.companyId, period = Object.freeze({ start: transfer.period.start, end: transfer.period.end });
    const read = await reads.payableInputs(orgId, period);
    // Lineages Finance decided as late hours are paid (or waived) outside generation: they are left out of the batch, and
    // reservation refuses them too. One whose Work changed since its decision holds below, as late hours again.
    const settled = new Set(await reads.settledRoots(read.flatMap(i => i.sessions.map(s => s.lineageRootId))));
    const inputs = read.map(i => {
      const sessions = i.sessions.filter(s => !settled.has(s.lineageRootId));
      return sessions.length === i.sessions.length ? i : Object.freeze({ ...i, sessions, approvedSeconds: sessions.reduce((n, s) => n + s.durationSeconds, 0) });
    });
    const people = sorted(inputs.map(i => i.personId));
    const roots = sorted(inputs.flatMap(i => i.sessions.map(s => s.lineageRootId)));
    // Claims are this generation's own people: F2 matches them exactly. Paid history is complete for them at this
    // company (F2's contract), so a paid root whose session was since rejected, discarded or moved still reaches
    // the planner, which reviews it when its Work changed from what the paying line acknowledged.
    const claims = await reads.claims(people);
    const finalizedRoots = await reads.finalizedRoots(roots, people, orgId);
    const legacy = await reads.legacyPayOverlaps(people, period);
    // Hours approved after an earlier generation of any period of this company, and settled ones whose Work changed
    // since their decision: no run may go ahead until Finance has recorded what became of each at its current Work.
    const late = await reads.lateHours(orgId);
    const contracts = new Map((await reads.contracts(sorted(inputs.flatMap(i => i.payContractId === null ? [] : [i.payContractId])))).map(c => [c.contract.id, c]));
    // A person's contract that can't value their hours (another currency than the transfer, a contract that no longer
    // applies to the period or has no rate, or one that isn't hourly) is an expected state, not a failure: that person and contract are
    // held with the reason, and left out of the plan, so the rest of the company's preview still shows. Any hold blocks
    // the commit, so this stays fail-closed.
    const unvalued = new Map<string, string>();
    for (const i of inputs) {
      if (i.payContractId === null || i.sessions.length === 0) continue;
      const held = contracts.get(i.payContractId);
      if (!held) continue;
      const key = JSON.stringify([i.personId, i.payContractId, period.start, period.end]);
      if (unvalued.has(key)) continue;
      if (held.currencyCode !== transfer.currencyCode) { unvalued.set(key, "contract_currency_mismatch"); continue; }
      try {
        // Staff Generate values hours from an hourly rate only; a salary or fixed-price contract is added by hand.
        const rate = resolveEffectiveRate({ candidateId: i.personId, storeId: i.storeId, contracts: [held.contract], period, today: period.end, contractId: held.contract.id });
        if (rate.payModel !== "hourly") unvalued.set(key, "contract_not_hourly");
      } catch (e) {
        if (!(e instanceof RateResolutionError)) throw e;
        unvalued.set(key, e.code === "contract_not_applicable" ? "contract_not_applicable" : "contract_rate_unavailable");
      }
    }
    const valuable = inputs.filter(i => !unvalued.has(JSON.stringify([i.personId, i.payContractId, period.start, period.end])));
    const work: PayableWorkSource = {
      payableInputs: async q => {
        if (q.orgId !== orgId || q.includeSubtree !== false || q.period.start !== period.start || q.period.end !== period.end || q.personId !== undefined || q.payContractId !== undefined) throw Error("payable_query_scope_mismatch");
        return valuable;
      },
      lineage: ids => reads.lineage(ids),
    };
    const rates: GenerationValuationPort = {
      resolve: async candidate => {
        if (candidate.kind !== "hourly" || candidate.contractId === null) throw Error("generation_rate_scope_mismatch");
        const held = contracts.get(candidate.contractId);
        if (!held) throw Error("generation_contract_unavailable");
        const { contract, currencyCode } = held;
        if (contract.companyId !== candidate.orgId || contract.candidateId !== candidate.personId) throw Error("generation_contract_scope_mismatch");
        if (currencyCode !== transfer.currencyCode) throw Error("generation_currency_mismatch");
        const storeId = candidate.inputs[0]!.storeId;
        const rate = resolveEffectiveRate({ candidateId: candidate.personId, storeId, contracts: [contract], period: candidate.period, today: candidate.period.end, contractId: contract.id });
        // Staff Generate enters no bonus; the contract's transfer cost is charged once per line, as legacy does.
        return { personId: candidate.personId, contractId: contract.id, orgId: candidate.orgId, storeId, currencyCode, revision: contractRevision(contract, currencyCode),
          rate, bonus: "0.000", bonusCommissionPercent: "0.000", transferCost: contract.transferCost };
      },
    };
    const batch = await buildScopedStaffGeneration({ actorId, transferId, orgId, period }, {
      work, claims, finalizedRoots, rates,
      authorize: async s => s.actorId === actorId && s.transferId === transferId && s.orgId === orgId && s.period.start === period.start && s.period.end === period.end,
    });
    // A person and contract with hours in the period that are still pending or open can't be claimed yet: the claim
    // covers the whole period, so hours approved after it would be left unpaid behind it. Held until every hour is
    // decided (the reads keep those sessions from changing until COMMIT). A person with no approved hours makes no claim.
    const undecided = sorted(inputs.filter(i => i.pendingSeconds > 0 || i.openSessions > 0)
      .filter(i => inputs.some(o => o.personId === i.personId && o.payContractId === i.payContractId && o.sessions.length > 0))
      .map(i => JSON.stringify([i.personId, i.payContractId, period.start, period.end])));
    // F2's planner matches claims exactly ([person, contract, start, end]), but reservation refuses any line of the
    // person whose transfer period overlaps this one and that has no contract or the same contract
    // (PostgresGenerationStore reserve). Such a line is shown here as that person and contract's hold, by the same
    // rule, so the preview never reads Ready for a commit reservation would refuse. Reservation itself is unchanged.
    const overlapping = sorted(batch.lines.flatMap(line => {
      const c = line.calculation as { contractId?: string | null; period?: { start: string; end: string } };
      const at = c.period ?? period;
      return claims.some(k => k.personId === line.personId && k.period.start <= at.end && k.period.end >= at.start
        && (k.contractId === null || k.contractId === (c.contractId ?? null)))
        ? [JSON.stringify([line.personId, c.contractId ?? null, at.start, at.end])] : [];
    }));
    const extra = [
      ...overlapping.map(key => ({ key, reason: "existing_line_overlaps_period" })),
      ...sorted([...unvalued.keys()]).map(key => ({ key, reason: unvalued.get(key)! })),
      ...undecided.map(key => ({ key, reason: "undecided_hours_in_period" })),
      ...sorted(late.filter(l => !l.previous).map(l => JSON.stringify([l.personId, l.contractId, l.period.start, l.period.end]))).map(key => ({ key, reason: "late_hours_after_generation" })),
      ...sorted(late.filter(l => l.previous).map(l => l.rootId)).map(key => ({ key, reason: "settled_late_hours_changed" })),
      // Imported legacy pay is not in pay_transfer_lines, so F2's claims can't see it.
      ...legacy.filter(p => inputs.some(i => i.personId === p && i.sessions.length > 0)).map(p => ({ key: p, reason: "legacy_pay_overlaps_period" })),
      ...batch.adjustmentReviews.map(r => ({ key: r.finalized.rootId, reason: "finalized_lineage_adjustment_review" })),
    ];
    // Each line records the Work state it acknowledges for each root it pays, so a later run reviews only what changed.
    const lineage = new Map((await reads.lineage(sorted(batch.lines.flatMap(lineRoots)))).map(l => [l.rootId, l]));
    // The basis must describe the session the line was valued on. Sessions of the chain outside this company and period
    // aren't held, so a correction committed since the payable read would put another session in force: that is Work
    // that changed under the rebuild, not something to acknowledge.
    const valued = new Map(inputs.flatMap(i => i.sessions.map(s => [s.lineageRootId, s] as const)));
    const lines = batch.lines.map(line => {
      const acknowledgedWork = lineRoots(line).map(rootId => {
        const current = lineage.get(rootId);
        if (!current) throw Error("generation_lineage_unavailable");
        // The valued session is held FOR SHARE, so while it is in force its state can't differ from what was valued.
        const session = valued.get(rootId);
        if (!session || current.inForce?.sessionId !== session.sessionId) throw Error("generation_work_changed");
        return { rootId, ...acknowledgedWorkBasis(current) };
      });
      const calculation = line.calculation as { provenance?: Record<string, unknown> };
      return { ...line, calculation: { ...line.calculation, provenance: { ...calculation.provenance, acknowledgedWork } } };
    });
    return Object.freeze({ ...batch, lines, blocked: [...batch.blocked, ...extra], adjustmentReviews: [] as never[],
      revision: hash(["f2-staff-locked-v2", batch.revision, lines.map(l => (l.calculation as { provenance: unknown }).provenance), extra]) });
  };
}
