import pg from "pg";
import type { Pool as PgPool, PoolClient, PoolConfig } from "pg";
import type {
  BankPaymentDetails, BankTransferType, CatalogueItem, CatalogueItemInput, CatalogueSortKey, CatalogueStore, CurrencyDetails,
  CatalogueSubmission, CatalogueType, DetailsWriteOptions, SubmittableCatalogueType,
} from "@studenthub/reference-catalogue";
import { catalogueSortKey } from "@studenthub/reference-catalogue";

interface ItemRow {
  id: string; catalogue_type: CatalogueType; name: string; code: string | null;
  status: "active" | "deleted"; created_at: Date; updated_at: Date; deleted_at: Date | null;
}
interface SubmissionRow {
  id: string; catalogue_type: SubmittableCatalogueType; name: string; code: string | null;
  status: "pending" | "approved" | "rejected"; submitted_at: Date;
  moderated_at: Date | null; created_item_id: string | null;
}
interface BankPaymentDetailsRow {
  bank_id: string; swift_code: string; iban_bank_code: string; abk_code: string;
  transfer_type: BankTransferType; updated_at: Date;
}
interface CurrencyDetailsRow { currency_id: string; symbol: string; decimal_places: number; updated_at: Date; }

export class PostgresCatalogueStore implements CatalogueStore {
  readonly #pool: PgPool;
  readonly #ownsPool: boolean;

  constructor(poolOrConfig: PgPool | PoolConfig) {
    this.#pool = poolOrConfig instanceof pg.Pool ? poolOrConfig : new pg.Pool(poolOrConfig);
    this.#ownsPool = !(poolOrConfig instanceof pg.Pool);
  }

  async close(): Promise<void> { if (this.#ownsPool) await this.#pool.end(); }

  async listActive(type: CatalogueType, after: CatalogueSortKey | undefined, limit: number): Promise<readonly CatalogueItem[]> {
    const { rows } = await this.#pool.query<ItemRow>(
      `SELECT id, catalogue_type, name, code, status, created_at, updated_at, deleted_at
       FROM catalogue_items
       WHERE catalogue_type = $1 AND status = 'active'
         AND ($2::text IS NULL OR normalized_name COLLATE "C" > $2::text COLLATE "C"
           OR (normalized_name = $2 AND id > $3::uuid))
       ORDER BY normalized_name COLLATE "C", id LIMIT $4`,
      [type, after?.sortKey ?? null, after?.id ?? null, limit],
    );
    return rows.map(itemFromRow);
  }

  async resolveById(type: CatalogueType, id: string): Promise<CatalogueItem | undefined> {
    const { rows } = await this.#pool.query<ItemRow>(
      `SELECT id, catalogue_type, name, code, status, created_at, updated_at, deleted_at
       FROM catalogue_items WHERE catalogue_type = $1 AND id = $2`, [type, id]);
    return rows[0] && itemFromRow(rows[0]);
  }

