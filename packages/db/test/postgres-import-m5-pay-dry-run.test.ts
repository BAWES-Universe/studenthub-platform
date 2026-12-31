import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { PostgresLegacyHeldPeople } from "@studenthub/db/access";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { advisoryLocks, lockTotalsRead, SHORT_LOCK_LIMITS_SQL, type TotalsReadFailure } from "./helpers/totals-read-under-lock.js";

// M-5 pay history through the operator CLI (`payhistory`): legacy transfers, their lines and a
// sub-company child, on synthetic rows shaped like the legacy `transfer`, `transfer_candidate` and
// `contract` tables, into the legacy pay history read model (migration 0664) of a migrated test
// database. People resolve through legacy_account_links only, stores and companies through the M-4
// id map. The run writes every planned transfer whole, reconciles the stored read model to the plan
// from its persisted rows, and changes no other table; a replay changes nothing and a changed
// transfer is held as a conflict, never overwritten. Receipts carry counts and codes only.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and
// proven fresh before any write, used by the test and every CLI connection, and dropped
// afterwards, so the tables it compares whole are its own. The file is named postgres-* so test:db
// also runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-10T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;

const transfer = (id: number, extra: Row = {}): Row => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m at 2.000 an hour, bonus 5.000 less 0.500 commission: 21.500.
const line = (id: number, transferId: number, extra: Row = {}): Row => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
/**
 * 100: one linked line, complete. 300: a parent of company 7 with a child (301) for sub-company 8;
 * both lines sit on the parent, the sub-company's owned by the child; payment sent, so nothing settles.
 * 200: its only line is an unlinked candidate's, so it is held. Line 1001 was soft-deleted in legacy.
 */
const legacy = (): Record<string, Row[]> => ({
  transfer: [transfer(100), transfer(200),
    transfer(300, { total: "43.000", company_total: "60.000", transfer_status: 1 }),
    transfer(301, { parent_transfer_id: 300, company_id: 8, start_date: null, end_date: null, transfer_status: 1 })],
  transfer_candidate: [line(1000, 100), line(1001, 100, { deleted: 1, candidate_id: 3 }), line(2000, 200, { candidate_id: 2 }),
    line(3000, 300), line(3001, 300, { candidate_id: 4, store_id: 20, company_id: 8 })],
  contract: [{ contract_uuid: "c-hour", type: "HOURLY" }],
});

/** A fresh database of this test's own, with the operator, two mapped companies, two mapped stores and two linked people. */
async function isolated(t: TestContext) {
  const db = await isolatedImportDatabase(URL, "m5pay", (drop) => t.after(drop));
  const { pool } = db;
  const operator = `import-operator-${randomUUID()}`, org7 = `pay-org-7-${randomUUID()}`, org8 = `pay-org-8-${randomUUID()}`;
  for (const [id, parent] of [[operator, null], [org7, null], [org8, null]] as const) {
    await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', $2)", [id, parent]);
  }
  const store10 = randomUUID(), store20 = randomUUID();
  for (const [id, org] of [[store10, org7], [store20, org8]] as const) {
    await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [id, org, "a".repeat(64)]);
  }
  for (const [table, entity, legacyId, platformId] of [["company", "organization", "7", org7], ["company", "organization", "8", org8], ["store", "store", "10", store10], ["store", "store", "20", store20]]) {
    await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)",
      [table, legacyId, entity, platformId, "b".repeat(64)]);
  }
  const person1 = `pay-person-1-${randomUUID()}`, person4 = `pay-person-4-${randomUUID()}`;
  for (const [id, legacyId] of [[person1, "1"], [person4, "4"]]) {
    await pool.query("INSERT INTO principals (id) VALUES ($1)", [id]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [id, legacyId, "c".repeat(64)]);
  }
  return Object.assign(db, { operator, org7, org8, store10, store20, person1, person4 });
}

