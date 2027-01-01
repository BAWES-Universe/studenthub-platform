import pg from "pg";
import { PostgresBankFileBatchStore, PostgresBankResultStore, PostgresFinanceContractReads, PostgresFinanceGeneration, PostgresFinanceTransferActions, financeTransferLifecyclePolicy, PostgresLateHoursDispositions, PostgresLockedGenerationReads, PostgresFinanceLegacyTransferReads, PostgresFinanceSettledReads, PostgresFinanceTransferReads, PostgresPayHistoryReads, PostgresTransferInvoiceEffects, PostgresTransferInvoiceReads, PostgresTransferInvoiceVoids, bankResultLifecyclePolicy, financeCompanyWritePolicy, operatorFinanceGate } from "@studenthub/db/billing";
import { TransferLifecycleService, transferTransition } from "../../../../packages/payroll/src/transfer-lifecycle.js";
import { createFinanceTransferActionsHttp, type FinanceTransferActionsHttp } from "../billing/finance-transfer-actions-http.js";
import { commitGeneration } from "../../../../packages/payroll/src/generation-transaction.js";
import { lockedStaffRebuild } from "../../../../packages/payroll/src/locked-staff-rebuild.js";
import { validatePayLine } from "../../../../packages/payroll/src/pay-lines.js";
import { APPROVED_DEPLOY_BANK_FILE_FORMATS } from "../../../../packages/payroll/src/abk-legacy-format.js";
import { createFinanceLateHoursHttp, type FinanceLateHoursHttp } from "../billing/finance-late-hours-http.js";
import { createFinanceGenerateHttp, type FinanceGenerateHttp } from "../billing/finance-generate-http.js";
import { TRANSFER_INVOICE_VOID_ROLE } from "../../../../packages/billing/src/transfer-invoice-access.js";
import { createBankResultsHttp, type BankResultsHttp } from "../billing/bank-results-http.js";
import { createFinanceContractsHttp, type FinanceContractsHttp } from "../billing/finance-contracts-http.js";
import { createFinanceSettledHttp, type FinanceSettledHttp } from "../billing/finance-settled-http.js";
import { createFinanceTransfersHttp, type FinanceTransfersHttp } from "../billing/finance-transfers-http.js";
import { BANK_FILE_DEBIT_ACCOUNT_ENV, createFinanceBankFileWritesHttp, type FinanceBankFileWritesHttp } from "../billing/finance-bank-file-writes-http.js";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { transferAdminDecision, transferInvoiceReadDecision, transferInvoiceVoidDecision } from "../../../../packages/billing/src/transfer-invoice-access.js";
import { createInvoicesHttp, type InvoicesHttp } from "../billing/invoices-http.js";
import { invoiceBankInfo } from "../billing/invoice-pdf.js";
import { createPayHistoryHttp, type PayHistoryHttp } from "../billing/pay-history-http.js";
import type { wireAccess } from "./access.js";
import type { Wired, WiringSettings } from "./context.js";

type Access = ReturnType<typeof wireAccess>["services"];

/**
 * Invoices lane: read-only company invoices and their PDFs (I3), and each person's own pay history (F4.9).
 * BILLING_BANK_RESULTS_APPLY=on switches on applying bank result files (off by default until native
 * AUB/KFH files are checked). BILLING_BANK_INFO (JSON) adds the bank block to unpaid invoices. StudentHub's finance users
 * void invoices with credit notes (F4.7) through same-origin posts from the gateway origin. All share one pool.
 */