  async createItem(input: CatalogueItem & { readonly actorRef: string }): Promise<CatalogueItem> {
    const { rows } = await this.#pool.query<ItemRow>(
      `INSERT INTO catalogue_items
       (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'active',$6,$6,$7,$7)
       RETURNING id, catalogue_type, name, code, status, created_at, updated_at, deleted_at`,
      [input.id, input.type, input.name, catalogueSortKey(input.name), input.code ?? null, input.actorRef, input.createdAt]);
    return itemFromRow(rows[0]!);
  }

  async updateItem(type: CatalogueType, id: string, input: CatalogueItemInput & { readonly actorRef: string; readonly now: string; readonly expectedUpdatedAt?: string }): Promise<CatalogueItem | undefined> {
    // The expected version is compared in the UPDATE itself, at the millisecond the item's updatedAt reports,
    // and every write moves the version on by at least a millisecond, so one version names one state.
    const { rows } = await this.#pool.query<ItemRow>(
      `UPDATE catalogue_items SET name=$3, normalized_name=$4, code=$5, updated_by_ref=$6,
         updated_at=GREATEST($7::timestamptz, date_trunc('milliseconds', updated_at) + interval '1 millisecond')
       WHERE catalogue_type=$1 AND id=$2 AND status='active'
         AND ($8::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = $8::timestamptz)
       RETURNING id, catalogue_type, name, code, status, created_at, updated_at, deleted_at`,
      [type, id, input.name, catalogueSortKey(input.name), input.code ?? null, input.actorRef, input.now, input.expectedUpdatedAt ?? null]);
    return rows[0] && itemFromRow(rows[0]);
  }

  async softDeleteItem(type: CatalogueType, id: string, actorRef: string, now: string, expectedUpdatedAt?: string): Promise<CatalogueItem | undefined> {
    const { rows } = await this.#pool.query<ItemRow>(
      `UPDATE catalogue_items SET status='deleted', deleted_at=$4, updated_by_ref=$3,
         updated_at=GREATEST($4::timestamptz, date_trunc('milliseconds', updated_at) + interval '1 millisecond')
       WHERE catalogue_type=$1 AND id=$2 AND status='active'
         AND ($5::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = $5::timestamptz)
       RETURNING id, catalogue_type, name, code, status, created_at, updated_at, deleted_at`,
      [type, id, actorRef, now, expectedUpdatedAt ?? null]);
    return rows[0] && itemFromRow(rows[0]);
  }

  async readBankPaymentDetails(bankId: string): Promise<BankPaymentDetails | undefined> {
    const { rows } = await this.#pool.query<BankPaymentDetailsRow>(
      `SELECT bank_id,swift_code,iban_bank_code,abk_code,transfer_type,updated_at
       FROM catalogue_bank_payment_details WHERE bank_id=$1`, [bankId]);
    return rows[0] && bankPaymentDetailsFromRow(rows[0]);
  }

  async writeBankPaymentDetails(bankId: string, details: Omit<BankPaymentDetails, "bankId" | "updatedAt"> & { readonly actorRef: string; readonly now: string }, options: DetailsWriteOptions = {}): Promise<BankPaymentDetails | undefined> {
    // With a reviewed version: null writes only when the bank has no details yet, a time only over details still at that
    // version; a write that finds anything else writes nothing. Each write moves the version forward by at least 1 ms.
    const [mode, at] = detailsVersion(options);
    const { rows } = await this.#pool.query<BankPaymentDetailsRow>(
      `INSERT INTO catalogue_bank_payment_details
       (bank_id,swift_code,iban_bank_code,abk_code,transfer_type,created_by_ref,updated_by_ref,created_at,updated_at)
       SELECT id,$2::text,$3::text,$4::text,$5::text,$6::char(64),$6::char(64),$7::timestamptz,$7::timestamptz FROM catalogue_items
       WHERE id=$1 AND catalogue_type='bank' AND status='active'
         AND ($8::text <> 'at' OR EXISTS (SELECT 1 FROM catalogue_bank_payment_details WHERE bank_id=$1))
       FOR SHARE OF catalogue_items
       ON CONFLICT (bank_id) DO UPDATE SET swift_code=EXCLUDED.swift_code,
         iban_bank_code=EXCLUDED.iban_bank_code,abk_code=EXCLUDED.abk_code,
         transfer_type=EXCLUDED.transfer_type,updated_by_ref=EXCLUDED.updated_by_ref,
         updated_at=GREATEST(EXCLUDED.updated_at, date_trunc('milliseconds', catalogue_bank_payment_details.updated_at) + interval '1 millisecond')
       WHERE $8::text = 'any' OR ($8::text = 'at' AND date_trunc('milliseconds', catalogue_bank_payment_details.updated_at) = $9::timestamptz)
       RETURNING bank_id,swift_code,iban_bank_code,abk_code,transfer_type,updated_at`,
      [bankId, details.swiftCode, details.ibanBankCode, details.abkCode, details.transferType, details.actorRef, details.now, mode, at]);
    return rows[0] && bankPaymentDetailsFromRow(rows[0]);
  }

  async readCurrencyDetails(currencyId: string): Promise<CurrencyDetails | undefined> {
    const { rows } = await this.#pool.query<CurrencyDetailsRow>(
      `SELECT currency_id,symbol,decimal_places,updated_at FROM catalogue_currency_details WHERE currency_id=$1`, [currencyId]);
    return rows[0] && currencyDetailsFromRow(rows[0]);
  }

  async writeCurrencyDetails(currencyId: string, details: Omit<CurrencyDetails, "currencyId" | "updatedAt"> & { readonly actorRef: string; readonly now: string }, options: DetailsWriteOptions = {}): Promise<CurrencyDetails | undefined> {
    // The same reviewed-version rule as the bank payment details.
    const [mode, at] = detailsVersion(options);
    const { rows } = await this.#pool.query<CurrencyDetailsRow>(
      `INSERT INTO catalogue_currency_details
       (currency_id,symbol,decimal_places,created_by_ref,updated_by_ref,created_at,updated_at)
       SELECT id,$2::text,$3::smallint,$4::char(64),$4::char(64),$5::timestamptz,$5::timestamptz FROM catalogue_items
       WHERE id=$1 AND catalogue_type='currency' AND status='active'
         AND ($6::text <> 'at' OR EXISTS (SELECT 1 FROM catalogue_currency_details WHERE currency_id=$1))
       FOR SHARE OF catalogue_items
       ON CONFLICT (currency_id) DO UPDATE SET symbol=EXCLUDED.symbol,decimal_places=EXCLUDED.decimal_places,
         updated_by_ref=EXCLUDED.updated_by_ref,
         updated_at=GREATEST(EXCLUDED.updated_at, date_trunc('milliseconds', catalogue_currency_details.updated_at) + interval '1 millisecond')
       WHERE $6::text = 'any' OR ($6::text = 'at' AND date_trunc('milliseconds', catalogue_currency_details.updated_at) = $7::timestamptz)
       RETURNING currency_id,symbol,decimal_places,updated_at`,
      [currencyId, details.symbol, details.decimalPlaces, details.actorRef, details.now, mode, at]);
    return rows[0] && currencyDetailsFromRow(rows[0]);
  }

  async createSubmission(input: CatalogueSubmission & { readonly actorRef: string; readonly orgId: string }): Promise<CatalogueSubmission> {
    const { rows } = await this.#pool.query<SubmissionRow>(
      `INSERT INTO catalogue_submissions
       (id,catalogue_type,name,normalized_name,code,status,submitted_by_ref,organization_id,submitted_at)
       VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8)
       RETURNING id,catalogue_type,name,code,status,submitted_at,moderated_at,created_item_id`,
      [input.id, input.type, input.name, catalogueSortKey(input.name), input.code ?? null, input.actorRef, input.orgId, input.submittedAt]);
    return submissionFromRow(rows[0]!);
  }

  async readSubmission(id: string): Promise<CatalogueSubmission | undefined> {
    const { rows } = await this.#pool.query<SubmissionRow>(
      `SELECT id,catalogue_type,name,code,status,submitted_at,moderated_at,created_item_id
       FROM catalogue_submissions WHERE id=$1`, [id]);
    return rows[0] && submissionFromRow(rows[0]);
  }

  async listSubmissions(status: CatalogueSubmission["status"], type: SubmittableCatalogueType | undefined, after: CatalogueSortKey | undefined, limit: number): Promise<readonly CatalogueSubmission[]> {
    const { rows } = await this.#pool.query<SubmissionRow>(
      `SELECT id,catalogue_type,name,code,status,submitted_at,moderated_at,created_item_id
       FROM catalogue_submissions WHERE status=$1 AND ($2::text IS NULL OR catalogue_type=$2)
         AND ($3::timestamptz IS NULL OR submitted_at > $3::timestamptz
           OR (submitted_at = $3::timestamptz AND id > $4::uuid))
       ORDER BY submitted_at,id LIMIT $5`, [status, type ?? null, after?.sortKey ?? null, after?.id ?? null, limit]);
    return rows.map(submissionFromRow);
  }

  async moderateSubmission(id: string, decision: "approved" | "rejected", actorRef: string, now: string, itemId: string): Promise<CatalogueSubmission | undefined> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<SubmissionRow>(
        `SELECT id,catalogue_type,name,code,status,submitted_at,moderated_at,created_item_id
         FROM catalogue_submissions WHERE id=$1 FOR UPDATE`, [id]);
      const current = selected.rows[0];
      if (!current || current.status !== "pending") { await client.query("ROLLBACK"); return undefined; }
      let createdItemId: string | null = null;
      if (decision === "approved") {
        await insertApprovedItem(client, current, itemId, actorRef, now);
        createdItemId = itemId;
      }
      const { rows } = await client.query<SubmissionRow>(
        `UPDATE catalogue_submissions SET status=$2, moderated_by_ref=$3, moderated_at=$4, created_item_id=$5
         WHERE id=$1 AND status='pending'
         RETURNING id,catalogue_type,name,code,status,submitted_at,moderated_at,created_item_id`,
        [id, decision, actorRef, now, createdItemId]);
      await client.query("COMMIT");
      return rows[0] && submissionFromRow(rows[0]);
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original */ }
      throw error;
    } finally { client.release(); }
  }
}

