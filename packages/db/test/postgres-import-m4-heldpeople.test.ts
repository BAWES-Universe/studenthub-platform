import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Held people through the operator CLI (`heldpeople`): on synthetic rows shaped like the legacy `candidate`, `contract`,
// `transfer` and `transfer_candidate` tables, a held person (access lane, migration 0422) for each payable candidate
// without a link, the profile review queue (0421) for every unapproved candidate, and the audited candidate grant.
// A replay changes nothing. Receipts carry counts only. Synthetic data only: nothing here is a run on staging.
// It runs in a database of its own (helpers/isolated-import-database), so the tables it compares whole are its own.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (HELDPEOPLE_LEDGER, set only by the harness, with HELDPEOPLE_RUN): before
 * each CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops exactly
 * the databases this run made. Run directly, nothing is recorded.
 */
const LEDGER = process.env.HELDPEOPLE_LEDGER;
if (LEDGER !== undefined && (process.env.HELDPEOPLE_RUN === undefined || path.basename(LEDGER) !== `${process.env.HELDPEOPLE_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("HELDPEOPLE_LEDGER is not this run's ledger");
/** HELDPEOPLE_RECORD_DELAY_MS (harness record-window controls only) holds the suite between a CREATE's commit and its record. */
const RECORD_DELAY_MS = Number(process.env.HELDPEOPLE_RECORD_DELAY_MS ?? 0);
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
const RUN = process.env.HELDPEOPLE_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "HELDPEOPLE_RUN is a short lower-case token");
const PREFIX = `hpdr_${RUN}_`;
const NOW = "2026-12-31T06:00:00.000Z";

before(() => { assert.ok(URL, "DATABASE_URL is required for the held people journeys"); });
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;

const cand = (id: number, extra: Row = {}): Row => ({ candidate_id: id, deleted: 0, store_id: null, approved: 1, ...extra });
/**
 * 1: linked already, with a live contract (skipped, counted linked). 2: current store, never signed in (held). 3: paid in
 * October (held). 4: unapproved and not payable (queued only). 5: deleted, at a store (neither). 6: last paid more than
 * 12 months ago (neither).
 */
const legacy = (): Record<string, Row[]> => ({
  candidate: [cand(1), cand(2, { store_id: 10 }), cand(3), cand(4, { approved: 0 }), cand(5, { deleted: 1, store_id: 10 }), cand(6)],
  contract: [{ contract_uuid: "c-1", candidate_id: 1, deleted: 0, start_date: null, end_date: null }],
  transfer: [{ transfer_id: 100, deleted: 0, end_date: "2026-10-31" }, { transfer_id: 101, deleted: 0, end_date: "2025-11-30" }],
  transfer_candidate: [{ tc_id: 1000, transfer_id: 100, candidate_id: 3, deleted: 0 }, { tc_id: 1001, transfer_id: 101, candidate_id: 6, deleted: 0 }],
});

async function isolated(t: TestContext) {
  const db = await ownDatabase("held", (drop) => t.after(drop), PREFIX);
  const { pool } = db;
  const operator = `import-operator-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Synthetic')", [operator]);
  const person1 = `held-person-1-${randomUUID()}`;
  await pool.query("INSERT INTO principals (id) VALUES ($1)", [person1]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '1', $2, 'staff')", [person1, "c".repeat(64)]);
  return Object.assign(db, { operator, person1 });
}

async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<string, Row[]>) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "heldpeople-dry-run-"));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-31T01:00:00.000Z", finishedAt: "2026-12-31T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 6 } }));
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
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, WRITER_SESSION_LIMITS_SQL),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const run = async () => {
    const d = deps();
    const exit = await main(["heldpeople"], d);
    return { exit, receipt: JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.heldpeople.receipt.json`), "utf8")) as M4Receipt };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files, reads, close: async () => rmSync(dir, { recursive: true, force: true }) };
}

const WRITTEN = ["public.grants", "public.legacy_held_people", "public.principals", "public.profile_review_queue"];

test("HELDPEOPLE_RUN heldpeople holds each payable unlinked candidate once, grants them the candidate role, queues the unapproved, and a replay changes nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  const h = await harness(db, legacy);
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const named = all.map((x) => x.t);
  const digests = async () => Object.fromEntries(await Promise.all(named.map(async (n) => [n,
    (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${n} x`)).rows[0]] as const)));
  try {
    const before = await digests();
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"], "the run ends ok");
    assert.deepEqual(first.receipt.heldPeople, {
      payable: 3, reasons: { contract: 1, store: 1, pay: 1 }, unapproved: 1,
      unreadable: { candidate: 0, approval: 0, contract: 0, transfer: 0, transfer_candidate: 0 }, approvalComplete: true,
      write: { held: 2, alreadyHeld: 0, linked: 1, queued: 1, stillOpen: 0, resolvedInLegacy: 0, unapprovedAgain: 0, unread: 0 }, granted: 2,
    }, "payable, held, queued and granted counts");
    const { rows: held } = await pool.query("SELECT h.principal_id, h.legacy_candidate_id, p.email FROM legacy_held_people h JOIN principals p ON p.id = h.principal_id ORDER BY 2");
    assert.deepEqual(held, [{ principal_id: "legacy-candidate-2", legacy_candidate_id: "2", email: null }, { principal_id: "legacy-candidate-3", legacy_candidate_id: "3", email: null }],
      "held people have no email");
    const { rows: grants } = await pool.query("SELECT principal_id, org_id, role, scope FROM grants WHERE role = 'candidate' ORDER BY 1");
    assert.deepEqual(grants, [{ principal_id: "legacy-candidate-2", org_id: db.operator, role: "candidate", scope: "self" },
      { principal_id: "legacy-candidate-3", org_id: db.operator, role: "candidate", scope: "self" }], "candidate grants on the operator root");
    const { rows: queue } = await pool.query("SELECT legacy_candidate_id FROM profile_review_queue ORDER BY 1");
    assert.deepEqual(queue.map((r) => r.legacy_candidate_id), ["4"], "the unapproved candidate is queued");
    const after = await digests();
    const changed = named.filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n]));
    assert.deepEqual(changed.filter((n) => !/audit/.test(n)), WRITTEN, "only the held people, their grants and the queue change, besides the grant audit");

    const replay = await h.run();
    assert.deepEqual(replay.receipt.heldPeople!.write, { held: 0, alreadyHeld: 2, linked: 1, queued: 0, stillOpen: 1, resolvedInLegacy: 0, unapprovedAgain: 0, unread: 0 },
      "a replay holds and queues nothing new");
    assert.equal(replay.receipt.heldPeople!.granted, 0, "a replay grants nothing new");
    assert.deepEqual(await digests(), after, "a replay changes nothing");

    for (const f of h.files()) for (const v of ["legacy-candidate-", db.person1]) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
  } finally { await h.close(); }
});

