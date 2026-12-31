import type pg from "pg";
import { PostgresTransferLifecycleStore, PostgresTransferLifecycleTransaction, type PayLifecycleAction, type PayLifecycleActor,
  type PayLifecycleEffects, type PayLifecyclePolicy, type PayLifecycleStatus } from "../payroll/postgres-transfer-lifecycle-store.js";
import { companyGrantDecided, type BankResultFileGate, type CompanyGrantDecision } from "./postgres-bank-result-store.js";

/**
 * A-18 transfer actions for StudentHub's own finance users (legacy staff and admin `TransferController::actionLock`,
 * `actionCancel`, `actionPaymentSent`, `actionPaymentReceivedDistributing`, `actionUnlock` and the admin `actionLock`
 * that takes a sent transfer back to locked). Each runs the pay lifecycle on one locked transaction.
 *
 * Who: the central finance gate (the same one as the bank files and bank results) and the company's finance settle rule
 * for lock, cancel, payment sent and payment received; the company's administrator rule as well for the two steps back.
 * Lock refuses while any person on the transfer no longer works at a store of the company or its sub-companies, as legacy
 * `Transfer::lock` does with the company's current candidates. Delete is not offered here: legacy delete also frees the
 * hours for another transfer, which the platform's generation claims do not do yet.
 */
export const FINANCE_TRANSFER_ACTIONS = ["lock", "cancel", "payment_sent", "payment_received", "admin_unlock", "admin_revert"] as const;
export type FinanceTransferAction = (typeof FINANCE_TRANSFER_ACTIONS)[number];
const ADMIN_ACTIONS: ReadonlySet<FinanceTransferAction> = new Set(["admin_unlock", "admin_revert"]);
const isFinanceAction = (action: string): action is FinanceTransferAction => (FINANCE_TRANSFER_ACTIONS as readonly string[]).includes(action);

export function financeTransferLifecyclePolicy(gate: BankResultFileGate, settle: CompanyGrantDecision, admin: CompanyGrantDecision): PayLifecyclePolicy {
  return {
    async authorize(client, actor, transfer, action) {
      if (actor.actingAs !== false || !isFinanceAction(action)) return false;
      if (!await gate(client, actor.principalId)) return false;
      if (!await companyGrantDecided(client, actor.principalId, transfer.companyId, settle)) return false;
      return !ADMIN_ACTIONS.has(action) || companyGrantDecided(client, actor.principalId, transfer.companyId, admin);
    },
    /** People with a line who have no assignment in force today (Kuwait) at a store of the company or a sub-company. */
    async unassignedPersonIds(client, transferId) {
      return (await client.query<{ person_id: string }>(
        `WITH RECURSIVE tree(id) AS (
           SELECT company_id FROM pay_transfers WHERE id = $1
           UNION SELECT o.id FROM organizations o JOIN tree ON o.parent_org_id = tree.id),
         today AS (SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date AS d)
         SELECT DISTINCT l.person_id FROM pay_transfer_lines l
          WHERE l.transfer_id = $1 AND NOT EXISTS (
            SELECT 1 FROM work_assignments a JOIN organization_stores s ON s.id = a.store_id, today
             WHERE a.person_principal_id = l.person_id AND s.org_id IN (SELECT id FROM tree)
               AND a.start_date <= today.d AND (a.end_date IS NULL OR a.end_date >= today.d))
          ORDER BY 1`, [transferId])).rows.map((row) => row.person_id);
    },
  };
}

export type FinanceTransferActionRefusal = "not_found" | "invalid_transition" | "unassigned_people" | "stale";
export type FinanceTransferActionResult =
  | { readonly kind: "changed"; readonly from: PayLifecycleStatus; readonly to: PayLifecycleStatus }
  | { readonly kind: "refused"; readonly code: FinanceTransferActionRefusal; readonly personIds?: readonly string[] };
/** The lifecycle's own result, structurally (db does not import the payroll source). */
export type LifecycleOutcome =
  | { readonly kind: "changed"; readonly change: { readonly from: PayLifecycleStatus; readonly to: PayLifecycleStatus } }
  | { readonly kind: "refused"; readonly code: string; readonly personIds?: readonly string[] };
/** The pay lifecycle's `transitionInTransaction` and its pure transition table. */
export interface FinanceTransferLifecycle {
  transition(tx: PostgresTransferLifecycleTransaction, actor: PayLifecycleActor, transferId: string, action: PayLifecycleAction): Promise<LifecycleOutcome>;
  target(status: PayLifecycleStatus, action: PayLifecycleAction): PayLifecycleStatus | undefined;
}

const STALE = Symbol("finance_transfer_action_stale");

export class PostgresFinanceTransferActions {
  private readonly store: PostgresTransferLifecycleStore;
  constructor(private readonly pool: pg.Pool, private readonly policy: PayLifecyclePolicy, effects: PayLifecycleEffects,
    private readonly lifecycle: FinanceTransferLifecycle) {
    this.store = new PostgresTransferLifecycleStore(pool, policy, effects);
  }

  /** Runs one action. `from` is the status the page showed: a transfer that has moved since refuses as stale and
   * writes nothing, so a form sent twice, or after someone else acted, never takes a second step. */
  async run(actorId: string, transferId: string, action: string, from: string): Promise<FinanceTransferActionResult> {
    if (!isFinanceAction(action)) return { kind: "refused", code: "invalid_transition" };
    try {
      return await this.store.transaction(async (tx) => {
        const result = await this.lifecycle.transition(tx, { principalId: actorId, actingAs: false }, transferId, action);
        if (result.kind === "changed") {
          if (result.change.from !== from) throw STALE;
          return { kind: "changed", from: result.change.from, to: result.change.to } as const;
        }
        if (result.code === "invalid_transition") {
          // Authorized, but not from this status: stale when the page showed another one.
          const shown = (await tx.lockTransfer(transferId))?.status;
          return { kind: "refused", code: shown !== undefined && shown !== from ? "stale" : "invalid_transition" } as const;
        }
        if (result.code === "unassigned_people") return { kind: "refused", code: "unassigned_people", personIds: result.personIds ?? [] } as const;
        return { kind: "refused", code: "not_found" } as const;
      });
    } catch (error) {
      if (error === STALE) return { kind: "refused", code: "stale" };
      throw error;
    }
  }

  /** The actions the viewer may take on the transfer now, decided as `run` decides them, on a rolled-back transaction;
   * null when the viewer may take none because the transfer is not theirs or not there. */
  async available(actorId: string, transferId: string): Promise<{ readonly status: PayLifecycleStatus; readonly actions: readonly FinanceTransferAction[] } | null> {
    const client = await this.pool.connect(); let broken = false;
    try {
      await client.query("BEGIN");
      const row = (await client.query<{ company_id: string; status: PayLifecycleStatus; deleted: boolean }>(
        "SELECT company_id, status, deleted FROM pay_transfers WHERE id = $1", [transferId])).rows[0];
      if (!row || row.deleted) return null;
      const transfer = { id: transferId, companyId: row.company_id, status: row.status, deleted: row.deleted };
      const actor = { principalId: actorId, actingAs: false };
      const actions: FinanceTransferAction[] = [];
      for (const action of FINANCE_TRANSFER_ACTIONS) {
        if (this.lifecycle.target(row.status, action) === undefined) continue;
        if (await this.policy.authorize(client, actor, transfer, action)) actions.push(action);
      }
      return { status: row.status, actions };
    } finally {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      client.release(broken);
    }
  }
}