/** A staging-marked target, a refresh report with mirror provenance, the CLI's deps, and the files it wrote. */
async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<string, Row[]>,
  opts: { wrap?: (target: WriteTarget) => WriteTarget; limits?: () => string } = {}) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m5pay-dry-run-"));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-10T01:00:00.000Z", finishedAt: "2026-12-10T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 4 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  // The legacy reader answers only the CLI's own statements, from the synthetic rows.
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
    // Every CLI connection is to this test's own database, or the run fails.
    target: (e) => {
      const target = postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, opts.limits?.() ?? WRITER_SESSION_LIMITS_SQL);
      return opts.wrap ? opts.wrap(target) : target;
    },
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.payhistory.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main(["payhistory"], d);
    return { exit, receipt: file(d, "receipt") as M4Receipt, report: () => file(d, "report") as Record<string, any> };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  const close = async () => { rmSync(dir, { recursive: true, force: true }); };
  return { run, files, reads, close };
}

const READ_MODEL = ["public.legacy_pay_history_children", "public.legacy_pay_history_lines", "public.legacy_pay_history_transfers"];

test("M-5 pay history dry run: payhistory writes the planned transfers whole into the read model, reconciles them from the store, changes no other table, and a replay or a changed transfer overwrites nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  let sources = legacy();
  const h = await harness(db, () => sources);
  // Every table in this test's own database, each row's whole content.
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const named = all.map((x) => x.t);
  for (const r of [...READ_MODEL, "public.pay_transfers", "public.pay_transfer_lines", "public.legacy_import_target"]) assert.ok(named.includes(r), r);
  const digests = async () => Object.fromEntries(await Promise.all(named.map(async (n) => [n,
    (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${n} x`)).rows[0]] as const)));
  const rows = async (n: string) => (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${n} x ORDER BY 1`)).rows.map((x) => x.r);
  const readModel = async () => Object.fromEntries(await Promise.all(READ_MODEL.map(async (n) => [n, await rows(n)] as const)));
  try {
    const before = await digests();
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"]);
    const c = first.receipt.payHistory!;
    assert.deepEqual(c.lookups, { candidates: { looked: 4, linked: 2 }, stores: { looked: 2, mapped: 2 }, companies: { looked: 2, mapped: 2 } });
    assert.deepEqual([c.plan.transfers, c.plan.lines, c.plan.settledLines, c.plan.excluded], [2, 3, 1, 1], "100 and 300 planned; 1001 soft-deleted; only 100's line settles");
    assert.deepEqual(c.plan.held, { transfers: { lines_held: 1 }, lines: { no_person: 1 } });
    assert.deepEqual(c.write, { inserted: 2, unchanged: 0, conflicts: 0, refused: {} });
    assert.deepEqual(c.reconciliation, {
      transfers: { missing: 0, extra: 0, changed: 0, duplicated: 0, childrenDiffer: 0 },
      lines: { missing: 0, extra: 0, changed: 0, duplicated: 0, badAmount: 0, amountDiffers: 0, settlementDiffers: 0, groupingDiffers: 0 },
      totalsAgree: true, storeMatchesPlan: true, sourceComplete: false,
    });
    assert.deepEqual([c.complete, c.clean], [true, false]);
    assert.deepEqual(c.legacyTotals, { keys: 2, matching: 2, gaps: { "held:lines_held": 1 }, unexplained: 0, unreadable: 0, excluded: { transfers: 0, lines: 1 },
      orphanLines: 0, unusable: { transfers: 0, lines: 0 }, clean: true }, "legacy's own totals (readLegacyPayTotals) match the read model's (PostgresLegacyPayTotalsReads); held transfer 200 is a named gap");

    // The read model holds exactly the plan, as persisted: transfers, the child under its parent, lines under their parent.
    const { rows: transfers } = await pool.query("SELECT legacy_ref, org_id, legacy_status, candidate_total::text, company_total::text, source FROM legacy_pay_history_transfers ORDER BY legacy_ref");
    assert.deepEqual(transfers, [
      { legacy_ref: "lht:100", org_id: db.org7, legacy_status: "complete", candidate_total: "21.500", company_total: "30.000", source: "legacy" },
      { legacy_ref: "lht:300", org_id: db.org7, legacy_status: "payment_sent", candidate_total: "43.000", company_total: "60.000", source: "legacy" },
    ]);
    const { rows: children } = await pool.query("SELECT legacy_transfer_id, transfer_ref, org_id, legacy_status FROM legacy_pay_history_children");
    assert.deepEqual(children, [{ legacy_transfer_id: "301", transfer_ref: "lht:300", org_id: db.org8, legacy_status: "payment_sent" }]);
    const { rows: lines } = await pool.query("SELECT legacy_ref, transfer_ref, person_id, store_id::text, org_id, paid, settled FROM legacy_pay_history_lines ORDER BY legacy_ref");
    assert.deepEqual(lines, [
      { legacy_ref: "lhl:1000", transfer_ref: "lht:100", person_id: db.person1, store_id: db.store10, org_id: db.org7, paid: true, settled: true },
      { legacy_ref: "lhl:3000", transfer_ref: "lht:300", person_id: db.person1, store_id: db.store10, org_id: db.org7, paid: true, settled: false },
      { legacy_ref: "lhl:3001", transfer_ref: "lht:300", person_id: db.person4, store_id: db.store20, org_id: db.org8, paid: true, settled: false },
    ], "a sub-company line is billed to the child's organization and sits under the parent; payment sent never settles");

    // Only the three read-model tables changed; the pay lane's own tables and everything else are untouched.
    const after = await digests();
    assert.deepEqual(named.filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), READ_MODEL);

    // The held transfer and its line, the soft-deleted line, and the sums are named in the private report only.
    const report = first.report();
    assert.deepEqual(report.held, { transfers: [{ legacyRef: "lht:200", code: "lines_held" }], lines: [{ legacyRef: "lhl:2000", code: "no_person" }] });
    assert.deepEqual(report.excluded, [{ legacyRef: "lhl:1001", code: "deleted" }]);
    assert.deepEqual(report.reconciliation.totals.stored, { candidate: "64.500", company: "90.000", settledCandidate: "21.500" });

    // A replay changes no row in any table.
    const held = await readModel();
    const replay = await h.run();
    assert.deepEqual([replay.exit, replay.receipt.payHistory!.write], [0, { inserted: 0, unchanged: 2, conflicts: 0, refused: {} }]);
    assert.deepEqual(await digests(), after, "a replay changes nothing");

    // Legacy moves on: transfer 100 gains a bonus. Held as a conflict; the stored transfer is not overwritten.
    sources = { ...legacy(), transfer: legacy().transfer!.map((x) => x.transfer_id === 100 ? { ...x, total: "22.500" } : x),
      transfer_candidate: legacy().transfer_candidate!.map((x) => x.tc_id === 1000 ? { ...x, bonus: "6.000", candidate_total: "22.500" } : x) };
    const changed = await h.run();
    assert.deepEqual([changed.exit, changed.receipt.status], [3, "incomplete"]);
    assert.deepEqual(changed.receipt.payHistory!.write, { inserted: 0, unchanged: 1, conflicts: 1, refused: {} });
    assert.deepEqual([changed.receipt.payHistory!.reconciliation.transfers.changed, changed.receipt.payHistory!.reconciliation.lines.amountDiffers,
      changed.receipt.payHistory!.reconciliation.storeMatchesPlan], [1, 1, false]);
    assert.deepEqual(changed.report().write.conflicts.map((x: { legacyRef: string }) => x.legacyRef), ["lht:100"]);
    assert.deepEqual([changed.receipt.payHistory!.legacyTotals.matching, changed.receipt.payHistory!.legacyTotals.unexplained, changed.receipt.payHistory!.legacyTotals.clean], [1, 1, false],
      "the conflicting transfer's key no longer matches legacy's totals and stays unexplained");
    assert.deepEqual(await readModel(), held, "row for row, nothing overwritten");
    assert.deepEqual(await digests(), after);

    // Each source table is read whole once per run, counted before and after.
    const perRun = (n: string) => h.reads.filter((q) => new RegExp(`FROM \`${n}\`$`).test(q) && !q.includes("COUNT(*)")).length;
    assert.deepEqual(["transfer", "transfer_candidate", "contract"].map(perRun), [3, 3, 3]);

    // Nothing private leaves the run: receipts carry no ref, person, organization, store, amount or date.
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) {
      for (const v of ["lht:", "lhl:", db.person1, db.person4, db.org7, db.org8, db.store10, db.store20, "21.500", "43.000", "64.500", "2026-10"]) {
        assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
      }
    }
  } finally {
    await h.close();
  }
});

