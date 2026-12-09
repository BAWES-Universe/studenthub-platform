import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Report, M4Sources, M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { fixtureIds } from "./legacy-fixture-ids.js";

// M-4 dry-run journey (release matrix gate `dryRun`): the whole M-4 run, driven through the
// operator CLI (plan, keycheck, write, replay, a changed row), on synthetic rows shaped like
// every legacy table M-4 reads, against a migrated test database. It checks the reconciliation:
// every legacy row is either in the id map or set aside under a named rule in the private
// report, by legacy id only; receipts carry counts and rule codes only. Synthetic data only:
// no legacy copy is read and nothing here is a rehearsal on staging.
// The file is named postgres-* so test:db runs it in the serial lane (--test-concurrency=1): it
// owns the singleton legacy_import_target marker while it runs, and import-m4-run.test.ts, which
// also uses it, runs in a later lane, never at the same time.

const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:dry-run").digest("hex");
const NOW = "2026-12-09T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
let pool: pg.Pool, operator: string;
before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  operator = `import-operator-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
});
after(async () => pool.end());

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
async function harness(sourcesOf: () => Record<M4Table, Row[]>) {
  const dir = mkdtempSync(path.join(tmpdir(), "m4-dry-run-"));
  await pool.query("DELETE FROM legacy_import_target");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-09T01:00:00.000Z", finishedAt: "2026-12-09T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: URL, ...KEY_ENV,
  };
  // The legacy reader answers only the CLI's own allowlisted statements, from the synthetic rows.
  const reads: string[] = [];
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => { reads.push(sql); return sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table]; } }),
    target: (e) => postgresTarget(e.M4_DATABASE_URL!, ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, kind: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.${what}.json`), "utf8"));
  const run = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main([mode], d);
    return { exit, receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as M4Report };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  const close = async () => {
    await pool.query("ALTER TABLE legacy_import_target DISABLE TRIGGER legacy_import_target_civil_key_check_once");
    await pool.query("DELETE FROM legacy_import_target");
    await pool.query("ALTER TABLE legacy_import_target ENABLE TRIGGER legacy_import_target_civil_key_check_once");
    rmSync(dir, { recursive: true, force: true });
  };
  return { run, files, reads, close };
}

/** The id map rows this fixture's legacy ids own, per legacy table. */
async function idMap(ids: Record<string, string[]>): Promise<Record<string, string[]>> {
  const all = [...new Set(Object.values(ids).flat())];
  const { rows } = await pool.query<{ legacy_table: string; legacy_id: string }>(
    "SELECT legacy_table, legacy_id FROM legacy_id_maps WHERE legacy_id = ANY($1::text[]) ORDER BY legacy_table, legacy_id", [all]);
  const out: Record<string, string[]> = {};
  // A brand's company link is keyed by the brand's legacy id under its own table.
  const owner = (table: string) => (table === "brand_company" ? "brand" : table);
  for (const row of rows) if ((ids[owner(row.legacy_table)] ?? []).includes(row.legacy_id)) (out[row.legacy_table] ??= []).push(row.legacy_id);
  return out;
}

const byStep = (report: M4Report) => Object.fromEntries(report.steps.map((s) => [s.step, s]));

test("dry run: plan, write and replay reconcile every legacy row to the id map or a named rule, by legacy id only", async () => {
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const sources = legacy(c, r);
  const h = await harness(() => sources);
  const id = (n: number) => String(c + n);
  try {
    // plan: reads each allowlisted table once and writes nothing to the platform.
    const plan = await h.run("plan");
    assert.equal(plan.exit, 0);
    assert.equal(h.reads.length, Object.keys(sources).length, "one read per legacy table");
    assert.deepEqual(await idMap(legacyIds(sources)), {}, "a plan writes nothing");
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
    const noted = { "catalogue.bank": { "catalogue.bankDetailsInvalid": [id(0)] }, "catalogue.area": { "catalogue.areaDetailsSkipped": [`${r}-a1`] } } as Record<string, Record<string, string[]>>;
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
    for (const s of write.report().steps) {
      const w = s.write!;
      assert.deepEqual([w.inserted + w.merged + w.adopted, w.unchanged, w.conflicts, w.refused], [s.mapped, 0, [], {}], `first write of ${s.step} imports every mapped row`);
    }

    // Reconciled against the id map: exactly the mapped legacy ids, nothing set aside, nothing else.
    const mapped = (table: string, step: string) => legacyIds(sources)[table]!.filter((x) => !Object.values(setAside[step] ?? {}).flat().includes(x));
    const expected: Record<string, string[]> = {};
    for (const t of ["country", "currency", "bank", "tag", "brand", "mall", "university", "area"]) expected[t] = mapped(t, `catalogue.${t}`);
    Object.assign(expected, { company: mapped("company", "company"), store: mapped("store", "store"), company_contact: mapped("company_contact", "company_contact"), candidate: mapped("candidate", "candidate") });
    const map = await idMap(legacyIds(sources));
    // brand ids carry two map rows: the catalogue item and the brand's company link.
    assert.deepEqual(Object.keys(map).sort(), [...Object.keys(expected), "brand_company"].sort());
    for (const [t, ids] of Object.entries(expected)) assert.deepEqual(map[t], ids, `id map for ${t}`);
    assert.deepEqual(map.brand_company, [`${r}-b1`]);
    const { rows: [staged] } = await pool.query("SELECT count(*)::int AS n FROM legacy_candidate_contacts WHERE legacy_candidate_id = ANY($1::text[])", [[id(0), id(1)]]);
    assert.equal(staged.n, 1, "only the imported candidate's contact values are staged");

    // Replay with the same plan: idempotent, everything unchanged.
    const replay = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.equal(replay.exit, 0);
    for (const s of replay.report().steps) assert.deepEqual([s.write!.inserted, s.write!.unchanged], [0, s.mapped], `replay of ${s.step}`);
    assert.deepEqual(await idMap(legacyIds(sources)), map, "a replay adds no id map row");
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

test("dry run: a write refuses orphans and holds a changed row as a conflict, named by legacy id, and overwrites nothing", async () => {
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  let sources = legacy(c, r);
  const h = await harness(() => sources);
  try {
    assert.equal((await h.run("keycheck")).exit, 0);
    const first = await h.run("plan");
    assert.equal((await h.run("write", { M4_EXPECTED_PLAN: first.receipt.plan! })).exit, 0);

    // Legacy moves on, first with two orphan rows: refused by legacy id, the run is not ok.
    sources = legacy(c, r, true);
    const orphanPlan = await h.run("plan");
    const orphans = await h.run("write", { M4_EXPECTED_PLAN: orphanPlan.receipt.plan! });
    assert.deepEqual([orphans.exit, orphans.receipt.status], [3, "refused_rows"], "refused rows end the run as refused_rows");
    const refused = byStep(orphans.report());
    assert.deepEqual(Object.values(refused.brand_company!.write!.refused).flat(), [`${r}-b2`]);
    assert.deepEqual(Object.values(refused.store!.write!.refused).flat(), [String(c + 2)]);
    assert.ok(orphans.report().steps.every((s) => s.write!.conflicts.length === 0));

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
    assert.equal((await pool.query("SELECT 1 FROM legacy_id_maps WHERE legacy_table = 'store' AND legacy_id = $1", [String(c + 2)])).rowCount, 0, "a refused row has no id map");
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) assert.ok(!f.text.includes(r) && !f.text.includes(String(c)), `${f.name} carries no legacy id`);
  } finally {
    await h.close();
  }
});
