import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { PostgresLegacyHeldPeople } from "@studenthub/db/access";
import { LEGACY_CANDIDATE_LOCK_SQL, PostgresLegacyLinkStore } from "@studenthub/db/profile";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 pay contracts through the operator CLI (`paycontracts`): legacy contracts of all three types, on synthetic rows
// shaped like the legacy `contract`, `hourly_contract`, `fixed_price_contract` and `monthly_salary_contract` tables,
// into `pay_contracts` (migration 0182) of a migrated test database, mapped in `legacy_id_maps` ('contract').
// A candidate resolves to the live legacy link, else the held person (migration 0422); stores and companies through
// the M-4 id map; the currency through the catalogue. A replay changes nothing, a changed contract is a conflict and
// overwrites nothing, and a person relinked after the plan read it is refused `linkChanged` with nothing written, a
// first link included: the import and the link store share the candidate-scoped lock, so a first sign-in cannot link
// between the import's read and its commit.
// Receipts carry counts and codes only. Synthetic data only: no legacy copy is read and nothing here is a run on staging.
// It runs in a database of its own (helpers/isolated-import-database), so the tables it compares whole are its own.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (PAYCONTRACT_LEDGER, set only by the harness, with PAYCONTRACT_RUN): before
 * each CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly
 * the databases this run made. Run directly, nothing is recorded.
 */
