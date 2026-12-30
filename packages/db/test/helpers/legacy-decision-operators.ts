import { randomUUID } from "node:crypto";
import type pg from "pg";
import { issueDecisionAuthorization, type DecisionKey } from "@studenthub/db/legacy-access-decisions";

// Scratch-database stand-ins for the gateway's authorize page (migration 0416): two operator admins on the operator
// organization (an OIDC-verified address and an admin grant each), and a one-time authorization issued as if each had
// just signed in. Decisions in these suites are recorded from such authorizations, D1 and D2 by the first operator and
// the D3 sign-off by the second.

export const DESK_URL = "https://github.com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-1";
/** A comment on issue #1293, the successor of the full desk PR #393 (0418). */
export const SUCCESSOR_DESK_URL = "https://github.com/BAWES-Universe/studenthub-platform/issues/1293#issuecomment-8168749797";
export const LINEAR_ID = "TEST-10";

/** Two new operator admins on `orgId`. */
export async function decisionOperators(pool: pg.Pool, orgId: string): Promise<[string, string]> {
  const ids = [`decision-operator-a-${randomUUID()}`, `decision-operator-b-${randomUUID()}`] as [string, string];
  for (const id of ids) {
    await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Decision operator', $2)", [id, `${id}@example.invalid`]);
    await pool.query(`INSERT INTO principal_email_verifications (principal_id, email, source, verified)
      SELECT id, principal_email_key(email), 'oidc', true FROM principals WHERE id = $1`, [id]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'admin', 'self')", [id, orgId]);
  }
  return ids;
}

/** The latest D1 revision, for a sign-off. */
export async function latestMember(pool: pg.Pool): Promise<string | undefined> {
  return (await pool.query<{ r: string }>("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision = 'D1'")).rows[0]?.r ?? undefined;
}

/** A one-time token for this decision, issued to `principalId` as if they had signed in just now. */
export async function authorizeDecision(pool: pg.Pool, principalId: string, orgId: string, decision: DecisionKey, value: string,
  memberRevision?: string): Promise<string> {
  const outcome = await issueDecisionAuthorization(pool, {
    principalId, authTime: Math.floor(Date.now() / 1000) - 1, operatorOrgId: orgId, decision, value, deskUrl: DESK_URL, linearId: LINEAR_ID,
    ...(decision === "D3" ? { memberRevision: memberRevision ?? await latestMember(pool) } : {}),
  });
  if (outcome.kind !== "issued") throw new Error(`authorization refused: ${outcome.code}`);
  return outcome.token;
}

/** The settings `m4 accessdecision` takes for one authorized decision. */
export const decisionEnv = (decision: DecisionKey, value: string, token: string) => ({
  M4_ACCESS_DECISION: decision, M4_ACCESS_VALUE: value, M4_ACCESS_DESK_URL: DESK_URL, M4_ACCESS_LINEAR_ID: LINEAR_ID, M4_ACCESS_AUTHORIZATION: token,
});
