import { createHash } from "node:crypto";
import pg from "pg";
import { ancestorsOf } from "./postgres-access-grants-store.js";
import { transaction } from "./legacy-transaction.js";
import { accepted, grant, grantFor, live, lockAccess, lockedTerms, markClaimed, paused, type Placement } from "./legacy-grant.js";
import type { Terms } from "./legacy-decisions.js";

type Held = { orgId: string; role: string; scope: string };
export interface LegacyStaffSnapshot {
  callerGrants: readonly Held[];
  orgId: string;
  ancestors: string[];
  storeId: string | null;
  role: string;
  scope: string;
}
export interface LegacyReviewRequest {
  id: string;
  action: "assign" | "dismiss";
  target: string;
  reason: string;
  evidence: string;
}
export interface LegacyReviewRow {
  sourceRef?: string;
  id: string;
  kind: "offer" | "review";
  orgName: string;
  storeName: string | null;
  role: string | null;
  scope: string | null;
  contactDisplay: string | null;
  reason: string | null;
  state: string;
  createdAt: string;
  replacedBy: string | null;
  withdrawnReason: string | null;
  actor: string | null;
  target: string | null;
  evidence: string | null;
  staffReason: string | null;
  /** An open offer past its deadline: no one may claim or assign it until the next M-4 write hands it to staff. */
  expired?: boolean;
}
type Confirmation = { tokenId: string; version: string; expiresAt: number };
type Outcome = { kind: "preview"; row: LegacyReviewRow; version: string } | { kind: "applied" } | { kind: "refused"; reason: string };
type Options = {
  connectionString: string;
  mayOpen: (grants: readonly Held[]) => boolean;
  mayAssign: (snapshot: LegacyStaffSnapshot) => boolean;
};

const refuse = (reason: string): Outcome => ({ kind: "refused", reason });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const tableFor = (id: string) => id[14] === "4" ? "legacy_access_offers" : "legacy_access_review";

/**
 * The staff listing's query. Volatile functions stay out of the records CTE so PostgreSQL can inline it: an exact-id
 * preview, run while holding the access locks, then reads only the matching row of each history table. Expiry is
 * judged in the outer SELECT from the offer's expires_at (NULL for review items).
 */
function staffRowsSql(history: boolean, id?: string, exact = false): string {
  return `
    WITH records AS (
      SELECT id,legacy_table,legacy_id,org_id,store_id,role,scope,state,created_at,replaced_by,withdrawn_reason,
        'review' AS kind,contact_display,reason, dismissed_by AS actor,assigned_to AS target,NULL::timestamptz AS expires_at FROM legacy_access_review
      UNION ALL
      SELECT id,legacy_table,legacy_id,org_id,store_id,role,scope,state,created_at,replaced_by,withdrawn_reason,
        'offer',NULL,NULL,coalesce(declined_by,claimed_by),claimed_by,expires_at FROM legacy_access_offers
    )
    SELECT r.*,r.state='open' AND r.expires_at IS NOT NULL AND r.expires_at <= clock_timestamp() AS lapsed,
      o.name AS org_name,s.name AS store_name,a.evidence,a.reason AS staff_reason,a.actor AS staff_actor
    FROM records r JOIN organizations o ON o.id=r.org_id LEFT JOIN organization_stores s ON s.id=r.store_id
    LEFT JOIN legacy_access_actions a ON a.record_id=r.id
    WHERE ${exact ? "r.id=$1" : id ? "(r.legacy_table,r.legacy_id) IN (SELECT legacy_table,legacy_id FROM records WHERE id=$1)"
      : history ? "true" : "r.state='open' AND EXISTS (SELECT 1 FROM legacy_access_current c WHERE c.record_id=r.id)"}
    ORDER BY r.created_at,r.id`;
}

async function staffRows(client: pg.PoolClient, terms: Terms | null, history: boolean, id?: string, exact = false) {
  const { rows } = await client.query(staffRowsSql(history, id, exact), id ? [id] : []);
  return rows.map((r): LegacyReviewRow => {
    const proposed = terms && r.state === "open" ? grantFor(r.store_id, terms) : null;
    return {
      id: r.id, sourceRef: r.legacy_table + ":" + r.legacy_id, kind: r.kind, orgName: r.org_name, storeName: r.store_name,
      role: r.role ?? proposed?.role ?? null, scope: r.scope ?? proposed?.scope ?? null,
      contactDisplay: r.contact_display, reason: r.reason, state: r.state, createdAt: r.created_at.toISOString(),
      replacedBy: r.replaced_by, withdrawnReason: r.withdrawn_reason, actor: r.staff_actor ?? r.actor,
      target: r.target, evidence: r.evidence, staffReason: r.staff_reason, ...(r.lapsed ? { expired: true } : {}),
    };
  });
}

export class PostgresLegacyAccessReview {
  /** The listing's query, for plan checks; the module itself exports only this class. */
  static readonly staffRowsSql = staffRowsSql;
  readonly #pool: pg.Pool;
  constructor(private readonly options: Options) {
    this.#pool = new pg.Pool({ connectionString: options.connectionString });
  }
  async close() { await this.#pool.end(); }

  async #staff(client: pg.PoolClient, caller: string) {
    const { rows } = await client.query<Held>('SELECT org_id AS "orgId",role,scope FROM grants WHERE principal_id=$1 ORDER BY id FOR SHARE', [caller]);
    return this.options.mayOpen(rows) && !await paused(client, caller) ? rows : null;
  }

