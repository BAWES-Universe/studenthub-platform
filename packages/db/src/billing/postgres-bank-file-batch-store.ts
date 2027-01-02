import { createHash, scrypt } from "node:crypto";
import type pg from "pg";
import { APPROVED_BANK_FILE_FORMATS, renderBankFile, type BankFileFormat, type BankFileRender, type BankFileRenderFacts, type BankFileRenderInput,
  type BankFileRenderPayee } from "@studenthub/pay-contracts";
import type { BankResultFileGate } from "./postgres-bank-result-store.js";
import { centralFinanceCompanies, type FinanceTransferDecision } from "./postgres-finance-transfer-reads.js";

/**
 * A-19 bank files, the prepare half of the bank file contract (docs/parity/bank-file-contract, section 6,
 * "Prepare/export local artifact"). Finance's page reads `summaries` only; nothing in the gateway writes yet.
 *
 * A manifest fixes, once, exactly which lines of one locked transfer a bank file will pay: each line's id,
 * person and amount, in a fixed order, bound to the transfer's version, with a digest over all of it. Lines
 * carry no version of their own; the lock trigger freezes them, and any edit needs the transfer unlocked back
 * to draft, which the void rule below treats as a changed transfer.
 *
 * Once prepared, the manifest's payees are frozen, once and all together (`freezePayees`): each line's person's own
 * bank details and the bank's catalogue entry as they stand, with a digest. A file is rendered from the manifest and
 * that snapshot only, never from a profile as it is later.
 *
 * Then the file's own facts are frozen once (`freezeFacts`): the approved format and version it is made in, a serial
 * unique across all bank files, and the effective date Finance chose. `render` renders from the manifest, payees and
 * facts only, with the canonical approved formats, so it reads no clock, counter or configuration.
 *
 * Not here: which formats are approved (the deploy passes its list; with none, every facts freeze and render holds),
 * the debit account (the caller hands it to render from the deploy's secret), stored file bytes, the transfer's status (preparing does not mark it
 * sent), approval, delivery or any provider effect.
 *
 * Access is exactly A-18's: the central finance gate, then the per-company rule. Anyone else, and a transfer or
 * manifest they may not see, reads as not found. A command id makes each prepare and void safe to repeat.
 */
export interface BankFileManifestLine { readonly position: number; readonly lineId: string; readonly personId: string; readonly candidateTotal: string }
/**
 * Everything but `voided` is the immutable prepare receipt: written once, the same on every read and replay.
 * `voided` is the manifest's present status, null until its single void; a replayed prepare reports it too.
 */
export interface BankFileManifest {
  readonly batchId: string; readonly transferId: string; readonly transferVersion: number; readonly currencyCode: string;
  readonly lineCount: number; readonly candidateTotal: string; readonly manifestSha256: string;
  readonly preparedBy: string; readonly preparedAt: string;
  readonly voided: { readonly reason: BankFileVoidReason; readonly by: string; readonly at: string } | null;
  readonly lines: readonly BankFileManifestLine[];
}
export type BankFileVoidReason = "transfer_changed" | "prepared_in_error";
export type BankFilePrepare =
  | { readonly kind: "prepared"; readonly manifest: BankFileManifest }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "not_locked" | "version_changed" | "no_lines" | "command_conflict" }
  | { readonly kind: "refused"; readonly code: "already_prepared"; readonly batchId: string };
/** A manifest's frozen payees, one per line in the manifest's positions. Written once; never changes. */
export interface BankFilePayees {
  readonly batchId: string; readonly payeeCount: number; readonly payeesSha256: string; readonly frozenBy: string; readonly frozenAt: string;
  readonly payees: readonly BankFileRenderPayee[];
}
export type BankFileFreeze =
  | { readonly kind: "frozen"; readonly payees: BankFilePayees }
  /** Lines whose person has no bank details yet, by manifest position: nothing is frozen until every line has a payee. */
  | { readonly kind: "held"; readonly code: "payee_missing"; readonly positions: readonly number[] }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "voided" | "transfer_changed" | "already_frozen" | "command_conflict" };
/** A file's frozen facts. Written once; never changes. */
export interface BankFileFacts extends BankFileRenderFacts { readonly batchId: string; readonly frozenBy: string; readonly frozenAt: string }
export type BankFileFactsFreeze =
  | { readonly kind: "frozen"; readonly facts: BankFileFacts }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "voided" | "transfer_changed" | "not_frozen" | "format_not_approved"
    | "date_passed" | "already_frozen" | "command_conflict" | "debit_account_unset" };
export type BankFileRenderReady =
  | { readonly kind: "ready"; readonly input: BankFileRenderInput }
  | { readonly kind: "refused"; readonly code: "not_found" | "voided" | "transfer_changed" | "not_frozen" | "facts_missing" };
export type BankFileVoid =
  | { readonly kind: "voided"; readonly manifest: BankFileManifest }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "already_voided" | "in_use" | "command_conflict" };

