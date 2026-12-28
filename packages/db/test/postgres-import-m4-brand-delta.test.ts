import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Report, M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 deltas and deletions for brand links: what `m4 write` does today when a legacy brand's company link changes
// between two runs. After a complete first write (two companies, two brands, each linked to its company), legacy
// moves a brand to the other company, clears a brand's company, hard-deletes a brand, or adds a new linked brand.
// For each, the second and third `plan` + `write` pin the exit code, the receipt status, the catalogue.brand and
// brand_company step counts, rule codes and write outcomes, the vanished and stale counts, and organization_brands and the
// brand id map rows row for row; every other public table is compared row for row too. It is a characterization of
// today's CLI, not a change to it.
//
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix bdlt_<run>_, where <run> is
// BRAND_DELTA_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and
// dropped afterwards; its temporary directory is named bdlt-<run>- so a harness can sweep what a killed run leaves.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (BRAND_DELTA_LEDGER, set only by the harness, with BRAND_DELTA_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.BRAND_DELTA_LEDGER;
if (LEDGER !== undefined && (process.env.BRAND_DELTA_RUN === undefined || path.basename(LEDGER) !== `${process.env.BRAND_DELTA_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("BRAND_DELTA_LEDGER is not this run's ledger");
/**
 * BRAND_DELTA_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.BRAND_DELTA_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's admin tag (`<run prefix>admin`), so the harness's sweep can end it by that tag
  // even before its CREATE shows in pg_stat_activity (helpers/run-database-ledger).
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.BRAND_DELTA_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "BRAND_DELTA_RUN is a short lower-case token");
const PREFIX = `bdlt_${RUN}_`;
const ACTOR = createHash("sha256").update("legacy-import:brand-delta").digest("hex");
const NOW = "2026-12-22T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
type Row = Record<string, unknown>;
type Sources = Record<M4Table, Row[]>;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the brand delta journeys");
});

// Two top-level companies, A (7001) and B (7002); brand b1 is A's and b2 is B's. No store names a brand, so only the
// brand link step reads them.
const A = "7001", B = "7002";
const B1 = "bdlt-b1", B2 = "bdlt-b2", B3 = "bdlt-b3";
const brand = (uuid: string, company: number | null, name: string): Row =>
  ({ brand_uuid: uuid, company_id: company, brand_name_en: name, brand_created_datetime: null, brand_updated_datetime: null });
const legacy = (): Sources => ({
  country: [], currency: [], bank: [], tag: [], mall: [], university: [], area: [], store: [],
  store_manager: [], contact: [], company_contact: [], contact_email: [], contact_phone: [], candidate: [],
  brand: [brand(B1, Number(A), "Synthetic Brand One"), brand(B2, Number(B), "Synthetic Brand Two")],
  company: [
    { company_id: Number(A), parent_company_id: null, deleted: 0, company_name: "Synthetic Company A" },
    { company_id: Number(B), parent_company_id: null, deleted: 0, company_name: "Synthetic Company B" },
  ],
});

/** A fresh database of the journey's own, with the operator organization. */
async function isolated(t: TestContext): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await ownDatabase("brand", (drop) => t.after(drop), PREFIX);
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM legacy_id_maps) AS m, (SELECT count(*)::int FROM organization_brands) AS b")).rows,
    [{ m: 0, b: 0 }], "the journey's own database starts with no id map row and no brand link");
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

/** A staging-marked target, the CLI's deps over the current synthetic rows, and a plan + write pair. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Sources) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), `bdlt-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-22T01:00:00.000Z", finishedAt: "2026-12-22T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
    // Every CLI connection is to the journey's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, mode: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${mode}.${what}.json`), "utf8"));
  const once = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main([mode], d);
    return { exit, receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as M4Report & { vanished?: Record<string, string[]> } };
  };
  /** A reviewed plan, then the write bound to it. */
  const write = async () => {
    const plan = await once("plan");
    assert.equal(plan.exit, 0, "the plan runs");
    return { plan, ...(await once("write", { M4_EXPECTED_PLAN: plan.receipt.plan! })) };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((name) => name.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { once, write, receipts };
}

/** Every public table, each as its rows' whole text, sorted. */
async function snapshot(pool: IsolatedImportDatabase["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The tables whose rows differ between two snapshots, and for each the rows added and removed. */
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = new Set(before[t] ?? []), b = new Set(after[t] ?? []);
    const added = [...b].filter((r) => !a.has(r)), removed = [...a].filter((r) => !b.has(r));
    if (added.length || removed.length) out[t] = { added, removed };
  }
  return out;
}
/** The latest-write stamp every write updates whatever legacy holds; journey() checks it apart, against each receipt. */
// The latest write and its access handoff (0417) name each invocation, so they change on every replay.
const BOOKKEEPING = new Set(["public.legacy_import_last_write", "public.legacy_access_handoff"]);
function changedTables(before: Record<string, string[]>, after: Record<string, string[]>) {
  return Object.fromEntries(Object.entries(diff(before, after)).filter(([t]) => !BOOKKEEPING.has(t)));
}

/** organization_brands as [brand legacy id, organization legacy company id], by the id map; and the brand id map rows whole. */
async function links(pool: IsolatedImportDatabase["pool"]): Promise<string[][]> {
  const { rows } = await pool.query<{ brand: string; company: string }>(
    `SELECT b.legacy_id AS brand, c.legacy_id AS company FROM organization_brands ob
       JOIN legacy_id_maps b ON b.legacy_table = 'brand' AND b.entity = 'catalogue_item' AND b.platform_id = ob.brand_id::text
       JOIN legacy_id_maps c ON c.legacy_table = 'company' AND c.entity = 'organization' AND c.platform_id = ob.org_id
     ORDER BY 1`);
  return rows.map((r) => [r.brand, r.company]);
}
const mapRows = async (pool: IsolatedImportDatabase["pool"], table: string) =>
  (await pool.query<{ r: string }>("SELECT (legacy_id, entity, platform_id, outcome, digest)::text AS r FROM legacy_id_maps WHERE legacy_table = $1 ORDER BY legacy_id", [table])).rows.map((x) => x.r);

type Step = { legacy: number; mapped: number; rules: Record<string, number>; issueIds: Record<string, readonly string[]>; write?: Record<string, unknown> };
const stepOf = (report: M4Report, name: string) => {
  const s = report.steps.find((x) => x.step === name)!;
  return { legacy: s.legacy, mapped: s.mapped, rules: s.rules, issueIds: s.issueIds, write: s.write } as Step;
};
/** The vanished and stale counts, each with the zero entries left out. */
const vanishedOf = (receipt: M4Receipt) => Object.fromEntries(Object.entries(receipt.vanished ?? {}).filter(([, n]) => n > 0));
const staleOf = (receipt: M4Receipt) => Object.fromEntries(Object.entries(receipt.stale ?? {}).filter(([, n]) => n > 0));

/** Baseline write (complete), legacy changes, second write, third write on the same rows. */
async function journey(t: TestContext, change: (s: Sources) => Sources) {
  const db = await isolated(t);
  let sources = legacy();
  const h = await harness(t, db, () => sources);
  assert.equal((await h.once("keycheck")).exit, 0, "the key check is provisioned");
  const baseline = await h.write();
  assert.deepEqual([baseline.exit, baseline.receipt.status, vanishedOf(baseline.receipt), staleOf(baseline.receipt)], [0, "ok", {}, {}], "the baseline write completes");
  assert.deepEqual(await links(db.pool), [[B1, A], [B2, B]], "the baseline links b1 to A and b2 to B");
  const stored = await snapshot(db.pool);
  const storedMaps = { brand: await mapRows(db.pool, "brand"), brand_company: await mapRows(db.pool, "brand_company") };
  sources = change(sources);
  const stamped = async (run: Awaited<ReturnType<typeof h.write>>) => {
    assert.deepEqual((await db.pool.query("SELECT invocation::text AS invocation, status FROM legacy_import_last_write")).rows,
      [{ invocation: run.receipt.invocation, status: run.receipt.status }], "the latest-write stamp is this write's, with its status");
    return run;
  };
  const second = await stamped(await h.write());
  const afterSecond = await snapshot(db.pool);
  const third = await stamped(await h.write());
  const afterThird = await snapshot(db.pool);
  return { db, h, baseline, second, third, stored, storedMaps, afterSecond, afterThird };
}
/** The private report's stale ids, with the empty entries left out. */
function staleIds(run: Awaited<ReturnType<typeof journey>>["second"]) {
  return Object.fromEntries(Object.entries((run.report() as { stale?: Record<string, string[]> }).stale ?? {}).filter(([, ids]) => ids.length > 0));
}
type Journey = Awaited<ReturnType<typeof journey>>;
type Run = Journey["second"];

/** The second and third writes: exit, status, vanished counts, and the two brand steps. */
function outcome(run: Run) {
  return { exit: run.exit, status: run.receipt.status, vanished: vanishedOf(run.receipt), stale: staleOf(run.receipt),
    catalogueBrand: stepOf(run.report(), "catalogue.brand"), brandCompany: stepOf(run.report(), "brand_company") };
}
/** No receipt carries a brand id, company id or name. */
function noPrivate(j: Journey) {
  for (const f of j.h.receipts()) for (const v of [B1, B2, B3, "Synthetic"]) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
}
const write = (w: Partial<Record<"inserted" | "adopted" | "unchanged", number>> & { conflicts?: string[]; refused?: Record<string, string[]> }) =>
  ({ inserted: 0, merged: 0, adopted: 0, unchanged: 0, conflicts: [], refused: {}, ...w });

test("BRAND_DELTA_MOVED a brand moved to another company is a held conflict and the old link stays", async (t) => {
  const j = await journey(t, (s) => ({ ...s, brand: [brand(B1, Number(B), "Synthetic Brand One"), s.brand[1]!] }));
  const second = outcome(j.second);
  assert.deepEqual([second.exit, second.status], [3, "refused_rows"], "the moved brand ends the write as refused_rows (exit 3)");
  assert.deepEqual(second.brandCompany, { legacy: 2, mapped: 2, rules: {}, issueIds: {}, write: write({ unchanged: 1, conflicts: [B1] }) },
    "the moved brand's link is a conflict, named by brand id, and the other is unchanged");
  assert.deepEqual(second.catalogueBrand, { legacy: 2, mapped: 2, rules: {}, issueIds: {}, write: write({ unchanged: 2 }) }, "the brand catalogue items are unchanged");
  assert.deepEqual([second.vanished, second.stale], [{}, {}], "nothing has vanished and no link is stale: the plan still links b1");
  assert.deepEqual(await links(j.db.pool), [[B1, A], [B2, B]], "b1 stays linked to A: the conflict is held, not overwritten");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "no other table changes, row for row");
  assert.deepEqual(outcome(j.third), second, "a third write on the same rows reports the same");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  noPrivate(j);
});

test("BRAND_DELTA_CLEARED a brand whose company is cleared is a plan issue and a stale link, the write is incomplete and the old link stays", async (t) => {
  const j = await journey(t, (s) => ({ ...s, brand: [brand(B1, null, "Synthetic Brand One"), s.brand[1]!] }));
  const second = outcome(j.second);
  assert.deepEqual(second.brandCompany, { legacy: 2, mapped: 1, rules: { "brand.noCompany": 1 }, issueIds: { "brand.noCompany": [B1] }, write: write({ unchanged: 1 }) },
    "the cleared brand is set aside under brand.noCompany and not written");
  assert.deepEqual(second.catalogueBrand, { legacy: 2, mapped: 2, rules: {}, issueIds: {}, write: write({ unchanged: 2 }) }, "the brand catalogue items are unchanged");
  assert.deepEqual([second.vanished, second.stale], [{}, { brand_company: 1 }], "the cleared brand's link is stale, and nothing has vanished");
  assert.deepEqual(staleIds(j.second), { brand_company: [B1] }, "the private report names the stale link by brand id");
  assert.deepEqual([second.exit, second.status], [3, "incomplete"], "the stale link leaves the write incomplete (exit 3)");
  assert.deepEqual(await links(j.db.pool), [[B1, A], [B2, B]], "b1 stays linked to A");
  assert.deepEqual(await mapRows(j.db.pool, "brand_company"), j.storedMaps.brand_company, "the brand_company id map rows are unchanged");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "no other table changes, row for row");
  assert.deepEqual(outcome(j.third), second, "a third write on the same rows reports the same");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  noPrivate(j);
});

