import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { k6SignedBytes, type K6Binding } from "../../../tools/legacy-import/src/m4-dispose.js";
import { M4_SOURCES, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { CivilIdVault } from "@studenthub/profile";
// The same build the CLI loads (@studenthub/db/import), so a mutant of the store reaches both.
import { PostgresContactPromotion } from "@studenthub/db/import";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 operator dispositions, first version (docs/lanes/cutover/M7-DISPOSITIONS.md), through the operator CLI against
// a migrated database of this test's own: `m4 write` ends incomplete with a stale staged contact, one operator records
// a disposition (`m4 dispose`), a second confirms it (`m4 dispose --confirm`), and `m4 promote` passes the separate
// gate only with a K-6 binding that names every value. The positive journey has one valid and one disposed contact:
// only the valid one is promoted. Synthetic rows only; no legacy copy is read and nothing here runs on staging.
// Each journey runs in a database of its own (helpers/isolated-import-database, prefix mdsp_<run>_, where <run> is
// DISPOSE_RUN or "local"), created, migrated and proven fresh before any write, used by every CLI connection, and dropped
// afterwards; its temporary directory is named mdsp-<run>- so the mutation harness (import-m4-dispose-mutations.mjs) can
// sweep what a killed run leaves. Every journey passes alone.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.DISPOSE_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "DISPOSE_RUN is a short lower-case token");
const PREFIX = `mdsp_${RUN}_`;
const ACTOR = createHash("sha256").update("legacy-import:dispose").digest("hex");
const NOW = "2026-12-23T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
/** A synthetic K-6 signer the journeys pin through deps, and another key nobody pinned. */
const keyPair = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { pub: publicKey.export({ format: "der", type: "spki" }).toString("base64"), privateKey }; };
const K6 = keyPair(), STRANGER = keyPair();

type Row = Record<string, unknown>;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the disposition journeys");
});

interface World {
  readonly db: IsolatedImportDatabase;
  readonly operator: string;
  /** Two linked candidates: c (stays valid) and c + 1 (legacy clears it). */
  readonly c: number;
  readonly principals: readonly [string, string];
  /** Two operator admins and one principal without the role. */
  readonly admins: readonly [string, string];
  readonly outsider: string;
}

/** Legacy candidate rows only; every other M-4 table is empty. */
function legacy(w: Pick<World, "c">, change: (row: Row) => Row = (r) => r, drop = false): Record<M4Table, Row[]> {
  const out = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, [] as Row[]])) as Record<M4Table, Row[]>;
  const person = (id: number): Row => ({ candidate_id: id, deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en",
    candidate_phone: `+965${String(id).slice(-8)}`, profile_url: `m7-${id}`, candidate_civil_id: null, candidate_civil_need_verification: 0,
    candidate_email: null, candidate_email_verification: 0 });
  out.candidate = [person(w.c), ...(drop ? [] : [change(person(w.c + 1))])];
  return out;
}
const cleared = (r: Row): Row => ({ ...r, candidate_phone: null, profile_url: null });

async function world(t: TestContext): Promise<World> {
  const db = await isolatedImportDatabase(URL, "disp", (drop) => t.after(drop), PREFIX);
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM legacy_candidate_contacts) AS s, (SELECT count(*)::int FROM legacy_contact_promotions) AS p")).rows,
    [{ s: 0, p: 0 }], "the journey's own database starts with nothing staged or promoted");
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  const c = await fixtureIds(db.pool);
  const tag = randomUUID().slice(0, 8);
  const principals = [`m7-person-${tag}-1`, `m7-person-${tag}-2`] as const;
  for (const [i, p] of principals.entries()) {
    await db.pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Person', $2)", [p, `${p}@example.invalid`]);
    await db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [p, String(c + i), "a".repeat(64)]);
  }
  const admins = [`m7-admin-${tag}-a`, `m7-admin-${tag}-b`] as const;
  const outsider = `m7-staff-${tag}-x`;
  for (const p of [...admins, outsider]) {
    await db.pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Operator', $2)", [p, `${p}@example.invalid`]);
    await db.pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) SELECT id, principal_email_key(email), true, 'oidc' FROM principals WHERE id = $1", [p]);
    await db.pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, 'subtree')", [p, operator, p === outsider ? "staff" : "admin"]);
  }
  return { db, operator, c, principals, admins, outsider };
}

