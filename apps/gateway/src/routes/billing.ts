import { handleInvoices } from "../billing/invoices-http.js";
import { handlePayHistory } from "../billing/pay-history-http.js";
import { handleBankResults } from "../billing/bank-results-http.js";
import { handleFinanceBankFiles } from "../billing/finance-bank-files-http.js";
import { handleFinanceBankFileWrites } from "../billing/finance-bank-file-writes-http.js";
import { handleFinanceContracts } from "../billing/finance-contracts-http.js";
import { handleFinanceGenerate } from "../billing/finance-generate-http.js";
import { handleFinanceLateHours } from "../billing/finance-late-hours-http.js";
import { handleFinanceSettled } from "../billing/finance-settled-http.js";
import { handleFinanceTransferActions } from "../billing/finance-transfer-actions-http.js";
import { handleFinanceTransfers } from "../billing/finance-transfers-http.js";
import { handleFinanceWrongHourly } from "../billing/finance-wrong-hourly-http.js";
import type { GatewayRoute } from "./context.js";

/** Company invoices (I3), each person's own pay history (F4.9) and StudentHub finance's bank result files (F5), transfers (A-18) and those with wrong hourly, bank files (A-19) and their prepare, freezes and download, settled view (A-20), contracts (A-17) and Staff Generate (A-18); each handler answers only its own paths. */
export const invoicesRoute: GatewayRoute = {
  name: "invoices",
  handle: async (ctx) => await handleInvoices(ctx.request, ctx.response, ctx.login?.invoices)
    || await handlePayHistory(ctx.request, ctx.response, ctx.login?.payHistory)
    || await handleBankResults(ctx.request, ctx.response, ctx.login?.bankResults)
    || await handleFinanceLateHours(ctx.request, ctx.response, ctx.login?.financeLateHours)
    || await handleFinanceGenerate(ctx.request, ctx.response, ctx.login?.financeGenerate)
    || await handleFinanceTransferActions(ctx.request, ctx.response, ctx.login?.financeTransferActions)
    || await handleFinanceTransfers(ctx.request, ctx.response, ctx.login?.financeTransfers)
    || await handleFinanceBankFileWrites(ctx.request, ctx.response, ctx.login?.financeBankFileWrites)
    || await handleFinanceBankFiles(ctx.request, ctx.response, ctx.login?.financeTransfers)
    || await handleFinanceWrongHourly(ctx.request, ctx.response, ctx.login?.financeTransfers)
    || await handleFinanceSettled(ctx.request, ctx.response, ctx.login?.financeSettled)
    || handleFinanceContracts(ctx.request, ctx.response, ctx.login?.financeContracts),
};