test("M-5 pay history totals read failures on the real writer session: a read error the reader rolls back fails m5pay.totals with the writer still held, and a writer terminated during the read fails m4.writerLost", async (t) => {
  const db = await isolated(t), { pool } = db;
  let mode: TotalsReadFailure | null = null;
  const h = await harness(db, legacy, {
    wrap: lockTotalsRead(pool, () => mode, "payHistoryTotals", "legacy_pay_history_transfers"),
    limits: () => mode === "recovered" ? SHORT_LOCK_LIMITS_SQL : WRITER_SESSION_LIMITS_SQL,
  });
  try {
    for (const [m, code] of [["recovered", "m5pay.totals"], ["lost", "m4.writerLost"]] as const) {
      mode = m;
      const failed = await h.run();
      assert.deepEqual([failed.exit, failed.receipt.status, failed.receipt.code, failed.receipt.payHistory], [1, "failed", code, undefined], m);
      assert.equal(await advisoryLocks(pool), 0, `${m}: no writer lock is left held`);
    }
    mode = null;
    const after = await h.run();
    assert.deepEqual([after.exit, after.receipt.status, after.receipt.payHistory!.legacyTotals.clean], [0, "ok", true], "a plain re-run reads the totals and completes");
  } finally { await h.close(); }
});

