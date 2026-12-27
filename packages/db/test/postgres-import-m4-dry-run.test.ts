import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Report, M4Sources, M4Table, M4Writers } from "../../../tools/legacy-import/src/m4-run.js";
import { personSnapshotDigest } from "../src/import/person-snapshot-contract.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, variantsOf, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-4 dry-run journey (release matrix gate `dryRun`): the whole M-4 run, driven through the
// operator CLI (plan, keycheck, write, replay, a changed row), on synthetic rows shaped like
// every legacy table M-4 reads, against a migrated test database. It checks the reconciliation:
// every legacy row is either in the id map or set aside under a named rule in the private
// report, by legacy id only; receipts carry counts and rule codes only. Synthetic data only:
// no legacy copy is read and nothing here is a rehearsal on staging.
// Each test runs in a database of its own (helpers/isolated-import-database): created, migrated
// and proven fresh before any write, used by the test and every CLI connection, and dropped
// afterwards, so the marker, id maps and staged rows it checks are its own and nothing shared is
// deleted. The file is named postgres-* so test:db also runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:dry-run").digest("hex");
const NOW = "2026-12-09T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
/** A fresh database of this test's own, with the operator organization. */
async function isolated(t: TestContext): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await isolatedImportDatabase(URL, "m4", (drop) => t.after(drop));
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

type Row = Record<string, unknown>;