/**
 * What Finance's page shows of a manifest: its receipt and where it stands, without its lines, people or payees. The
 * payee freeze and the facts appear as their headers only; no account number or name leaves the store here. The
 * line count and digest are the recorded ones: the database fixes the lines, their count and total once prepared,
 * and the digest is checked against the lines wherever the lines themselves are read (`manifest`, `render`).
 */
export interface BankFileManifestSummary {
  readonly batchId: string; readonly transferVersion: number; readonly currencyCode: string; readonly lineCount: number; readonly candidateTotal: string;
  readonly manifestSha256: string; readonly preparedAt: string;
  readonly voided: { readonly reason: BankFileVoidReason; readonly at: string } | null;
  readonly payees: { readonly payeeCount: number; readonly frozenAt: string } | null;
  readonly facts: BankFileRenderFacts | null;
}
/**
 * One page of a transfer's manifests, newest first. `transferDeleted`: the transfer was deleted; its manifests stay as
 * history. `next`: the batch id to continue after for the next, older page; null when none is left.
 */
export interface BankFileManifestSummaryPage {
  readonly transferDeleted: boolean; readonly manifests: readonly BankFileManifestSummary[]; readonly next: string | null;
}
/** Manifests on one page of Finance's view. */
export const BANK_FILE_SUMMARY_PAGE_SIZE = 20;

/** The digest's exact input. Version 1; a change of shape is a new version, never an edit. */
export function bankFileManifestDigest(input: { readonly transferId: string; readonly transferVersion: number; readonly currencyCode: string;
  readonly lines: readonly Pick<BankFileManifestLine, "lineId" | "personId" | "candidateTotal">[] }): string {
  const canonical = JSON.stringify({ v: 1, transferId: input.transferId, transferVersion: input.transferVersion, currencyCode: input.currencyCode,
    lines: input.lines.map((l) => [l.lineId, l.personId, l.candidateTotal]) });
  return createHash("sha256").update(canonical).digest("hex");
}

/** The payee digest's exact input. Version 1, bound to the manifest's own digest. */
export function bankFilePayeesDigest(input: { readonly batchId: string; readonly manifestSha256: string; readonly payees: readonly BankFileRenderPayee[] }): string {
  const canonical = JSON.stringify({ v: 1, batchId: input.batchId, manifestSha256: input.manifestSha256,
    payees: input.payees.map((p) => [p.position, p.bankId, p.bankName, p.swiftCode, p.ibanBankCode, p.abkCode, p.transferType, p.iban, p.beneficiaryName]) });
  return createHash("sha256").update(canonical).digest("hex");
}

const TRANSFER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
interface BatchRow {
  id: string; command_id: string; transfer_id: string; transfer_version: number; currency_code: string; line_count: number; candidate_total: string;
  manifest_sha256: string; prepared_by: string; prepared_at: Date; void_command_id: string | null; void_reason: BankFileVoidReason | null;
  voided_by: string | null; voided_at: Date | null;
}
const BATCH = `id, command_id, transfer_id, transfer_version, currency_code, line_count, candidate_total::text AS candidate_total, manifest_sha256,
  prepared_by, prepared_at, void_command_id, void_reason, voided_by, voided_at`;

/** One command id is one command, prepare or void: concurrent uses of an id wait for each other, so the second
 * sees the first's row and replays or conflicts instead of failing on the unique index. */
const reserve = (client: pg.PoolClient, commandId: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 702))", [commandId]);
const frozenWith = async (client: pg.PoolClient, commandId: string) => (await client.query(
  "SELECT 1 FROM pay_bank_file_payee_freezes WHERE command_id = $1 UNION ALL SELECT 1 FROM pay_bank_file_batch_facts WHERE command_id = $1", [commandId])).rowCount !== 0;
interface FactsRow { batch_id: string; command_id: string; format_id: string; format_version: string; serial: number; effective_date: string; frozen_by: string; frozen_at: Date }
const FACTS = "batch_id, command_id, format_id, format_version, serial, effective_date::text AS effective_date, frozen_by, frozen_at";
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
interface FreezeRow { batch_id: string; command_id: string; payee_count: number; payees_sha256: string; frozen_by: string; frozen_at: Date }
/** The banks of a manifest's payees, as the freeze reads them (`$1` is the batch). */
const PAYEE_BANKS = "SELECT bank_id FROM pay_bank_file_payee_source($1) WHERE bank_id IS NOT NULL";
const PAYEE = `position, bank_id::text AS "bankId", bank_name AS "bankName", swift_code AS "swiftCode", iban_bank_code AS "ibanBankCode",
  abk_code AS "abkCode", transfer_type AS "transferType", iban, beneficiary_name AS "beneficiaryName"`;

/**
 * A secret-safe fingerprint of the debit account a file's facts were frozen with: scrypt, salted with the batch id, so
 * the stored value neither gives the account back nor matches across files. Compared, never shown.
 */
async function debitAccountFingerprint(batchId: string, account: string): Promise<string> {
  const key = await new Promise<Buffer>((resolve, reject) => scrypt(account, `studenthub.bank-file.debit-account.v1:${batchId}`, 32,
    { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, derived) => error ? reject(error) : resolve(derived)));
  return `dav1:${key.toString("hex")}`;
}
const facts = (r: FactsRow): BankFileFacts => ({ batchId: r.batch_id, formatId: r.format_id, formatVersion: r.format_version, serial: r.serial,
  effectiveDate: r.effective_date, frozenBy: r.frozen_by, frozenAt: r.frozen_at.toISOString() });

