import type pg from "pg";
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
export async function accessTerms(db: Database): Promise<Terms | null> {
  const { rows } = await db.query<{ decision: string; revision: string; value: string; member_revision: string | null }>(
    "SELECT DISTINCT ON (decision) decision,revision,value,member_revision FROM legacy_access_decisions ORDER BY decision,revision DESC");
  const [member, claim, signoff] = rows;
  if (member?.decision !== "D1" || claim?.decision !== "D2" || signoff?.decision !== "D3" ||
      signoff.member_revision !== member.revision || signoff.value !== member.value ||
      (claim.value !== "offer" && claim.value !== "staffOnly")) return null;
  const revision = rows.map((r) => r.revision).join(".");
  if (member.value === "org-owner/subtree") return { policy: claim.value, role: "org-owner", scope: "subtree", revision };
  if (member.value === "recruiter/self") return { policy: claim.value, role: "recruiter", scope: "self", revision };
  return null;
}

export async function readAccessPolicy(db: Database): Promise<Policy> {
  try { return (await accessTerms(db))?.policy ?? "staffOnly"; }
  catch { return "staffOnly"; }
}

export async function recordAccessDecision(db: Database, decision: string, value: string, deskUrl: string, linearId: string) {
  // The CLI also holds the import writer. Bind D3 to the latest matching D1
  // in the insert itself. No matching current decision fails the CHECK.
  await db.query(`INSERT INTO legacy_access_decisions (decision, value, desk_url, linear_id, member_revision)
    VALUES ($1,$2,$3,$4,CASE WHEN $1 = 'D3' THEN
      (SELECT revision FROM (SELECT revision,value FROM legacy_access_decisions
       WHERE decision = 'D1' ORDER BY revision DESC LIMIT 1) m WHERE m.value = $2) END)`,
    [decision, value, deskUrl, linearId]);
}
