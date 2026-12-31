import { createHash } from "node:crypto";

/**
 * A-19 bank files: the formatter boundary (docs/parity/bank-file-contract, sections 3, 6 and 7). Pure.
 *
 * A format turns one frozen manifest and its frozen payees into file bytes, or holds. It reads nothing else: no
 * profile, clock or configuration, so the same input always gives the same bytes. `renderBankFile` is the only
 * caller: it refuses any format that is not on the approved list, checks the format's count and total against the
 * manifest, and digests every file itself. The format and version are the ones frozen with the file's facts.
 *
 * This canonical list approves no format. A deploy composes its own approved list (the gateway wiring), which today
 * is the legacy ABK workbook exactly as the legacy export makes it (packages/payroll/src/abk-legacy-format.ts; Khalid,
 * 30 Dec 2026: use the legacy repo's existing logic). With no list passed, every render holds with `format_not_approved`.
 */
export interface BankFileRenderLine { readonly position: number; readonly lineId: string; readonly personId: string; readonly candidateTotal: string }
export interface BankFileRenderPayee {
  readonly position: number; readonly bankId: string; readonly bankName: string;
  /** The bank's routing fields from its catalogue payment details: all four, or all null when it has none. */
  readonly swiftCode: string | null; readonly ibanBankCode: string | null; readonly abkCode: string | null;
  readonly transferType: "local" | "international" | "within_bank" | null;
  readonly iban: string; readonly beneficiaryName: string;
}
export interface BankFileRenderInput {
  readonly batchId: string; readonly transferId: string; readonly transferVersion: number; readonly currencyCode: string;
  readonly lineCount: number; readonly candidateTotal: string; readonly manifestSha256: string; readonly preparedAt: string;
  readonly lines: readonly BankFileRenderLine[];
  readonly payeesSha256: string; readonly frozenAt: string;
  readonly payees: readonly BankFileRenderPayee[];
  /** The file's own facts, frozen once at export prepare: the format it is made in, its serial and effective date. */
  readonly facts: BankFileRenderFacts;
  /**
   * The account StudentHub pays from, from the deploy's secret (never stored, logged or committed), and only when it is
   * the account the file's facts were frozen with; null otherwise. A format that needs it holds without it.
   */
  readonly debitAccount: string | null;
}
export interface BankFileRenderFacts { readonly formatId: string; readonly formatVersion: string; readonly serial: number; readonly effectiveDate: string }
export interface BankFileFormatFile { readonly name: string; readonly mediaType: string; readonly bytes: Uint8Array }
export type BankFileFormatResult =
  | { readonly kind: "rendered"; readonly files: readonly BankFileFormatFile[]; readonly lineCount: number; readonly candidateTotal: string }
  /** The format cannot make this file from this input, for a reason of its own (a missing field, an unsupported currency). */
  | { readonly kind: "hold"; readonly reason: string };
export interface BankFileFormat {
  /** Stable identifier and the provider-issued version it implements; a new version is a new entry, never an edit. */
  readonly id: string; readonly version: string;
  /**
   * For a format that writes the debit account into the file: whether this account is one it can use. Its facts are
   * then frozen only with such an account, and bound to it (the store keeps a fingerprint, never the account).
   */
  readonly acceptsDebitAccount?: (account: string) => boolean;
  render(input: BankFileRenderInput): BankFileFormatResult | Promise<BankFileFormatResult>;
}

/** The canonical approved formats: none. A deploy passes its own list (see the module comment). */
export const APPROVED_BANK_FILE_FORMATS: readonly BankFileFormat[] = Object.freeze([]);

export interface BankFileRenderedFile { readonly name: string; readonly mediaType: string; readonly bytes: Uint8Array; readonly sha256: string }
export type BankFileRender =
  | { readonly kind: "rendered"; readonly formatId: string; readonly formatVersion: string; readonly files: readonly BankFileRenderedFile[];
    readonly lineCount: number; readonly candidateTotal: string }
  | { readonly kind: "hold"; readonly code: "format_not_approved" | "input_mismatch" | "format_failed" | "format_mismatch" }
  | { readonly kind: "hold"; readonly code: "format_hold"; readonly reason: string };

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const MEDIA_TYPE = /^[a-z]+\/[a-z0-9.+-]+(; ?charset=[a-z0-9-]+)?$/u;
const REASON = /^[a-z][a-z0-9_]{0,63}$/u;

/** The input is one manifest with one payee per line, in the same positions 1..n. */
function consistent(input: BankFileRenderInput): boolean {
  return input.lines.length === input.lineCount && input.payees.length === input.lineCount
    && input.lines.every((l, i) => l.position === i + 1) && input.payees.every((p, i) => p.position === i + 1);
}

/** Renders in the format and version frozen in the input's facts, from the formats the deploy approved. */
export async function renderBankFile(formats: readonly BankFileFormat[], input: BankFileRenderInput): Promise<BankFileRender> {
  const format = formats.find((f) => f.id === input.facts.formatId && f.version === input.facts.formatVersion);
  if (!format) return { kind: "hold", code: "format_not_approved" };
  if (!consistent(input)) return { kind: "hold", code: "input_mismatch" };
  let result: BankFileFormatResult;
  try { result = await format.render(input); } catch { return { kind: "hold", code: "format_failed" }; }
  if (result.kind === "hold") return REASON.test(result.reason) ? { kind: "hold", code: "format_hold", reason: result.reason } : { kind: "hold", code: "format_failed" };
  const names = new Set(result.files.map((f) => f.name));
  if (result.lineCount !== input.lineCount || result.candidateTotal !== input.candidateTotal || result.files.length === 0 || names.size !== result.files.length
    || !result.files.every((f) => FILE_NAME.test(f.name) && MEDIA_TYPE.test(f.mediaType) && f.bytes instanceof Uint8Array && f.bytes.length > 0)) {
    return { kind: "hold", code: "format_mismatch" };
  }
  return {
    kind: "rendered", formatId: format.id, formatVersion: format.version, lineCount: result.lineCount, candidateTotal: result.candidateTotal,
    files: result.files.map((f) => ({ name: f.name, mediaType: f.mediaType, bytes: Uint8Array.from(f.bytes), sha256: createHash("sha256").update(f.bytes).digest("hex") })),
  };
}