// Finance's summary page. The first page and a continuation are separate statements, so each plans as one range scan
// on pay_bank_file_batches_by_transfer: the continuation's (prepared_at, id) bound is an index condition, never a
// filter over the transfer's whole history. The cursor stays in SQL: its microseconds would not survive a JS Date.
const SUMMARY_SELECT = `SELECT b.id, b.transfer_version, b.currency_code, b.line_count, b.candidate_total::text AS candidate_total, b.manifest_sha256,
    b.prepared_at, b.void_reason, b.voided_at, f.payee_count, f.frozen_at AS payees_frozen_at, x.format_id, x.format_version, x.serial,
    x.effective_date::text AS effective_date
  FROM pay_bank_file_batches b
  LEFT JOIN pay_bank_file_payee_freezes f ON f.batch_id = b.id
  LEFT JOIN pay_bank_file_batch_facts x ON x.batch_id = b.id`;
/** The newest page of a transfer's manifests. Exported for the plan test only. */
const SUMMARY_FIRST = `${SUMMARY_SELECT}
  WHERE b.transfer_id = $1 ORDER BY b.prepared_at DESC, b.id DESC LIMIT $2`;
/** The page after manifest $3 of transfer $1. Exported for the plan test only. */
const SUMMARY_AFTER = `${SUMMARY_SELECT}
  WHERE b.transfer_id = $1 AND (b.prepared_at, b.id) < ((SELECT c.prepared_at FROM pay_bank_file_batches c WHERE c.id = $3 AND c.transfer_id = $1), $3::uuid)
  ORDER BY b.prepared_at DESC, b.id DESC LIMIT $2`;

export class PostgresBankFileBatchStore {
  readonly #pool: pg.Pool;
  readonly #gate: BankResultFileGate;
  readonly #decision: FinanceTransferDecision;
  readonly #formats: readonly BankFileFormat[];
  /** `formats` is the canonical approved list; tests alone pass another, to prove the boundary with a format of their own. */
  constructor(pool: pg.Pool, gate: BankResultFileGate, decision: FinanceTransferDecision, formats: readonly BankFileFormat[] = APPROVED_BANK_FILE_FORMATS) {
    this.#pool = pool; this.#gate = gate; this.#decision = decision; this.#formats = formats;
  }