export function wireBilling(settings: WiringSettings, access: Access, env: Readonly<Record<string, string | undefined>>): Wired<{ readonly invoices: InvoicesHttp; readonly payHistory: PayHistoryHttp; readonly bankResults: BankResultsHttp; readonly financeTransfers: FinanceTransfersHttp; readonly financeSettled: FinanceSettledHttp; readonly financeContracts: FinanceContractsHttp; readonly financeGenerate: FinanceGenerateHttp; readonly financeBankFileWrites: FinanceBankFileWritesHttp; readonly financeLateHours: FinanceLateHoursHttp; readonly financeTransferActions: FinanceTransferActionsHttp }> {
  const bank = invoiceBankInfo(env.BILLING_BANK_INFO);
  const pool = new pg.Pool({ connectionString: settings.databaseUrl });
  const reads = new PostgresTransferInvoiceReads({ pool,
    decision: (rows, orgId, ancestors) => transferInvoiceReadDecision(rows, orgId, ancestors, DEFAULT_OPERATOR_ORG_IDS) });
  const voidDecision = (rows: Parameters<typeof transferInvoiceVoidDecision>[0], orgId: string, ancestors: readonly string[]) =>
    transferInvoiceVoidDecision(rows, orgId, ancestors, DEFAULT_OPERATOR_ORG_IDS);
  // The page shows the void form through voidReads; the store decides again inside the credit's transaction.
  const voids = new PostgresTransferInvoiceVoids({ pool, decision: voidDecision });
  const voidReads = new PostgresTransferInvoiceReads({ pool, decision: voidDecision });
  const origin = settings.callbackUrl ? new URL(settings.callbackUrl).origin : "";
  // F5 bank result files: StudentHub finance settles transfers; the same rule as a void, decided again
  // per transfer inside the apply, and `complete` runs through the pay lifecycle on the same lock.
  const bankPolicy = bankResultLifecyclePolicy(voidDecision);
  const bankEffects = new PostgresTransferInvoiceEffects();
  // Only transitionInTransaction is used, on the apply's own locked transaction; a standalone transition is refused.
  const lifecycle = new TransferLifecycleService({ transaction: async () => { throw new Error("bank_results_use_the_apply_transaction"); } }, () => new Date());
  const fileGate = operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE);
  const bankStore = new PostgresBankResultStore(pool, bankPolicy, bankEffects,
    async (tx, actor, transferId) => (await lifecycle.transitionInTransaction(tx, actor, transferId, "complete")).kind === "changed",
    fileGate);
  // The page shows itself only to the same central file authority the store enforces.
  const operatorFinance = async (viewer: string) => {
    const client = await pool.connect();
    try { return await fileGate(client, viewer); } finally { client.release(); }
  };
  // A-18 Staff Generate: the same gate and settle rule, checked again by the pay lines and generation stores on their
  // own transactions; each request rebuilds the batch for its own actor from rows the generation transaction locks.
  const bankFiles = new PostgresBankFileBatchStore(pool, fileGate, voidDecision, APPROVED_DEPLOY_BANK_FILE_FORMATS);
  const lateHours = new PostgresLateHoursDispositions(pool, financeCompanyWritePolicy(fileGate, voidDecision));
  const generation = new PostgresFinanceGeneration(pool, fileGate, voidDecision, validatePayLine);
  // A-18 transfer actions: the same gate and settle rule, plus the administrator rule for the two steps back, decided on
  // the action's own locked transaction; lock issues the invoices and payment received marks them paid in it too.
  const actionLifecycle = new TransferLifecycleService({ transaction: async () => { throw new Error("transfer_actions_use_their_own_transaction"); } }, () => new Date());
  const transferActions = new PostgresFinanceTransferActions(pool,
    financeTransferLifecyclePolicy(fileGate, voidDecision, (rows, orgId, ancestors) => transferAdminDecision(rows, orgId, ancestors, DEFAULT_OPERATOR_ORG_IDS)),
    bankEffects, { transition: (tx, actor, id, action) => actionLifecycle.transitionInTransaction(tx, actor, id, action), target: transferTransition });
  const rebuildFor = (actor: string) => lockedStaffRebuild(actor, (client: pg.PoolClient) => new PostgresLockedGenerationReads(client));
  return {
    services: {
      invoices: createInvoicesHttp({ sessions: access.loginStore.sessions, reads, ...(bank ? { bank } : {}),
        voids: { reads: voidReads, credit: input => voids.credit(input), origin } }),
      bankResults: createBankResultsHttp({ sessions: access.loginStore.sessions, store: bankStore, allowed: operatorFinance, origin,
        // Off until native AUB/KFH result files are checked (see bank-results-http.ts); only the exact value "on" enables it.
        applyEnabled: env.BILLING_BANK_RESULTS_APPLY === "on" }),
      // A-18: StudentHub finance's transfers, behind the same central gate and per-company settle rule as the bank result files.
      // A-19 reads the prepared bank file manifests through the same gate and rule.
      financeTransfers: createFinanceTransfersHttp({ sessions: access.loginStore.sessions, reads: new PostgresFinanceTransferReads(pool, fileGate, voidDecision),
        bankFiles,
        // The transfers imported from the old system (M-5 legacy pay history), read only, same gate and rule.
        legacy: new PostgresFinanceLegacyTransferReads(pool, fileGate, voidDecision),
        actions: transferActions }),
      financeTransferActions: createFinanceTransferActionsHttp({ sessions: access.loginStore.sessions, origin,
        run: (viewer, id, action, version) => transferActions.run(viewer, id, action, version) }),
      // A-19 writes through the same store, which decides access again and renders in the deploy's approved formats: the
      // legacy ABK workbook. The debit account is the deploy's secret alone, handed to the format at download.
      financeBankFileWrites: createFinanceBankFileWritesHttp({ sessions: access.loginStore.sessions, store: bankFiles, origin,
        debitAccount: () => env[BANK_FILE_DEBIT_ACCOUNT_ENV] }),
      // A-20: StudentHub finance's invoices and balances across companies, behind the same gate and rule as A-18.
      financeSettled: createFinanceSettledHttp({ sessions: access.loginStore.sessions, reads: new PostgresFinanceSettledReads(pool, fileGate, voidDecision) }),
      // A-17: StudentHub finance's contracts across companies, read only, company projection; same gate and rule as A-18.
      financeContracts: createFinanceContractsHttp({ sessions: access.loginStore.sessions, reads: new PostgresFinanceContractReads(pool, fileGate, voidDecision) }),
      financeGenerate: createFinanceGenerateHttp({ sessions: access.loginStore.sessions, origin,
        companies: (viewer) => generation.companies(viewer), create: (viewer, input) => generation.create(viewer, input),
        preview: (viewer, id) => generation.preview(viewer, id, rebuildFor(viewer)),
        commit: (viewer, id, command) => commitGeneration(generation.store(rebuildFor(viewer)), { actorId: viewer, transferId: id, ...command }) }),
      // A-18 late hours: the same write rule, decided again by the store on its own transaction.
      financeLateHours: createFinanceLateHoursHttp({ sessions: access.loginStore.sessions, origin,
        list: async (viewer, company) => {
          const late = await lateHours.list(viewer, company);
          if (!late) return null;
          return { late, lines: await lateHours.payingLines(viewer, company, late.map((l) => l.personId)) ?? [] };
        },
        decide: (viewer, company, input) => lateHours.decide(viewer, company, input),
        receipt: (viewer, company, command) => lateHours.receipt(viewer, company, command) }),
      payHistory: createPayHistoryHttp({ sessions: access.loginStore.sessions, reads: new PostgresPayHistoryReads({ pool }) }),
    },
    async close() { await pool.end(); },
  };
}