const LEDGER = process.env.PAYCONTRACT_LEDGER;
if (LEDGER !== undefined && (process.env.PAYCONTRACT_RUN === undefined || path.basename(LEDGER) !== `${process.env.PAYCONTRACT_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("PAYCONTRACT_LEDGER is not this run's ledger");
/** PAYCONTRACT_RECORD_DELAY_MS (harness record-window controls only) holds the suite between a CREATE's commit and its record. */
const RECORD_DELAY_MS = Number(process.env.PAYCONTRACT_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.PAYCONTRACT_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "PAYCONTRACT_RUN is a short lower-case token");
const PREFIX = `pcdr_${RUN}_`;
const NOW = "2026-12-31T06:00:00.000Z";

before(() => { assert.ok(URL, "DATABASE_URL is required for the pay contract journeys"); });
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;

const contract = (ref: string, type: string, extra: Row = {}): Row => ({
  contract_uuid: ref, candidate_id: 1, company_id: 7, parent_company_id: null, store_id: 10, type, start_date: "2026-01-01 00:00:00",
  end_date: null, transfer_cost: "0.250", currency_code: "KWD", status: 1, deleted: 0, auto_generate: 0,
  created_at: "2025-12-20 10:00:00", updated_at: "2025-12-21 11:00:00", ...extra,
});
/**
 * h-1: hourly, linked person 1. f-2: fixed price, held person 2 (never signed in). s-1: auto-generated salary, billed to
 * parent company 8. d-1: a deleted hourly contract. x-3: candidate 3 has neither link nor held person, so it is held.
 */
const legacy = (): Record<string, Row[]> => ({
  contract: [contract("h-1", "HOURLY"), contract("f-2", "FIXED_PRICE", { candidate_id: 2, end_date: "2027-03-31 00:00:00" }),
    contract("s-1", "MONTHLY_SALARY", { auto_generate: 1, parent_company_id: 8 }), contract("d-1", "HOURLY", { deleted: 1 }),
    contract("x-3", "HOURLY", { candidate_id: 3 })],
  hourly_contract: [{ contract_uuid: "h-1", candidate_hourly_rate: "2.000", company_hourly_rate: "3.000" },
    { contract_uuid: "d-1", candidate_hourly_rate: "2.000", company_hourly_rate: "3.000" },
    { contract_uuid: "x-3", candidate_hourly_rate: "2.000", company_hourly_rate: "3.000" }],
  fixed_price_contract: [{ contract_uuid: "f-2", candidate_total: "100.000", company_total: "120.000", completion_percentage: 40 }],
  monthly_salary_contract: [{ contract_uuid: "s-1", candidate_total: "400.000", company_total: "480.000", salary_day: 25 }],
});

async function isolated(t: TestContext) {
  const db = await ownDatabase("contracts", (drop) => t.after(drop), PREFIX);
  const { pool } = db;
  const operator = `import-operator-${randomUUID()}`, org7 = `contract-org-7-${randomUUID()}`, org8 = `contract-org-8-${randomUUID()}`;
  for (const id of [operator, org7, org8]) await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Synthetic')", [id]);
  const store10 = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [store10, org7, "a".repeat(64)]);
  for (const [table, entity, legacyId, platformId] of [["company", "organization", "7", org7], ["company", "organization", "8", org8], ["store", "store", "10", store10]]) {
    await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)",
      [table, legacyId, entity, platformId, "b".repeat(64)]);
  }
  const kwd = randomUUID();
  await pool.query(`INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES ($1, 'currency', 'Kuwaiti dinar', 'kuwaiti dinar', 'KWD', 'active', $2, $2, now(), now())`, [kwd, "a".repeat(64)]);
  const person1 = `contract-person-1-${randomUUID()}`, other = `contract-other-${randomUUID()}`;
  for (const id of [person1, other]) await pool.query("INSERT INTO principals (id) VALUES ($1)", [id]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '1', $2, 'staff')", [person1, "c".repeat(64)]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await PostgresLegacyHeldPeople.hold(client, "pcdr-sync", [{ legacyCandidateId: "2", displayName: null }]);
    await client.query("COMMIT");
  } finally { client.release(); }
  return Object.assign(db, { operator, org7, org8, store10, kwd, person1, other, held2: "legacy-candidate-2" });
}

async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<string, Row[]>, wrap?: (t: WriteTarget) => WriteTarget) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), `pcdr-${RUN}-`));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-31T01:00:00.000Z", finishedAt: "2026-12-31T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 3, contract: 5 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const reads: string[] = [];
  const deps = (): CliDeps => ({
    env: { ...env, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      reads.push(q);
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      const rows = sourcesOf()[/FROM `([a-z_]+)`$/.exec(q)![1]!]!;
      return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
    } }),
    target: (e) => {
      const target = postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, WRITER_SESSION_LIMITS_SQL);
      return wrap ? wrap(target) : target;
    },
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.paycontracts.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main(["paycontracts"], d);
    let report: Record<string, any> | undefined;
    try { report = file(d, "report"); } catch { report = undefined; }
    return { exit, receipt: file(d, "receipt") as M4Receipt, report };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files, reads, close: async () => rmSync(dir, { recursive: true, force: true }) };
}

const WRITTEN = ["public.legacy_id_maps", "public.pay_contracts"];

test("PAYCONTRACT_DRY_RUN paycontracts writes the planned contracts for linked and held people, reconciles them, changes no other table, and a replay or a changed contract overwrites nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  let sources = legacy();
  const h = await harness(db, () => sources);
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const named = all.map((x) => x.t);
  const digests = async () => Object.fromEntries(await Promise.all(named.map(async (n) => [n,
    (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${n} x`)).rows[0]] as const)));
  const contracts = async () => (await pool.query(`SELECT m.legacy_id, c.candidate_principal_id, c.company_org_id, c.store_id, c.pay_model, c.start_date::text,
      c.end_date::text, c.currency_id::text, c.transfer_cost::text, c.auto_generate, c.status, c.candidate_hourly_rate::text, c.company_hourly_rate::text,
      c.candidate_total::text, c.company_total::text, c.completion_percentage, c.salary_day, c.deleted_at IS NOT NULL AS deleted
    FROM legacy_id_maps m JOIN pay_contracts c ON c.id::text = m.platform_id WHERE m.legacy_table = 'contract' ORDER BY m.legacy_id`)).rows;
  try {
    const before = await digests();
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status, first.receipt.code], [0, "ok", undefined], "x-3 has no person: held and named, as payhistory holds rows");
    const c = first.receipt.payContracts!;
    assert.deepEqual(c.lookups, { candidates: { looked: 3, resolved: 2 }, companies: { looked: 1, mapped: 1 }, stores: { looked: 1, mapped: 1 }, currencies: { looked: 1, mapped: 1 } }, "people resolve to the link, else the held person");
    assert.deepEqual(c.byType, {
      hourly: { legacy: 3, notDeleted: 2, activeToday: 2, planned: 2, held: 1 },
      fixed_price: { legacy: 1, notDeleted: 1, activeToday: 1, planned: 1, held: 0 },
      monthly_salary: { legacy: 1, notDeleted: 1, activeToday: 1, planned: 1, held: 0 },
      unknown: { legacy: 0, notDeleted: 0, activeToday: 0, planned: 0, held: 0 },
    }, "counts per legacy type");
    assert.deepEqual([c.held, c.unexplained, c.autoGenerateIgnored], [{ no_person: 1 }, 0, 0], "held per code");
    assert.deepEqual(c.write, { inserted: 4, unchanged: 0, conflicts: 0, refused: {} }, "first write counts");
    assert.deepEqual(c.reconciliation, { missing: 0, changed: 0, vanished: 0, heldButStored: 0, storeMatchesPlan: true });
    assert.deepEqual([c.complete, c.clean], [true, false]);
    // A held row leaves the run complete but not clean: it is named in the report for disposition before cutover.
    assert.deepEqual(await contracts(), [
      { legacy_id: "d-1", candidate_principal_id: db.person1, company_org_id: db.org7, store_id: db.store10, pay_model: "hourly", start_date: "2026-01-01", end_date: null,
        currency_id: db.kwd, transfer_cost: "0.250", auto_generate: false, status: "deleted", candidate_hourly_rate: "2.000", company_hourly_rate: "3.000",
        candidate_total: null, company_total: null, completion_percentage: null, salary_day: null, deleted: true },
      { legacy_id: "f-2", candidate_principal_id: db.held2, company_org_id: db.org7, store_id: db.store10, pay_model: "fixed_price", start_date: "2026-01-01", end_date: "2027-03-31",
        currency_id: db.kwd, transfer_cost: "0.250", auto_generate: false, status: "active", candidate_hourly_rate: null, company_hourly_rate: null,
        candidate_total: "100.000", company_total: "120.000", completion_percentage: 40, salary_day: null, deleted: false },
      { legacy_id: "h-1", candidate_principal_id: db.person1, company_org_id: db.org7, store_id: db.store10, pay_model: "hourly", start_date: "2026-01-01", end_date: null,
        currency_id: db.kwd, transfer_cost: "0.250", auto_generate: false, status: "active", candidate_hourly_rate: "2.000", company_hourly_rate: "3.000",
        candidate_total: null, company_total: null, completion_percentage: null, salary_day: null, deleted: false },
      { legacy_id: "s-1", candidate_principal_id: db.person1, company_org_id: db.org7, store_id: db.store10, pay_model: "monthly_salary", start_date: "2026-01-01", end_date: null,
        currency_id: db.kwd, transfer_cost: "0.250", auto_generate: true, status: "active", candidate_hourly_rate: null, company_hourly_rate: null,
        candidate_total: "400.000", company_total: "480.000", completion_percentage: null, salary_day: 25, deleted: false },
    ], "contracts as persisted");
    const after = await digests();
    assert.deepEqual(named.filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), WRITTEN, "only the contracts and their map rows change");
    assert.deepEqual(first.report!.held, [{ legacyRef: "x-3", code: "no_person" }]);
    assert.deepEqual(first.report!.billingCompanies.find((b: { legacyRef: string }) => b.legacyRef === "s-1"), { legacyRef: "s-1", billingCompany: "8" }, "billing company kept for the pay lane");

    const replay = await h.run();
    assert.deepEqual([replay.exit, replay.receipt.payContracts!.write], [0, { inserted: 0, unchanged: 4, conflicts: 0, refused: {} }]);
    assert.deepEqual(await digests(), after, "a replay changes nothing");

    // Legacy moves on: h-1's rate changes. A conflict; the stored contract is not overwritten.
    const stored = await contracts();
    sources = { ...legacy(), hourly_contract: legacy().hourly_contract!.map((x) => x.contract_uuid === "h-1" ? { ...x, candidate_hourly_rate: "2.500" } : x) };
    const changed = await h.run();
    assert.deepEqual([changed.exit, changed.receipt.payContracts!.write.conflicts, changed.receipt.payContracts!.reconciliation.changed], [3, 1, 1], "a changed contract is a conflict");
    assert.deepEqual(await contracts(), stored, "row for row, nothing overwritten");

    // Each source table is read whole once per run.
    const perRun = (n: string) => h.reads.filter((q) => new RegExp(`FROM \`${n}\`$`).test(q) && !q.includes("COUNT(*)")).length;
    assert.deepEqual(["contract", "hourly_contract", "fixed_price_contract", "monthly_salary_contract"].map(perRun), [3, 3, 3, 3]);

    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) {
      // The invocation and target are random uuids, which could hold a short ref like "f-2" by chance.
      const text = f.text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
      for (const v of ["h-1", "f-2", "s-1", "x-3"]) assert.ok(!text.includes(v), `${f.name} carries no ${v}`);
      for (const v of [db.person1, db.held2, db.org7, db.store10, db.kwd, "400.000", "2.000", "2026-01"]) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
    }
  } finally { await h.close(); }
});

