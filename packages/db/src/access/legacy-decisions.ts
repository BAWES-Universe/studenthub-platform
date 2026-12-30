import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "./legacy-transaction.js";
type Database = pg.Pool | pg.PoolClient;
type Policy = "offer" | "staffOnly";
export interface Terms {
  policy: Policy;
  role: "org-owner" | "recruiter";
  scope: "subtree" | "self";
  revision: string;
}

// One statement. An old approval is invalid even after a change back to
// the same role. A reader that needs a stable answer holds the table SHARE
// lock through commit (locking existing rows would miss an insertion).
// Every row must come from an authorization (migration 0416), and the
// sign-off must be by someone other than the member decision's recorder, so
// a row written past the triggers still reads as no terms.
export async function accessTerms(db: Database): Promise<Terms | null> {
  const { rows } = await db.query<{ decision: string; revision: string; value: string; member_revision: string | null;
    claim_revision: string | null; recorded_by: string | null; authorization_id: string | null }>(
    "SELECT DISTINCT ON (decision) decision,revision,value,member_revision,claim_revision,recorded_by,authorization_id FROM legacy_access_decisions ORDER BY decision,revision DESC");
  const [member, claim, signoff] = rows;
  if (member?.decision !== "D1" || claim?.decision !== "D2" || signoff?.decision !== "D3" ||
      signoff.member_revision !== member.revision || signoff.value !== member.value || signoff.claim_revision !== claim.revision ||
      (claim.value !== "offer" && claim.value !== "staffOnly")) return null;
  if (rows.some((r) => !r.recorded_by || !r.authorization_id) || signoff.recorded_by === member.recorded_by) return null;
  const revision = rows.map((r) => r.revision).join(".");
  if (member.value === "org-owner/subtree") return { policy: claim.value, role: "org-owner", scope: "subtree", revision };
  if (member.value === "recruiter/self") return { policy: claim.value, role: "recruiter", scope: "self", revision };
  return null;
}

export async function readAccessPolicy(db: Database): Promise<Policy> {
  try { return (await accessTerms(db))?.policy ?? "staffOnly"; }
  catch { return "staffOnly"; }
}

/** How long a fresh sign-in counts, and how long an authorization lasts (both pinned by 0416's CHECKs). */
export const FRESH_SIGN_IN_SECONDS = 300;
export const AUTHORIZATION_MINUTES = 10;

