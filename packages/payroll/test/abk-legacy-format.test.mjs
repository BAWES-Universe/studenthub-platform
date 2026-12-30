import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_ABK_FORMAT, APPROVED_DEPLOY_BANK_FILE_FORMATS } from "../../../dist/packages/payroll/src/abk-legacy-format.js";
import { renderBankFile } from "../../../dist/packages/pay-contracts/src/bank-file-format.js";

// The legacy ABK workbook as an approved bank file format, over synthetic inputs only.
const ACCOUNT = "0999999999001";
const payee = (position, over = {}) => ({ position, bankId: "b", bankName: "Synthetic Bank", swiftCode: "SYNTKWKW", ibanBankCode: "CBKU", abkCode: "7",
  transferType: "local", iban: `KW81CBKU000000000000123456010${position}`, beneficiaryName: `Synthetic Payee ${position}`, ...over });
const input = (over = {}) => ({ batchId: "batch", transferId: "T-1", transferVersion: 3, currencyCode: "KWD", lineCount: 2, candidateTotal: "2.005",
  manifestSha256: "a".repeat(64), preparedAt: "2027-01-01T00:00:00Z", payeesSha256: "b".repeat(64), frozenAt: "2027-01-01T00:00:00Z",
  lines: [{ position: 1, lineId: "L-1", personId: "p1", candidateTotal: "1.250" }, { position: 2, lineId: "L-2", personId: "p2", candidateTotal: "0.755" }],
  payees: [payee(1), payee(2, { ibanBankCode: "ABKK", iban: "KW00ABKK000000000001234567890" })],
  facts: { formatId: "abk-legacy-xlsx", formatVersion: "legacy-55119d36", serial: 41, effectiveDate: "2027-01-05" }, debitAccount: ACCOUNT, ...over });

test("ABK_LEGACY_FORMAT renders one legacy-named workbook whose count and total are its own, the same bytes each time", async () => {
  assert.deepEqual(APPROVED_DEPLOY_BANK_FILE_FORMATS.map((f) => [f.id, f.version]), [["abk-legacy-xlsx", "legacy-55119d36"]]);
  const a = await renderBankFile(APPROVED_DEPLOY_BANK_FILE_FORMATS, input()), b = await renderBankFile(APPROVED_DEPLOY_BANK_FILE_FORMATS, input());
  assert.equal(a.kind, "rendered");
  assert.deepEqual([a.lineCount, a.candidateTotal, a.files.map((f) => [f.name, f.mediaType])],
    [2, "2.005", [["T41V1.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]]);
  assert.equal(a.files[0].sha256, b.files[0].sha256, "deterministic");
  // A manifest whose total differs from the lines is caught by the boundary, since the format sums the lines itself.
  assert.deepEqual(await renderBankFile([LEGACY_ABK_FORMAT], input({ candidateTotal: "2.000" })), { kind: "hold", code: "format_mismatch" });
});

test("ABK_LEGACY_FORMAT holds, with a code and no data, without what the legacy file needs", async () => {
  const hold = async (over) => LEGACY_ABK_FORMAT.render(input(over));
  for (const debitAccount of [null, "", "099999999900", "09999999990011", "SYNTHETIC0001", " 0999999999001"])
    assert.deepEqual(await hold({ debitAccount }), { kind: "hold", reason: "debit_account_unset" }, String(debitAccount));
  assert.deepEqual(await hold({ currencyCode: "USD" }), { kind: "hold", reason: "currency_not_kwd" });
  // The same rule decides which account the facts can be frozen with.
  for (const account of ["", "099999999900", "09999999990011", "SYNTHETIC0001", " 0999999999001"]) assert.equal(LEGACY_ABK_FORMAT.acceptsDebitAccount(account), false, account);
  assert.equal(LEGACY_ABK_FORMAT.acceptsDebitAccount("0999999999001"), true);
  for (const gap of [{ ibanBankCode: null }, { swiftCode: null }, { abkCode: null }])
    assert.deepEqual(await hold({ payees: [payee(1, gap), payee(2)] }), { kind: "hold", reason: "bank_routing_missing" }, JSON.stringify(gap));
  for (const candidateTotal of ["1.25", "-1.250", "1.2500"])
    assert.deepEqual(await hold({ lines: [{ position: 1, lineId: "L-1", personId: "p1", candidateTotal }, input().lines[1]] }), { kind: "hold", reason: "amount_not_fils" }, candidateTotal);
});