test("PAYCONTRACT_LINK_CHANGED a candidate relinked after the plan read its people is refused linkChanged, and nothing of its contract is written", async (t) => {
  const db = await isolated(t), { pool } = db;
  const only = () => ({ ...legacy(), contract: legacy().contract!.filter((c) => c.contract_uuid === "h-1") });
  // Between the people read and the write, person 1's link moves to another principal.
  const wrap = (target: WriteTarget): WriteTarget => ({
    ...target,
    contractPeople: () => async (ids) => {
      const people = await target.contractPeople()(ids);
      await pool.query("DELETE FROM legacy_account_links WHERE legacy_candidate_id = '1'");
      await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '1', $2, 'staff')", [db.other, "c".repeat(64)]);
      return people;
    },
  });
  const h = await harness(db, only, wrap);
  try {
    const run = await h.run();
    assert.deepEqual([run.exit, run.receipt.status, run.receipt.payContracts!.write], [3, "incomplete", { inserted: 0, unchanged: 0, conflicts: 0, refused: { linkChanged: 1 } }], "a relinked person is refused linkChanged");
    assert.equal(run.receipt.payContracts!.reconciliation.missing, 1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM pay_contracts");
    assert.equal(rows[0]!.n, 0);
  } finally { await h.close(); }
});