  /**
   * Prepares the manifest of a locked transfer the reader expects at `expectedVersion`. The same command id
   * returns the same manifest; the same id for any other transfer, version or reader is a conflict.
   */
  async prepare(principalId: string, transferId: string, expectedVersion: number, commandId: string): Promise<BankFilePrepare> {
    if (!principalId?.trim() || !TRANSFER_ID.test(transferId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !UUID.test(commandId)) {
      return { kind: "refused", code: "invalid_input" };
    }
    return this.#transaction(async (client): Promise<BankFilePrepare> => {
      await reserve(client, commandId);
      // A deleted transfer is still found here, so a prepare that already happened replays after the delete.
      const t = (await client.query<{ company_id: string; status: string; version: number; currency_code: string; deleted: boolean }>(
        "SELECT company_id, status, version, currency_code, deleted FROM pay_transfers WHERE id = $1 FOR UPDATE", [transferId])).rows[0];
      if (!t || !await this.#sees(client, principalId, t.company_id)) return { kind: "refused", code: "not_found" };
      const replay = (await client.query<BatchRow>(`SELECT ${BATCH} FROM pay_bank_file_batches WHERE command_id = $1 OR void_command_id = $1`, [commandId])).rows[0];
      if (replay) {
        return replay.command_id === commandId && replay.transfer_id === transferId && replay.transfer_version === expectedVersion && replay.prepared_by === principalId
          ? { kind: "prepared", manifest: await this.#manifest(client, replay) } : { kind: "refused", code: "command_conflict" };
      }
      if (await frozenWith(client, commandId)) return { kind: "refused", code: "command_conflict" };
      if (t.deleted) return { kind: "refused", code: "not_found" };
      if (t.status !== "locked") return { kind: "refused", code: "not_locked" };
      if (t.version !== expectedVersion) return { kind: "refused", code: "version_changed" };
      const live = (await client.query<{ id: string }>("SELECT id FROM pay_bank_file_batches WHERE transfer_id = $1 AND voided_at IS NULL", [transferId])).rows[0];
      if (live) return { kind: "refused", code: "already_prepared", batchId: live.id };
      const lines = (await client.query<{ lineId: string; personId: string; candidateTotal: string }>(
        `SELECT id AS "lineId", person_id AS "personId", candidate_total::text AS "candidateTotal"
         FROM pay_transfer_lines WHERE transfer_id = $1 ORDER BY id COLLATE "C"`, [transferId])).rows;
      if (lines.length === 0) return { kind: "refused", code: "no_lines" };
      const digest = bankFileManifestDigest({ transferId, transferVersion: t.version, currencyCode: t.currency_code, lines });
      const batch = (await client.query<BatchRow>(`INSERT INTO pay_bank_file_batches(id, command_id, transfer_id, transfer_version, currency_code, line_count,
          candidate_total, manifest_sha256, prepared_by)
        SELECT gen_random_uuid(), $1, $2, $3, $4, count(*), sum(candidate_total), $5, $6 FROM pay_transfer_lines WHERE transfer_id = $2
        RETURNING ${BATCH}`, [commandId, transferId, t.version, t.currency_code, digest, principalId])).rows[0]!;
      await client.query(`INSERT INTO pay_bank_file_batch_lines(batch_id, position, line_id, person_id, candidate_total)
        SELECT $1, ordinality, line_id, person_id, amount::numeric FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS l(line_id, person_id, amount)`,
        [batch.id, lines.map((l) => l.lineId), lines.map((l) => l.personId), lines.map((l) => l.candidateTotal)]);
      return { kind: "prepared", manifest: await this.#manifest(client, batch) };
    });
  }

  /**
   * Voids a live manifest: `transfer_changed` once its transfer went back to draft (or was deleted) after it
   * was prepared, `prepared_in_error` while the transfer is still locked at the bound version. A manifest whose
   * transfer has moved on to the bank (sent, paying, complete) without an unlock is in use and stays.
   */
  async void(principalId: string, batchId: string, commandId: string): Promise<BankFileVoid> {
    if (!principalId?.trim() || !UUID.test(batchId) || !UUID.test(commandId)) return { kind: "refused", code: "invalid_input" };
    return this.#transaction(async (client): Promise<BankFileVoid> => {
      await reserve(client, commandId);
      const found = await this.#visible(client, principalId, batchId, true);
      if (!found) return { kind: "refused", code: "not_found" };
      const { batch, transfer } = found;
      if (batch.voided_at) {
        return batch.void_command_id === commandId && batch.voided_by === principalId
          ? { kind: "voided", manifest: await this.#manifest(client, batch) } : { kind: "refused", code: "already_voided" };
      }
      if ((await client.query("SELECT 1 FROM pay_bank_file_batches WHERE void_command_id = $1 OR command_id = $1", [commandId])).rowCount
        || await frozenWith(client, commandId)) return { kind: "refused", code: "command_conflict" };
      const unlocked = transfer.deleted || (await client.query(
        "SELECT 1 FROM pay_transfer_lifecycle_history WHERE transfer_id = $1 AND to_status = 'draft' AND source_version >= $2",
        [batch.transfer_id, batch.transfer_version])).rowCount !== 0;
      const reason: BankFileVoidReason | null = unlocked ? "transfer_changed"
        : transfer.status === "locked" && transfer.version === batch.transfer_version ? "prepared_in_error" : null;
      if (!reason) return { kind: "refused", code: "in_use" };
      const voided = (await client.query<BatchRow>(`UPDATE pay_bank_file_batches SET void_command_id = $2, void_reason = $3, voided_by = $4, voided_at = clock_timestamp()
        WHERE id = $1 RETURNING ${BATCH}`, [batchId, commandId, reason, principalId])).rows[0]!;
      return { kind: "voided", manifest: await this.#manifest(client, voided) };
    });
  }

  /**
   * Freezes a live manifest's payees while its transfer is still locked at the manifest's version: every line's
   * person's bank details as they stand, or nothing, held with the positions that have none. The same command id
   * returns the same snapshot; a command id used for anything else is a conflict.
   */
  async freezePayees(principalId: string, batchId: string, commandId: string): Promise<BankFileFreeze> {
    if (!principalId?.trim() || !UUID.test(batchId) || !UUID.test(commandId)) return { kind: "refused", code: "invalid_input" };
    return this.#transaction(async (client): Promise<BankFileFreeze> => {
      await reserve(client, commandId);
      const found = await this.#visible(client, principalId, batchId, true);
      if (!found) return { kind: "refused", code: "not_found" };
      const { batch, transfer } = found;
      const replay = (await client.query<FreezeRow>("SELECT * FROM pay_bank_file_payee_freezes WHERE command_id = $1", [commandId])).rows[0];
      if (replay) {
        return replay.batch_id === batchId && replay.frozen_by === principalId
          ? { kind: "frozen", payees: await this.#payees(client, batch, replay) } : { kind: "refused", code: "command_conflict" };
      }
      if ((await client.query("SELECT 1 FROM pay_bank_file_batches WHERE command_id = $1 OR void_command_id = $1", [commandId])).rowCount
        || (await client.query("SELECT 1 FROM pay_bank_file_batch_facts WHERE command_id = $1", [commandId])).rowCount) {
        return { kind: "refused", code: "command_conflict" };
      }
      if ((await client.query("SELECT 1 FROM pay_bank_file_payee_freezes WHERE batch_id = $1", [batchId])).rowCount) return { kind: "refused", code: "already_frozen" };
      if (batch.voided_at) return { kind: "refused", code: "voided" };
      if (!this.#current(batch, transfer)) return { kind: "refused", code: "transfer_changed" };
      // Each person's bank details stay as read until commit, so the database's check sees the same values.
      await client.query("SELECT pay_bank_file_lock_payees($1)", [batchId]);
      // So do their banks' catalogue names and existing payment details, which operator admins can edit: an edit to those
      // rows waits for the freeze to commit, or the freeze waits for the edit and copies what it wrote. A bank's first
      // payment details have no row to lock yet. One committed before the source read below is copied, and one committed
      // after 0703's guard has checked a payee row is not seen. Only one committed between the two, and only if it makes
      // the values differ, makes the guard refuse the freeze, which rolls back whole and can be retried.
      await client.query(`SELECT 1 FROM catalogue_items WHERE id IN (${PAYEE_BANKS}) ORDER BY id FOR SHARE`, [batchId]);
      await client.query(`SELECT 1 FROM catalogue_bank_payment_details WHERE bank_id IN (${PAYEE_BANKS}) ORDER BY bank_id FOR SHARE`, [batchId]);
      const source = (await client.query<Omit<BankFileRenderPayee, "iban"> & { iban: string | null }>(`SELECT ${PAYEE} FROM pay_bank_file_payee_source($1)`, [batchId])).rows;
      const missing = source.filter((p) => p.iban === null).map((p) => p.position);
      if (missing.length) return { kind: "held", code: "payee_missing", positions: missing };
      const payees = source as BankFileRenderPayee[];
      const digest = bankFilePayeesDigest({ batchId, manifestSha256: batch.manifest_sha256, payees });
      const freeze = (await client.query<FreezeRow>(`INSERT INTO pay_bank_file_payee_freezes(batch_id, command_id, payee_count, payees_sha256, frozen_by)
        VALUES ($1, $2, $3, $4, $5) RETURNING *`, [batchId, commandId, payees.length, digest, principalId])).rows[0]!;
      await client.query(`INSERT INTO pay_bank_file_payees(batch_id, position, bank_id, bank_name, swift_code, iban_bank_code, abk_code, transfer_type, iban, beneficiary_name)
        SELECT $1, * FROM unnest($2::int[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])`,
      [batchId, ...(["position", "bankId", "bankName", "swiftCode", "ibanBankCode", "abkCode", "transferType", "iban", "beneficiaryName"] as const)
        .map((k) => payees.map((p) => p[k]))]);
      return { kind: "frozen", payees: await this.#payees(client, batch, freeze) };
    });
  }

  /** A manifest's frozen payees; null when not frozen, missing or not the reader's to see. */
  async payees(principalId: string, batchId: string): Promise<BankFilePayees | null> {
    if (!principalId?.trim() || !UUID.test(batchId)) return null;
    return this.#transaction(async (client) => {
      const found = await this.#visible(client, principalId, batchId, false);
      if (!found) return null;
      const freeze = (await client.query<FreezeRow>("SELECT * FROM pay_bank_file_payee_freezes WHERE batch_id = $1", [batchId])).rows[0];
      return freeze ? this.#payees(client, found.batch, freeze) : null;
    });
  }

  /**
   * Freezes a file's facts once its payees are frozen, while its manifest is live and its transfer still locked at the
   * manifest's version: an approved format and version, the next serial, and an effective date no earlier than today in
   * Kuwait. While no format is approved this always refuses with `format_not_approved`. The same command id returns
   * the same facts; the same id for other facts, another manifest or another reader is a conflict.
   */
  async freezeFacts(principalId: string, batchId: string, chosen: { readonly formatId: string; readonly formatVersion: string; readonly effectiveDate: string },
    commandId: string, debitAccount: string | null = null): Promise<BankFileFactsFreeze> {
    if (!principalId?.trim() || !UUID.test(batchId) || !UUID.test(commandId) || typeof chosen?.formatId !== "string" || typeof chosen.formatVersion !== "string"
      || !DATE.test(chosen.effectiveDate ?? "") || Number.isNaN(Date.parse(`${chosen.effectiveDate}T00:00:00Z`))
      || new Date(`${chosen.effectiveDate}T00:00:00Z`).toISOString().slice(0, 10) !== chosen.effectiveDate) {
      return { kind: "refused", code: "invalid_input" };
    }
    return this.#transaction(async (client): Promise<BankFileFactsFreeze> => {
      await reserve(client, commandId);
      const found = await this.#visible(client, principalId, batchId, true);
      if (!found) return { kind: "refused", code: "not_found" };
      const { batch, transfer } = found;
      const replay = (await client.query<FactsRow>(`SELECT ${FACTS} FROM pay_bank_file_batch_facts WHERE command_id = $1`, [commandId])).rows[0];
      if (replay) {
        return replay.batch_id === batchId && replay.frozen_by === principalId && replay.format_id === chosen.formatId
          && replay.format_version === chosen.formatVersion && replay.effective_date === chosen.effectiveDate
          ? { kind: "frozen", facts: facts(replay) } : { kind: "refused", code: "command_conflict" };
      }
      if ((await client.query("SELECT 1 FROM pay_bank_file_batches WHERE command_id = $1 OR void_command_id = $1", [commandId])).rowCount
        || (await client.query("SELECT 1 FROM pay_bank_file_payee_freezes WHERE command_id = $1", [commandId])).rowCount) {
        return { kind: "refused", code: "command_conflict" };
      }
      if ((await client.query("SELECT 1 FROM pay_bank_file_batch_facts WHERE batch_id = $1", [batchId])).rowCount) return { kind: "refused", code: "already_frozen" };
      if (batch.voided_at) return { kind: "refused", code: "voided" };
      if (!this.#current(batch, transfer)) return { kind: "refused", code: "transfer_changed" };
      if (!(await client.query("SELECT 1 FROM pay_bank_file_payee_freezes WHERE batch_id = $1", [batchId])).rowCount) return { kind: "refused", code: "not_frozen" };
      const format = this.#formats.find((f) => f.id === chosen.formatId && f.version === chosen.formatVersion);
      if (!format) return { kind: "refused", code: "format_not_approved" };
      // A format that writes the debit account into the file is frozen with the deploy's account, and bound to it.
      if (format.acceptsDebitAccount && (debitAccount === null || !format.acceptsDebitAccount(debitAccount))) return { kind: "refused", code: "debit_account_unset" };
      const fingerprint = format.acceptsDebitAccount ? await debitAccountFingerprint(batchId, debitAccount!) : null;
      // One serial at a time across all bank files: the next is allocated under the mutex the database also takes. The
      // date is checked after the wait, so a wait that crosses midnight in Kuwait is refused here, not by the guard.
      await client.query("SELECT pay_bank_file_serial_mutex()");
      if ((await client.query("SELECT $1::date < (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date AS passed", [chosen.effectiveDate])).rows[0].passed) {
        return { kind: "refused", code: "date_passed" };
      }
      const row = (await client.query<FactsRow>(`INSERT INTO pay_bank_file_batch_facts(batch_id, command_id, format_id, format_version, serial, effective_date, frozen_by, debit_account_fingerprint)
        SELECT $1, $2, $3, $4, COALESCE(max(serial), 0) + 1, $5, $6, $7 FROM pay_bank_file_batch_facts RETURNING ${FACTS}`,
      [batchId, commandId, chosen.formatId, chosen.formatVersion, chosen.effectiveDate, principalId, fingerprint])).rows[0]!;
      return { kind: "frozen", facts: facts(row) };
    });
  }