  async list(caller: string, historyId?: string, history = false): Promise<LegacyReviewRow[] | null> {
    return transaction(this.#pool, async (client) => {
      if (!await this.#staff(client, caller)) return null;
      if (historyId !== undefined && !uuid.test(historyId)) return [];
      return staffRows(client, await lockedTerms(client), history, historyId);
    });
  }

  async act(caller: string, request: LegacyReviewRequest, confirm?: Confirmation): Promise<Outcome> {
    const { id, target, reason, evidence, action } = request;
    if (!uuid.test(id) || (action !== "assign" && action !== "dismiss")) return refuse("notFound");
    if (target === caller) return refuse("self_change");
    if (action === "assign" && (!target || !evidence.trim() || !reason.trim())) return refuse("not_allowed");
    if (action === "dismiss" && (target || evidence || !["duplicate","notConfirmed","noLongerNeeded"].includes(reason))) return refuse("not_allowed");
    return transaction(this.#pool, async (client): Promise<Outcome> => {
      // This read gives only the lock key. Gate all record content, including
      // previews and refusals, with fresh grants after the advisory locks.
      const table = tableFor(id);
      const hint = (await client.query(`SELECT org_id FROM ${table} WHERE id=$1`, [id])).rows[0];
      if (!hint) return refuse("notFound");
      await lockAccess(client, hint.org_id, target ? [caller, target] : [caller]);
      const callerGrants = await this.#staff(client, caller);
      if (!callerGrants) return refuse("not_allowed");
      if (confirm && (await client.query("SELECT 1 FROM legacy_access_actions WHERE token_id=$1", [confirm.tokenId])).rowCount)
        return refuse("token_already_used");
      const record = (await client.query<Placement & { kind: string; lapsed: boolean }>(`SELECT r.id,c.kind,r.org_id AS "orgId",r.store_id AS "storeId",
        ${table === "legacy_access_offers" ? "r.expires_at <= clock_timestamp()" : "false"} AS lapsed
        FROM legacy_access_current c JOIN ${table} r ON r.id=c.record_id
        WHERE r.id=$1 AND r.state='open' AND r.org_id=$2 FOR UPDATE OF c,r`, [id, hint.org_id])).rows[0];
      if (!record || (action === "dismiss" && record.kind !== "review")) return refuse("notFound");
      // Past its deadline the database refuses the claim (0415). Say so before any preview or confirmation:
      // the next M-4 write withdraws it as expired and opens a staff item, which staff can then assign.
      if (record.lapsed) return refuse("access.offerExpired");
      if (!await accepted(client)) return refuse("access.importNotAccepted");
      const terms = await lockedTerms(client);
      const { orgId, storeId } = record;
      let principalVersion: string | null = null;
      if (action === "assign") {
        if (!terms) return refuse("access.notSignedOff");
        if (!await live(client, record)) return refuse("notFound");
        const ancestors = (await ancestorsOf(client, [orgId])).get(orgId) ?? [];
        if (!this.options.mayAssign({ callerGrants, orgId, ancestors, storeId, ...grantFor(storeId, terms) }))
          return refuse("not_allowed");
        const person = (await client.query("SELECT xmin::text AS version FROM principals WHERE id=$1 FOR SHARE", [target])).rows[0];
        if (!person) return refuse("unknown_person");
        if (await paused(client, target)) return refuse("paused");
        principalVersion = person.version;
      }
      // No name or address in this version. The confirmation MAC separately
      // binds caller, target, action, evidence, token and expiry.
      const version = createHash("sha256").update(JSON.stringify([
        "legacy-staff-preview-v1", id, orgId, storeId, principalVersion, terms?.revision,
      ])).digest("hex");
      if (!confirm) return { kind: "preview", row: (await staffRows(client, terms, false, id, true))[0]!, version };
      if (confirm.version !== version) return refuse("state_changed");
      if (!(Date.now() < confirm.expiresAt)) return refuse("token_expired");
      await client.query(`INSERT INTO legacy_access_actions (record_id,token_id,actor,target,reason,evidence)
        VALUES ($1,$2,$3,$4,$5,$6)`, [id, confirm.tokenId, caller, target || null, reason, evidence || null]);
      if (action === "dismiss") {
        await client.query(`UPDATE legacy_access_review SET state='dismissed',dismissed_by=$2,
          dismissed_at=clock_timestamp(),dismissal_reason=$3 WHERE id=$1`, [id, caller, reason]);
      } else {
        const ref = await grant(client, record, terms!, caller, target, { tokenId: confirm.tokenId, reason, evidence });
        if (record.kind === "offer") await markClaimed(client, record, terms!, target, ref);
        else {
          const { role, scope } = grantFor(storeId, terms!);
          await client.query(`UPDATE legacy_access_review SET state='assigned',assigned_by=$2,assigned_to=$3,
            assigned_at=clock_timestamp(),evidence=$4,assignment_reason=$5,grant_ref=$6,role=$7,scope=$8 WHERE id=$1`,
            [id, caller, target, evidence, reason, ref, role, scope]);
        }
      }
      return { kind: "applied" };
    });
  }
}
