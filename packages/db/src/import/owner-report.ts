// Before-enable item 5 (legacy access): the no-owner cutover report. After the M-4 write and the
// legacy access step, it lists every imported legacy company and store that nobody can run:
//
// - owner.company: an imported company (legacy_id_maps 'company' -> 'organization') with no
//   org-owner or recruiter grant on it (or an org-owner or recruiter subtree grant on an ancestor),
//   no open, unexpired company-level legacy access offer and no open or assigned company-level staff
//   review item;
// - owner.store: an imported, active store (legacy_id_maps 'store' -> 'organization_store') with no
//   live store manager grant (store_manager_access, not revoked), no open, unexpired store-level
//   offer and no open or assigned store-level review item;
// - owner.storeAndCompany: a store in owner.store whose company is also in owner.company, so nobody
//   at all reaches it.
//
// A company that never had a legacy member counts the same as one whose members were all declined,
// withdrawn or dismissed: either way staff must find it an owner. It reads only ids: no name, address
// or principal leaves this module. Everything is read in one read-only, repeatable-read transaction,
// so the lists and totals describe one moment. It writes nothing.

import type { Pool as PgPool } from "pg";

export const OWNER_REPORT_RULES = ["owner.company", "owner.store", "owner.storeAndCompany"] as const;
export type OwnerReportRule = (typeof OWNER_REPORT_RULES)[number];

export interface OwnerReport {
  /** Imported companies and imported active stores. */
  readonly imported: { readonly companies: number; readonly stores: number };
  /** Legacy company ids (owner.company) or legacy store ids (the store rules), sorted, each at most once. */
  readonly ids: { readonly [R in OwnerReportRule]: readonly string[] };
}

// The id map's own legacy id contract (migration 0650).
const LEGACY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Imported companies, each with whether anyone can run it. */
const COMPANIES = `
  WITH RECURSIVE companies AS (
    SELECT m.legacy_id, o.id AS org_id FROM legacy_id_maps m JOIN organizations o ON o.id = m.platform_id
    WHERE m.legacy_table = 'company' AND m.entity = 'organization'),
  -- Each company with itself (depth 0) and every ancestor above it.
  chain AS (
    SELECT c.org_id, c.org_id AS up, 0 AS depth FROM companies c
    UNION ALL
    SELECT ch.org_id, o.parent_org_id, ch.depth + 1 FROM chain ch JOIN organizations o ON o.id = ch.up
    WHERE o.parent_org_id IS NOT NULL AND ch.depth < 64)
  SELECT c.legacy_id, (
      EXISTS (SELECT 1 FROM chain ch JOIN grants g ON g.org_id = ch.up
        WHERE ch.org_id = c.org_id AND g.role IN ('org-owner', 'recruiter') AND (ch.depth = 0 OR g.scope = 'subtree'))
      OR EXISTS (SELECT 1 FROM legacy_access_offers f WHERE f.org_id = c.org_id AND f.store_id IS NULL
        AND f.replaced_by IS NULL AND f.state = 'open' AND f.expires_at > now())
      OR EXISTS (SELECT 1 FROM legacy_access_review r WHERE r.org_id = c.org_id AND r.store_id IS NULL
        AND r.replaced_by IS NULL AND r.state IN ('open', 'assigned'))
    ) AS covered
  FROM companies c ORDER BY c.legacy_id`;

/** Imported active stores, each with whether anyone can run it and its company's legacy id, if imported. */
const STORES = `
  SELECT m.legacy_id, s.org_id, (
      EXISTS (SELECT 1 FROM store_manager_access a WHERE a.store_id = s.id AND a.revoked_at IS NULL)
      OR EXISTS (SELECT 1 FROM legacy_access_offers f WHERE f.store_id = s.id
        AND f.replaced_by IS NULL AND f.state = 'open' AND f.expires_at > now())
      OR EXISTS (SELECT 1 FROM legacy_access_review r WHERE r.store_id = s.id
        AND r.replaced_by IS NULL AND r.state IN ('open', 'assigned'))
    ) AS covered
  FROM legacy_id_maps m JOIN organization_stores s ON s.id::text = m.platform_id
  WHERE m.legacy_table = 'store' AND m.entity = 'organization_store' AND s.status = 'active'
  ORDER BY m.legacy_id`;

/** Raised for any read or shape failure; it carries no row. */
export class OwnerReportError extends Error {
  constructor() { super("m4.owner.reportFailed"); }
}

const byText = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export async function readOwnerReport(pool: PgPool): Promise<OwnerReport> {
  let client;
  try { client = await pool.connect(); } catch { throw new OwnerReportError(); }
  let broken = false;
  // While checked out, a dropped connection emits `error` on the client, not the pool: without a listener it would end
  // the process before the CLI could publish `failed` (m4.owner.reportFailed). The query then rejects, and the broken
  // client is destroyed on release.
  const onError = () => { broken = true; };
  client.on("error", onError);
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // One moment for the whole report: `now()` is this transaction's start, so an offer is expired or not against the
    // same instant in both queries, and, being stable, it lets the planner hash the offer EXISTS instead of running it
    // per row (a volatile clock made the store query quadratic at legacy volume). A report that still runs long fails.
    await client.query("SET LOCAL statement_timeout = '120s'");
    const { rows: companies } = await client.query<{ legacy_id: string; covered: boolean }>(COMPANIES);
    // The company rows give each organization's legacy company id; a store's company is that organization.
    const companyOrgs = await client.query<{ legacy_id: string; org_id: string }>(
      "SELECT legacy_id, platform_id AS org_id FROM legacy_id_maps WHERE legacy_table = 'company' AND entity = 'organization'");
    const { rows: stores } = await client.query<{ legacy_id: string; org_id: string; covered: boolean }>(STORES);
    await client.query("COMMIT");
    const ids = [...companies, ...stores].map((r) => r.legacy_id);
    if (!ids.every((id) => typeof id === "string" && LEGACY_ID.test(id))) throw new OwnerReportError();
    if (![...companies, ...stores].every((r) => typeof r.covered === "boolean")) throw new OwnerReportError();
    const company = companies.filter((r) => !r.covered).map((r) => r.legacy_id).sort(byText);
    const ownerless = new Set(company);
    // An organization several legacy companies merged into is ownerless only when every one of them is.
    const orgOwnerless = new Map<string, boolean>();
    for (const r of companyOrgs.rows) orgOwnerless.set(r.org_id, (orgOwnerless.get(r.org_id) ?? true) && ownerless.has(r.legacy_id));
    const store = stores.filter((r) => !r.covered).map((r) => r.legacy_id).sort(byText);
    const storeAndCompany = stores.filter((r) => !r.covered && orgOwnerless.get(r.org_id) === true).map((r) => r.legacy_id).sort(byText);
    for (const list of [company, store]) if (new Set(list).size !== list.length) throw new OwnerReportError();
    return { imported: { companies: companies.length, stores: stores.length },
      ids: { "owner.company": company, "owner.store": store, "owner.storeAndCompany": storeAndCompany } };
  } catch {
    if (!broken) { try { await client.query("ROLLBACK"); } catch { broken = true; } }
    throw new OwnerReportError();
  } finally {
    client.off("error", onError);
    client.release(broken);
  }
}

/** Counts per rule, for a receipt that must carry no id. */
export function ownerReportCounts(report: OwnerReport): { imported: OwnerReport["imported"]; rules: Record<OwnerReportRule, number> } {
  return { imported: { ...report.imported },
    rules: Object.fromEntries(OWNER_REPORT_RULES.map((r) => [r, report.ids[r].length])) as Record<OwnerReportRule, number> };
}