const DECISIONS = ["D1", "D2", "D3"] as const;
export type DecisionKey = (typeof DECISIONS)[number];
const VALUES: Readonly<Record<DecisionKey, readonly string[]>> = {
  D1: ["org-owner/subtree", "recruiter/self"], D2: ["staffOnly", "offer"], D3: ["org-owner/subtree", "recruiter/self"],
};
// The evidence desk: a comment on issue #1293, the canonical successor of the full desk PR #393, or on #393 for
// decisions taken before the move. Kept equal to the CHECKs in 0418.
const DESK = /^https:\/\/github[.]com\/BAWES-Universe\/studenthub-platform\/(pull\/393|issues\/1293)#issuecomment-[1-9][0-9]*$/;
const LINEAR = /^([A-Z]+-[1-9][0-9]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const tokenHash = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

/** The decision a run asks to record, as its settings name it. */
export interface DecisionRequest { decision: string; value: string; deskUrl: string; linearId: string }
const wellFormed = (r: DecisionRequest): r is DecisionRequest & { decision: DecisionKey } =>
  (DECISIONS as readonly string[]).includes(r.decision) && VALUES[r.decision as DecisionKey].includes(r.value)
  && DESK.test(r.deskUrl) && LINEAR.test(r.linearId);

/**
 * The operator rule (0420), on the root operator organization only, with an OIDC-verified current address: an operator
 * member holds an admin grant or a staff grant at subtree scope there (D1 and D2); an operator admin holds the admin
 * grant (D3, the sign-off).
 */
const OPERATOR_SQL = `SELECT coalesce(bool_or(g.role = 'admin' OR (g.role = 'staff' AND g.scope = 'subtree')), false) AS member,
    coalesce(bool_or(g.role = 'admin'), false) AS admin
  FROM principals p JOIN grants g ON g.principal_id = p.id AND g.org_id = $2
  WHERE p.id = $1 AND $2 = 'root'
    AND EXISTS (SELECT 1 FROM principal_email_verifications v
      WHERE v.principal_id = p.id AND v.email = principal_email_key(p.email) AND v.verified AND v.source = 'oidc')`;
async function operatorRule(client: pg.PoolClient, principalId: string, orgId: string): Promise<{ member: boolean; admin: boolean }> {
  const row = (await client.query<{ member: boolean; admin: boolean }>(OPERATOR_SQL, [principalId, orgId])).rows[0];
  return { member: row?.member === true, admin: row?.admin === true };
}
const LATEST_D2_SQL = "SELECT d.revision::text AS revision FROM legacy_access_decisions d WHERE d.decision = 'D2' ORDER BY d.revision DESC LIMIT 1";
// Ordered by the table's bigint column (d.revision), never the text alias: as text, revision 9 sorts after 11.
const LATEST_D1_SQL = "SELECT d.revision::text AS revision, d.value, d.recorded_by FROM legacy_access_decisions d WHERE d.decision = 'D1' ORDER BY d.revision DESC LIMIT 1";

export interface CurrentDecision { decision: DecisionKey; revision: string; value: string; recordedBy: string | null; recordedAt: string }
/** The latest row per decision, for the authorize page. */
export async function currentDecisions(db: Database): Promise<CurrentDecision[]> {
  const { rows } = await db.query<{ decision: DecisionKey; revision: string; value: string; recorded_by: string | null; recorded_at: string }>(
    `SELECT DISTINCT ON (d.decision) d.decision, d.revision::text AS revision, d.value, d.recorded_by,
        to_char(d.recorded_at AT TIME ZONE 'Asia/Kuwait','YYYY-MM-DD HH24:MI') AS recorded_at
       FROM legacy_access_decisions d ORDER BY d.decision, d.revision DESC`);
  return rows.map((r) => ({ decision: r.decision, revision: r.revision, value: r.value, recordedBy: r.recorded_by, recordedAt: r.recorded_at }));
}

export type IssueRefusal = "decisionValue" | "notOperator" | "reauthStale" | "noTarget" | "noMember" | "memberChanged" | "signerIsRecorder"
  | "signerNotAdmin" | "noClaim" | "claimChanged";
export type IssueOutcome = { kind: "issued"; id: string; token: string; targetId: string } | { kind: "refused"; code: IssueRefusal };
export interface IssueRequest extends DecisionRequest {
  principalId: string;
  /** The fresh sign-in's ID token auth_time, epoch seconds. */
  authTime: number;
  operatorOrgId: string;
  /** For D3: the D1 revision the signer was shown and signs. */
  memberRevision?: string;
  /** For D3: the D2 revision (claim policy) the signer was shown and signs. */
  claimRevision?: string;
}

/**
 * Issues a one-time authorization for one decision, for the gateway's authorize page after a fresh sign-in. The
 * token is returned once and only its hash is stored. The page checks the sign-in's freshness first; this checks it
 * again against the database clock, with the operator rule, the target and (for D3) the signer and the exact D1.
 */
export async function issueDecisionAuthorization(pool: pg.Pool, request: IssueRequest): Promise<IssueOutcome> {
  const refuse = (code: IssueRefusal): IssueOutcome => ({ kind: "refused", code });
  if (!wellFormed(request) || !Number.isSafeInteger(request.authTime)) return refuse("decisionValue");
  if ((request.decision === "D3") !== (request.memberRevision !== undefined)
    || (request.memberRevision !== undefined && !/^[1-9][0-9]{0,18}$/.test(request.memberRevision))
    || (request.decision === "D3") !== (request.claimRevision !== undefined)
    || (request.claimRevision !== undefined && !/^[1-9][0-9]{0,18}$/.test(request.claimRevision))) return refuse("decisionValue");
  return transaction(pool, async (client): Promise<IssueOutcome> => {
    const { rows: [fresh] } = await client.query<{ ok: boolean }>(
      "SELECT to_timestamp($1) <= clock_timestamp() AND clock_timestamp() - to_timestamp($1) <= make_interval(secs => $2) AS ok",
      [request.authTime, FRESH_SIGN_IN_SECONDS]);
    if (!fresh?.ok) return refuse("reauthStale");
    const rule = await operatorRule(client, request.principalId, request.operatorOrgId);
    if (!rule.member) return refuse("notOperator");
    if (request.decision === "D3" && !rule.admin) return refuse("signerNotAdmin");
    const target = (await client.query<{ id: string }>("SELECT target_id::text AS id FROM legacy_import_target")).rows[0]?.id;
    if (!target) return refuse("noTarget");
    if (request.decision === "D3") {
      // Lock the table against a new D1 between this check and the insert (0413's readers take SHARE too).
      await client.query("LOCK TABLE legacy_access_decisions IN SHARE MODE");
      const member = (await client.query<{ revision: string; value: string; recorded_by: string | null }>(LATEST_D1_SQL)).rows[0];
      if (!member || member.value !== request.value) return refuse("noMember");
      if (member.revision !== request.memberRevision) return refuse("memberChanged");
      if (member.recorded_by === request.principalId) return refuse("signerIsRecorder");
      const claim = (await client.query<{ revision: string }>(LATEST_D2_SQL)).rows[0];
      if (!claim) return refuse("noClaim");
      if (claim.revision !== request.claimRevision) return refuse("claimChanged");
    }
    const id = randomUUID(), token = randomBytes(32).toString("base64url");
    // Freshness again at the insert's own timestamp: the sign-in may have aged past the limit while this request
    // waited for the lock above. Then nothing is inserted (never a CHECK violation) and the page asks for a new sign-in.
    const inserted = await client.query(`WITH t AS (SELECT clock_timestamp() AS now) INSERT INTO legacy_access_decision_authorizations
        (id, token_hash, principal_id, operator_org_id, auth_time, target_id, decision, value, member_revision, desk_url, linear_id, issued_at, expires_at,
         claim_revision)
      SELECT $1,$2,$3,$4,to_timestamp($5),$6,$7,$8,$9,$10,$11,t.now,t.now + make_interval(mins => $12),$14 FROM t
      WHERE to_timestamp($5) <= t.now AND t.now - to_timestamp($5) <= make_interval(secs => $13)`,
    [id, tokenHash(token), request.principalId, request.operatorOrgId, request.authTime, target, request.decision, request.value,
      request.memberRevision ?? null, request.deskUrl, request.linearId, AUTHORIZATION_MINUTES, FRESH_SIGN_IN_SECONDS, request.claimRevision ?? null]);
    if (inserted.rowCount !== 1) return refuse("reauthStale");
    return { kind: "issued", id, token, targetId: target };
  });
}

export type RecordRefusal = "decision" | "decisionAuthorization" | "decisionOperator" | "decisionSigner" | "decisionValue";
export type RecordOutcome = { kind: "recorded"; revision: string; recorder: string; authorizationId: string } | { kind: "refused"; code: RecordRefusal };

/**
 * Records one decision from its authorization, on the import writer's session. The authorization must be unused,
 * unexpired, issued for this target and operator organization, and match the requested decision exactly; its
 * principal must still be an operator admin. A refusal writes nothing and leaves the authorization unused. The insert
 * trigger (0416) checks all of this again and marks the authorization used in the same statement.
 */
export async function recordAccessDecision(writer: pg.Pool, token: string, request: DecisionRequest, operatorOrgId: string): Promise<RecordOutcome> {
  const refuse = (code: RecordRefusal): RecordOutcome => ({ kind: "refused", code });
  if (!TOKEN.test(token) || !wellFormed(request)) return refuse("decision");
  try {
    return await transaction(writer, async (client): Promise<RecordOutcome> => {
      const a = (await client.query<{ id: string; principal_id: string; operator_org_id: string; target_ok: boolean; live: boolean; decision: string;
        value: string; desk_url: string; linear_id: string; member_revision: string | null; claim_revision: string | null }>(
        `SELECT id::text AS id, principal_id, operator_org_id, target_id IS NOT DISTINCT FROM (SELECT target_id FROM legacy_import_target) AS target_ok,
            used_at IS NULL AND expires_at > clock_timestamp() AS live, decision, value, desk_url, linear_id, member_revision::text AS member_revision,
            claim_revision::text AS claim_revision
           FROM legacy_access_decision_authorizations WHERE token_hash = $1 FOR UPDATE`, [tokenHash(token)])).rows[0];
      if (!a || !a.live || !a.target_ok || a.operator_org_id !== operatorOrgId || a.decision !== request.decision || a.value !== request.value
        || a.desk_url !== request.deskUrl || a.linear_id !== request.linearId) return refuse("decisionAuthorization");
      if (a.decision === "D3") {
        await client.query("LOCK TABLE legacy_access_decisions IN SHARE ROW EXCLUSIVE MODE");
        const member = (await client.query<{ revision: string; value: string }>(LATEST_D1_SQL)).rows[0];
        if (!member || member.revision !== a.member_revision || member.value !== a.value) return refuse("decisionAuthorization");
        const claim = (await client.query<{ revision: string }>(LATEST_D2_SQL)).rows[0];
        if (!claim || claim.revision !== a.claim_revision) return refuse("decisionAuthorization");
      }
      const rule = await operatorRule(client, a.principal_id, a.operator_org_id);
      if (!(a.decision === "D3" ? rule.admin : rule.member)) return refuse("decisionOperator");
      const { rows: [row] } = await client.query<{ revision: string }>(
        `INSERT INTO legacy_access_decisions (decision, value, desk_url, linear_id, member_revision, recorded_by, authorization_id, claim_revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING revision::text AS revision`,
        [a.decision, a.value, a.desk_url, a.linear_id, a.member_revision, a.principal_id, a.id, a.claim_revision]);
      return { kind: "recorded", revision: row!.revision, recorder: a.principal_id, authorizationId: a.id };
    });
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === "23514" && constraint === "legacy_access_decisions_signoff_separate") return refuse("decisionSigner");
    if (code === "23514" && constraint === "legacy_access_decisions_operator") return refuse("decisionOperator");
    if (code === "23514" && (constraint === "legacy_access_decisions_authorized" || constraint === "legacy_access_decisions_signoff_latest")) return refuse("decisionAuthorization");
    if (code === "23514") return refuse("decisionValue");
    throw error;
  }
}
