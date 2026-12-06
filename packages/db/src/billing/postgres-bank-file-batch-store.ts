import { createHash } from "node:crypto";
import type pg from "pg";
import type { BankResultFileGate } from "./postgres-bank-result-store.js";
import { centralFinanceCompanies, type FinanceTransferDecision } from "./postgres-finance-transfer-reads.js";

/**
 * A-19 bank files, the prepare half of the bank file contract (docs/parity/bank-file-contract, section 6,
 * "Prepare/export local artifact"). Dormant: nothing in the gateway calls it yet.
 *
 * A manifest fixes, once, exactly which lines of one locked transfer a bank file will pay: each line's id,
 * person and amount, in a fixed order, bound to the transfer's version, with a digest over all of it. Lines
 * carry no version of their own; the lock trigger freezes them, and any edit needs the transfer unlocked back
 * to draft, which the void rule below treats as a changed transfer.
 *
 * Not here: a bank format, file bytes, payee bank details (snapshot or current profile is still open, contract
 * section 7), the transfer's status (preparing does not mark it sent), approval, delivery or any provider effect.
 * Rendering a file from a manifest is a later step that adds the format, its version and the content digest.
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
export type BankFileVoid =
  | { readonly kind: "voided"; readonly manifest: BankFileManifest }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "already_voided" | "in_use" | "command_conflict" };

/** The digest's exact input. Version 1; a change of shape is a new version, never an edit. */
export function bankFileManifestDigest(input: { readonly transferId: string; readonly transferVersion: number; readonly currencyCode: string;
  readonly lines: readonly Pick<BankFileManifestLine, "lineId" | "personId" | "candidateTotal">[] }): string {
  const canonical = JSON.stringify({ v: 1, transferId: input.transferId, transferVersion: input.transferVersion, currencyCode: input.currencyCode,
    lines: input.lines.map((l) => [l.lineId, l.personId, l.candidateTotal]) });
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

export class PostgresBankFileBatchStore {
  readonly #pool: pg.Pool;
  readonly #gate: BankResultFileGate;
  readonly #decision: FinanceTransferDecision;
  constructor(pool: pg.Pool, gate: BankResultFileGate, decision: FinanceTransferDecision) {
    this.#pool = pool; this.#gate = gate; this.#decision = decision;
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
      if ((await client.query("SELECT 1 FROM pay_bank_file_batches WHERE void_command_id = $1 OR command_id = $1", [commandId])).rowCount) return { kind: "refused", code: "command_conflict" };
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
