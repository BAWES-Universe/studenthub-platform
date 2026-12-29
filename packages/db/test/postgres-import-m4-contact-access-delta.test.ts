import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Report, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { authorizeDecision, decisionEnv, decisionOperators } from "./helpers/legacy-decision-operators.js";

// M-7 deltas for company contact access: what `m4 write` does today when a legacy company contact's access flag
// (`company_contact.allow_access`) changes between two runs, and what it does with legacy members and store managers at
// all. After a complete first write (one company, one store, a contact with allow_access = 0 and a member with
// allow_access = 1), legacy turns the contact's access on, turns the member's access off, makes the contact's access
// unknown (null), or hard-deletes the contact's link. For each, the second and third `plan` + `write` pin the exit code,
// the receipt status, the company_contact step's counts, rule codes and write outcomes, the vanished and stale counts,
// and the company contacts, the grants, the store manager access and the contact id map rows; every other public table
// is compared row for row too. The fixture decisions apply only in the scratch database.
//
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix cacc_<run>_, where <run> is
// CONTACT_ACCESS_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and
// dropped afterwards; its temporary directory is named cacc-<run>- so a harness can sweep what a killed run leaves.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (CONTACT_ACCESS_LEDGER, set only by the harness, with CONTACT_ACCESS_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.CONTACT_ACCESS_LEDGER;
if (LEDGER !== undefined && (process.env.CONTACT_ACCESS_RUN === undefined || path.basename(LEDGER) !== `${process.env.CONTACT_ACCESS_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("CONTACT_ACCESS_LEDGER is not this run's ledger");
/**
 * CONTACT_ACCESS_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.CONTACT_ACCESS_RECORD_DELAY_MS ?? 0);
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
const RUN = process.env.CONTACT_ACCESS_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "CONTACT_ACCESS_RUN is a short lower-case token");
const PREFIX = `cacc_${RUN}_`;
const ACTOR = createHash("sha256").update("legacy-import:contact-access-delta").digest("hex");
const NOW = "2026-12-22T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
type Row = Record<string, unknown>;
type Sources = Record<M4Table, Row[]>;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the contact access delta journeys");
});

// One top-level company (7101) with one store (7201). Legacy person p1 is the company's contact (link l1,
// allow_access = 0) and p2 its member (link l2, allow_access = 1): in legacy p2 signs in to the company.
const COMPANY = "7101", STORE = "7201";
const L1 = "cacc-l1", L2 = "cacc-l2", P1 = "cacc-p1", P2 = "cacc-p2", M1 = "cacc-m1";
const link = (id: string, person: string, allow: unknown): Row =>
  ({ company_contact_uuid: id, contact_uuid: person, company_id: Number(COMPANY), contact_position: "Synthetic Position", allow_access: allow, created_at: null, updated_at: null });
const legacy = (): Sources => ({
  country: [], currency: [], bank: [], tag: [], brand: [], mall: [], university: [], area: [], contact_email: [], contact_phone: [], candidate: [],
  company: [{ company_id: Number(COMPANY), parent_company_id: null, deleted: 0, company_name: "Synthetic Company" }],
  // The store names p1 as its manager (the older pointer), and the store_manager table has a manager of its own (m1).
  store: [{ store_id: Number(STORE), company_id: Number(COMPANY), brand_uuid: null, mall_uuid: null, store_name: "Synthetic Store", store_location: null, store_created_at: null, store_updated_at: null, deleted: 0, store_manager_uuid: P1 }],
  store_manager: [{ store_manager_uuid: M1, store_id: Number(STORE), company_id: Number(COMPANY), name: "Synthetic Manager", email: "m1@store.invalid", email_verification: 1, created_at: null, updated_at: null }],
  contact: [
    { contact_uuid: P1, contact_name: "Synthetic Contact One", contact_email: "one@contact.invalid", contact_email_verification: 1, deleted: 0 },
    { contact_uuid: P2, contact_name: "Synthetic Member Two", contact_email: "two@contact.invalid", contact_email_verification: 1, deleted: 0 },
  ],
  company_contact: [link(L1, P1, 0), link(L2, P2, 1)],
});
const withLinks = (s: Sources, links: Row[]): Sources => ({ ...s, company_contact: links });

/** A fresh database of the journey's own, with the operator organization. */
async function isolated(t: TestContext): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await ownDatabase("access", (drop) => t.after(drop), PREFIX);
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM legacy_id_maps) AS m, (SELECT count(*)::int FROM company_contacts) AS c, (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM store_manager_access) AS s")).rows,
    [{ m: 0, c: 0, g: 0, s: 0 }], "the journey's own database starts with no id map row, contact, grant or store manager access");
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

/** A staging-marked target, the CLI's deps over the current synthetic rows, and a plan + write pair. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Sources) {
  const { pool, operator } = db;
  const selects: string[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), `cacc-${RUN}-`));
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
    // Every legacy SELECT is recorded, so a journey can show what M-4 reads.
    reader: () => ({ rows: async (sql) => { selects.push(sql); return sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table]; } }),
    // Every CLI connection is to the journey's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    // Scratch decisions only: the command is pinned dormant in code (ACCESS_DECISIONS_ENABLED).
    accessDecisions: true,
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
  return { once, write, receipts, selects };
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

/**
 * The access picture by legacy id: each company contact as [link id, name, removed], each grant on an imported company or
 * store as [role, company id], and each store manager access row as [store id]. Grants and store access hold platform
 * ids only, so they are read through the id map.
 */
async function access(pool: IsolatedImportDatabase["pool"]) {
  const contacts = (await pool.query<{ link: string; name: string; removed: boolean }>(
    `SELECT m.legacy_id AS link, c.name, c.removed_at IS NOT NULL AS removed FROM company_contacts c
       JOIN legacy_id_maps m ON m.legacy_table = 'company_contact' AND m.entity = 'company_contact' AND m.platform_id = c.id::text ORDER BY 1`)).rows.map((r) => [r.link, r.name, r.removed]);
  const unmapped = (await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM company_contacts c WHERE NOT EXISTS (SELECT 1 FROM legacy_id_maps m WHERE m.legacy_table = 'company_contact' AND m.platform_id = c.id::text)`)).rows[0]!.n;
  const grants = (await pool.query<{ role: string; company: string }>(
    `SELECT g.role, m.legacy_id AS company FROM grants g JOIN legacy_id_maps m ON m.legacy_table = 'company' AND m.entity = 'organization' AND m.platform_id = g.org_id ORDER BY 1, 2`)).rows.map((r) => [r.role, r.company]);
  const stores = (await pool.query<{ store: string }>(
    `SELECT m.legacy_id AS store FROM store_manager_access s JOIN legacy_id_maps m ON m.legacy_table = 'store' AND m.entity = 'organization_store' AND m.platform_id = s.store_id::text ORDER BY 1`)).rows.map((r) => [r.store]);
  // The decision operators' admin grants on the operator organization (0416) are not imported access.
  const all = (await pool.query<{ g: number; s: number }>("SELECT (SELECT count(*)::int FROM grants WHERE principal_id NOT LIKE 'decision-operator-%') AS g, (SELECT count(*)::int FROM store_manager_access) AS s")).rows[0]!;
  return { contacts, unmapped, grants, stores, grantRows: all.g, storeRows: all.s };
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
  // Decisions come from one-time authorizations (0416): the first operator records D1 and D2, the second signs D3.
  const recorders = await decisionOperators(db.pool, db.operator);
  for (const [decision, value] of [["D1", "recruiter/self"], ["D2", "offer"], ["D3", "recruiter/self"]] as const) {
    const token = await authorizeDecision(db.pool, recorders[decision === "D3" ? 1 : 0], db.operator, decision, value);
    const run = await h.once("accessdecision", decisionEnv(decision, value, token));
    assert.deepEqual([run.exit, run.receipt.status], [0, "ok"], "a referenced decision is recorded in this scratch database");
  }
  const baseline = await h.write();
  assert.deepEqual([baseline.exit, baseline.receipt.status, vanishedOf(baseline.receipt), staleOf(baseline.receipt)], [0, "ok", {}, {}], "the baseline write completes");
  const baselineAccess = await access(db.pool);
  const stored = await snapshot(db.pool);
  const storedMaps = await mapRows(db.pool, "company_contact");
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
  return { db, h, baseline, baselineAccess, second, third, stored, storedMaps, afterSecond, afterThird };
}
/** The private report's stale ids, with the empty entries left out. */
function staleIds(run: Awaited<ReturnType<typeof journey>>["second"]) {
  return Object.fromEntries(Object.entries((run.report() as { stale?: Record<string, string[]> }).stale ?? {}).filter(([, ids]) => ids.length > 0));
}
type Journey = Awaited<ReturnType<typeof journey>>;
type Run = Journey["second"];