test("BRAND_DELTA_DELETED a hard-deleted brand vanishes from the catalogue, its link is stale and stays", async (t) => {
  const j = await journey(t, (s) => ({ ...s, brand: [s.brand[1]!] }));
  const second = outcome(j.second);
  assert.deepEqual([second.exit, second.status], [3, "incomplete"], "the deleted brand leaves the write incomplete (exit 3)");
  assert.deepEqual([second.vanished, second.stale], [{ "catalogue.brand": 1 }, { brand_company: 1 }], "the deleted brand vanished from the catalogue and its link is stale");
  assert.deepEqual([j.second.report().vanished?.["catalogue.brand"], staleIds(j.second)], [[B1], { brand_company: [B1] }], "the private report names the vanished brand and its stale link by id");
  assert.deepEqual(second.brandCompany, { legacy: 1, mapped: 1, rules: {}, issueIds: {}, write: write({ unchanged: 1 }) },
    "the brand_company step sees only the brand legacy still has");
  assert.deepEqual(second.catalogueBrand, { legacy: 1, mapped: 1, rules: {}, issueIds: {}, write: write({ unchanged: 1 }) }, "the remaining brand item is unchanged");
  assert.deepEqual(await links(j.db.pool), [[B1, A], [B2, B]], "b1's link to A stays");
  assert.deepEqual({ brand: await mapRows(j.db.pool, "brand"), brand_company: await mapRows(j.db.pool, "brand_company") }, j.storedMaps,
    "the brand and brand_company id map rows are unchanged");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "no other table changes, row for row");
  assert.deepEqual(outcome(j.third), second, "a third write on the same rows reports the same");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  noPrivate(j);
});

