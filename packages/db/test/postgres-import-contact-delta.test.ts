import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import pg from "pg";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Report, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 deltas after promotion, for person contacts: what `m4 write` (step candidate_contact) and `m4 promote` do today
// when a legacy candidate's contact values change between runs, before or after the values were promoted to a linked
// person. After a complete first write, legacy changes a promoted contact, clears one, or changes a never-promoted one
// twice before it is linked; and a promote is re-run. Each journey pins the write's exit, status, stale counts and the
// candidate_contact step, each promote's exit, status, refusal code and counts, the staged row and the person's
// tables (profile, civil ID, address verification, promotion record) row for row, and every other public table row
// for row. It is a characterization of today's CLI and promotion store, not a change to them.
//
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix cdlt_<run>_, where <run> is
// CONTACT_DELTA_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection,
// and dropped afterwards; its temporary directory is named cdlt-<run>- so a harness can sweep what a killed run
// leaves. Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (CONTACT_DELTA_LEDGER, set only by the harness, with CONTACT_DELTA_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.CONTACT_DELTA_LEDGER;
if (LEDGER !== undefined && (process.env.CONTACT_DELTA_RUN === undefined || path.basename(LEDGER) !== `${process.env.CONTACT_DELTA_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("CONTACT_DELTA_LEDGER is not this run's ledger");
/**
 * CONTACT_DELTA_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.CONTACT_DELTA_RECORD_DELAY_MS ?? 0);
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
const RUN = process.env.CONTACT_DELTA_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "CONTACT_DELTA_RUN is a short lower-case token");
const PREFIX = `cdlt_${RUN}_`;
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;
type Sources = Record<M4Table, Row[]>;
const NOW = "2026-12-24T06:00:00.000Z";
const TARGET_ID = "5d1e7a20-3c4b-4e9f-8a61-0f2b3c4d5e6f";
const OPERATOR = "import-operator-contact-delta";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
const ACTOR = createHash("sha256").update("legacy-import:contact-delta").digest("hex");
const KEYS = { digest: createHash("sha256").update("contact-delta:digest").digest(), civilId: createHash("sha256").update("contact-delta:civil").digest() };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
const C = 930_000_000_000, R = "cdelta1";
const A = String(C), PRINCIPAL = `cdlt-${R}-principal`;
const EMAIL = `cdlt-${R}@example.invalid`, EMAIL_2 = `cdlt-${R}-new@example.invalid`;
const PHONE = "+96551000001", PHONE_2 = "+96551000002", PHONE_3 = "+96551000003";
const HANDLE = `cdlt-${R}`, CIVIL = "290010100001";

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the contact delta journeys");
});

/** One importable candidate with a phone, handle, civil ID and verified address, and the lookups it references. */
function legacy(): Sources {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Sources;
  return {
    ...empty,
    country: [{ country_id: C, country_name_en: `Country ${R}`, country_nationality_name_en: `National ${R}` }],
    university: [{ university_id: C, university_name_en: `University ${R}`, deleted: 0 }],
    area: [{ area_uuid: `${R}-a1`, area_name_en: `Area ${R}` }],
    candidate: [{
      candidate_id: C, deleted: 0, candidate_name: "Delta Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
      country_id: C, university_id: C, candidate_area_uuid: `${R}-a1`,
      candidate_phone: PHONE, profile_url: HANDLE, candidate_civil_id: CIVIL, candidate_civil_need_verification: 0,
      candidate_email: EMAIL, candidate_email_verification: 1,
    }],
  };
}
/** Legacy with the candidate's row changed. */
const edit = (s: Sources, change: Row): Sources => ({ ...s, candidate: [{ ...s.candidate[0]!, ...change }] });
const SECRETS = ["Delta Person", "@example.invalid", "+9655", HANDLE, CIVIL, "2000-01-15", A, PRINCIPAL];

/** A fresh database of the journey's own, with the operator and the staging marker. */
async function isolated(t: TestContext): Promise<Db> {
  const db = await ownDatabase("contact", (drop) => t.after(drop), PREFIX);
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM legacy_candidate_contacts) AS c")).rows,
    [{ p: 0, c: 0 }], "the journey's own database starts with no person and no staged contact");
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await db.pool.query("INSERT INTO legacy_import_target (environment, target_id) VALUES ('staging', $1)", [TARGET_ID]);
  return db;
}

/** The CLI on the journey's database over the current synthetic rows. */
function cliOn(t: TestContext, db: Db, sourcesOf: () => Sources) {
  const dir = mkdtempSync(path.join(tmpdir(), `cdlt-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-24T01:00:00.000Z", finishedAt: "2026-12-24T01:05:00.000Z", totalRows: 1 }));
  const once = async (mode: string, extra: Record<string, string> = {}) => {
    const invocation = randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"), M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url,
        ...KEY_ENV, ...extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (sql) => sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
      // Every CLI connection is to the journey's own database, or the run fails.
      target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, OPERATOR, { digest: KEYS.digest, civilId: KEYS.civilId }),
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const file = (what: string) => JSON.parse(readFileSync(path.join(dir, "out", `${invocation}.${mode}.${what}.json`), "utf8"));
    return { exit, invocation, receipt: file("receipt") as M4Receipt, report: () => file("report") as M4Report & { stale?: Record<string, string[]> } };
  };
  /** A reviewed plan, then the write bound to it. */
  const write = async () => {
    const plan = await once("plan");
    assert.equal(plan.exit, 0, "the plan runs");
    const w = await once("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    return { ...w, accepted: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! } };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((n) => n.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { once, write, receipts };
}

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The latest-write stamp every write updates whatever legacy holds; it is checked apart, against each write's receipt. */
const STAMP = "public.legacy_import_last_write";
// The legacy access handoff (0417) names the latest write too, so it changes with every write.
const HANDOFF = "public.legacy_access_handoff";
const changed = (a: Record<string, string[]>, b: Record<string, string[]>) =>
  Object.keys(b).filter((n) => n !== STAMP && n !== HANDOFF && JSON.stringify(a[n]) !== JSON.stringify(b[n])).sort();
/** The tables a promotion writes. */
const PROMOTION_TABLES = ["public.legacy_contact_promotions", "public.person_civil_ids", "public.person_profiles", "public.principal_email_verifications"];
/** What the person holds: profile phone and handle, a civil ID row, the address answer, and the promotion record's outcomes. */
async function person(pool: pg.Pool) {
  const q = async (sql: string) => (await pool.query(sql, [PRINCIPAL])).rows;
  return {
    profile: await q("SELECT phone, profile_handle FROM person_profiles WHERE principal_id = $1"),
    civilIds: (await q("SELECT count(*)::int AS n FROM person_civil_ids WHERE principal_id = $1"))[0],
    email: await q("SELECT verified, source FROM principal_email_verifications WHERE principal_id = $1"),
    promotion: await q("SELECT phone, handle, civil_id, email FROM legacy_contact_promotions WHERE principal_id = $1"),
  };
}
const PROMOTED = {
  profile: [{ phone: PHONE, profile_handle: HANDLE }], civilIds: { n: 1 }, email: [{ verified: true, source: "legacy_import" }],
  promotion: [{ phone: "promoted", handle: "promoted", civil_id: "promoted", email: "promoted" }],
};
const NOT_PROMOTED = { profile: [], civilIds: { n: 0 }, email: [], promotion: [] };
/** The staged row's values that a change could touch (the civil ID is sealed: only its hash is compared). */
const staged = async (pool: pg.Pool) => (await pool.query("SELECT legacy_candidate_id, phone, profile_handle, encode(civil_number_hash, 'hex') AS civil, encode(verified_email_hmac, 'hex') AS email, digest FROM legacy_candidate_contacts ORDER BY 1")).rows;
async function link(pool: pg.Pool, email = EMAIL) {
  await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Delta Person', $2)", [PRINCIPAL, email]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [PRINCIPAL, A, "a".repeat(64)]);
}

type Cli = ReturnType<typeof cliOn>;
type Write = Awaited<ReturnType<Cli["write"]>>;
/** A write's outcome: exit, status, the non-zero stale counts, and the candidate_contact step. */
function outcome(w: Write) {
  const s = w.report().steps.find((x) => x.step === "candidate_contact")!;
  return { exit: w.exit, status: w.receipt.status, stale: Object.fromEntries(Object.entries(w.receipt.stale ?? {}).filter(([, n]) => n > 0)),
    contact: { legacy: s.legacy, mapped: s.mapped, write: s.write } };
}
const contactWrite = (w: Partial<Record<"inserted" | "unchanged", number>> & { conflicts?: string[]; refused?: Record<string, string[]> }) =>
  ({ inserted: 0, merged: 0, adopted: 0, unchanged: 0, conflicts: [], refused: {}, ...w });
/** A promote's outcome: exit, status, refusal code, and the promoted count. */
const promoted = (p: Awaited<ReturnType<Cli["once"]>>) => ({ exit: p.exit, status: p.receipt.status, code: p.receipt.code, promoted: p.receipt.promotion?.promoted });
/** The latest-write stamp is this write's, with its status. */
async function stamped(pool: pg.Pool, w: Write) {
  assert.deepEqual((await pool.query("SELECT invocation::text AS invocation, status FROM legacy_import_last_write")).rows,
    [{ invocation: w.invocation, status: w.receipt.status }], "the latest-write stamp is this write's, with its status");
}
function noPrivate(cli: Cli) {
  for (const f of cli.receipts()) for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
}

/** Baseline: keycheck and a complete write staging the candidate's contact. */
async function baseline(t: TestContext) {
  const db = await isolated(t);
  let sources = legacy();
  const cli = cliOn(t, db, () => sources);
  assert.equal((await cli.once("keycheck")).exit, 0, "the key check is provisioned");
  const first = await cli.write();
  assert.deepEqual(outcome(first), { exit: 0, status: "ok", stale: {}, contact: { legacy: 1, mapped: 1, write: contactWrite({ inserted: 1 }) } }, "the baseline write stages the contact");
  return { db, cli, first, set: (s: Sources) => { sources = s; }, get: () => sources };
}

test("CONTACT_DELTA_PROMOTED_CHANGED a promoted contact changed in legacy is a held conflict and the person is untouched", async (t) => {
  const b = await baseline(t);
  await link(b.db.pool);
  const p1 = await b.cli.once("promote", b.first.accepted);
  assert.deepEqual(promoted(p1), { exit: 0, status: "ok", code: undefined, promoted: 1 }, "the first promote promotes the person");
  assert.deepEqual(await person(b.db.pool), PROMOTED, "phone, handle, civil ID and address are promoted");
  const stagedBefore = await staged(b.db.pool), before = await exact(b.db.pool);
  b.set(edit(b.get(), { candidate_phone: PHONE_2, candidate_email: EMAIL_2 }));
  const second = await b.cli.write();
  await stamped(b.db.pool, second);
  assert.deepEqual(outcome(second), { exit: 3, status: "refused_rows", stale: {}, contact: { legacy: 1, mapped: 1, write: contactWrite({ conflicts: [A] }) } },
    "the changed contact is a conflict, named by candidate id, and the write ends refused_rows (exit 3)");
  assert.deepEqual(await staged(b.db.pool), stagedBefore, "the staged row keeps the promoted values: the conflict is held, not overwritten");
  const again = await b.cli.once("promote", b.first.accepted);
  assert.deepEqual(promoted(again), { exit: 2, status: "refused", code: "notLatestWrite", promoted: undefined }, "a promote on the first write is refused: it is no longer the latest");
  const onSecond = await b.cli.once("promote", second.accepted);
  assert.deepEqual(promoted(onSecond), { exit: 2, status: "refused", code: "acceptedWrite", promoted: undefined }, "a promote on the refused write is refused");
  assert.deepEqual(await person(b.db.pool), PROMOTED, "the person keeps the promoted phone and verified address");
  assert.deepEqual(changed(before, await exact(b.db.pool)), [], "no other table changes, row for row");
  noPrivate(b.cli);
});

test("CONTACT_DELTA_PROMOTED_CLEARED a promoted contact cleared in legacy is stale, the write is incomplete and the person is untouched", async (t) => {
  const b = await baseline(t);
  await link(b.db.pool);
  assert.deepEqual(promoted(await b.cli.once("promote", b.first.accepted)), { exit: 0, status: "ok", code: undefined, promoted: 1 }, "the first promote promotes the person");
  const stagedBefore = await staged(b.db.pool), before = await exact(b.db.pool);
  b.set(edit(b.get(), { candidate_phone: null, profile_url: null, candidate_civil_id: null, candidate_email_verification: 0 }));
  const second = await b.cli.write();
  await stamped(b.db.pool, second);
  assert.deepEqual(outcome(second), { exit: 3, status: "incomplete", stale: { candidate_contact: 1 }, contact: { legacy: 1, mapped: 0, write: contactWrite({}) } },
    "the cleared contact is not staged again, its old row is stale, and the write is incomplete (exit 3)");
  assert.deepEqual(second.report().stale?.candidate_contact, [A], "the private report names the stale contact by candidate id");
  assert.deepEqual(await staged(b.db.pool), stagedBefore, "the staged row is kept as it was");
  assert.deepEqual(promoted(await b.cli.once("promote", second.accepted)), { exit: 2, status: "refused", code: "acceptedWrite", promoted: undefined },
    "a promote on the incomplete write is refused");
  assert.deepEqual(await person(b.db.pool), PROMOTED, "the person keeps every promoted value");
  assert.deepEqual(changed(before, await exact(b.db.pool)), [], "no other table changes, row for row");
  noPrivate(b.cli);
});

test("CONTACT_DELTA_UNPROMOTED_CHANGED a never-promoted contact changed twice keeps its first staged value and blocks promotion once linked", async (t) => {
  const b = await baseline(t);
  const stagedBefore = await staged(b.db.pool), before = await exact(b.db.pool);
  b.set(edit(b.get(), { candidate_phone: PHONE_2 }));
  const second = await b.cli.write();
  assert.deepEqual(outcome(second), { exit: 3, status: "refused_rows", stale: {}, contact: { legacy: 1, mapped: 1, write: contactWrite({ conflicts: [A] }) } },
    "the first change is a conflict and the write ends refused_rows (exit 3)");
  b.set(edit(b.get(), { candidate_phone: PHONE_3 }));
  const third = await b.cli.write();
  await stamped(b.db.pool, third);
  assert.deepEqual(outcome(third), outcome(second), "the second change is the same conflict");
  assert.deepEqual(await staged(b.db.pool), stagedBefore, "the staged row keeps the first value: neither change is staged");
  assert.deepEqual(changed(before, await exact(b.db.pool)), [], "no table changes, row for row");
  await link(b.db.pool);
  const linked = await exact(b.db.pool);
  assert.deepEqual(promoted(await b.cli.once("promote", b.first.accepted)), { exit: 2, status: "refused", code: "notLatestWrite", promoted: undefined },
    "once linked, a promote on the first write is refused: it is no longer the latest");
  assert.deepEqual(promoted(await b.cli.once("promote", third.accepted)), { exit: 2, status: "refused", code: "acceptedWrite", promoted: undefined },
    "and a promote on the latest, refused write is refused");
  assert.deepEqual(await person(b.db.pool), NOT_PROMOTED, "nothing is promoted: neither the first value nor a later one");
  assert.deepEqual(changed(linked, await exact(b.db.pool)), [], "the refused promotes change no table, row for row");
  noPrivate(b.cli);
});

test("CONTACT_DELTA_PROMOTE_RERUN a promote re-run is a no-op, and after a changed write it is refused and changes nothing", async (t) => {
  const b = await baseline(t);
  await link(b.db.pool);
  const before = await exact(b.db.pool);
  assert.deepEqual(promoted(await b.cli.once("promote", b.first.accepted)), { exit: 0, status: "ok", code: undefined, promoted: 1 }, "the first promote promotes the person");
  assert.deepEqual(changed(before, await exact(b.db.pool)), PROMOTION_TABLES, "the first promote writes only the promotion tables");
  const afterFirst = await exact(b.db.pool);
  const rerun = await b.cli.once("promote", b.first.accepted);
  assert.deepEqual([promoted(rerun), rerun.receipt.promotion?.skipped], [{ exit: 0, status: "ok", code: undefined, promoted: 0 }, {}],
    "a re-run on the same accepted write finds nothing pending");
  assert.deepEqual(changed(afterFirst, await exact(b.db.pool)), [], "and changes no row in any table");
  b.set(edit(b.get(), { candidate_phone: PHONE_2 }));
  const second = await b.cli.write();
  assert.deepEqual([second.exit, second.receipt.status], [3, "refused_rows"], "the changed contact ends the next write refused_rows (exit 3)");
  const afterSecond = await exact(b.db.pool);
  assert.deepEqual(promoted(await b.cli.once("promote", b.first.accepted)), { exit: 2, status: "refused", code: "notLatestWrite", promoted: undefined },
    "a re-run after the changed write is refused");
  assert.deepEqual(changed(afterSecond, await exact(b.db.pool)), [], "and changes no row in any table");
  assert.deepEqual(await person(b.db.pool), PROMOTED, "the person keeps the promoted values");
  noPrivate(b.cli);
});
