import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { accessFingerprint } from "../access/legacy-email.js";
import { transaction } from "../access/legacy-transaction.js";

export interface LegacyAccessRow {
  legacyTable: "store" | "company_contact" | "store_manager";
  legacyId: string;
  companyLegacyId: string;
  storeLegacyId: string | null;
  digest: string;
  emailHmac: string | null;
  contactDisplay: string;
  reason: "access.unverified" | "access.unnormalisable" | "access.emailDuplicate" | "access.pointerOnly" | null;
}

interface Previous {
  legacy_table: string;
  legacy_id: string;
  kind: "offer" | "review";
  id: string;
  state: string;
  digest: string;
  group_digest: string | null;
  org_id: string;
  store_id: string | null;
  /** An open offer past its expires_at (0415). Always false for a review item. */
  expired: boolean;
  /** A review item's reason; null for an offer. */
  reason: string | null;
}
type Placement = LegacyAccessRow & { orgId: string; storeId: string | null };
const sourceKey = (table: string, id: string) => table + ":" + id;
const tableFor = (kind: Previous["kind"]) => kind === "offer" ? "legacy_access_offers" : "legacy_access_review";

async function placements(client: pg.PoolClient, rows: readonly LegacyAccessRow[], issues: Issue[]) {
  // The target is authoritative. A source whose store changed company but
  // whose old id map still exists must never place a grant at either company.
  const companies = new Map((await client.query<{ legacy_id: string; id: string }>(`
    SELECT m.legacy_id,o.id FROM legacy_id_maps m JOIN organizations o ON m.platform_id=o.id
    WHERE m.legacy_table='company' AND m.entity='organization'
    ORDER BY o.id FOR SHARE OF m,o`)).rows.map((m) => [m.legacy_id, m.id]));
  for (const { legacy_id } of (await client.query(`SELECT m.legacy_id FROM organization_deletions d
      JOIN legacy_id_maps m ON m.platform_id=d.org_id WHERE m.legacy_table='company'`)).rows) companies.delete(legacy_id);
  const stores = new Map((await client.query<{ legacy_id: string; id: string; org_id: string }>(`
    SELECT m.legacy_id,s.id,s.org_id FROM legacy_id_maps m JOIN organization_stores s ON m.platform_id=s.id::text
    WHERE m.legacy_table='store' AND m.entity='organization_store' AND s.status='active'
    ORDER BY s.id FOR SHARE OF m,s`)).rows.map((m) => [m.legacy_id, m]));
  const placed = new Map<string, Placement>();
  for (const row of rows) {
    const { legacyId, legacyTable, storeLegacyId } = row;
    const orgId = companies.get(row.companyLegacyId);
    const store = storeLegacyId === null ? null : stores.get(storeLegacyId);
    if (!orgId) issues.push({ legacyId, rule: "access.noCompany" });
    else if (legacyTable !== "company_contact" && store?.org_id !== orgId) issues.push({ legacyId, rule: "access.noStore" });
    else {
      const id = sourceKey(legacyTable, legacyId);
      if (placed.has(id)) throw new Error("m4.duplicateAccess");
      placed.set(id, { ...row, orgId, storeId: store?.id ?? null });
    }
  }
  return placed;
}

// Include the unlinked tail of a revoked source, so restoring it can fill
// replaced_by without rewriting its old disposition or any earlier link.
async function heads(client: pg.PoolClient) {
  const previous = new Map<string, Previous>();
  await client.query("SELECT record_id FROM legacy_access_current ORDER BY record_id FOR UPDATE");
  for (const kind of ["offer", "review"] as const) {
    // One clock for the whole write: the transaction's start (now()), which is also every retirement's withdrawn_at,
    // so an offer is lapsed exactly when it is retired at or after its deadline (and the deferred 0415 check holds).
    const extra = kind === "offer" ? "(state='open' AND expires_at <= now()) AS expired, NULL::text AS reason" : "false AS expired, reason";
    const { rows } = await client.query<Previous>(`SELECT legacy_table,legacy_id,id,state,digest,group_digest,org_id,store_id,${extra}
      FROM ${tableFor(kind)} WHERE replaced_by IS NULL ORDER BY id FOR UPDATE`);
    for (const row of rows) {
      const id = sourceKey(row.legacy_table, row.legacy_id);
      if (previous.has(id)) throw new Error("m4.accessHistory");
      previous.set(id, { ...row, kind });
    }
  }
  return previous;
}