test("HELDPEOPLE_APPROVAL legacy approving a queued candidate resolves the item; a read with an unreadable flag is incomplete and drops nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  let sources = legacy();
  const h = await harness(db, () => sources);
  const open = async () => (await pool.query(`SELECT q.legacy_candidate_id FROM profile_review_queue q
    WHERE NOT EXISTS (SELECT 1 FROM profile_review_source_resolutions r WHERE r.legacy_candidate_id = q.legacy_candidate_id) ORDER BY 1`)).rows.map((r) => r.legacy_candidate_id);
  try {
    assert.equal((await h.run()).exit, 0);
    assert.deepEqual(await open(), ["4"]);
    // Candidate 1's flag cannot be read: the sync is told the read was incomplete, reports no unread, and drops nothing.
    sources = { ...legacy(), candidate: legacy().candidate!.map((c) => c.candidate_id === 1 ? { ...c, approved: null } : c) };
    const partial = await h.run();
    assert.deepEqual([partial.exit, partial.receipt.heldPeople!.approvalComplete, partial.receipt.heldPeople!.unreadable.approval, partial.receipt.heldPeople!.write.unread],
      [0, false, 1, null], "an unreadable approved flag makes the sync incomplete");
    assert.deepEqual(await open(), ["4"]);
    // Legacy approves candidate 4: the open item is resolved as approved in legacy.
    sources = { ...legacy(), candidate: legacy().candidate!.map((c) => c.candidate_id === 4 ? { ...c, approved: 1 } : c) };
    const approved = await h.run();
    assert.deepEqual([approved.exit, approved.receipt.heldPeople!.write.resolvedInLegacy, approved.receipt.heldPeople!.write.stillOpen],
      [0, 1, 0], "a candidate approved in legacy leaves the queue");
    assert.deepEqual(await open(), []);
  } finally { await h.close(); }
});

test("HELDPEOPLE_REFUSED a target without the review queue migration refuses schema before reading legacy", async (t) => {
  const db = await isolated(t), { pool } = db;
  const h = await harness(db, legacy);
  try {
    await pool.query("DELETE FROM schema_migrations WHERE version = '0421_profile_review_queue'");
    const run = await h.run();
    assert.deepEqual([run.exit, run.receipt.status, run.receipt.code], [2, "refused", "schema"], "a target without the queue is refused schema");
    assert.equal(h.reads.length, 0);
  } finally { await h.close(); }
});
