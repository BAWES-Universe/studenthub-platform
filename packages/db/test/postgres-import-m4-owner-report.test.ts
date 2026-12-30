import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, OWNER_REPORT_REQUIRED_MIGRATION, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic journeys for `m4 ownerreport` (legacy access, before-enable item 5): which imported companies and
// stores nobody can run after the write. Each journey has a database of its own; every CLI connection goes to it.
const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (OWNER_REPORT_LEDGER, set only by the harness, with OWNER_REPORT_RUN): before
 * each CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly
 * the databases this run made. Run directly, nothing is recorded.
 */
const LEDGER = process.env.OWNER_REPORT_LEDGER;
if (LEDGER !== undefined && (process.env.OWNER_REPORT_RUN === undefined || path.basename(LEDGER) !== `${process.env.OWNER_REPORT_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("OWNER_REPORT_LEDGER is not this run's ledger");
/** OWNER_REPORT_RECORD_DELAY_MS (harness record-window controls only) holds the suite between a CREATE's commit and its record. */
const RECORD_DELAY_MS = Number(process.env.OWNER_REPORT_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's admin tag (`<run prefix>admin`), so the harness's sweep can end it by that tag.
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.OWNER_REPORT_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "OWNER_REPORT_RUN is a short lower-case token");
const PREFIX = `ownr_${RUN}_`;
const ACTOR = createHash("sha256").update("legacy-import:owner-report").digest("hex");
const NOW = "2026-12-27T06:00:00.000Z";
const REF = "a".repeat(64);

before(() => { assert.ok(URL, "DATABASE_URL is required for the owner report journeys"); });

type World = Awaited<ReturnType<typeof world>>;

/** A fresh database, a staging marker, and helpers that seed one imported company or store with its access state. */
async function world(t: TestContext) {
  const db: IsolatedImportDatabase = await ownDatabase("owners", (drop) => t.after(drop), PREFIX);
  const { pool } = db;
  const dir = mkdtempSync(path.join(tmpdir(), `ownr-${RUN}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  const sql = (text: string, ...values: unknown[]) => pool.query(text, values);
  for (const p of ["owner1", "owner2", "finance1", "manager1", "manager2", "staff1"]) await sql("INSERT INTO principals (id, email) VALUES ($1, $1 || '@example.invalid')", p);
  /** An imported company (id map 'company' -> 'organization'), optionally under a parent organization. */
  const company = async (legacyId: string, parent: string | null = null) => {
    const org = `org-${legacyId}-${randomUUID().slice(0, 8)}`;
    await sql("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic company', $2)", org, parent);
    await sql("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ('company', $1, 'organization', $2, 'imported', $3)", legacyId, org, "b".repeat(64));
    return org;
  };
  /** An imported store of that organization (id map 'store' -> 'organization_store'). */
  const store = async (legacyId: string, org: string, status: "active" | "deleted" = "active") => {
    const id = randomUUID();
    await sql(`INSERT INTO organization_stores (id, org_id, name, status, created_by_ref, updated_by_ref, deleted_at)
      VALUES ($1, $2, 'Synthetic shop', $3, $4, $4, CASE WHEN $3 = 'deleted' THEN clock_timestamp() END)`, id, org, status, REF);
    await sql("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ('store', $1, 'organization_store', $2, 'imported', $3)", legacyId, id, "c".repeat(64));
    return id;
  };
  const grant = (principal: string, org: string, role: string, scope: "self" | "subtree") =>
    sql("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, $4)", principal, org, role, scope);
  const storeManager = async (principal: string, org: string, storeId: string, revoked = false) => {
    await sql(`INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, 'staff1')`, randomUUID(), org, storeId, principal);
    if (revoked) await sql("UPDATE store_manager_access SET revoked_at = clock_timestamp(), revoked_by = 'staff1' WHERE store_id = $1 AND principal_id = $2", storeId, principal);
  };
  let seq = 0;
  /**
   * One legacy access record (offer or review) with its current pointer, in one transaction (the pointer and the
   * live row reference each other, deferred). `kind` and `state` pick the columns each state's checks require.
   */
  const access = async (kind: "offer" | "review", state: string, org: string, storeId: string | null, opts: { expired?: boolean } = {}) => {
    const legacyTable = storeId ? "store_manager" : "company_contact";
    const legacyId = `src${++seq}`;
    const hex = (n: number) => createHash("sha256").update(`${legacyId}:${n}`).digest("hex");
    const id = randomUUID();
    const recordId = kind === "offer" ? id : `${id.slice(0, 14)}8${id.slice(15)}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const live = state !== "withdrawn";
      if (live) await client.query("INSERT INTO legacy_access_current (legacy_table, legacy_id, kind, record_id) VALUES ($1, $2, $3, $4)", [legacyTable, legacyId, kind, recordId]);
      const withdrawn = state === "withdrawn" ? ", withdrawn_at, withdrawn_reason" : "";
      const withdrawnValues = state === "withdrawn" ? ", clock_timestamp(), 'revoked'" : "";
      const store = storeId ? "store-manager" : "org-owner", scope = storeId ? "self" : "subtree";
      if (kind === "offer") {
        const claimed = state === "claimed" ? ", claimed_by, claimed_at, grant_ref, role, scope" : "";
        const claimedValues = state === "claimed" ? `, 'owner2', clock_timestamp(), 'grant-${legacyId}', '${store}', '${scope}'` : "";
        await client.query(`INSERT INTO legacy_access_offers (id, legacy_table, legacy_id, org_id, store_id, invocation, digest, state, email_hmac, expires_at${withdrawn}${claimed})
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${withdrawnValues}${claimedValues})`,
          [recordId, legacyTable, legacyId, org, storeId, randomUUID(), hex(1), state, hex(2), opts.expired ? "2026-01-01T00:00:00Z" : "2099-01-01T00:00:00Z"]);
      } else {
        const assigned = state === "assigned" ? ", assigned_to, assigned_by, assigned_at, grant_ref, role, scope, evidence, assignment_reason" : "";
        const assignedValues = state === "assigned" ? `, 'owner2', 'staff1', clock_timestamp(), 'grant-${legacyId}', '${store}', '${scope}', 'Synthetic evidence', 'Synthetic reason'` : "";
        const dismissed = state === "dismissed" ? ", dismissed_by, dismissed_at, dismissal_reason" : "";
        const dismissedValues = state === "dismissed" ? ", 'staff1', clock_timestamp(), 'notConfirmed'" : "";
        await client.query(`INSERT INTO legacy_access_review (id, legacy_table, legacy_id, org_id, store_id, invocation, digest, state, reason, contact_display${withdrawn}${assigned}${dismissed})
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'access.staffOnlyPolicy', 'Synthetic Person'${withdrawnValues}${assignedValues}${dismissedValues})`,
          [recordId, legacyTable, legacyId, org, storeId, randomUUID(), hex(1), state]);
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  };
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_DATABASE_URL: db.url };
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => { throw new Error("ownerreport takes no refresh lock"); },
    reader: () => { throw new Error("ownerreport reads no legacy copy"); },
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, "unused-operator", { digest: randomBytes(32), civilId: randomBytes(32) }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const run = async (extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main(["ownerreport"], d);
    const file = (what: string) => path.join(dir, "out", `${d.env.M4_INVOCATION}.ownerreport.${what}.json`);
    return { exit, receipt: JSON.parse(readFileSync(file("receipt"), "utf8")) as M4Receipt,
      report: () => JSON.parse(readFileSync(file("report"), "utf8")) as { imported: unknown; ids: Record<string, string[]> } };
  };
  const outputs = () => readdirSync(path.join(dir, "out")).map((name) => readFileSync(path.join(dir, "out", name), "utf8"));
  return { db, pool, sql, company, store, grant, storeManager, access, run, outputs };
}

/** Every public table, each as its rows' whole text, sorted. */
async function snapshot(pool: World["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}

test("OWNER_REPORT_COVERAGE each imported company and store is ownerless exactly when no grant, open unexpired offer or open or assigned staff item reaches it", async (t) => {
  const w = await world(t);
  // Companies. Covered: an owner, a recruiter, a subtree owner above, an open offer, an open or assigned staff item.
  const c1 = await w.company("101"); await w.grant("owner1", c1, "org-owner", "subtree");
  const c2 = await w.company("102"); await w.grant("owner2", c2, "recruiter", "self");
  await w.company("103", c1); // under c1's subtree owner
  const c6 = await w.company("106"); await w.access("offer", "open", c6, null);
  const c9 = await w.company("109"); await w.access("review", "open", c9, null);
  const c10 = await w.company("110"); await w.access("review", "assigned", c10, null);
  // Ownerless: a self-scoped recruiter above, a finance member only, an expired offer, a claimed offer whose grant is
  // gone, a dismissed staff item, a withdrawn offer, nothing at all, and a company whose only path is a store's.
  await w.company("104", c2);
  const c5 = await w.company("105"); await w.grant("finance1", c5, "finance", "self");
  const c7 = await w.company("107"); await w.access("offer", "open", c7, null, { expired: true });
  const c8 = await w.company("108"); await w.access("offer", "claimed", c8, null);
  const c11 = await w.company("111"); await w.access("review", "dismissed", c11, null);
  const c12 = await w.company("112"); await w.access("offer", "withdrawn", c12, null);
  const c13 = await w.company("113");
  // Stores. Covered: a live store manager, an open store offer, an open store item.
  const s1 = await w.store("201", c13); await w.storeManager("manager1", c13, s1);
  const s5 = await w.store("205", c13); await w.access("offer", "open", c13, s5);
  const s6 = await w.store("206", c1); await w.access("review", "open", c1, s6);
  // Ownerless stores: a revoked manager (its company is ownerless too), none under a covered company, one whose
  // company has a company-level offer only (that offer never reaches a store), and an expired store offer.
  const s2 = await w.store("202", c13); await w.storeManager("manager2", c13, s2, true);
  await w.store("203", c1);
  await w.store("207", c6);
  const s8 = await w.store("208", c5); await w.access("offer", "open", c5, s8, { expired: true });
  // A deleted store is not reported.
  await w.store("204", c13, "deleted");
  const before = await snapshot(w.pool);
  const r = await w.run();
  assert.deepEqual([r.exit, r.receipt.kind, r.receipt.status], [0, "ownerreport", "ok"], "the report is written");
  assert.deepEqual(r.report().ids, {
    "owner.company": ["104", "105", "107", "108", "111", "112", "113"],
    "owner.store": ["202", "203", "207", "208"],
    "owner.storeAndCompany": ["202", "208"],
  }, "the ownerless companies and stores, by legacy id");
  assert.deepEqual(r.report().imported, { companies: 13, stores: 7 }, "imported companies, and imported active stores");
  assert.deepEqual(r.receipt.owners, { imported: { companies: 13, stores: 7 }, rules: { "owner.company": 7, "owner.store": 4, "owner.storeAndCompany": 2 } },
    "the receipt carries counts only");
  for (const id of ["104", "113", "202", "208"]) assert.ok(!JSON.stringify(r.receipt).includes(`"${id}"`), "no legacy id in the receipt");
  for (const text of w.outputs()) for (const v of ["Synthetic Person", "example.invalid", "owner1", "manager1", c1]) assert.ok(!text.includes(v), "no name, address, principal or organization id in any output");
  assert.deepEqual(await snapshot(w.pool), before, "the report writes nothing");
});

test("OWNER_REPORT_REFUSED the report is refused on a target that is not the stated staging target or not migrated", async (t) => {
  const w = await world(t);
  await w.company("301");
  const other = await w.run({ M4_TARGET_ID: randomUUID() });
  assert.deepEqual([other.exit, other.receipt.status, other.receipt.code, other.receipt.owners], [2, "refused", "target", undefined], "another target is refused");
  await w.sql("DELETE FROM schema_migrations WHERE version = $1", OWNER_REPORT_REQUIRED_MIGRATION);
  const schema = await w.run();
  assert.deepEqual([schema.exit, schema.receipt.status, schema.receipt.code, schema.receipt.owners], [2, "refused", "schema", undefined], "a target without the access schema is refused");
});