async function insertApprovedItem(client: PoolClient, submission: SubmissionRow, id: string, actorRef: string, now: string): Promise<void> {
  await client.query(
    `INSERT INTO catalogue_items
     (id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'active',$6,$6,$7,$7)`,
    [id, submission.catalogue_type, submission.name, catalogueSortKey(submission.name), submission.code, actorRef, now]);
}

function itemFromRow(row: ItemRow): CatalogueItem {
  return { id: row.id, type: row.catalogue_type, name: row.name, ...(row.code === null ? {} : { code: row.code }),
    status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    ...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at.toISOString() }) };
}
function submissionFromRow(row: SubmissionRow): CatalogueSubmission {
  return { id: row.id, type: row.catalogue_type, name: row.name, ...(row.code === null ? {} : { code: row.code }),
    status: row.status, submittedAt: row.submitted_at.toISOString(),
    ...(row.moderated_at === null ? {} : { moderatedAt: row.moderated_at.toISOString() }),
    ...(row.created_item_id === null ? {} : { createdItemId: row.created_item_id }) };
}
/** 'any' writes as before; 'none' only when no details exist; 'at' only over details at that version. */
function detailsVersion(options: DetailsWriteOptions): readonly ["any" | "none" | "at", string | null] {
  if (!("expectedUpdatedAt" in options) || options.expectedUpdatedAt === undefined) return ["any", null];
  return options.expectedUpdatedAt === null ? ["none", null] : ["at", options.expectedUpdatedAt];
}
function bankPaymentDetailsFromRow(row: BankPaymentDetailsRow): BankPaymentDetails {
  return { bankId: row.bank_id, swiftCode: row.swift_code, ibanBankCode: row.iban_bank_code,
    abkCode: row.abk_code, transferType: row.transfer_type, updatedAt: row.updated_at.toISOString() };
}
function currencyDetailsFromRow(row: CurrencyDetailsRow): CurrencyDetails {
  return { currencyId: row.currency_id, symbol: row.symbol, decimalPlaces: Number(row.decimal_places), updatedAt: row.updated_at.toISOString() };
}