test("M-5 pay history dry run, held person: a payable candidate who never signed in resolves to their held person, their transfer is written whole, and a takeover keeps it", async (t) => {
  const db = await isolated(t), { pool } = db;
  const held = "legacy-candidate-2";
  const client = await pool.connect();
  try { await client.query("BEGIN"); await PostgresLegacyHeldPeople.hold(client, "m5pay-held", [{ legacyCandidateId: "2", displayName: null }]); await client.query("COMMIT"); }
  finally { client.release(); }
  const h = await harness(db, legacy);
  try {
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"]);
    const c = first.receipt.payHistory!;
    assert.deepEqual(c.lookups.candidates, { looked: 4, linked: 3 }, "the held candidate resolves like a linked one");
    assert.deepEqual([c.plan.transfers, c.plan.held], [3, { transfers: {}, lines: {} }], "200 is no longer held: its line has a person");
    assert.deepEqual(c.write, { inserted: 3, unchanged: 0, conflicts: 0, refused: {} }, "the held person's line passes the write-time recheck");
    const { rows } = await pool.query("SELECT legacy_ref, person_id FROM legacy_pay_history_lines WHERE person_id = $1", [held]);
    assert.deepEqual(rows, [{ legacy_ref: "lhl:2000", person_id: held }], "the held person's line is theirs");

    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '2', $2, 'staff')", [held, "c".repeat(64)]);
    const replay = await h.run();
    assert.deepEqual([replay.exit, replay.receipt.payHistory!.write], [0, { inserted: 0, unchanged: 3, conflicts: 0, refused: {} }], "after a takeover the transfers are unchanged");
  } finally {
    await h.close();
  }
});