  /** A file's frozen facts; null when not frozen, missing or not the reader's to see. */
  async facts(principalId: string, batchId: string): Promise<BankFileFacts | null> {
    if (!principalId?.trim() || !UUID.test(batchId)) return null;
    return this.#transaction(async (client) => {
      if (!await this.#visible(client, principalId, batchId, false)) return null;
      const row = (await client.query<FactsRow>(`SELECT ${FACTS} FROM pay_bank_file_batch_facts WHERE batch_id = $1`, [batchId])).rows[0];
      return row ? facts(row) : null;
    });
  }

  /**
   * Renders a file in its frozen format with the canonical approved formats, or holds. Reads the manifest, payees and
   * facts only, and only while the manifest is live and its transfer still locked at the manifest's version. Nothing is
   * stored: the bytes are returned to the caller, and with no format approved there are none.
   */
  async render(principalId: string, batchId: string, debitAccount: string | null = null): Promise<BankFileRender | Extract<BankFileRenderReady, { kind: "refused" }>> {
    const ready = await this.#renderInput(principalId, batchId);
    if (ready.kind !== "ready") return ready;
    // The debit account is the caller's (the deploy's secret), handed to the format only when it is the account the facts
    // were frozen with. With another, the file holds: its bytes never change under its serial. Never stored or returned.
    const bound = ready.fingerprint;
    // A value the frozen format would not take is no account at all (unset), checked before the fingerprint, so only a
    // different valid account reads as changed.
    const frozen = this.#formats.find((f) => f.id === ready.input.facts.formatId && f.version === ready.input.facts.formatVersion);
    if (bound !== null && frozen?.acceptsDebitAccount && (debitAccount === null || !frozen.acceptsDebitAccount(debitAccount))) {
      return { kind: "hold", code: "format_hold", reason: "debit_account_unset" };
    }
    if (bound !== null && debitAccount !== null && await debitAccountFingerprint(batchId, debitAccount) !== bound) {
      return { kind: "hold", code: "format_hold", reason: "debit_account_changed" };
    }
    return renderBankFile(this.#formats, { ...ready.input, debitAccount: bound === null ? null : debitAccount });
  }

  /**
   * What a format renders: the live manifest, its frozen payees and the file's frozen facts, while the transfer is
   * still locked at the manifest's version. Reads no profile, clock or configuration.
   */
  async renderInput(principalId: string, batchId: string): Promise<BankFileRenderReady> {
    const ready = await this.#renderInput(principalId, batchId);
    return ready.kind === "ready" ? { kind: "ready", input: ready.input } : ready;
  }

  async #renderInput(principalId: string, batchId: string): Promise<Extract<BankFileRenderReady, { kind: "refused" }> | { kind: "ready"; input: BankFileRenderInput; fingerprint: string | null }> {
    if (!principalId?.trim() || !UUID.test(batchId)) return { kind: "refused", code: "not_found" };
    return this.#transaction(async (client) => {
      const found = await this.#visible(client, principalId, batchId, true);
      if (!found) return { kind: "refused", code: "not_found" };
      const { batch, transfer } = found;
      if (batch.voided_at) return { kind: "refused", code: "voided" };
      if (!this.#current(batch, transfer)) return { kind: "refused", code: "transfer_changed" };
      const freeze = (await client.query<FreezeRow>("SELECT * FROM pay_bank_file_payee_freezes WHERE batch_id = $1", [batchId])).rows[0];
      if (!freeze) return { kind: "refused", code: "not_frozen" };
      const f = (await client.query<FactsRow & { debit_account_fingerprint: string | null }>(`SELECT ${FACTS}, debit_account_fingerprint FROM pay_bank_file_batch_facts WHERE batch_id = $1`, [batchId])).rows[0];
      if (!f) return { kind: "refused", code: "facts_missing" };
      const m = await this.#manifest(client, batch);
      const p = await this.#payees(client, batch, freeze);
      return { kind: "ready", input: {
        batchId: m.batchId, transferId: m.transferId, transferVersion: m.transferVersion, currencyCode: m.currencyCode, lineCount: m.lineCount,
        candidateTotal: m.candidateTotal, manifestSha256: m.manifestSha256, preparedAt: m.preparedAt, lines: m.lines,
        payeesSha256: p.payeesSha256, frozenAt: p.frozenAt, payees: p.payees,
        facts: { formatId: f.format_id, formatVersion: f.format_version, serial: f.serial, effectiveDate: f.effective_date }, debitAccount: null,
      }, fingerprint: f.debit_account_fingerprint };
    });
  }

  /** The transfer is still locked at the manifest's version: every transition bumps the version, so one unlocked and
   * locked again since is at another. */
  #current(batch: BatchRow, transfer: { status: string; version: number; deleted: boolean }): boolean {
    return !transfer.deleted && transfer.status === "locked" && transfer.version === batch.transfer_version;
  }

  async #payees(client: pg.PoolClient, b: BatchRow, f: FreezeRow): Promise<BankFilePayees> {
    const payees = (await client.query<BankFileRenderPayee>(`SELECT ${PAYEE} FROM pay_bank_file_payees WHERE batch_id = $1 ORDER BY position`, [b.id])).rows;
    if (bankFilePayeesDigest({ batchId: b.id, manifestSha256: b.manifest_sha256, payees }) !== f.payees_sha256) {
      throw new Error("bank file payee digest does not match its payees");
    }
    return { batchId: b.id, payeeCount: f.payee_count, payeesSha256: f.payees_sha256, frozenBy: f.frozen_by, frozenAt: f.frozen_at.toISOString(), payees };
  }

  /** One manifest with its lines; null when missing or not the reader's to see. */
  async manifest(principalId: string, batchId: string): Promise<BankFileManifest | null> {
    if (!principalId?.trim() || !UUID.test(batchId)) return null;
    return this.#transaction(async (client) => {
      const found = await this.#visible(client, principalId, batchId, false);
      return found ? this.#manifest(client, found.batch) : null;
    });
  }

  /** Every manifest of a transfer, newest first, live or voided; null when the transfer is missing or not the reader's to see.
   * A deleted transfer's manifests stay listed, as `manifest` still reads them, so a live one can be found and voided. */
  async manifests(principalId: string, transferId: string): Promise<readonly BankFileManifest[] | null> {
    if (!principalId?.trim() || !TRANSFER_ID.test(transferId)) return null;
    return this.#transaction(async (client) => {
      const t = (await client.query<{ company_id: string }>("SELECT company_id FROM pay_transfers WHERE id = $1", [transferId])).rows[0];
      if (!t || !await this.#sees(client, principalId, t.company_id)) return null;
      const rows = (await client.query<BatchRow>(`SELECT ${BATCH} FROM pay_bank_file_batches WHERE transfer_id = $1 ORDER BY prepared_at DESC, id DESC`, [transferId])).rows;
      const out: BankFileManifest[] = [];
      for (const row of rows) out.push(await this.#manifest(client, row));
      return out;
    });
  }

  /**
   * One page of a transfer's manifests as Finance's page shows them, newest first, `BANK_FILE_SUMMARY_PAGE_SIZE` a page,
   * continuing after the manifest `after` (a batch id of this transfer from a previous page's `next`); null when the
   * transfer is missing or not the reader's to see, or `after` is not one of its manifests. Each page is an index range
   * scan from its cursor on `(prepared_at, id)`, so no page skips rows, and a manifest prepared while Finance pages
   * through is newer than every cursor: it never shifts, repeats or hides an older one. A deleted transfer's manifests are still shown, as
   * history, and say so; A-18's lists leave deleted transfers out, and this read is reached by the transfer's own id.
   * The transfer and the page are read in one snapshot, so a summary never mixes two states.
   */
  async summaries(principalId: string, transferId: string, after?: string): Promise<BankFileManifestSummaryPage | null> {
    if (!principalId?.trim() || !TRANSFER_ID.test(transferId) || (after !== undefined && !UUID.test(after))) return null;
    return this.#transaction(async (client) => {
      // One snapshot for the transfer and the page. Not READ ONLY: the finance gate locks its own rows FOR SHARE.
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const t = (await client.query<{ company_id: string; deleted: boolean }>("SELECT company_id, deleted FROM pay_transfers WHERE id = $1", [transferId])).rows[0];
      if (!t || !(await this.#sees(client, principalId, t.company_id))) return null;
      // The cursor stays in SQL: its prepared_at has microseconds a JavaScript Date would drop.
      if (after !== undefined && !(await client.query("SELECT 1 FROM pay_bank_file_batches WHERE id = $1 AND transfer_id = $2", [after, transferId])).rowCount) return null;
      const rows = (await client.query<{ id: string; transfer_version: number; currency_code: string; line_count: number; candidate_total: string;
        manifest_sha256: string; prepared_at: Date; void_reason: BankFileVoidReason | null; voided_at: Date | null; payee_count: number | null;
        payees_frozen_at: Date | null; format_id: string | null; format_version: string | null; serial: number | null; effective_date: string | null }>(
        after === undefined ? SUMMARY_FIRST : SUMMARY_AFTER,
        after === undefined ? [transferId, BANK_FILE_SUMMARY_PAGE_SIZE + 1] : [transferId, BANK_FILE_SUMMARY_PAGE_SIZE + 1, after])).rows;
      const manifests = rows.slice(0, BANK_FILE_SUMMARY_PAGE_SIZE).map((r): BankFileManifestSummary => ({
        batchId: r.id, transferVersion: r.transfer_version, currencyCode: r.currency_code, lineCount: r.line_count, candidateTotal: r.candidate_total,
        manifestSha256: r.manifest_sha256, preparedAt: r.prepared_at.toISOString(),
        voided: r.voided_at ? { reason: r.void_reason!, at: r.voided_at.toISOString() } : null,
        payees: r.payees_frozen_at ? { payeeCount: r.payee_count!, frozenAt: r.payees_frozen_at.toISOString() } : null,
        facts: r.format_id ? { formatId: r.format_id, formatVersion: r.format_version!, serial: r.serial!, effectiveDate: r.effective_date! } : null,
      }));
      return { transferDeleted: t.deleted, manifests, next: rows.length > BANK_FILE_SUMMARY_PAGE_SIZE ? manifests[manifests.length - 1]!.batchId : null };
    });
  }

  async #visible(client: pg.PoolClient, principalId: string, batchId: string, lock: boolean) {
    const batch = (await client.query<BatchRow>(`SELECT ${BATCH} FROM pay_bank_file_batches WHERE id = $1`, [batchId])).rows[0];
    if (!batch) return null;
    const transfer = (await client.query<{ company_id: string; status: string; version: number; deleted: boolean }>(
      `SELECT company_id, status, version, deleted FROM pay_transfers WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [batch.transfer_id])).rows[0]!;
    if (!await this.#sees(client, principalId, transfer.company_id)) return null;
    // Read again under the transfer lock, so a void decides on the manifest as it stands.
    const current = lock ? (await client.query<BatchRow>(`SELECT ${BATCH} FROM pay_bank_file_batches WHERE id = $1`, [batchId])).rows[0]! : batch;
    return { batch: current, transfer };
  }

  async #sees(client: pg.PoolClient, principalId: string, companyId: string): Promise<boolean> {
    const companies = await centralFinanceCompanies(client, this.#gate, this.#decision, principalId, `SELECT ${client.escapeLiteral(companyId)}`);
    return companies !== null && companies.includes(companyId);
  }

  async #manifest(client: pg.PoolClient, b: BatchRow): Promise<BankFileManifest> {
    const lines = (await client.query<BankFileManifestLine>(`SELECT position, line_id AS "lineId", person_id AS "personId", candidate_total::text AS "candidateTotal"
      FROM pay_bank_file_batch_lines WHERE batch_id = $1 ORDER BY position`, [b.id])).rows;
    // The database holds membership, order, count and total; the digest is checked here, where it is made, so a
    // manifest whose recorded digest is not its content is never returned.
    if (bankFileManifestDigest({ transferId: b.transfer_id, transferVersion: b.transfer_version, currencyCode: b.currency_code, lines }) !== b.manifest_sha256) {
      throw new Error("bank file manifest digest does not match its lines");
    }
    return {
      batchId: b.id, transferId: b.transfer_id, transferVersion: b.transfer_version, currencyCode: b.currency_code, lineCount: b.line_count,
      candidateTotal: b.candidate_total, manifestSha256: b.manifest_sha256, preparedBy: b.prepared_by, preparedAt: b.prepared_at.toISOString(),
      voided: b.voided_at ? { reason: b.void_reason!, by: b.voided_by!, at: b.voided_at.toISOString() } : null, lines,
    };
  }

  async #transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; } finally { client.release(); }
  }
}