async function harness(t: TestContext, w: World, sourcesOf: () => Record<M4Table, Row[]>) {
  const { pool } = w.db;
  const dir = mkdtempSync(path.join(tmpdir(), `mdsp-${RUN}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-23T01:00:00.000Z", finishedAt: "2026-12-23T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64), out = path.join(dir, "out");
  const env = {
    M4_OUTPUT_DIR: out, M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: w.operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: w.db.url, ...KEY_ENV,
  };
  const logged: string[] = [];
  const deps = (extra: Record<string, string | undefined>, signers: readonly string[] | null): CliDeps => ({
    ...(signers ? { k6Signers: signers } : {}),
    env: { ...env, M4_INVOCATION: randomUUID(), ...extra },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
    target: (e) => postgresTarget(w.db.own(e.M4_DATABASE_URL), ACTOR, w.operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: (line) => { logged.push(line); },
    error: () => undefined,
  });
  /** `signers`: the K-6 keys the gate trusts (default the journey's own signer); null leaves the code's pinned list. */
  const run = async (argv: string[], extra: Record<string, string | undefined> = {}, signers: readonly string[] | null = [K6.pub]) => {
    const d = deps(extra, signers);
    logged.length = 0;
    const exit = await main(argv, d);
    const inv = d.env.M4_INVOCATION!;
    const receipt = JSON.parse(readFileSync(path.join(out, `${inv}.${argv[0]}.receipt.json`), "utf8")) as M4Receipt;
    return { exit, inv, receipt, log: [...logged] };
  };
  /** A disposition input with one entry per stale contact id. */
  const input = (ids: readonly string[], extra: Row[] = []) => {
    const file = path.join(dir, `input-${randomUUID()}.json`);
    writeFileSync(file, JSON.stringify({ ticket: "SHU-1", entries: [...ids.map((legacyId) => ({ mode: "write", bucket: "stale", step: "candidate_contact", legacyId, kind: null,
      decision: "exclude", reason: "cleared_in_legacy" })), ...extra] }));
    return file;
  };
  /** The K-6 binding, as the cutover decision would issue it, with any field overridden, signed by `key` (default the journey's signer). */
  const k6 = (fields: Row, key: KeyObject = K6.privateKey) => {
    const file = path.join(dir, `k6-${randomUUID()}.json`);
    const body = { schemaVersion: 1, kind: "m4-k6-binding", target: env.M4_TARGET_ID, buildRevision: revision, artifact, ...fields };
    const signature = sign(null, k6SignedBytes(body as unknown as Omit<K6Binding, "signature">), key).toString("base64");
    writeFileSync(file, JSON.stringify({ ...body, signature }));
    return file;
  };
  const report = (inv: string, mode: string) => path.join(out, `${inv}.${mode}.report.json`);
  const receipts = () => readdirSync(out).filter((n) => n.endsWith(".receipt.json")).map((n) => readFileSync(path.join(out, n), "utf8"));
  return { run, input, k6, report, receipts, env };
}

/** keycheck, a clean first write (both candidates staged), then a write after legacy clears c + 1: incomplete, one stale contact. */
async function incompleteWrite(w: World, h: Awaited<ReturnType<typeof harness>>, set: (s: Record<M4Table, Row[]>) => void) {
  assert.equal((await h.run(["keycheck"])).exit, 0);
  set(legacy(w));
  const plan1 = await h.run(["plan"]);
  const write1 = await h.run(["write"], { M4_EXPECTED_PLAN: plan1.receipt.plan! });
  assert.deepEqual([write1.exit, write1.receipt.status], [0, "ok"], "a clean first write stages both");
  set(legacy(w, cleared));
  const plan = await h.run(["plan"]);
  const write = await h.run(["write"], { M4_EXPECTED_PLAN: plan.receipt.plan! });
  assert.deepEqual([write.exit, write.receipt.status, write.receipt.stale], [3, "incomplete", { brand_company: 0, candidate_contact: 1, company_contact: 0, legacy_access: 0 }]);
  return { plan: plan.receipt.plan!, write: write.inv };
}

/** Records with admin a, confirms with admin b, writes the K-6 binding; returns the gate's env. */
async function approve(w: World, h: Awaited<ReturnType<typeof harness>>, write: string, plan: string, ids: readonly string[]) {
  const rec = await h.run(["dispose"], { M4_DISPOSE_WRITE: write, M4_EXPECTED_PLAN: plan, M4_DISPOSE_INPUT: h.input(ids), M4_DISPOSE_OPERATOR: w.admins[0] });
  assert.deepEqual([rec.exit, rec.receipt.status, rec.receipt.disposition?.step, rec.receipt.disposition?.findings], [0, "ok", "record", ids.length]);
  const conf = await h.run(["dispose", "--confirm"], { M4_DISPOSITION: rec.inv, M4_DISPOSE_OPERATOR: w.admins[1] });
  assert.deepEqual([conf.exit, conf.receipt.status, conf.receipt.disposition?.step, conf.receipt.disposition?.digest], [0, "ok", "confirm", rec.receipt.disposition!.digest]);
  const record = JSON.parse(readFileSync(h.report(rec.inv, "dispose"), "utf8"));
  const binding = { write, refresh: record.refresh, reportDigest: record.reportDigest, disposition: rec.inv, dispositionDigest: rec.receipt.disposition!.digest,
    confirmation: conf.inv, recordedBy: w.admins[0], confirmedBy: w.admins[1] };
  const gate = { M4_ACCEPTED_WRITE: write, M4_EXPECTED_PLAN: plan, M4_DISPOSITION: rec.inv, M4_DISPOSITION_CONFIRM: conf.inv, M4_K6_BINDING: h.k6(binding) };
  return { rec, conf, binding, gate };
}

const promotions = async (w: World) => (await w.db.pool.query<{ row: string }>(
  "SELECT principal_id || '/' || legacy_candidate_id AS row FROM legacy_contact_promotions ORDER BY 1")).rows.map((r) => r.row);
const profiles = async (w: World) => (await w.db.pool.query<{ row: string }>(
  "SELECT principal_id || '/' || coalesce(phone, '-') || '/' || coalesce(profile_handle, '-') AS row FROM person_profiles WHERE principal_id = ANY($1::text[]) ORDER BY 1", [[...w.principals]])).rows.map((r) => r.row);

test("DISPOSE_POSITIVE a confirmed disposition and its K-6 binding let promote take the incomplete write, and only the valid contact is promoted", async (t) => {
  const w = await world(t);
  let sources = legacy(w);
  const h = await harness(t, w, () => sources);
  const { plan, write } = await incompleteWrite(w, h, (s) => { sources = s; });
  const valid = String(w.c), disposed = String(w.c + 1);
  const stagedBefore = (await w.db.pool.query("SELECT s::text AS row FROM legacy_candidate_contacts s ORDER BY 1")).rows;
  assert.equal(stagedBefore.length, 2, "both candidates' rows are still staged");

  // Ordinary promotion keeps its rule: the incomplete write is not accepted.
  const plain = await h.run(["promote"], { M4_ACCEPTED_WRITE: write, M4_EXPECTED_PLAN: plan });
  assert.deepEqual([plain.exit, plain.receipt.code], [2, "acceptedWrite"], "ordinary promotion keeps its rule: an incomplete write is not accepted");

  const { gate } = await approve(w, h, write, plan, [disposed]);
  const promoted = await h.run(["promote"], gate);
  assert.deepEqual([promoted.exit, promoted.receipt.status, promoted.receipt.promotion?.promoted], [0, "ok", 1], "exactly one principal promoted");
  assert.deepEqual(promoted.receipt.promotion?.skipped, {}, "the disposed principal is never even pending");
  assert.deepEqual([promoted.receipt.disposition?.step, promoted.receipt.disposition?.findings, promoted.receipt.disposition?.decisions], ["promote", 1, { retain_history: 0, exclude: 1 }]);
  assert.match(promoted.receipt.disposition?.k6 ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(await promotions(w), [`${w.principals[0]}/${valid}`], "only the valid contact has a promotion record");
  assert.deepEqual(await profiles(w), [`${w.principals[0]}/+965${valid.slice(-8)}/m7-${valid}`], "only the valid person's profile got values; the disposed person has none");
  assert.ok(promoted.log.some((l) => l.startsWith("m4 promote disposition=") && l.endsWith(" disposed=1")));

  // The store itself refuses a disposed candidate's principal, even when asked for it by id: nothing is written.
  const store = new PostgresContactPromotion(w.db.pool, new CivilIdVault(KEYS.civilId), KEYS.digest);
  assert.deepEqual(await store.promote(w.principals[1], [disposed]), { kind: "skipped", reason: "disposed" }, "the store skips a disposed candidate's principal");
  assert.deepEqual(await store.pending(10, undefined, [disposed]), [], "and never lists it as pending");
  assert.deepEqual(await promotions(w), [`${w.principals[0]}/${valid}`], "the store wrote nothing for the disposed principal");
  // A re-run under the same gate promotes nothing more: the disposed contact stays unpromoted.
  const again = await h.run(["promote"], { ...gate });
  assert.deepEqual([again.exit, again.receipt.promotion?.promoted], [0, 0]);
  assert.deepEqual(await promotions(w), [`${w.principals[0]}/${valid}`]);
  // Nothing was changed or removed in staging.
  assert.deepEqual((await w.db.pool.query("SELECT s::text AS row FROM legacy_candidate_contacts s ORDER BY 1")).rows, stagedBefore);
  for (const text of h.receipts()) {
    assert.ok(!text.includes(valid) && !text.includes(disposed) && !text.includes(w.admins[0]) && !text.includes(w.admins[1]) && !text.includes(w.principals[0]),
      "receipts carry no legacy id or principal");
  }
});

test("DISPOSE_REFUSED wrong or repeated operators, a mismatched set, a wrong target or binding and a changed report are refused, and nothing is promoted", async (t) => {
  const w = await world(t);
  let sources = legacy(w);
  const h = await harness(t, w, () => sources);
  const { plan, write } = await incompleteWrite(w, h, (s) => { sources = s; });
  const disposed = String(w.c + 1);
  const record = (extra: Record<string, string | undefined>) => h.run(["dispose"], { M4_DISPOSE_WRITE: write, M4_EXPECTED_PLAN: plan, M4_DISPOSE_OPERATOR: w.admins[0], ...extra });
  const codes = async (p: Promise<{ exit: number; receipt: M4Receipt }>) => { const r = await p; return [r.exit, r.receipt.code]; };

  assert.deepEqual(await codes(record({ M4_DISPOSE_INPUT: h.input([]) })), [2, "dispositionMismatch"], "a finding left out");
  assert.deepEqual(await codes(record({ M4_DISPOSE_INPUT: h.input([disposed, String(w.c)]) })), [2, "dispositionMismatch"], "an extra entry");
  assert.deepEqual(await codes(record({ M4_DISPOSE_INPUT: h.input([disposed, disposed]) })), [2, "dispositionMismatch"], "an entry twice");
  assert.deepEqual(await codes(record({ M4_DISPOSE_INPUT: h.input([disposed]), M4_DISPOSE_OPERATOR: w.outsider })), [2, "operatorRole"], "staff is not an operator admin");
  assert.deepEqual(await codes(record({ M4_DISPOSE_INPUT: h.input([disposed]), M4_TARGET_ID: randomUUID() })), [2, "dispositionWrite"], "another target");

  const { rec, conf, binding, gate } = await approve(w, h, write, plan, [disposed]);
  assert.deepEqual(await codes(h.run(["dispose", "--confirm"], { M4_DISPOSITION: rec.inv, M4_DISPOSE_OPERATOR: w.admins[0] })), [2, "sameOperator"], "the recorder cannot confirm");
  assert.deepEqual(await codes(h.run(["dispose", "--confirm"], { M4_DISPOSITION: rec.inv, M4_DISPOSE_OPERATOR: w.outsider })), [2, "operatorRole"], "staff cannot confirm");
  assert.deepEqual(await codes(h.run(["dispose", "--confirm"], { M4_DISPOSITION: rec.inv, M4_DISPOSE_OPERATOR: w.admins[1], M4_TARGET_ID: randomUUID() })), [2, "disposition"], "another target");

  const promote = (extra: Record<string, string | undefined>) => codes(h.run(["promote"], { ...gate, ...extra }));
  assert.deepEqual(await promote({ M4_K6_BINDING: undefined }), [2, "dispositionConfig"], "the gate needs all three");
  assert.deepEqual(await promote({ M4_DISPOSITION_CONFIRM: rec.inv }), [2, "dispositionConfig"]);
  assert.deepEqual(await promote({ M4_DISPOSITION: conf.inv, M4_DISPOSITION_CONFIRM: rec.inv }), [2, "disposition"], "a confirmation is not a record");
  for (const [field, value] of [["confirmedBy", w.admins[0]], ["confirmation", randomUUID()], ["reportDigest", "0".repeat(64)], ["write", randomUUID()], ["refresh", null]] as const) {
    assert.deepEqual(await promote({ M4_K6_BINDING: h.k6({ ...binding, [field]: value }) }), [2, "k6Binding"], `a K-6 binding with another ${field}`);
  }
  assert.deepEqual(await promote({ M4_K6_BINDING: h.k6({ ...binding, extra: 1 }) }), [2, "k6Binding"], "a K-6 binding with an unknown field");
  // A binding whose fields all match but that no pinned K-6 signer issued, and the code's own pinned list (empty).
  assert.deepEqual(await promote({ M4_K6_BINDING: h.k6(binding, STRANGER.privateKey) }), [2, "k6Signature"], "a K-6 binding signed by a key nobody pinned");
  const unpinned = await h.run(["promote"], gate, null);
  assert.deepEqual([unpinned.exit, unpinned.receipt.code], [2, "k6Unpinned"], "with no K-6 signer pinned in code, the gate refuses every binding");
  // The write's private report changes by one byte: the record no longer binds it.
  const reportFile = h.report(write, "write"), bytes = readFileSync(reportFile);
  writeFileSync(reportFile, Buffer.concat([bytes, Buffer.from(" ")]));
  assert.deepEqual(await promote({}), [2, "reportChanged"], "a changed write report is refused");
  writeFileSync(reportFile, bytes);
  // The recorder loses the admin grant after recording: a confirmation is refused, and so is promotion.
  const grant = (who: string, role: string) => w.db.pool.query("UPDATE grants SET role = $3 WHERE principal_id = $1 AND org_id = $2", [who, w.operator, role]);
  await grant(w.admins[0], "staff");
  assert.deepEqual(await codes(h.run(["dispose", "--confirm"], { M4_DISPOSITION: rec.inv, M4_DISPOSE_OPERATOR: w.admins[1] })), [2, "operatorRole"],
    "a recorder who lost the admin grant cannot be confirmed");
  assert.deepEqual(await promote({}), [2, "operatorRole"], "a recorder who lost the admin grant is refused at promotion");
  await grant(w.admins[0], "admin");
  // A confirmer who lost the admin grant after confirming: refused at promotion, under the writer lock.
  await w.db.pool.query("UPDATE grants SET role = 'staff' WHERE principal_id = $1 AND org_id = $2", [w.admins[1], w.operator]);
  assert.deepEqual(await promote({}), [2, "operatorRole"], "a confirmer who lost the admin grant is refused at promotion");
  await w.db.pool.query("UPDATE grants SET role = 'admin' WHERE principal_id = $1 AND org_id = $2", [w.admins[1], w.operator]);
  assert.deepEqual(await promotions(w), [], "nothing promoted by any refused run");
});

test("DISPOSE_STAGED the staged comparison still blocks a missing planned row or a planned row with another digest", async (t) => {
  const w = await world(t);
  let sources = legacy(w);
  const h = await harness(t, w, () => sources);
  const { plan, write } = await incompleteWrite(w, h, (s) => { sources = s; });
  const { gate } = await approve(w, h, write, plan, [String(w.c + 1)]);
  const valid = String(w.c);
  const code = async () => { const r = await h.run(["promote"], gate); return [r.exit, r.receipt.code]; };

  const { rows: [{ digest }] } = await w.db.pool.query<{ digest: string }>("SELECT digest FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [valid]);
  await w.db.pool.query("UPDATE legacy_candidate_contacts SET digest = $2 WHERE legacy_candidate_id = $1", [valid, "e".repeat(64)]);
  assert.deepEqual(await code(), [2, "stagedInput"], "same id, another digest");
  await w.db.pool.query("UPDATE legacy_candidate_contacts SET digest = $2 WHERE legacy_candidate_id = $1", [valid, digest]);

  // This journey's own database only: keep both staged rows aside to put one back later.
  await w.db.pool.query("CREATE TABLE m7_saved_contacts AS SELECT * FROM legacy_candidate_contacts");
  await w.db.pool.query("DELETE FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [valid]);
  assert.deepEqual(await code(), [2, "stagedInput"], "a planned row missing from staging");
  assert.deepEqual(await promotions(w), []);
  // The valid row back as it was and the disposed row gone: the set without it still matches the write's digest, but the
  // disposition no longer names a staged row.
  await w.db.pool.query("INSERT INTO legacy_candidate_contacts SELECT * FROM m7_saved_contacts WHERE legacy_candidate_id = $1", [valid]);
  await w.db.pool.query("DELETE FROM legacy_candidate_contacts WHERE legacy_candidate_id = $1", [String(w.c + 1)]);
  assert.deepEqual((await w.db.pool.query("SELECT legacy_candidate_id AS id FROM legacy_candidate_contacts")).rows, [{ id: valid }]);
  assert.deepEqual(await code(), [2, "stagedInput"], "a disposed contact that is no longer staged");
  assert.deepEqual(await promotions(w), [], "nothing promoted");
});

test("DISPOSE_LATER a later write with identical findings invalidates the disposition, and an id both vanished and stale is not eligible", async (t) => {
  const w = await world(t);
  let sources = legacy(w);
  const h = await harness(t, w, () => sources);
  const { plan, write } = await incompleteWrite(w, h, (s) => { sources = s; });
  const disposed = String(w.c + 1);
  const { gate } = await approve(w, h, write, plan, [disposed]);

  // The same legacy state, written again: identical findings, a new invocation.
  const plan2 = await h.run(["plan"]);
  const write2 = await h.run(["write"], { M4_EXPECTED_PLAN: plan2.receipt.plan! });
  assert.deepEqual([write2.exit, write2.receipt.stale], [3, { brand_company: 0, candidate_contact: 1, company_contact: 0, legacy_access: 0 }]);
  const old = await h.run(["promote"], gate);
  assert.deepEqual([old.exit, old.receipt.code], [2, "notLatestWrite"], "the earlier write is no longer the latest");
  const moved = await h.run(["promote"], { ...gate, M4_ACCEPTED_WRITE: write2.inv, M4_EXPECTED_PLAN: plan2.receipt.plan! });
  assert.deepEqual([moved.exit, moved.receipt.code], [2, "disposition"], "a disposition covers one receipt only");
  assert.deepEqual(await promotions(w), [], "nothing promoted by an invalidated disposition");

  // Legacy hard-deletes c + 1: it is vanished from the id map and its staged contact is stale. Nothing is eligible.
  sources = legacy(w, undefined, true);
  const plan3 = await h.run(["plan"]);
  const write3 = await h.run(["write"], { M4_EXPECTED_PLAN: plan3.receipt.plan! });
  assert.deepEqual([write3.exit, write3.receipt.stale?.candidate_contact, write3.receipt.vanished?.candidate], [3, 1, 1]);
  const both = await h.run(["dispose"], { M4_DISPOSE_WRITE: write3.inv, M4_EXPECTED_PLAN: plan3.receipt.plan!, M4_DISPOSE_OPERATOR: w.admins[0],
    M4_DISPOSE_INPUT: h.input([disposed], [{ mode: "write", bucket: "vanished", step: "candidate", legacyId: disposed, kind: null, decision: "retain_history", reason: "deleted_in_legacy" }]) });
  assert.deepEqual([both.exit, both.receipt.code], [2, "notEligible"], "an id both vanished and stale is not eligible");
  assert.deepEqual(await promotions(w), []);
});