/** A write's exit, status, vanished and stale counts, and the company_contact step. */
function outcome(run: Run) {
  return { exit: run.exit, status: run.receipt.status, vanished: vanishedOf(run.receipt), stale: staleOf(run.receipt), contacts: stepOf(run.report(), "company_contact") };
}
/** No receipt carries a link id, person id or name. */
function noPrivate(j: Journey) {
  for (const f of j.h.receipts()) for (const v of [L1, L2, P1, P2, M1, "Synthetic"]) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
}
const write = (w: Partial<Record<"inserted" | "adopted" | "unchanged", number>>) => ({ inserted: 0, merged: 0, adopted: 0, unchanged: 0, conflicts: [], refused: {}, ...w });
const step = (legacy: number, mapped: number, issueIds: Record<string, string[]>, w: Parameters<typeof write>[0]) =>
  ({ legacy, mapped, rules: Object.fromEntries(Object.entries(issueIds).map(([rule, ids]) => [rule, ids.length])), issueIds, write: write(w) });
/** The baseline every journey starts from: l1 is a live contact; l2 is a member with an offer, with no grant or store access. */
const BASELINE_ACCESS = { contacts: [[L1, "Synthetic Contact One", false]], unmapped: 0, grants: [], stores: [], grantRows: 0, storeRows: 0 };
function baselineHolds(j: Journey) {
  assert.deepEqual(stepOf(j.baseline.report(), "company_contact"), step(2, 1, { "contact.access": [L2] }, { inserted: 1 }),
    "the baseline: l1 is inserted as a contact, l2 (allow_access = 1) is reported under contact.access and not written");
  assert.equal(j.baseline.receipt.accessPolicy, "offer");
  // The pointer alone (no store_manager row of p1's) is a staff item, never an offer: legacy managers signed in as store_manager rows.
  assert.deepEqual(stepOf(j.baseline.report(), "legacy_access").issueIds, { "access.offered": [L2, M1].sort(), "access.pointerOnly": [`${STORE}:${P1}`] });
  assert.deepEqual(j.baselineAccess, BASELINE_ACCESS, "the baseline: one live contact (l1), and no grant and no store manager access at all");
}
/** The second write's outcome, and that a third write on the same rows reports the same and changes nothing. */
function steady(j: Journey) {
  const second = outcome(j.second);
  assert.deepEqual(outcome(j.third), second, "a third write on the same rows reports the same");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  return second;
}

