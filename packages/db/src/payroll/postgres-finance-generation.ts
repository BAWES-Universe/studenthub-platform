import { createHash } from "node:crypto";
import type pg from "pg";
import { isCalendarDate } from "@studenthub/pay-contracts";
import { centralFinanceCompanies, type FinanceTransferDecision } from "../billing/postgres-finance-transfer-reads.js";
import type { BankResultFileGate } from "../billing/postgres-bank-result-store.js";
import { PostgresGenerationStore, type LockedGenerationBatch, type LockedGenerationRebuild } from "./postgres-generation-store.js";
import { PostgresPayLinesStore, type PayLineDraft, type PayLineWritePolicy } from "./postgres-pay-lines-store.js";

/**
 * Staff Generate (matrix A-18, legacy staff TransferController Generate) on PostgreSQL: StudentHub finance creates a
 * draft transfer for one company and period, previews the F2 batch, then commits it through the generation store.
 * Who may do it is the A-18 rule: the central finance gate and the per-company settle decision, checked on the
 * writing transaction itself (grants and the company chain FOR SHARE). The batch itself comes from the caller's
 * LockedGenerationRebuild, so this module neither plans nor values pay.
 */
export interface FinanceGenerationCompany { readonly orgId: string; readonly name: string }
export interface FinanceGenerationLine extends PayLineDraft { readonly personName: string; readonly storeName: string }
export interface FinanceGenerationPreview {
  readonly transferId: string; readonly orgId: string; readonly companyName: string;
  readonly periodStart: string; readonly periodEnd: string; readonly currencyCode: string; readonly version: number;
  readonly batchKey: string; readonly revision: string;
  readonly lines: readonly FinanceGenerationLine[];
  readonly totals: LockedGenerationBatch["totals"];
  /**
   * Each hold, with the person it is about when there is one (null for a hold on no one person), and which of their
   * contracts or sessions (`detail`, null when the hold is on the person as a whole), so two holds read apart.
   */
  readonly blocked: readonly (LockedGenerationBatch["blocked"][number] & { readonly personName: string | null; readonly detail: string | null })[];
}
/** `replayed`: this actor already created this draft from this same form (its command and inputs); nothing new was made. */
export type FinanceGenerationCreate = { readonly kind: "created"; readonly transferId: string; readonly replayed: boolean }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_period" | "invalid_command" };
/**
 * The draft's id, from the actor, the form's command id and the form's immutable inputs: the same form sent again
 * (a lost reply, a double click) names the same draft, and a new form (a new command id) a new one. UUID-shaped.
 */