/** Legacy-shaped rows for every M-4 table: a clean core plus rows each mapper must set aside. */
function legacy(c: number, r: string, orphans = false): Record<M4Table, Row[]> {
  const letters = (n: number) => [...createHash("sha256").update(`${r}${n}`).digest()].slice(0, 3).map((b) => String.fromCharCode(65 + (b % 26))).join("");
  return {
    country: [
      { country_id: c, country_name_en: `Country ${r}`, country_nationality_name_en: `National ${r}` },
      { country_id: c + 1, country_name_en: "   ", country_nationality_name_en: null },
    ],
    currency: [{ currency_id: c, title: `Dinar ${r}`, code: letters(1), currency_symbol: "KD", decimal_place: 3, status: 1, datetime: "2020-01-01 10:00:00" }],
    bank: [{ bank_id: c, bank_name: `Bank ${r}`, bank_swift_code: null, bank_iban_code: null, bank_code_abk: null, bank_transfer_type: null, deleted: 0 }],
    tag: [{ tag_id: c, tag: `Tag ${r}`, created_at: "2020-01-01 10:00:00", updated_at: "2020-01-01 10:00:00" }],
    brand: [
      { brand_uuid: `${r}-b1`, company_id: c, brand_name_en: `Brand ${r}`, brand_created_datetime: null, brand_updated_datetime: null },
      // An orphan brand: its company is not in legacy. Mapped, then refused by the store.
      ...(orphans ? [{ brand_uuid: `${r}-b2`, company_id: c + 900, brand_name_en: `Orphan ${r}`, brand_created_datetime: null, brand_updated_datetime: null }] : []),
    ],
    mall: [{ mall_uuid: `${r}-m1`, mall_name_en: `Mall ${r}`, mall_created_datetime: null, mall_updated_datetime: null }],
    university: [{ university_id: c, university_name_en: `University ${r}`, university_created_at: null, university_updated_at: null, deleted: 0 }],
    area: [{ area_uuid: `${r}-a1`, area_name_en: `Area ${r}`, area_created_at: null, area_updated_at: null }],
    company: [
      { company_id: c, parent_company_id: null, deleted: 0, company_name: `Company ${r}` },
      { company_id: c + 1, parent_company_id: c, deleted: 0, company_name: `Branch ${r}` },
      { company_id: c + 2, parent_company_id: null, deleted: 1, company_name: `Closed ${r}` },
      { company_id: c + 3, parent_company_id: null, deleted: 0, company_name: "  " },
    ],
    store: [
      { store_id: c, company_id: c + 1, brand_uuid: null, mall_uuid: `${r}-m1`, store_name: `Store A ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
      { store_id: c + 1, company_id: c, brand_uuid: `${r}-b1`, mall_uuid: null, store_name: `Store B ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
      ...(orphans ? [{ store_id: c + 2, company_id: c + 900, brand_uuid: null, mall_uuid: null, store_name: `Store C ${r}`, store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 }] : []),
      { store_id: c + 3, company_id: c, brand_uuid: null, mall_uuid: null, store_name: "", store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 },
    ],
    store_manager: [],
    contact: [
      { contact_uuid: `${r}-p1`, contact_name: `Person ${r}`, contact_email: `p1-${r}@example.invalid`, deleted: 0 },
      { contact_uuid: `${r}-p2`, contact_name: `Member ${r}`, contact_email: `p2-${r}@example.invalid`, deleted: 0 },
    ],
    company_contact: [
      { company_contact_uuid: `${r}-l1`, contact_uuid: `${r}-p1`, company_id: c + 1, contact_position: "Manager", allow_access: 0, created_at: null, updated_at: null },
      { company_contact_uuid: `${r}-l2`, contact_uuid: `${r}-p2`, company_id: c, contact_position: null, allow_access: 1, created_at: null, updated_at: null },
      { company_contact_uuid: `${r}-l3`, contact_uuid: `${r}-p9`, company_id: c, contact_position: null, allow_access: 0, created_at: null, updated_at: null },
    ],
    contact_email: [{ email_uuid: `${r}-e1`, contact_uuid: `${r}-p1`, email_address: `p1-${r}@example.invalid`, email_created_datetime: null }],
    contact_phone: [{ phone_uuid: `${r}-t1`, contact_uuid: `${r}-p1`, phone_number: "+96550000001", phone_created_datetime: null }],
    candidate: [
      { candidate_id: c, deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en", country_id: c, university_id: c, candidate_area_uuid: `${r}-a1`,
        candidate_phone: `+965${String(c).slice(-8)}`, profile_url: `m4-${c}`, candidate_civil_id: String(c), candidate_civil_need_verification: 0,
        candidate_email: `s-${r}@example.invalid`, candidate_email_verification: 1 },
      // Archived, with contact values of its own: they must not be staged.
      { candidate_id: c + 1, deleted: 1, candidate_name: "Gone Person", candidate_language_pref: "en", candidate_phone: `+965${String(c + 1).slice(-8)}`, profile_url: `m4-${c + 1}`,
        candidate_civil_id: String(c + 1), candidate_civil_need_verification: 0, candidate_email: `g-${r}@example.invalid`, candidate_email_verification: 1 },
    ],
  };
}

/** Every legacy id the fixture holds, per legacy table (catalogue tables by their own id column). */
function legacyIds(sources: Record<M4Table, Row[]>): Record<string, string[]> {
  const id: Partial<Record<M4Table, string>> = {
    country: "country_id", currency: "currency_id", bank: "bank_id", tag: "tag_id", brand: "brand_uuid", mall: "mall_uuid",
    university: "university_id", area: "area_uuid", company: "company_id", store: "store_id", company_contact: "company_contact_uuid", candidate: "candidate_id",
  };
  return Object.fromEntries(Object.entries(id).map(([t, col]) => [t, sources[t as M4Table].map((row) => String(row[col!])).sort()]));
}

/** A staging-marked target with its civil ID key provisioned, the CLI's deps, and the receipts it wrote. */
async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<M4Table, Row[]>, wrap?: (writers: M4Writers) => M4Writers) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m4-dry-run-"));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-09T01:00:00.000Z", finishedAt: "2026-12-09T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  // The legacy reader answers only the CLI's own allowlisted statements, from the synthetic rows.
  // `reads` holds the tables the last run read, in order.
  const reads: string[] = [];
  const logged: string[] = [];
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => { const t = /FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table; reads.push(t); return sourcesOf()[t]; } }),
    // Every CLI connection is to this test's own database, or the run fails.
    target: (e) => {
      const target = postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") });
      return wrap ? { ...target, writers: () => wrap(target.writers()) } : target;
    },
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: (line) => { logged.push(line); },
    error: () => undefined,
  });
  const file = (d: CliDeps, kind: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.${what}.json`), "utf8"));
  const run = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    reads.length = 0;
    logged.length = 0;
    const exit = await main([mode], d);
    return { exit, log: [...logged], receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as M4Report };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  // Only this run's files; the database is dropped by its owner.
  const close = async () => { rmSync(dir, { recursive: true, force: true }); };
  return { run, files, reads, close };
}

/** The whole id map of this test's own database, unfiltered: legacy ids per legacy table. */
async function idMap(pool: IsolatedImportDatabase["pool"]): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ legacy_table: string; legacy_id: string }>(
    "SELECT legacy_table, legacy_id FROM legacy_id_maps ORDER BY legacy_table, legacy_id");
  const out: Record<string, string[]> = {};
  for (const row of rows) (out[row.legacy_table] ??= []).push(row.legacy_id);
  return out;
}
/** Every column of every id map row, as text, for an exact before/after comparison. */
const idMapRows = async (pool: IsolatedImportDatabase["pool"]) =>
  (await pool.query<{ row: string }>("SELECT m::text AS row FROM legacy_id_maps m ORDER BY 1")).rows.map((x) => x.row);

/** M-4's steps in run order; each appears once in a plan or write report. */
const STEPS = ["catalogue.country", "catalogue.currency", "catalogue.bank", "catalogue.tag", "catalogue.brand", "catalogue.mall", "catalogue.university", "catalogue.area",
  "company", "brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"];
const byStep = (report: M4Report) => Object.fromEntries(report.steps.map((s) => [s.step, s]));

test("dry run: plan, write and replay reconcile every legacy row to the id map or a named rule, by legacy id only", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const id = (n: number) => String(c + n);
  try {
    assert.throws(() => db.own(URL), /isolation/, "a connection to the shared database is refused");
    for (const other of variantsOf(db.url)) assert.throws(() => db.own(other), /isolation/, "the same name on another server, user or option is refused");
    assert.equal(db.own(db.url), db.url);
    // plan: reads each allowlisted table once and writes nothing to the platform.
    const plan = await h.run("plan");
    assert.equal(plan.exit, 0);
    assert.deepEqual([...h.reads].sort(), Object.keys(sources).sort(), "each legacy table is read exactly once");
    assert.deepEqual(await idMap(pool), {}, "a plan writes nothing");
    assert.deepEqual(plan.report().steps.map((s) => s.step), STEPS, "each report step appears exactly once, in run order");
    const planned = byStep(plan.report());

    // The reconciliation a reviewer sees in the private report: every set-aside row by rule and legacy id.
    const setAside = {
      "catalogue.country": { "catalogue.invalidName": [id(1)] },
      company: { "company.archived": [id(2)], "company.noName": [id(3)] },
      store: { "store.badName": [id(3)] },
      company_contact: { "contact.access": [`${r}-l2`], "contact.noPerson": [`${r}-l3`] },
      candidate: { "candidate.archived": [id(1)] },
    } as Record<string, Record<string, string[]>>;
    // Rules that keep the row (it is imported, the issue is noted).
    const noted = { legacy_access: { "access.unverified": [`${r}-l2`] }, "catalogue.bank": { "catalogue.bankDetailsInvalid": [id(0)] }, "catalogue.area": { "catalogue.areaDetailsSkipped": [`${r}-a1`] } } as Record<string, Record<string, string[]>>;
    for (const s of Object.values(planned)) {
      assert.deepEqual(s.issueIds, { ...(setAside[s.step] ?? {}), ...(noted[s.step] ?? {}) }, `plan issues for ${s.step}`);
      // A candidate's contact values follow the candidate: only the people M-1 imports are staged.
      const aside = Object.values(setAside[s.step === "candidate_contact" ? "candidate" : s.step] ?? {}).flat().length;
      assert.equal(s.mapped + aside, s.legacy, `every legacy row of ${s.step} is mapped or set aside`);
    }
    // The receipt keeps the counts and rule codes only.
    assert.deepEqual(plan.receipt.steps.map((s) => [s.step, s.legacy, s.mapped, s.rules]),
      plan.report().steps.map((s) => [s.step, s.legacy, s.mapped, Object.fromEntries(Object.entries(s.issueIds).map(([rule, ids]) => [rule, ids.length]))]));

    assert.equal((await h.run("keycheck")).exit, 0);
    const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([write.exit, write.receipt.status, write.receipt.plan], [0, "ok", plan.receipt.plan]);
    assert.deepEqual([...h.reads].sort(), Object.keys(sources).sort(), "a write reads each legacy table exactly once");
    assert.deepEqual(write.report().steps.map((s) => s.step), STEPS, "each write step appears exactly once, in run order");
    for (const s of write.report().steps) {
      const w = s.write!;
      assert.deepEqual([w.inserted + w.merged + w.adopted, w.unchanged, w.conflicts, w.refused], [s.mapped, 0, [], {}], `first write of ${s.step} imports every mapped row`);
    }

    // Reconciled against the whole id map (the complete delta: it was empty): exactly the mapped
    // legacy ids, nothing set aside, nothing else.
    const mapped = (table: string, step: string) => legacyIds(sources)[table]!.filter((x) => !Object.values(setAside[step] ?? {}).flat().includes(x));
    const expected: Record<string, string[]> = {};
    for (const t of ["country", "currency", "bank", "tag", "brand", "mall", "university", "area"]) expected[t] = mapped(t, `catalogue.${t}`);
    Object.assign(expected, { company: mapped("company", "company"), store: mapped("store", "store"), company_contact: mapped("company_contact", "company_contact"), candidate: mapped("candidate", "candidate") });
    // A brand carries two map rows: the catalogue item and the brand's company link.
    assert.deepEqual(await idMap(pool), { ...expected, brand_company: [`${r}-b1`] }, "the complete id map delta");
    const mapRows = await idMapRows(pool);
    const { rows: staged } = await pool.query<{ id: string }>("SELECT legacy_candidate_id AS id FROM legacy_candidate_contacts ORDER BY 1");
    assert.deepEqual(staged.map((x) => x.id), [id(0)], "only the imported candidate's contact values are staged");

    // Replay with the same plan: idempotent, everything unchanged.
    const replay = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.equal(replay.exit, 0);
    for (const s of replay.report().steps) assert.deepEqual([s.write!.inserted, s.write!.unchanged], [0, s.mapped], `replay of ${s.step}`);
    assert.deepEqual(await idMapRows(pool), mapRows, "a replay changes no id map row");
    assert.equal((await h.run("plan")).receipt.plan, plan.receipt.plan, "the same rows on the same day plan the same identity");

    // Nothing private leaves the run: receipts carry no legacy id or value; reports carry ids, never values.
    const values = [`Country ${r}`, `Company ${r}`, `Branch ${r}`, `Store A ${r}`, `Person ${r}`, "Test Person", "@example.invalid", "+965", "Manager", `m4-${c}`];
    for (const f of h.files()) {
      for (const v of values) assert.ok(!f.text.includes(v), `${f.name} carries no legacy value`);
      if (f.name.endsWith(".receipt.json")) assert.ok(!f.text.includes(r) && !f.text.includes(id(0)), `${f.name} carries no legacy id`);
    }
  } finally {
    await h.close();
  }
});

test("dry run: NUL in legacy candidate text is planned as omitted and a partial write resumes without duplicating prior steps", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const sources = legacy(c, r);
  const bad = "Synthetic\u0000intro", valid = "عمل مسائي 🌙";
  sources.candidate[0] = { ...sources.candidate[0], candidate_intro: bad, candidate_objective: valid };

  // Deliberately pass the unfixed field to the real writer once, after the plan is built.
  // This simulates the previous build's failure without a staging connection or legacy records.
  let inject = true, pgError: string | undefined;
  const h = await harness(db, () => sources, (writers) => ({
    ...writers,
    people: async (rows) => {
      if (!inject) return writers.people(rows);
      try {
        return await writers.people(rows.map((row) => {
          const snapshot = { ...row.snapshot, candidate_intro: bad };
          return { ...row, snapshot, digest: personSnapshotDigest(row.legacyId, snapshot) };
        }));
      } catch (error) {
        pgError = (error as { code?: string }).code;
        throw error;
      }
    },
  }));
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const plan = await h.run("plan");
    assert.equal(plan.exit, 0);
    assert.equal(plan.receipt.steps.find((s) => s.step === "candidate")?.rules["candidate.badValue"], 1);
    const expected = plan.receipt.plan!;
    const partial = await h.run("write", { M4_EXPECTED_PLAN: expected });
    assert.equal(pgError, "22P05", "Postgres rejects the original NUL-bearing JSONB value");
    assert.deepEqual([partial.exit, partial.receipt.status, partial.receipt.plan], [1, "failed", expected]);
    const priorSteps = STEPS.slice(0, -2);
    assert.deepEqual(partial.receipt.steps.map((step) => step.step), priorSteps);
    assert.deepEqual(partial.receipt.unconfirmed, ["candidate", "candidate_contact"]);
    const priorMap = await idMapRows(pool);
    assert.ok(priorMap.length > 0);
    assert.deepEqual((await pool.query("SELECT legacy_candidate_id FROM legacy_candidate_snapshots")).rows, []);

    inject = false;
    const reviewedAgain = await h.run("plan");
    assert.equal(reviewedAgain.receipt.plan, expected);
    const resumed = await h.run("write", { M4_EXPECTED_PLAN: reviewedAgain.receipt.plan! });
    assert.deepEqual([resumed.exit, resumed.receipt.status, resumed.receipt.plan], [0, "ok", expected]);
    for (const step of resumed.receipt.steps.slice(0, -2)) {
      const w = step.write!;
      assert.deepEqual([w.inserted, w.merged, w.adopted, w.unchanged, w.conflicts, w.refused], [0, 0, 0, step.mapped, 0, {}], step.step);
    }
    assert.deepEqual((await idMapRows(pool)).filter((row) => !row.startsWith("(candidate,")), priorMap, "prior id-map rows are unchanged");
    assert.equal(resumed.receipt.steps.find((s) => s.step === "candidate")?.rules["candidate.badValue"], 1);
    assert.deepEqual((await pool.query("SELECT legacy_candidate_id AS id, snapshot->>'candidate_intro' AS intro, snapshot->>'candidate_objective' AS objective FROM legacy_candidate_snapshots")).rows,
      [{ id: String(c), intro: null, objective: valid }]);
    assert.deepEqual((await pool.query("SELECT legacy_candidate_id AS id FROM legacy_candidate_contacts")).rows, [{ id: String(c) }]);
  } finally {
    await h.close();
  }
});

test("dry run: a write refuses orphans and holds a changed row as a conflict, named by legacy id, and overwrites nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    assert.equal((await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! })).exit, 0);
    const imported = await idMapRows(pool);

    // Legacy moves on, first with two orphan rows: refused by legacy id, the run is not ok.
    sources = legacy(c, r, true);
    const orphanPlan = await h.run("plan");
    const orphans = await h.run("write", { M4_EXPECTED_PLAN: orphanPlan.receipt.plan! });
    assert.deepEqual([orphans.exit, orphans.receipt.status], [3, "refused_rows"], "refused rows end the run as refused_rows");
    const refused = byStep(orphans.report());
    assert.deepEqual(Object.values(refused.brand_company!.write!.refused).flat(), [`${r}-b2`]);
    assert.deepEqual(Object.values(refused.store!.write!.refused).flat(), [String(c + 2)]);
    assert.ok(orphans.report().steps.every((s) => s.write!.conflicts.length === 0));
    // The complete delta: the orphan brand's catalogue item is new (catalogues need no company);
    // its company link and the orphan store are refused and add nothing; no imported row changes.
    const afterOrphans = await idMapRows(pool);
    assert.deepEqual(afterOrphans.filter((x) => !imported.includes(x)).map((x) => x.split(",").slice(0, 3).join(",")), [`(brand,${r}-b2,catalogue_item`]);
    assert.deepEqual(afterOrphans.filter((x) => imported.includes(x)), imported, "no imported id map row changes");

    // Then the orphans are gone and a company is renamed: held as a conflict, the run is not ok.
    sources = legacy(c, r);
    sources.company[0] = { ...sources.company[0], company_name: `Renamed ${r}` };
    const plan = await h.run("plan");
    assert.notEqual(plan.receipt.plan, first.receipt.plan, "changed rows change the plan identity");
    const stale = await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! });
    assert.deepEqual([stale.exit, stale.receipt.code], [2, "planMismatch"], "a write must match the plan reviewed");
    const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    const steps = byStep(write.report());
    assert.deepEqual(steps.company!.write!.conflicts, [String(c)], "the renamed company is held");
    assert.ok(write.report().steps.every((s) => Object.keys(s.write!.refused).length === 0));
    assert.deepEqual([write.exit, write.receipt.status], [3, "refused_rows"], "a conflict ends the run as refused_rows");
    assert.deepEqual(write.receipt.steps.find((s) => s.step === "company")!.write!.conflicts, 1, "the receipt counts it");
    const { rows } = await pool.query(
      "SELECT o.name FROM organizations o JOIN legacy_id_maps m ON m.platform_id = o.id WHERE m.legacy_table = 'company' AND m.legacy_id = $1", [String(c)]);
    assert.deepEqual(rows, [{ name: `Company ${r}` }], "a conflict never overwrites");
    assert.deepEqual(await idMapRows(pool), afterOrphans, "a held conflict leaves the id map exactly as it was");
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r) && !f.text.includes(String(c)), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});

test("dry run, M-7 deletions: rows a complete write imported that legacy later hard-deletes are reported as vanished by legacy id, kept as they are, and end the run incomplete", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    const complete = await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! });
    assert.deepEqual([complete.exit, complete.receipt.status], [0, "ok"]);
    assert.ok(Object.values(complete.receipt.vanished!).every((n) => n === 0), "a first write finds nothing gone");
    const imported = await idMapRows(pool);
    const stores = async () => (await pool.query("SELECT s::text AS row FROM organization_stores s ORDER BY 1")).rows.map((x) => x.row);
    const snapshots = async () => (await pool.query("SELECT s::text AS row FROM legacy_candidate_snapshots s ORDER BY 1")).rows.map((x) => x.row);
    const [storesBefore, peopleBefore] = [await stores(), await snapshots()];

    // Legacy hard-deletes store B and the live candidate; a soft-deleted row is still read, so it is not gone.
    sources = legacy(c, r);
    sources.store = sources.store.filter((s) => s.store_id !== c + 1);
    sources.candidate = sources.candidate.filter((p) => p.candidate_id !== c);
    for (const run of [1, 2]) {
      const plan = await h.run("plan");
      const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
      assert.deepEqual([write.exit, write.receipt.status, write.receipt.code], [3, "incomplete", undefined], `run ${run}: vanished rows end the run incomplete`);
      assert.deepEqual(Object.fromEntries(Object.entries(write.receipt.vanished!).filter(([, n]) => n > 0)), { store: 1, candidate: 1 }, `run ${run}: counts per step`);
      assert.deepEqual([(write.report() as unknown as { vanished: Record<string, string[]> }).vanished.store, (write.report() as unknown as { vanished: Record<string, string[]> }).vanished.candidate], [[String(c + 1)], [String(c)]], `run ${run}: the private report names them`);
      assert.ok(write.report().steps.every((s) => s.write!.conflicts.length === 0 && Object.keys(s.write!.refused).length === 0), `run ${run}: nothing else is held`);
      assert.deepEqual(await idMapRows(pool), imported, `run ${run}: the id map is unchanged`);
      assert.deepEqual([await stores(), await snapshots()], [storesBefore, peopleBefore], `run ${run}: the store and the person snapshot are kept as they were`);
    }
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r) && !f.text.includes(String(c)), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});

test("dry run, M-7 deletions: legacy ids with padding are matched by each mapper's own id rule, so a clean write and its rerun find nothing gone, and a genuinely deleted row is still found", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  // Every id column an M-7 step checks arrives padded, as text; references stay unpadded. The mappers trim ids before the id map stores them.
  const padded = (): Record<M4Table, Row[]> => {
    const src = legacy(c, r);
    const id: Partial<Record<M4Table, string>> = {
      country: "country_id", currency: "currency_id", bank: "bank_id", tag: "tag_id", brand: "brand_uuid", mall: "mall_uuid",
      university: "university_id", area: "area_uuid", company: "company_id", store: "store_id", company_contact: "company_contact_uuid", candidate: "candidate_id",
    };
    for (const [table, col] of Object.entries(id) as [M4Table, string][]) src[table] = src[table].map((row) => ({ ...row, [col]: ` ${String(row[col])} ` }));
    return src;
  };
  let sources = padded();
  const h = await harness(db, () => sources);
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    for (const run of [1, 2]) {
      const plan = await h.run("plan");
      const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
      assert.deepEqual([write.exit, write.receipt.status], [0, "ok"], `run ${run}: padded ids are not reported as gone`);
      assert.ok(Object.values(write.receipt.vanished!).every((n) => n === 0), `run ${run}: nothing vanished`);
      assert.ok(write.log.some((l) => l.startsWith("m4 write ok ok=true ")), `run ${run}: the log agrees with the receipt`);
    }
    const ids = (await pool.query<{ legacy_id: string }>("SELECT legacy_id FROM legacy_id_maps WHERE legacy_table IN ('mall', 'company', 'store', 'company_contact', 'candidate')")).rows;
    assert.ok(ids.length > 0 && ids.every((x) => x.legacy_id === x.legacy_id.trim()), "the id map holds the trimmed ids");

    // Legacy really hard-deletes store B: still found, named by its trimmed id.
    sources = padded();
    sources.store = sources.store.filter((s) => String(s.store_id).trim() !== String(c + 1));
    const plan = await h.run("plan");
    const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([write.exit, write.receipt.status], [3, "incomplete"], "a store legacy really deleted is still found");
    assert.deepEqual(Object.fromEntries(Object.entries(write.receipt.vanished!).filter(([, n]) => n > 0)), { store: 1 });
    assert.deepEqual((write.report() as unknown as { vanished: Record<string, string[]> }).vanished.store, [String(c + 1)]);
  } finally {
    await h.close();
  }
});

test("dry run, promotion handoff: a later write that found a row legacy no longer has stops an earlier accepted write's promotion, though the staged contacts did not change", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const lastWrite = async () => (await pool.query("SELECT invocation::text AS invocation, status FROM legacy_import_last_write")).rows;
  const staged = async () => (await pool.query("SELECT c::text AS row FROM legacy_candidate_contacts c ORDER BY 1")).rows.map((x) => x.row);
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    // Operator A: a clean write, accepted.
    const planA = await h.run("plan");
    const a = await h.run("write", { M4_EXPECTED_PLAN: planA.receipt.plan! });
    assert.deepEqual([a.exit, a.receipt.status], [0, "ok"]);
    assert.deepEqual(await lastWrite(), [{ invocation: a.receipt.invocation, status: "ok" }], "A is the latest write");
    const stagedAfterA = await staged();
    // Operator B: a fresh write after legacy hard-deletes store B. It changes no staged contact and ends incomplete.
    sources = legacy(c, r);
    sources.store = sources.store.filter((s) => s.store_id !== c + 1);
    const planB = await h.run("plan");
    const b = await h.run("write", { M4_EXPECTED_PLAN: planB.receipt.plan! });
    assert.deepEqual([b.exit, b.receipt.status, b.receipt.vanished!.store], [3, "incomplete", 1]);
    assert.deepEqual(await staged(), stagedAfterA, "B left the staged contacts as A wrote them");
    assert.equal(b.receipt.contacts, a.receipt.contacts, "so the staged-contact digest still matches A's receipt");
    assert.deepEqual(await lastWrite(), [{ invocation: b.receipt.invocation, status: "incomplete" }], "B is the latest write");
    // A promotes with its original accepted receipt: refused before any promotion.
    const refused = await h.run("promote", { M4_ACCEPTED_WRITE: a.receipt.invocation, M4_EXPECTED_PLAN: planA.receipt.plan! });
    assert.deepEqual([refused.exit, refused.receipt.status, refused.receipt.code], [2, "refused", "notLatestWrite"]);
    assert.equal((await pool.query("SELECT 1 FROM legacy_contact_promotions")).rowCount, 0, "nothing promoted");
    // B's own receipt is not accepted either: it is incomplete.
    const own = await h.run("promote", { M4_ACCEPTED_WRITE: b.receipt.invocation, M4_EXPECTED_PLAN: planB.receipt.plan! });
    assert.deepEqual([own.exit, own.receipt.code], [2, "acceptedWrite"]);
    // Legacy has the store again: a fresh clean write is the latest, and its own promotion is not refused.
    sources = legacy(c, r);
    const planC = await h.run("plan");
    const cw = await h.run("write", { M4_EXPECTED_PLAN: planC.receipt.plan! });
    assert.deepEqual([cw.exit, cw.receipt.status], [0, "ok"]);
    const ok = await h.run("promote", { M4_ACCEPTED_WRITE: cw.receipt.invocation, M4_EXPECTED_PLAN: planC.receipt.plan! });
    assert.deepEqual([ok.exit, ok.receipt.status], [0, "ok"]);
    const stale = await h.run("promote", { M4_ACCEPTED_WRITE: a.receipt.invocation, M4_EXPECTED_PLAN: planA.receipt.plan! });
    assert.deepEqual([stale.exit, stale.receipt.code], [2, "notLatestWrite"], "A stays superseded");
  } finally {
    await h.close();
  }
});

test("dry run, M-7 deletions: staged person contacts legacy later clears or archives are reported as stale by legacy candidate id, kept as they are, and end the run incomplete", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const staged = async () => (await pool.query("SELECT s::text AS row FROM legacy_candidate_contacts s ORDER BY 1")).rows.map((x) => x.row);
  const report = (w: { report: () => M4Report }) => w.report() as unknown as { stale: Record<string, string[]>; vanished: Record<string, string[]> };
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    const complete = await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! });
    assert.deepEqual([complete.exit, complete.receipt.status, complete.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }], "a first write finds nothing stale");
    const before = await staged();
    assert.equal(before.length, 1, "candidate c is staged");

    for (const [label, change] of [
      ["legacy clears every contact value", (p: Row) => ({ ...p, candidate_phone: null, profile_url: null, candidate_civil_id: null, candidate_email_verification: 0 })],
      ["legacy archives the candidate", (p: Row) => ({ ...p, deleted: 1 })],
    ] as const) {
      sources = legacy(c, r);
      sources.candidate = sources.candidate.map((p) => (p.candidate_id === c ? change(p) : p));
      for (const run of [1, 2]) {
        const plan = await h.run("plan");
        const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
        assert.deepEqual([write.exit, write.receipt.status, write.receipt.code, write.receipt.stale], [3, "incomplete", undefined, { brand_company: 0, candidate_contact: 1, company_contact: 0, legacy_access: 0 }], `${label}, run ${run}: the run ends incomplete`);
        assert.ok(Object.values(write.receipt.vanished!).every((n) => n === 0), `${label}, run ${run}: nothing in the id map is gone`);
        assert.deepEqual(report(write).stale.candidate_contact, [String(c)], `${label}, run ${run}: the private report names the candidate`);
        assert.ok(write.log.includes("m4 write vanished=0 stale=1"), `${label}, run ${run}: the log counts it`);
        assert.ok(write.log.some((l) => l.startsWith("m4 write incomplete ok=false ")), `${label}, run ${run}: the log agrees with the receipt`);
        assert.deepEqual(await staged(), before, `${label}, run ${run}: the staged row is kept as it was`);
        const promote = await h.run("promote", { M4_ACCEPTED_WRITE: write.receipt.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! });
        assert.deepEqual([promote.exit, promote.receipt.code], [2, "acceptedWrite"], `${label}, run ${run}: its receipt is not accepted for promotion`);
      }
    }
    assert.equal((await pool.query("SELECT 1 FROM legacy_contact_promotions")).rowCount, 0, "nothing promoted");

    // Hard-deleted in legacy: the candidate is vanished from the id map and its staged contact is stale too.
    sources = legacy(c, r);
    sources.candidate = sources.candidate.filter((p) => p.candidate_id !== c);
    const planD = await h.run("plan");
    const d = await h.run("write", { M4_EXPECTED_PLAN: planD.receipt.plan! });
    assert.deepEqual([d.exit, d.receipt.status, d.receipt.stale!.candidate_contact, d.receipt.vanished!.candidate], [3, "incomplete", 1, 1]);
    assert.deepEqual([report(d).stale.candidate_contact, report(d).vanished.candidate], [[String(c)], [String(c)]]);

    // Legacy has the values again: a clean write finds nothing stale, and its own promotion is not refused.
    sources = legacy(c, r);
    const planC = await h.run("plan");
    const clean = await h.run("write", { M4_EXPECTED_PLAN: planC.receipt.plan! });
    assert.deepEqual([clean.exit, clean.receipt.status, clean.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }]);
    assert.deepEqual(report(clean).stale, { brand_company: [], candidate_contact: [], company_contact: [], legacy_access: [] });
    const ok = await h.run("promote", { M4_ACCEPTED_WRITE: clean.receipt.invocation, M4_EXPECTED_PLAN: planC.receipt.plan! });
    assert.deepEqual([ok.exit, ok.receipt.status], [0, "ok"]);
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r) && !f.text.includes(String(c)), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});

test("dry run, M-7 deletions: a brand link legacy later unlinks (company cleared) is reported as stale by legacy brand id, kept as it is, and ends the run with exit 3", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const links = async () => (await pool.query("SELECT b::text AS row FROM organization_brands b ORDER BY 1")).rows.map((x) => x.row);
  const report = (w: { report: () => M4Report }) => w.report() as unknown as { stale: Record<string, string[]> };
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    const complete = await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! });
    assert.deepEqual([complete.exit, complete.receipt.status, complete.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }]);
    const [linksBefore, mapBefore] = [await links(), await idMapRows(pool)];
    assert.equal(linksBefore.length, 1, "brand b1 is linked");

    sources = legacy(c, r);
    sources.brand = sources.brand.map((b) => (b.brand_uuid === `${r}-b1` ? { ...b, company_id: null } : b));
    for (const run of [1, 2]) {
      const plan = await h.run("plan");
      const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
      // Store B carries brand b1, which is no longer its company's, so the store step also holds a row: refused_rows wins over incomplete.
      assert.deepEqual([write.exit, write.receipt.status, write.receipt.code, write.receipt.stale], [3, "refused_rows", undefined, { brand_company: 1, candidate_contact: 0, company_contact: 0, legacy_access: 0 }], `run ${run}: the run ends exit 3`);
      assert.ok(Object.values(write.receipt.vanished!).every((n) => n === 0), `run ${run}: nothing in the id map is gone from legacy`);
      assert.deepEqual(report(write).stale.brand_company, [`${r}-b1`], `run ${run}: the private report names the brand`);
      assert.ok(write.log.includes("m4 write vanished=0 stale=1"), `run ${run}: the log counts it`);
      assert.deepEqual([await links(), await idMapRows(pool)], [linksBefore, mapBefore], `run ${run}: the link and the id map are kept as they were`);
    }
    // Legacy links the brand again: a clean write finds nothing stale.
    sources = legacy(c, r);
    const plan = await h.run("plan");
    const clean = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([clean.exit, clean.receipt.status, clean.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }]);
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});

test("dry run, M-7 deletions: an imported company contact legacy later makes a member, or whose access it blanks, is reported as stale by legacy link id, kept as it is, and ends the run incomplete", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const contacts = async () => (await pool.query(`SELECT row FROM (SELECT c::text AS row FROM company_contacts c UNION ALL SELECT k::text FROM company_contact_channels k) x ORDER BY 1`)).rows.map((x) => x.row);
  const report = (w: { report: () => M4Report }) => w.report() as unknown as { stale: Record<string, string[]>; vanished: Record<string, string[]> };
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    const complete = await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! });
    assert.deepEqual([complete.exit, complete.receipt.status, complete.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }]);
    const [contactsBefore, mapBefore] = [await contacts(), await idMapRows(pool)];
    assert.ok(contactsBefore.length > 0, "link l1 was imported as a contact");

    for (const [label, access] of [["made a member", 1], ["access blanked", null]] as const) {
      sources = legacy(c, r);
      sources.company_contact = sources.company_contact.map((l) => (l.company_contact_uuid === `${r}-l1` ? { ...l, allow_access: access } : l));
      const plan = await h.run("plan");
      const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
      assert.deepEqual([write.exit, write.receipt.status, write.receipt.code, write.receipt.stale], [3, "incomplete", undefined, { brand_company: 0, candidate_contact: 0, company_contact: 1, legacy_access: 0 }], `${label}: the run ends incomplete`);
      assert.ok(Object.values(write.receipt.vanished!).every((n) => n === 0), `${label}: the link is still in legacy, so it is not vanished`);
      assert.deepEqual(report(write).stale.company_contact, [`${r}-l1`], `${label}: the private report names the link`);
      assert.ok(write.log.includes("m4 write vanished=0 stale=1"), `${label}: the log counts it`);
      assert.deepEqual([await contacts(), await idMapRows(pool)], [contactsBefore, mapBefore], `${label}: the contact, its channels and the id map are kept as they were`);
    }
    // Legacy deletes the link: it is vanished, never stale as well.
    sources = legacy(c, r);
    sources.company_contact = sources.company_contact.filter((l) => l.company_contact_uuid !== `${r}-l1`);
    const gonePlan = await h.run("plan");
    const gone = await h.run("write", { M4_EXPECTED_PLAN: gonePlan.receipt.plan! });
    assert.deepEqual([gone.exit, gone.receipt.status, gone.receipt.stale, gone.receipt.vanished!.company_contact], [3, "incomplete", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }, 1]);
    assert.deepEqual(report(gone).vanished.company_contact, [`${r}-l1`]);
    // Legacy makes it a contact again: a clean write finds nothing stale.
    sources = legacy(c, r);
    const plan = await h.run("plan");
    const clean = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([clean.exit, clean.receipt.status, clean.receipt.stale], [0, "ok", { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }]);
    assert.deepEqual(await contacts(), contactsBefore, "nothing about the contact changed across the runs");
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});