async function insert(client: pg.PoolClient, row: Placement, invocation: string, group: string | null, reason: string | null) {
  const kind = reason ? "review" : "offer";
  const uuid = randomUUID();
  const id = reason ? uuid.slice(0, 14) + "8" + uuid.slice(15) : uuid;
  const fields = reason ? "reason,contact_display" : "email_hmac";
  const values = reason ? [reason, row.contactDisplay] : [row.emailHmac];
  await client.query(`INSERT INTO ${tableFor(kind)}
    (id,legacy_table,legacy_id,org_id,store_id,invocation,digest,group_digest,state,${fields})
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',${reason ? "$9,$10" : "$9"})`,
    [id, row.legacyTable, row.legacyId, row.orgId, row.storeId, invocation, row.digest, group, ...values]);
  await client.query(`INSERT INTO legacy_access_current (legacy_table,legacy_id,kind,record_id) VALUES ($1,$2,$3,$4)
      ON CONFLICT (legacy_table,legacy_id) DO UPDATE SET kind=excluded.kind,record_id=excluded.record_id`,
    [row.legacyTable, row.legacyId, kind, id]);
  return id;
}

// Removal from the plan may mean a merge into a manager, an
// unrecognised access flag, or a genuine revocation. Preserve that
// distinction in history even when there is no successor yet.
function withdrawal(current: Previous | undefined, row: Placement | undefined, group: string | null,
  reason: string | null, collapsed: Set<string>, unknown: Set<string>) {
  if (!current) return null;
  if (!row) {
    if (current.legacy_table === "store" && collapsed.has(current.legacy_id)) return "group";
    if (current.legacy_table === "company_contact" && unknown.has(current.legacy_id)) return "changed";
    return "revoked";
  }
  if (current.digest !== row.digest || current.org_id !== row.orgId || current.store_id !== row.storeId) return "changed";
  // A lapsed offer on an unchanged source is withdrawn as expired, whatever reason its staff item carries.
  if (current.kind === "offer" && current.expired) return "expired";
  if (group !== current.group_digest) return "group";
  if (current.kind !== (reason ? "review" : "offer")) return "policy";
  // A review item whose reason no longer applies (a staff-only item that is now held because its offer expired, or
  // the reverse) is re-derived, so the item always names the reason that keeps it from being an offer.
  return current.kind === "review" && current.reason !== reason ? "policy" : null;
}

