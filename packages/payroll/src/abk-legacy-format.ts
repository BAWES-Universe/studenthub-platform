/**
 * A-19: the ABK payment workbook exactly as the legacy export makes it, as an approved bank file format.
 *
 * Legacy source: BAWES-Universe/studenthub `admin/modules/v1/controllers/TransferController::actionDownloadPaymentAdviceForAbk`
 * (the PhpExcel::export block), with its helper `TransferCandidate::extractAccountNumber`. Its output was pinned by running
 * that block on synthetic models (docs/parity/bank-file-contract/legacy-abk-native/, commit afe792cb): one sheet `Worksheet`,
 * the 17 headers in ABK_SOURCE_HEADERS, one row per line, file `T<serial>V1.xlsx`. The row values are the legacy ones
 * (generateAbkWorkbook). Khalid, 30 Dec 2026: use the legacy repo's existing logic for the bank file.
 *
 * Kept from legacy: every column and value, the within-bank account extraction, `S <line id>` payment details, `OUR`
 * charges, and the file name from the file's serial. Not kept: legacy's hard-coded debit account (the deploy's
 * `BANK_FILE_DEBIT_ACCOUNT` secret, bound to the file's facts when they are frozen, so the file holds without it or with
 * another account), and its cell typing quirks
 * (a leading `=` became a formula, a 13-digit account a number); here every identifier is text and only the amount is
 * a number, so a name or account can't change meaning in Excel.
 */
import { ABK_SOURCE_HEADERS, generateAbkWorkbook, type AbkLine } from "./abk-workbook.js";
import { nativeAbkXlsxEncoder } from "./abk-xlsx-encoder.js";
import type { BankFileFormat, BankFileFormatResult, BankFileRenderInput } from "../../pay-contracts/src/bank-file-format.js";

export const LEGACY_ABK_FORMAT_ID = "abk-legacy-xlsx";
/** The legacy revision whose export this reproduces (master, 30 Oct 2026). A change to the layout is a new version. */
export const LEGACY_ABK_FORMAT_VERSION = "legacy-55119d36";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** An ABK account number, as legacy's constant is: 13 digits. */
const DEBIT_ACCOUNT = /^[0-9]{13}$/u;
const AMOUNT = /^(0|[1-9][0-9]{0,11})\.[0-9]{3}$/u;

const hold = (reason: string): BankFileFormatResult => ({ kind: "hold", reason });
const fils = (amount: string) => BigInt(amount.replace(".", ""));
const kwd = (f: bigint) => `${f / 1000n}.${(f % 1000n).toString().padStart(3, "0")}`;

async function render(input: BankFileRenderInput): Promise<BankFileFormatResult> {
  if (input.currencyCode !== "KWD") return hold("currency_not_kwd");
  if (input.debitAccount === null || !DEBIT_ACCOUNT.test(input.debitAccount)) return hold("debit_account_unset");
  if (input.lines.length === 0) return hold("no_lines");
  const lines: AbkLine[] = [];
  let total = 0n;
  for (const [i, line] of input.lines.entries()) {
    const payee = input.payees[i]!;
    if (!AMOUNT.test(line.candidateTotal)) return hold("amount_not_fils");
    // The ABK columns need the bank's IBAN code, SWIFT and ABK code (legacy reads them from the bank's record).
    if (payee.ibanBankCode === null || payee.swiftCode === null || payee.abkCode === null) return hold("bank_routing_missing");
    total += fils(line.candidateTotal);
    lines.push({
      tcId: line.lineId, currency: "KWD", amount: line.candidateTotal, beneficiaryName: payee.beneficiaryName, beneficiaryIban: payee.iban,
      snapshotBank: { ibanCode: payee.ibanBankCode, swiftCode: payee.swiftCode },
      // Legacy names the person's own bank account name and their bank's ABK code; the frozen payee is both.
      candidate: { bankAccountName: payee.beneficiaryName, bank: { abkCode: payee.abkCode } },
    });
  }
  const bytes = await generateAbkWorkbook(lines, { headers: ABK_SOURCE_HEADERS, sheetName: "Worksheet", debitAccount: input.debitAccount }, nativeAbkXlsxEncoder);
  return { kind: "rendered", lineCount: lines.length, candidateTotal: kwd(total), files: [{ name: `T${input.facts.serial}V1.xlsx`, mediaType: XLSX, bytes }] };
}

export const LEGACY_ABK_FORMAT: BankFileFormat = Object.freeze({ id: LEGACY_ABK_FORMAT_ID, version: LEGACY_ABK_FORMAT_VERSION,
  acceptsDebitAccount: (account: string) => DEBIT_ACCOUNT.test(account), render });
/** The bank file formats this deploy approves: the legacy ABK workbook. */
export const APPROVED_DEPLOY_BANK_FILE_FORMATS: readonly BankFileFormat[] = Object.freeze([LEGACY_ABK_FORMAT]);
