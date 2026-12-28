import { randomUUID } from "node:crypto";
import type pg from "pg";
import { insertAuthorizationMutationAudit, resolveAuthorizationMutationContext } from "../authorization-audit.js";
import { organizationLive } from "../organization-liveness.js";
import { ancestorsOf, grantSummary } from "./postgres-access-grants-store.js";
import { accessTerms, type Terms } from "./legacy-decisions.js";

export type Placement = { id: string; orgId: string; storeId: string | null };

export async function lockAccess(client: pg.PoolClient, orgId: string, principals: string[]) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('studenthub:organizations:tree'))");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,5960))", ["access:org:" + orgId]);
  for (const principal of [...new Set(principals)].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,5959))", [principal]);
  }
}

export async function lockedTerms(client: pg.PoolClient) {
  await client.query("LOCK TABLE legacy_access_decisions IN SHARE MODE");
  return accessTerms(client);
}

// Each accepted run reconciles the entire current set, including unchanged
// records made by earlier invocations. The creation invocation is immutable.
// Accepted means the latest write is `ok` and that same invocation both reconciled legacy access and was activated
// after its receipt (0417): an importer that skips access, or a write interrupted before its receipt, never counts.
// 0417's CHECK makes the activated invocation the reconciled one.
export async function accepted(client: pg.PoolClient) {
  const result = await client.query(`SELECT 1 FROM legacy_import_last_write w JOIN legacy_access_handoff h ON h.singleton
    WHERE w.singleton AND w.status = 'ok' AND h.activated_invocation = w.invocation
    FOR SHARE OF w, h`);
  return result.rowCount === 1;
}

export async function paused(client: pg.PoolClient, id: string) {
  return Boolean((await client.query("SELECT 1 FROM account_pauses WHERE principal_id=$1 AND resumed_at IS NULL", [id])).rowCount);
}

export async function live(client: pg.PoolClient, { orgId, storeId }: Placement) {
  if (!await organizationLive(client, orgId, true)) return false;
  return storeId === null || Boolean((await client.query(
    "SELECT 1 FROM organization_stores WHERE id=$1 AND org_id=$2 AND status='active' FOR SHARE", [storeId, orgId])).rowCount);
}

export function grantFor(storeId: string | null, terms: Terms) {
  return storeId ? { role: "store-manager", scope: "self" } : { role: terms.role, scope: terms.scope };
}

// Called only by the two locked paths. Do not generate an event for an
// already effective grant. Keep the reference even if it is later revoked.
export async function grant(client: pg.PoolClient, record: Placement, terms: Terms, actor: string,
  target: string, staff?: { tokenId: string; reason: string; evidence: string }) {
  const { orgId, storeId, id } = record;
  const { role, scope } = grantFor(storeId, terms);
  let ref: string;
  const before = await grantSummary(client, target);
  if (storeId !== null) {
    const held = await client.query(`SELECT id FROM store_manager_access
      WHERE store_id=$1 AND principal_id=$2 AND revoked_at IS NULL FOR UPDATE`, [storeId, target]);
    if (held.rowCount) return held.rows[0].id as string;
    ref = randomUUID();
    await client.query(`INSERT INTO store_manager_access (id,org_id,store_id,principal_id,granted_by)
      VALUES ($1,$2,$3,$4,$5)`, [ref, orgId, storeId, target, actor]);
  } else {
    const ancestors = (await ancestorsOf(client, [orgId])).get(orgId) ?? [];
    const held = await client.query(`SELECT id,org_id,scope FROM grants WHERE principal_id=$1 AND role=$2
      AND (org_id=$3 OR (org_id=ANY($4::text[]) AND scope='subtree')) ORDER BY id FOR UPDATE`, [target, role, orgId, ancestors]);
    const direct = held.rows.find((g) => g.org_id === orgId);
    if (direct?.scope === scope || direct?.scope === "subtree") return direct.id as string;
    // A narrower direct grant can coexist with inherited subtree access.
    // Widening it would leave access behind if the parent grant went away.
    const inherited = held.rows.find((g) => g.org_id !== orgId);
    if (inherited) return inherited.id as string;
    const granted = await client.query(`INSERT INTO grants (principal_id,org_id,role,scope) VALUES ($1,$2,$3,$4)
      ON CONFLICT (principal_id,org_id,role) DO UPDATE SET scope='subtree'
      WHERE grants.scope='self' AND excluded.scope='subtree' RETURNING id`, [target, orgId, role, scope]);
    ref = granted.rows[0].id;
  }
  await insertAuthorizationMutationAudit(client, {
    context: resolveAuthorizationMutationContext({ actorPrincipalId: actor, requestId: id }),
    operation: "grants.grant", targetPrincipalId: target, targetOrgIds: [orgId], before, after: await grantSummary(client, target),
  });
  // The full note stays in the staff action ledger even if it exceeds the
  // existing 500-character history field. No evidence goes into an offer.
  const reason = "legacy access, imported (" + id + ")" + (staff ? " — " + staff.reason + " — " + staff.evidence : "");
  await client.query(`INSERT INTO access_grant_events
    (target_principal_id,org_id,role,scope,action,actor_principal_id,reason,store_id,token_id)
    VALUES ($1,$2,$3,$4,'grant',$5,$6,$7,$8)`,
    [target, orgId, role, storeId ? "store" : scope, actor, [...reason].slice(0,500).join(""), storeId, staff?.tokenId ?? null]);
  return ref;
}

export async function markClaimed(client: pg.PoolClient, record: Placement, terms: Terms, target: string, ref: string) {
  const { role, scope } = grantFor(record.storeId, terms);
  const result = await client.query(`UPDATE legacy_access_offers SET state='claimed',claimed_by=$2,claimed_at=clock_timestamp(),
    grant_ref=$3,role=$4,scope=$5 WHERE id=$1 AND state='open'`, [record.id, target, ref, role, scope]);
  if (!result.rowCount) throw new Error("access.stateChanged");
}