type Issue = { rule: string; legacyId: string };
export async function importLegacyAccess(pool: pg.Pool, rows: readonly LegacyAccessRow[], invocation: string,
  policy: "offer" | "staffOnly", key: Buffer, removed?: { collapsed: readonly string[]; unknown: readonly string[] }) {
  return transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('studenthub:organizations:tree'))");
    const write = await client.query("SELECT 1 FROM legacy_import_last_write WHERE singleton AND invocation=$1 AND status='started' FOR SHARE", [invocation]);
    if (!write.rowCount || key.length !== 32) throw new Error("m4.accessWrite");
    const fingerprint = accessFingerprint(key);
    await client.query("INSERT INTO legacy_access_key (fingerprint) VALUES ($1) ON CONFLICT DO NOTHING", [fingerprint]);
    if (!(await client.query("SELECT 1 FROM legacy_access_key WHERE fingerprint=$1 FOR SHARE", [fingerprint])).rowCount)
      throw new Error("m4.accessKeyMismatch");

    const issues: Issue[] = [], stale: string[] = [];
    const report = (legacyId: string, rule: string) => issues.push({ legacyId, rule });
    let inserted = 0, withdrawn = 0, unchanged = 0;
    const placed = await placements(client, rows, issues);
    const previous = await heads(client);
    // Collapse has already happened. Rebuild membership using only sources
    // with a live mapping. A 2 -> 3 change matters even if the reason is equal.
    const groups = new Map<string, string[]>();
    const groupOf = (r: Placement) => JSON.stringify([r.orgId, r.emailHmac]);
    for (const [id, r] of placed) {
      if (!r.emailHmac) continue;
      const group = groupOf(r);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(id);
    }
    const digests = new Map([...groups].map(([group, members]) => [group, createHmac("sha256", key)
      .update(JSON.stringify(["m4-access-group-v1", members.sort()])).digest("hex")]));
    const collapsed = new Set(removed?.collapsed), unknown = new Set(removed?.unknown);
    // Expiry facts (0415), keyed by the source they were offered from.
    const expiredSource = (r: { legacyTable: string; legacyId: string; digest: string; orgId: string; storeId: string | null }) =>
      JSON.stringify([r.legacyTable, r.legacyId, r.digest, r.orgId, r.storeId]);
    const expiries = new Set((await client.query<{ legacy_table: string; legacy_id: string; digest: string; org_id: string; store_id: string | null }>(
      "SELECT legacy_table,legacy_id,digest,org_id,store_id::text FROM legacy_access_expiries ORDER BY offer_id FOR SHARE")).rows
      .map((e) => expiredSource({ legacyTable: e.legacy_table, legacyId: e.legacy_id, digest: e.digest, orgId: e.org_id, storeId: e.store_id })));
    for (const id of new Set([...placed.keys(), ...previous.keys()])) {
      const row = placed.get(id);
      const old = previous.get(id);
      const current = old && old.state !== "withdrawn" ? old : undefined;
      const group = row ? digests.get(groupOf(row)) ?? null : null;
      const duplicate = row && (groups.get(groupOf(row))?.length ?? 0) > 1;
      // A pointer-only source is a staff item under every policy, before the duplicate rule.
      const derived = !row ? null : !row.emailHmac || row.reason === "access.pointerOnly" ? row.reason : duplicate ? "access.emailDuplicate"
        : policy === "offer" ? null : "access.staffOnlyPolicy";
      // An offer left unclaimed past expires_at goes to staff, and stays there while its source is unchanged:
      // only new legacy evidence (a changed source row) can make a fresh offer. The lapse is recorded from the offer's
      // own source, before this write's result is applied and whatever that result is (a changed or removed source, a
      // reason change), so a later restoration of that source is held too. Only open offers lapse: a claimed or
      // assigned record, and its grant, are never touched here.
      if (current?.kind === "offer" && current.expired) {
        await client.query(`INSERT INTO legacy_access_expiries (offer_id,legacy_table,legacy_id,org_id,store_id,digest,invocation)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (offer_id) DO NOTHING`,
          [current.id, current.legacy_table, current.legacy_id, current.org_id, current.store_id, current.digest, invocation]);
        expiries.add(expiredSource({ legacyTable: current.legacy_table, legacyId: current.legacy_id, digest: current.digest,
          orgId: current.org_id, storeId: current.store_id }));
      }
      const reason = derived === null && row && expiries.has(expiredSource(row)) ? "access.offerExpired" : derived;
      const cause = withdrawal(current, row, group, reason, collapsed, unknown);
      // A staff dismissal stands unless its own source row changes or leaves: a reason-only change (policy, group)
      // keeps the dismissed item as it is.
      if (current?.state === "dismissed" && row && (cause === "policy" || cause === "group")) {
        report(row.legacyId, reason ?? "access.offered");
        unchanged++;
        continue;
      }
      if (current?.state === "claimed" || current?.state === "assigned") {
        if (cause && cause !== "policy") stale.push(current.legacy_id);
        else unchanged++;
        report(current.legacy_id, current.state === "claimed" ? "access.claimed" : "access.assigned");
        continue;
      }
      if (row) report(row.legacyId, reason ?? "access.offered");
      if (current && !cause) { unchanged++; continue; }
      const replacement = row ? await insert(client, row, invocation, group, reason) : null;
      if (replacement) inserted++;
      if (current) {
        await client.query(`UPDATE ${tableFor(current.kind)}
          SET state='withdrawn',withdrawn_at=now(),withdrawn_reason=$2,replaced_by=$3 WHERE id=$1`,
          [current.id, cause, replacement]);
        if (!replacement) await client.query("DELETE FROM legacy_access_current WHERE record_id=$1", [current.id]);
        withdrawn++;
        report(current.legacy_id, "access.withdrawn");
      } else if (old && replacement) {
        await client.query(`UPDATE ${tableFor(old.kind)} SET replaced_by=$2 WHERE id=$1`, [old.id, replacement]);
      }
    }
    // 0417: this invocation reconciled legacy access. Any earlier activation is cleared; M-4 activates again only
    // after this write's `ok` receipt is published.
    await client.query(`INSERT INTO legacy_access_handoff (singleton, reconciled_invocation) VALUES (true, $1)
      ON CONFLICT (singleton) DO UPDATE SET reconciled_invocation = EXCLUDED.reconciled_invocation, reconciled_at = clock_timestamp(),
        activated_invocation = NULL, activated_at = NULL`, [invocation]);
    return { inserted, unchanged, withdrawn, conflicts: [], refused: [], stale: stale.sort(), issues };
  });
}

/**
 * The activation point (0417): marks legacy access live for `invocation`, once its `ok` receipt is published. It
 * succeeds only while that invocation is the latest write, is `ok`, and is the one that reconciled access; a second
 * call for the same invocation is a no-op. Returns false when nothing matched, so the caller reports it.
 */
export async function activateLegacyAccess(db: { query: pg.Pool["query"] }, invocation: string): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE legacy_access_handoff h SET activated_invocation = $1::uuid,
      activated_at = COALESCE(h.activated_at, clock_timestamp())
    WHERE h.singleton AND h.reconciled_invocation = $1::uuid AND (h.activated_invocation IS NULL OR h.activated_invocation = $1::uuid)
      AND EXISTS (SELECT 1 FROM legacy_import_last_write w WHERE w.singleton AND w.invocation = $1::uuid AND w.status = 'ok')`, [invocation]);
  return rowCount === 1;
}