test("BRAND_DELTA_ADDED a new brand linked to a company is inserted and the write is ok", async (t) => {
  const j = await journey(t, (s) => ({ ...s, brand: [...s.brand, brand(B3, Number(A), "Synthetic Brand Three")] }));
  const second = outcome(j.second);
  assert.deepEqual([second.exit, second.status, second.vanished, second.stale], [0, "ok", {}, {}], "the new brand leaves the write ok (exit 0)");
  assert.deepEqual(second.brandCompany, { legacy: 3, mapped: 3, rules: {}, issueIds: {}, write: write({ inserted: 1, unchanged: 2 }) }, "the new brand's link is inserted");
  assert.deepEqual(second.catalogueBrand, { legacy: 3, mapped: 3, rules: {}, issueIds: {}, write: write({ inserted: 1, unchanged: 2 }) }, "the new brand's item is inserted");
  assert.deepEqual(await links(j.db.pool), [[B1, A], [B2, B], [B3, A]], "b3 is linked to A");
  const changed = changedTables(j.stored, j.afterSecond);
  assert.deepEqual(Object.keys(changed).sort(), ["public.catalogue_items", "public.legacy_id_maps", "public.organization_brands"], "only the brand item, its link and their id map rows are added");
  assert.ok(Object.values(changed).every((c) => c.removed.length === 0), "no row is removed or changed");
  assert.deepEqual([changed["public.catalogue_items"]!.added.length, changed["public.legacy_id_maps"]!.added.length, changed["public.organization_brands"]!.added.length], [1, 2, 1],
    "one item, two id map rows (brand, brand_company) and one link");
  const third = outcome(j.third);
  assert.deepEqual([third.exit, third.status, third.brandCompany.write, third.catalogueBrand.write], [0, "ok", write({ unchanged: 3 }), write({ unchanged: 3 })],
    "a third write on the same rows finds all three unchanged");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  noPrivate(j);
});