test("CONTACT_ACCESS_MEMBERS a member and manager yield two offers and the pointer a staff item, no principal or grant", async (t) => {
  const j = await journey(t, (s) => s);
  baselineHolds(j);
  assert.deepEqual([j.baseline.exit, j.baseline.receipt.status], [0, "ok"], "the member leaves the baseline write ok (exit 0): contact.access is a report rule, not a refusal");
  assert.equal(Object.hasOwn(M4_SOURCES, "store_manager"), true, "M-4 reads the manager table");
  assert.ok(M4_SOURCES.store.includes("store_manager_uuid"), "M-4 reads the store pointer");
  assert.ok(M4_SOURCES.contact.includes("contact_email_verification"));
  // Each of the three plans and three writes reads the two manager sources once.
  assert.equal(j.h.selects.filter((sql) => sql.endsWith("FROM `store_manager`")).length, 6);
  assert.equal(j.h.selects.filter((sql) => sql.endsWith("FROM `store`") && sql.includes("store_manager_uuid")).length, 6);
  assert.ok(j.h.selects.every((sql) => !/password|token|auth_key|reset|otp|one_time/i.test(sql)));
  assert.deepEqual((await j.db.pool.query(`SELECT o.source, o.legacy_id, o.state FROM legacy_access_offers o
    JOIN legacy_access_current c ON c.record_id=o.id ORDER BY o.source`)).rows, [
    { source: "member", legacy_id: L2, state: "open" },
    { source: "store_manager", legacy_id: M1, state: "open" },
  ], "both offers stay open across replays");
  assert.deepEqual((await j.db.pool.query("SELECT legacy_table,legacy_id,reason,state FROM legacy_access_review")).rows,
    [{ legacy_table: "store", legacy_id: `${STORE}:${P1}`, reason: "access.pointerOnly", state: "open" }], "the pointer waits for staff");
  assert.equal(j.baselineAccess.storeRows, 0, "the store's manager (m1, and the pointer to p1) gets no store_manager_access row");
  // Only the two decision operators (0416) are principals.
  assert.equal((await j.db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM principals WHERE id NOT LIKE 'decision-operator-%'")).rows[0]!.n, 0, "no legacy contact or member became a person who can sign in");
  const second = steady(j);
  assert.deepEqual([second.exit, second.status, second.vanished, second.stale, second.contacts], [0, "ok", {}, {}, step(2, 1, { "contact.access": [L2] }, { unchanged: 1 })],
    "a second write on unchanged rows is ok, with l1 unchanged and l2 reported again");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "and it changes no table, row for row");
  assert.deepEqual(await access(j.db.pool), BASELINE_ACCESS, "still no grant and no store manager access");
  noPrivate(j);
});

test("CONTACT_ACCESS_TURNED_ON a contact whose access legacy turns on stays a live contact, is reported under contact.access and as a stale company contact, and the write is incomplete", async (t) => {
  const j = await journey(t, (s) => withLinks(s, [link(L1, P1, 1), link(L2, P2, 1)]));
  baselineHolds(j);
  const second = steady(j);
  assert.deepEqual([second.exit, second.status], [3, "incomplete"], "the write is incomplete (exit 3): l1 needs an operator disposition");
  assert.deepEqual([second.vanished, second.stale], [{}, { company_contact: 1 }], "l1 is not vanished (legacy still has the link) but stale: imported, and no longer a contact");
  assert.deepEqual(staleIds(j.second), { company_contact: [L1] }, "the private report names l1 as the stale company contact");
  assert.deepEqual(second.contacts, step(2, 0, { "contact.access": [L1, L2] }, {}), "both links are reported under contact.access, and nothing is written");
  assert.deepEqual(await access(j.db.pool), BASELINE_ACCESS, "l1 stays a live contact with the name it had, and no grant is made");
  assert.deepEqual(await mapRows(j.db.pool, "company_contact"), j.storedMaps, "l1's id map row is unchanged");
  const changes = changedTables(j.stored, j.afterSecond);
  assert.deepEqual(Object.fromEntries(Object.entries(changes).map(([name, c]) => [name, [c.added.length, c.removed.length]])), {
    "public.legacy_access_current": [2, 1], "public.legacy_access_review": [3, 1],
  }, "only the pointer's staff item and the now-duplicate pair change; no offer changes");
  assert.deepEqual((await j.db.pool.query("SELECT legacy_id,reason,state FROM legacy_access_review WHERE state='open' ORDER BY legacy_id")).rows,
    [{ legacy_id: L1, reason: "access.emailDuplicate", state: "open" }, { legacy_id: `${STORE}:${P1}`, reason: "access.pointerOnly", state: "open" }].sort((a, b) => a.legacy_id < b.legacy_id ? -1 : 1),
    "l1 joins the pointer's address group; the pointer keeps its own reason");
  assert.deepEqual((await j.db.pool.query("SELECT legacy_id,withdrawn_reason FROM legacy_access_review WHERE state='withdrawn'")).rows,
    [{ legacy_id: `${STORE}:${P1}`, withdrawn_reason: "group" }]);
  noPrivate(j);
});

test("CONTACT_ACCESS_TURNED_OFF a member whose access legacy turns off is inserted as a new contact and the write is ok", async (t) => {
  const j = await journey(t, (s) => withLinks(s, [link(L1, P1, 0), link(L2, P2, 0)]));
  baselineHolds(j);
  const second = outcome(j.second);
  assert.deepEqual([second.exit, second.status, second.vanished, second.stale], [0, "ok", {}, {}], "the write is ok (exit 0)");
  assert.deepEqual(second.contacts, step(2, 2, {}, { inserted: 1, unchanged: 1 }), "l2 is inserted as a contact and l1 is unchanged");
  assert.deepEqual((await access(j.db.pool)).contacts, [[L1, "Synthetic Contact One", false], [L2, "Synthetic Member Two", false]], "l2 is now a live contact too");
  const changed = changedTables(j.stored, j.afterSecond);
  assert.deepEqual(Object.fromEntries(Object.entries(changed).map(([name, c]) => [name, [c.added.length, c.removed.length]])), {
    "public.company_contact_channels": [1, 0], "public.company_contacts": [1, 0], "public.legacy_id_maps": [1, 0],
    "public.legacy_access_current": [0, 1], "public.legacy_access_offers": [1, 1],
  }, "l2 gains a contact, channel and id map row and loses its current offer");
  assert.deepEqual((await j.db.pool.query("SELECT legacy_id,withdrawn_reason FROM legacy_access_offers WHERE state='withdrawn'")).rows,
    [{ legacy_id: L2, withdrawn_reason: "revoked" }]);
  const third = outcome(j.third);
  assert.deepEqual([third.exit, third.status, third.contacts], [0, "ok", step(2, 2, {}, { unchanged: 2 })], "a third write finds both unchanged");
  assert.deepEqual(changedTables(j.afterSecond, j.afterThird), {}, "and changes nothing");
  noPrivate(j);
});

test("CONTACT_ACCESS_UNKNOWN a contact whose access legacy makes unknown (null) stays a live contact, is reported under contact.badAccess and as a stale company contact, and the write is incomplete", async (t) => {
  const j = await journey(t, (s) => withLinks(s, [link(L1, P1, null), link(L2, P2, 1)]));
  baselineHolds(j);
  const second = steady(j);
  assert.deepEqual(second.contacts, step(2, 0, { "contact.badAccess": [L1], "contact.access": [L2] }, {}), "l1 is quarantined under contact.badAccess and not written");
  assert.deepEqual([second.exit, second.status, second.vanished, second.stale], [3, "incomplete", {}, { company_contact: 1 }], "the write is incomplete (exit 3): l1 is stale, not vanished");
  assert.deepEqual(staleIds(j.second), { company_contact: [L1] }, "the private report names l1 as the stale company contact");
  assert.deepEqual(await access(j.db.pool), BASELINE_ACCESS, "l1 stays a live contact");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "no table changes, row for row");
  noPrivate(j);
});

test("CONTACT_ACCESS_DELETED a contact link legacy hard-deletes vanishes, the write is incomplete, and the contact stays live", async (t) => {
  const j = await journey(t, (s) => withLinks(s, [link(L2, P2, 1)]));
  baselineHolds(j);
  const second = steady(j);
  assert.deepEqual([second.exit, second.status, second.vanished, second.stale], [3, "incomplete", { company_contact: 1 }, {}], "l1 vanished, so the write is incomplete (exit 3)");
  assert.deepEqual(j.second.report().vanished?.company_contact, [L1], "the private report names l1");
  assert.deepEqual(staleIds(j.second), {}, "a deleted link is vanished only, never stale too");
  assert.deepEqual(second.contacts, step(1, 0, { "contact.access": [L2] }, {}), "the step sees only l2, reported again");
  assert.deepEqual(await access(j.db.pool), BASELINE_ACCESS, "l1 stays a live contact: nothing is removed");
  assert.deepEqual(changedTables(j.stored, j.afterSecond), {}, "no table changes, row for row");
  noPrivate(j);
});