export function generationDraftId(actorId: string, command: string, companyId: string, periodStart: string, periodEnd: string): string {
  const h = createHash("sha256").update(JSON.stringify(["f2-generate-draft-v1", actorId, command, companyId, periodStart, periodEnd, "KWD"])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const COMMAND = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The A-18 write rule on the writer's own client: central finance, and the settle decision for this company. */
export function financeCompanyWritePolicy(gate: BankResultFileGate, decision: FinanceTransferDecision): PayLineWritePolicy {
  return async (client, actorId, companyId) => {
    if (!actorId || !companyId || !await gate(client, actorId)) return false;
    const chain = async () => (await client.query<{ id: string }>(`WITH RECURSIVE chain(id, parent_org_id, depth) AS (
        SELECT id, parent_org_id, 0 FROM organizations WHERE id = $1
        UNION ALL SELECT o.id, o.parent_org_id, c.depth + 1 FROM organizations o JOIN chain c ON o.id = c.parent_org_id WHERE c.depth < 64)
      SELECT id FROM chain ORDER BY depth`, [companyId])).rows.map((row) => row.id);
    const before = await chain();
    await client.query("SELECT id FROM organizations WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE", [before]);
    const grants = (await client.query<{ org_id: string; role: string; scope: string }>(
      "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role, scope FOR SHARE", [actorId])).rows;
    const after = await chain();
    if (after[0] !== companyId || after.length !== before.length || after.some((id, i) => id !== before[i])) return false;
    return decision(grants, companyId, after.slice(1));
  };
}

export class PostgresFinanceGeneration {
  readonly #pool: pg.Pool;
  readonly #gate: BankResultFileGate;
  readonly #decision: FinanceTransferDecision;
  readonly #policy: PayLineWritePolicy;
  readonly #validate: (line: PayLineDraft) => void;
  readonly #lines: PostgresPayLinesStore;
  constructor(pool: pg.Pool, gate: BankResultFileGate, decision: FinanceTransferDecision, validate: (line: PayLineDraft) => void) {
    this.#pool = pool; this.#gate = gate; this.#decision = decision; this.#validate = validate;
    this.#policy = financeCompanyWritePolicy(gate, decision);
    this.#lines = new PostgresPayLinesStore(pool, this.#policy, validate);
  }

  /** Companies the actor may generate for, by name; null when the actor is not central finance. */
  async companies(actorId: string): Promise<readonly FinanceGenerationCompany[] | null> {
    return this.#read(async (client) => {
      const ids = await centralFinanceCompanies(client, this.#gate, this.#decision, actorId, "SELECT id FROM organizations");
      if (!ids) return null;
      return (await client.query<FinanceGenerationCompany>(`SELECT o.id AS "orgId", COALESCE(NULLIF(btrim(p.name_en), ''), o.name) AS name
        FROM organizations o LEFT JOIN organization_profiles p ON p.org_id = o.id WHERE o.id = ANY($1::text[]) ORDER BY name, o.id`, [ids])).rows;
    });
  }

  /**
   * A KWD draft transfer for the company and inclusive period, once per form: `command` is the id the form was given
   * when it was shown. The same actor sending the same form again gets the same draft back (`replayed`), even when the
   * first reply was lost; a new form makes a new draft, even for the same company and period. The pay lines store
   * decides access again, and so does the replay.
   */
  async create(actorId: string, input: { readonly companyId: string; readonly periodStart: string; readonly periodEnd: string; readonly command: string }): Promise<FinanceGenerationCreate> {
    const { companyId, periodStart, periodEnd, command } = input;
    if (![companyId, periodStart, periodEnd].every((v) => typeof v === "string" && v.length > 0)) return { kind: "refused", code: "not_found" };
    if (typeof command !== "string" || !COMMAND.test(command)) return { kind: "refused", code: "invalid_command" };
    // Real calendar days first (2026-13-01 or 2026-02-30 is refused, never thrown on), then their order.
    if (!isCalendarDate(periodStart) || !isCalendarDate(periodEnd) || periodEnd < periodStart) return { kind: "refused", code: "invalid_period" };
    const transferId = generationDraftId(actorId, command, companyId, periodStart, periodEnd);
    try { await this.#lines.create(actorId, { id: transferId, companyId, periodStart, periodEnd, currencyCode: "KWD" }); }
    catch (error) {
      // The store refuses with "forbidden"; an unknown company fails the policy's chain check the same way, so both read as missing.
      if (error instanceof Error && error.message === "forbidden") return { kind: "refused", code: "not_found" };
      // The id exists: this form was sent before. It is this actor's draft of these inputs only if this actor created it.
      if ((error as { code?: string }).code === "23505") return this.#replay(actorId, transferId, input);
      throw error;
    }
    return { kind: "created", transferId, replayed: false };
  }

  async #replay(actorId: string, transferId: string, input: { readonly companyId: string; readonly periodStart: string; readonly periodEnd: string }): Promise<FinanceGenerationCreate> {
    return this.#read(async (client) => {
      if (!await this.#policy(client, actorId, input.companyId)) return { kind: "refused", code: "not_found" };
      const { rows } = await client.query<{ ok: boolean }>(`SELECT t.company_id = $3 AND t.period_start = $4::date AND t.period_end = $5::date AND t.currency_code = 'KWD' AS ok
        FROM pay_transfers t WHERE t.id = $1 AND EXISTS (SELECT 1 FROM pay_line_audit a WHERE a.transfer_id = t.id AND a.operation = 'create_transfer' AND a.actor_id = $2)`,
      [transferId, actorId, input.companyId, input.periodStart, input.periodEnd]);
      return rows[0]?.ok === true ? { kind: "created", transferId, replayed: true } : { kind: "refused", code: "not_found" };
    });
  }

  /**
   * The batch commit would append now, with names for the page. It runs the same rebuild as commit on a transaction
   * that is rolled back, so its key and revision are the ones commit checks, and it writes nothing.
   * Null when the transfer is missing or not the actor's to generate.
   */
  async preview(actorId: string, transferId: string, rebuild: LockedGenerationRebuild): Promise<FinanceGenerationPreview | null> {
    if (!TRANSFER_ID.test(transferId)) return null;
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const t = (await client.query<{ company_id: string; company_name: string; period_start: string; period_end: string; currency_code: string; version: number }>(
        `SELECT t.company_id, COALESCE(NULLIF(btrim(p.name_en), ''), o.name) AS company_name, to_char(t.period_start,'YYYY-MM-DD') AS period_start,
          to_char(t.period_end,'YYYY-MM-DD') AS period_end, t.currency_code, t.version
         FROM pay_transfers t JOIN organizations o ON o.id = t.company_id LEFT JOIN organization_profiles p ON p.org_id = o.id
         WHERE t.id = $1 FOR UPDATE OF t`, [transferId])).rows[0];
      if (!t || !await this.#policy(client, actorId, t.company_id)) return null;
      const batch = await rebuild(client, transferId, "");
      // A hold's key names its person in one of three shapes: a [person, contract, start, end] claim key, a Work lineage
      // root (late or reviewed hours), or the person id itself (old system pay).
      const claimKey = (key: string): readonly unknown[] | null => {
        if (!key.startsWith("[")) return null;
        try { const k: unknown = JSON.parse(key); return Array.isArray(k) && typeof k[0] === "string" ? k : null; } catch { return null; }
      };
      const roots = new Map((await client.query<{ id: string; person: string; day: string }>(
        "SELECT id::text, person_principal_id AS person, to_char(work_date,'YYYY-MM-DD') AS day FROM work_sessions WHERE id::text = ANY($1::text[])",
        [batch.blocked.map((b) => b.key)])).rows.map((r) => [r.id, r]));
      const holder = (key: string): string => (claimKey(key)?.[0] as string | undefined) ?? roots.get(key)?.person ?? key;
      const held = [...new Set(batch.blocked.flatMap((b) => { const c = claimKey(b.key)?.[1]; return typeof c === "string" ? [c] : []; }))];
      const contractOf = new Map((await client.query<{ id: string; start: string; store: string | null }>(
        `SELECT c.id::text, to_char(c.start_date,'YYYY-MM-DD') AS start, s.name AS store FROM pay_contracts c
         LEFT JOIN organization_stores s ON s.id::text = c.store_id WHERE c.id::text = ANY($1::text[])`, [held])).rows.map((r) => [r.id, r]));
      const detail = (key: string): string | null => {
        const contract = claimKey(key)?.[1];
        if (typeof contract === "string") { const c = contractOf.get(contract); return c ? `contract from ${c.start}${c.store ? ` at ${c.store}` : ""}` : null; }
        const root = roots.get(key);
        return root ? `session on ${root.day}` : null;
      };
      const names = new Map((await client.query<{ id: string; name: string }>(
        `SELECT pr.id, COALESCE(NULLIF(btrim(pp.display_name), ''), NULLIF(btrim(pr.display_name), ''), pr.id) AS name
         FROM principals pr LEFT JOIN person_profiles pp ON pp.principal_id = pr.id WHERE pr.id = ANY($1::text[])`,
        [[...new Set([...batch.lines.map((l) => l.personId), ...batch.blocked.map((b) => holder(b.key))])]])).rows.map((r) => [r.id, r.name]));
      const blocked = batch.blocked.map((b) => ({ ...b, personName: names.get(holder(b.key)) ?? null, detail: detail(b.key) }));
      const stores = new Map((await client.query<{ id: string; name: string }>("SELECT id::text, name FROM organization_stores WHERE id = ANY($1::uuid[])",
        [[...new Set(batch.lines.map((l) => l.storeId))]])).rows.map((r) => [r.id, r.name]));
      const lines = batch.lines.map((l) => ({ ...l, personName: names.get(l.personId) ?? l.personId, storeName: stores.get(l.storeId) ?? l.storeId }))
        .sort((a, b) => a.personName.localeCompare(b.personName) || a.id.localeCompare(b.id));
      return { transferId, orgId: t.company_id, companyName: t.company_name, periodStart: t.period_start, periodEnd: t.period_end, currencyCode: t.currency_code,
        version: t.version, batchKey: batch.key, revision: batch.revision, lines, totals: batch.totals, blocked };
    } finally {
      await client.query("ROLLBACK").catch(() => { broken = true; });
      client.release(broken);
    }
  }

  /** The generation store for one actor's rebuild; commitGeneration drives it. */
  store(rebuild: LockedGenerationRebuild): PostgresGenerationStore {
    return new PostgresGenerationStore(this.#pool, this.#policy, this.#validate, rebuild);
  }

  async #read<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    // Not READ ONLY: the finance gate holds its grants FOR SHARE. Nothing here writes, and it always rolls back.
    try { await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ"); return await work(client); }
    finally { await client.query("ROLLBACK").catch(() => { broken = true; }); client.release(broken); }
  }
}
