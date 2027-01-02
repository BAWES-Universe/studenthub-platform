import { randomUUID } from "node:crypto";
import type pg from "pg";
import { issueDecisionAuthorization, type DecisionKey } from "@studenthub/db/legacy-access-decisions";

// Scratch-database stand-ins for the gateway's authorize page (migrations 0416 and 0420): two operators on the root
// operator organization, each with an OIDC-verified address. The first is operator staff (a staff grant at subtree
// scope) and records D1 and D2; the second is the one root admin (0002) and signs off D3. Each decision comes from a
// one-time authorization issued as if its operator had just signed in.

export const DESK_URL = "https://github.com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-1";
/** A comment on issue #1293, the successor of the full desk PR #393 (0418). */
export const SUCCESSOR_DESK_URL = "https://github.com/BAWES-Universe/studenthub-platform/issues/1293#issuecomment-8168749797";
export const LINEAR_ID = "TEST-10";

/** The only operator organization a decision may be authorized on (0420). */
export const ROOT = "root";

/** A new principal with an OIDC-verified address and one grant on root. */
export async function rootOperator(pool: pg.Pool, label: string, role: "admin" | "staff", scope: "self" | "subtree"): Promise<string> {
  const id = `decision-operator-${label}-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Operator') ON CONFLICT (id) DO NOTHING", [ROOT]);
  await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Decision operator', $2)", [id, `${id}@example.invalid`]);
  await pool.query(`INSERT INTO principal_email_verifications (principal_id, email, source, verified)
    SELECT id, principal_email_key(email), 'oidc', true FROM principals WHERE id = $1`, [id]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, $4)", [id, ROOT, role, scope]);
  return id;
}

/**
 * Operator staff (records D1 and D2) and the root admin (signs D3), on root. Pass the database's existing root admin
 * as `signer` (0002 allows one); otherwise one is created.
 */
export async function decisionOperators(pool: pg.Pool, signer?: string): Promise<[string, string]> {
  return [await rootOperator(pool, "a", "staff", "subtree"), signer ?? await rootOperator(pool, "b", "admin", "self")];
}

/** The latest D2 revision, for a sign-off. */
export async function latestClaim(pool: pg.Pool): Promise<string | undefined> {
  return (await pool.query<{ r: string }>("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision = 'D2'")).rows[0]?.r ?? undefined;
}

/** The latest D1 revision, for a sign-off. */
export async function latestMember(pool: pg.Pool): Promise<string | undefined> {
  return (await pool.query<{ r: string }>("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision = 'D1'")).rows[0]?.r ?? undefined;
}

/** A one-time token for this decision, issued to `principalId` as if they had signed in just now. */
export async function authorizeDecision(pool: pg.Pool, principalId: string, decision: DecisionKey, value: string,
  memberRevision?: string, claimRevision?: string): Promise<string> {
  const outcome = await issueDecisionAuthorization(pool, {
    principalId, authTime: Math.floor(Date.now() / 1000) - 1, operatorOrgId: ROOT, decision, value, deskUrl: DESK_URL, linearId: LINEAR_ID,
    ...(decision === "D3" ? { memberRevision: memberRevision ?? await latestMember(pool), claimRevision: claimRevision ?? await latestClaim(pool) } : {}),
  });
  if (outcome.kind !== "issued") throw new Error(`authorization refused: ${outcome.code}`);
  return outcome.token;
}

/** The settings `m4 accessdecision` takes for one authorized decision (the run on root, as the authorize page prints). */
export const decisionEnv = (decision: DecisionKey, value: string, token: string) => ({
  M4_OPERATOR_ORG_ID: ROOT, M4_ACCESS_DECISION: decision, M4_ACCESS_VALUE: value, M4_ACCESS_DESK_URL: DESK_URL, M4_ACCESS_LINEAR_ID: LINEAR_ID, M4_ACCESS_AUTHORIZATION: token,
});