test("PAYCONTRACT_REFUSED a target without the held-people migration refuses schema before reading legacy", async (t) => {
  const db = await isolated(t), { pool } = db;
  const h = await harness(db, legacy);
  try {
    await pool.query("DELETE FROM schema_migrations WHERE version = '0422_legacy_held_people'");
    const run = await h.run();
    assert.deepEqual([run.exit, run.receipt.status, run.receipt.code], [2, "refused", "schema"], "a target without held people is refused schema");
    assert.equal(h.reads.length, 0);
  } finally { await h.close(); }
});

/** Resolves once a session of this database waits on an advisory lock; bounded, so a run that never waits ends the race. */
async function advisoryWaiter(pool: IsolatedImportDatabase["pool"], anyLock = false): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows: [w] } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE ($1::boolean OR l.locktype = 'advisory') AND NOT l.granted AND a.datname = current_database()`, [anyLock]);
    if (w!.n > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("PAYCONTRACT_FIRST_LINK a first link for a held person, committing while the import writes, is refused linkChanged, and nothing of its contract is written", async (t) => {
  const db = await isolated(t), { pool } = db;
  const only = () => ({ ...legacy(), contract: legacy().contract!.filter((c) => c.contract_uuid === "f-2") });
  const h = await harness(db, only);
  // A first sign-in for held candidate 2, as the link store makes it: the candidate lock, then the link, not yet committed.
  const signIn = await pool.connect();
  try {
    await signIn.query("BEGIN");
    await signIn.query(LEGACY_CANDIDATE_LOCK_SQL, ["2"]);
    await signIn.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '2', $2, 'staff')", [db.other, "c".repeat(64)]);
    const running = h.run();
    await Promise.race([advisoryWaiter(pool), running]);
    await signIn.query("COMMIT");
    const run = await running;
    assert.deepEqual([run.exit, run.receipt.status, run.receipt.payContracts!.write], [3, "incomplete", { inserted: 0, unchanged: 0, conflicts: 0, refused: { linkChanged: 1 } }],
      "a first link committed during the import is refused linkChanged");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM pay_contracts");
    assert.equal(rows[0]!.n, 0);
  } finally { signIn.release(); await h.close(); }
});

test("PAYCONTRACT_LINK_WAITS the link store takes the candidate lock first, so a first link waits for an import holding it", async (t) => {
  const db = await isolated(t), { pool } = db;
  const links = new PostgresLegacyLinkStore(pool, { readCandidate: async () => undefined });
  const importer = await pool.connect();
  try {
    await importer.query("BEGIN");
    await importer.query(LEGACY_CANDIDATE_LOCK_SQL, ["2"]);
    const linking = links.link({ principalId: db.other, legacyCandidateId: "2", actor: db.operator, method: "staff" });
    await Promise.race([advisoryWaiter(pool), linking]);
    const { rows: [during] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_account_links WHERE legacy_candidate_id = '2'");
    assert.equal(during!.n, 0, "a first link waits for the import's candidate lock");
    await importer.query("COMMIT");
    await linking;
    const { rows: [after] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_account_links WHERE legacy_candidate_id = '2'");
    assert.equal(after!.n, 1);
  } finally { importer.release(); }
});

test("PAYCONTRACT_FRACTIONS contracts whose MySQL datetimes carry fractional seconds are planned and persisted: calendar dates, whole stamps", async (t) => {
  const db = await isolated(t), { pool } = db;
  const fractions = () => {
    const l = legacy();
    return { ...l, contract: l.contract!.filter((c) => c.contract_uuid === "h-1").map((c) => ({ ...c,
      start_date: "2026-01-01 00:00:00.000000", created_at: "2025-12-20 10:00:00.123456", updated_at: "2025-12-21 11:00:00.000000" })) };
  };
  const h = await harness(db, fractions);
  try {
    const run = await h.run();
    assert.deepEqual([run.exit, run.receipt.status, run.receipt.payContracts!.write], [0, "ok", { inserted: 1, unchanged: 0, conflicts: 0, refused: {} }],
      "fractional datetimes are planned and written");
    const { rows: [c] } = await pool.query<{ start: string; created: string; updated: string }>(`SELECT start_date::text AS start,
      to_char(created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS.US') AS created, to_char(updated_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS.US') AS updated
      FROM pay_contracts`);
    assert.deepEqual([c!.start, c!.created, c!.updated], ["2026-01-01", "2025-12-20 10:00:00.123456", "2025-12-21 11:00:00.000000"]);
  } finally { await h.close(); }
});

test("PAYCONTRACT_UNLINK_MOVED an unlink whose link moves to another candidate before it takes the lock starts over, and never deadlocks an import", async (t) => {
  const db = await isolated(t), { pool } = db;
  const links = new PostgresLegacyLinkStore(pool, { readCandidate: async () => undefined });
  const blocker = await pool.connect(), importer = await pool.connect();
  try {
    // Candidate 1's lock is held, so the unlink reads person 1's link (candidate 1) and waits for that lock.
    await blocker.query("BEGIN");
    await blocker.query(LEGACY_CANDIDATE_LOCK_SQL, ["1"]);
    const unlinking = links.unlink({ principalId: db.person1, actor: db.operator });
    const settled = unlinking.then(() => "ok", (e: Error) => e.message);
    await Promise.race([advisoryWaiter(pool), unlinking.catch(() => undefined)]);
    // Meanwhile person 1 is relinked to candidate 9, and an import takes candidate 9's lock and shares its link row.
    await pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [db.person1]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '9', $2, 'staff')", [db.person1, "c".repeat(64)]);
    await importer.query("BEGIN");
    await importer.query("SET LOCAL statement_timeout = '10s'");
    await importer.query(LEGACY_CANDIDATE_LOCK_SQL, ["9"]);
    await importer.query("SELECT principal_id FROM legacy_account_links WHERE legacy_candidate_id = '9' FOR SHARE");
    await blocker.query("COMMIT");
    await Promise.race([advisoryWaiter(pool, true), unlinking.catch(() => undefined)]);
    // The import now asks for candidate 1's lock, as it would for its next contract.
    const importLock = await importer.query(LEGACY_CANDIDATE_LOCK_SQL, ["1"]).then(() => "ok", (e: Error) => e.message);
    await importer.query(importLock === "ok" ? "COMMIT" : "ROLLBACK");
    assert.deepEqual([importLock, await settled], ["ok", "ok"], "an unlink racing a relink never deadlocks an import");
    const { rows: [left] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_account_links WHERE principal_id = $1", [db.person1]);
    assert.equal(left!.n, 0, "the unlink removes the principal's current link");
    const { rows: events } = await pool.query<{ legacy_candidate_id: string }>(
      "SELECT legacy_candidate_id FROM legacy_account_link_events WHERE principal_id = $1 AND kind = 'unlinked'", [db.person1]);
    assert.deepEqual(events.map((e) => e.legacy_candidate_id), ["9"]);
  } finally { blocker.release(); importer.release(); }
});
