import type pg from "pg";
import { PostgresTransferLifecycleTransaction, type PayLifecycleAction, type PayLifecycleActor,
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

export class PostgresFinanceTransferActions {
  constructor(private readonly pool: pg.Pool, private readonly policy: PayLifecyclePolicy, private readonly effects: PayLifecycleEffects,
    private readonly lifecycle: FinanceTransferLifecycle) {}

  async #transaction<T>(work: (client: pg.PoolClient, tx: PostgresTransferLifecycleTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect(); let broken = false;
    try {
      await client.query("BEGIN");
      const result = await work(client, new PostgresTransferLifecycleTransaction(client, this.policy, this.effects));
      await client.query("COMMIT"); return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }

  /** Runs one action. `version` is the transfer's version the page showed: every transition bumps it, so a transfer that
   * has moved since, even round to the same status (sent, then back to locked), refuses as stale and nothing is written.
   * A form sent twice, or after someone else acted, never takes a second step. The version is compared under the
   * transfer's lock, after access is decided, so a stranger's transfer still reads as not found. */
  async run(actorId: string, transferId: string, action: string, version: number): Promise<FinanceTransferActionResult> {
    if (!isFinanceAction(action) || !Number.isSafeInteger(version) || version < 0) return { kind: "refused", code: "invalid_transition" };
    const actor = { principalId: actorId, actingAs: false };
    return this.#transaction(async (client, tx): Promise<FinanceTransferActionResult> => {
      const transfer = await tx.lockTransfer(transferId);
      if (!transfer || transfer.deleted || !await tx.authorize(actor, transfer, action)) return { kind: "refused", code: "not_found" };
      const now = (await client.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id = $1", [transferId])).rows[0]!.version;
      if (now !== version) return { kind: "refused", code: "stale" };
      const result = await this.lifecycle.transition(tx, actor, transferId, action);
      if (result.kind === "changed") return { kind: "changed", from: result.change.from, to: result.change.to };
      if (result.code === "invalid_transition") return { kind: "refused", code: "invalid_transition" };
      if (result.code === "unassigned_people") return { kind: "refused", code: "unassigned_people", personIds: result.personIds ?? [] };
      return { kind: "refused", code: "not_found" };
    });
  }

  /** The actions the viewer may take on the transfer now, with the status and version they are offered at, decided as
   * `run` decides them, on a rolled-back transaction; null when the transfer is not theirs or not there. */
  async available(actorId: string, transferId: string): Promise<{ readonly status: PayLifecycleStatus; readonly version: number; readonly actions: readonly FinanceTransferAction[] } | null> {
    const client = await this.pool.connect(); let broken = false;
    try {
      await client.query("BEGIN");
      const row = (await client.query<{ company_id: string; status: PayLifecycleStatus; deleted: boolean; version: number }>(
        "SELECT company_id, status, deleted, version FROM pay_transfers WHERE id = $1", [transferId])).rows[0];
      if (!row || row.deleted) return null;
      const transfer = { id: transferId, companyId: row.company_id, status: row.status, deleted: row.deleted };
      const actor = { principalId: actorId, actingAs: false };
      const actions: FinanceTransferAction[] = [];
      for (const action of FINANCE_TRANSFER_ACTIONS) {
        if (this.lifecycle.target(row.status, action) === undefined) continue;
        if (await this.policy.authorize(client, actor, transfer, action)) actions.push(action);
      }
      return { status: row.status, version: row.version, actions };
    } finally {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      client.release(broken);
    }
  }
}
