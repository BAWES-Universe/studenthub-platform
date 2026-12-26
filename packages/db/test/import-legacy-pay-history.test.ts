import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { PostgresLegacyPayHistoryStore, type LegacyPayHistoryStored, type LegacyPayHistoryTransferRow } from "../src/import/legacy-pay-history.js";
import { planPayHistory, reconcilePayHistory, type M5PaySources, type PayHistoryPlan } from "../../../tools/legacy-import/src/m5-pay.js";

// Synthetic rows only: every id below is invented and unique per run.
const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, store: PostgresLegacyPayHistoryStore;
let person1: string, person2: string, person3: string, org7: string, org8: string, store10: string, store20: string;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresLegacyPayHistoryStore(pool);
  person1 = `m5-person-${randomUUID()}`; person2 = `m5-person-${randomUUID()}`; person3 = `m5-person-${randomUUID()}`; org7 = `m5-org-${randomUUID()}`; org8 = `m5-org-${randomUUID()}`;
  store10 = randomUUID(); store20 = randomUUID();
  for (const id of [person1, person2, person3]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  // The account links the store rechecks at write time: legacy candidates unique to this run (the table is shared).
  for (const [person, candidate] of [[person1, cand1], [person2, cand2]] as const) {
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person, candidate, "a".repeat(64)]);
  }
  for (const id of [org7, org8]) await pool.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [id]);
  for (const [id, org] of [[store10, org7], [store20, org8]] as const) {
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Synthetic shop',$3,$3)", [id, org, "a".repeat(64)]);
  }
});
after(async () => { await store.close(); await pool.end(); });

// Legacy ids unique to this run, so runs never meet in the shared test database.
let next = 1_000_000_000 + Math.floor(Math.random() * 8_000_000_000);
const id = () => next++;
const cand1 = String(id()), cand2 = String(id()), cand3 = String(id());
const transfer = (tid: number, extra: Record<string, unknown> = {}) => ({
  transfer_id: tid, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
const line = (lid: number, tid: number, extra: Record<string, unknown> = {}) => ({
  tc_id: lid, deleted: 0, transfer_id: tid, candidate_id: cand1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
/** Every planned line's legacy candidate, from every plan of this run: what the CLI passes the store with its plan. */
const lineCandidates = new Map<string, string>();
const plan = (s: Pick<M5PaySources, "transfer" | "transfer_candidate">): PayHistoryPlan => {
  const p = planPayHistory({ ...s, contract: [] },
    new Map([[cand1, person1], [cand2, person2], [cand3, person3]]),
    new Map([["10", { storeId: store10, orgId: org7 }], ["20", { storeId: store20, orgId: org8 }]]),
    new Map([["7", org7], ["8", org8]]));
  for (const [line, candidate] of p.lineCandidates) lineCandidates.set(line, candidate);
  return p;
};
const write = (ts: readonly LegacyPayHistoryTransferRow[]) => store.importTransfers(ts, lineCandidates);
/** One complete transfer with one line, planned. */
const one = (extra: Record<string, unknown> = {}) => { const t = id(); return plan({ transfer: [transfer(t, extra)], transfer_candidate: [line(id(), t)] }).transfers[0]!; };
/** A parent of company 7 with a child for sub-company 8: lines of both companies on the parent. */
const grouped = () => {
  const p = id(), c = id();
  return plan({
    transfer: [transfer(p, { total: "43.000", company_total: "60.000" }), transfer(c, { parent_transfer_id: p, company_id: 8, start_date: null, end_date: null })],
    transfer_candidate: [line(id(), p), line(id(), p, { candidate_id: cand2, store_id: 20, company_id: 8 })],
  });
};
/** The stored model narrowed to this run's planned transfers and their lines (the database is shared by other tests). */
const only = async (p: PayHistoryPlan, refs: readonly string[]): Promise<LegacyPayHistoryStored> => {
  const want = new Set(refs), s = await store.stored();
  const lineRefs = new Set(p.transfers.filter((t) => want.has(t.legacyRef)).flatMap((t) => t.lines.map((l) => l.legacyRef)));
  return { transfers: s.transfers.filter((t) => want.has(t.legacyRef)), lines: s.lines.filter((l) => lineRefs.has(l.legacyRef)) };
};

test("M5_PAY_STORE: a planned transfer is written whole, a replay is unchanged, and the stored model reconciles exactly", async () => {
  const p = grouped();
  assert.deepEqual([p.held.transfers, p.held.lines], [[], []]);
  const [t] = p.transfers;
  const first = await write(p.transfers);
  assert.deepEqual([first.inserted, first.unchanged, first.conflicts, first.refused], [1, 0, [], []]);
  const again = await write(p.transfers);
  assert.deepEqual([again.inserted, again.unchanged], [0, 1]);
  const { rows: children } = await pool.query("SELECT legacy_transfer_id, org_id, legacy_status FROM legacy_pay_history_children WHERE transfer_ref = $1", [t!.legacyRef]);
  assert.deepEqual(children, t!.children.map((c) => ({ legacy_transfer_id: c.legacyTransferId, org_id: c.orgId, legacy_status: c.legacyStatus })));
  const { rows: lines } = await pool.query("SELECT org_id, source, settled FROM legacy_pay_history_lines WHERE transfer_ref = $1 ORDER BY legacy_ref", [t!.legacyRef]);
  assert.deepEqual(lines, [{ org_id: org7, source: "legacy", settled: true }, { org_id: org8, source: "legacy", settled: true }]);
  // The stored model, read back from the persisted fields, reconciles to the plan exactly.
  const r = reconcilePayHistory(p, await only(p, [t!.legacyRef]));
  assert.equal(r.storeMatchesPlan, true);
  assert.deepEqual([r.lines.amountDiffers, r.lines.settlementDiffers, r.lines.badAmount], [[], [], []]);
});

test("M5_PAY_STORE_CONFLICT: legacy changed since an earlier run is a conflict with both digests, never an overwrite", async () => {
  const tid = id(), lid = id();
  const before = plan({ transfer: [transfer(tid)], transfer_candidate: [line(lid, tid)] });
  await write(before.transfers);
  const moved = plan({ transfer: [transfer(tid, { transfer_status: 3 })], transfer_candidate: [line(lid, tid)] });
  const r = await write(moved.transfers);
  assert.deepEqual(r.conflicts, [{ legacyRef: `lht:${tid}`, existingDigest: before.transfers[0]!.digest, incomingDigest: moved.transfers[0]!.digest }]);
  const { rows } = await pool.query("SELECT legacy_status FROM legacy_pay_history_transfers WHERE legacy_ref = $1", [`lht:${tid}`]);
  assert.equal(rows[0].legacy_status, "complete");
  // The reconciliation sees the stored digest differ, and the stored line no longer settled under the new plan.
  const rec = reconcilePayHistory(moved, await only(moved, [`lht:${tid}`]));
  assert.deepEqual([rec.transfers.changed, rec.lines.settlementDiffers, rec.storeMatchesPlan], [[`lht:${tid}`], [`lhl:${lid}`], false]);
});

test("M5_PAY_STORE_REFUSED: a transfer the tables refuse is reported by code and written not at all; the batch goes on", async () => {
  const good = one();
  const base = grouped().transfers[0]!;
  const unknownStore: LegacyPayHistoryTransferRow = { ...base, lines: base.lines.map((l, i) => i === 1 ? { ...l, storeId: randomUUID() } : l) };
  const tid = id(), lid = id();
  const owner = plan({ transfer: [transfer(tid)], transfer_candidate: [line(lid, tid)] }).transfers[0]!;
  await write([owner]);
  const thief = one();
  const stolen: LegacyPayHistoryTransferRow = { ...thief, lines: [{ ...owner.lines[0]!, digest: "e".repeat(64) }] };
  const badStatus = { ...one(), legacyStatus: "draft" } as unknown as LegacyPayHistoryTransferRow;
  const refMismatch: LegacyPayHistoryTransferRow = { ...base, legacyRef: `lht:${id()}` };
  const notTagged = { ...one(), source: "pay" } as unknown as LegacyPayHistoryTransferRow;
  const r = await write([unknownStore, stolen, badStatus, refMismatch, notTagged, good]);
  assert.deepEqual(r.refused.map((x) => x.code), ["missing_reference", "line_taken", "invalid", "invalid", "invalid"]);
  assert.equal(r.inserted, 1);
  for (const t of [unknownStore, stolen, badStatus]) {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM legacy_pay_history_transfers WHERE legacy_ref = $1", [t.legacyRef]);
    assert.equal(rows[0].n, 0, t.legacyRef);
  }
});

test("M5_PAY_STORE_FROZEN: imported history refuses any update, delete or truncate", async () => {
  const t = one(), tid = t.legacyTransferId, lid = t.lines[0]!.legacyLineId;
  assert.equal((await write([t])).inserted, 1);
  const frozen = /legacy pay history is immutable/;
  await assert.rejects(pool.query("UPDATE legacy_pay_history_lines SET settled = false WHERE legacy_ref = $1", [`lhl:${lid}`]), frozen);
  await assert.rejects(pool.query("UPDATE legacy_pay_history_transfers SET candidate_total = 0 WHERE legacy_transfer_id = $1", [tid]), frozen);
  await assert.rejects(pool.query("DELETE FROM legacy_pay_history_lines WHERE legacy_ref = $1", [`lhl:${lid}`]), frozen);
  await assert.rejects(pool.query("TRUNCATE legacy_pay_history_lines"), frozen);
});

test("M5_PAY_STORE_APART: no pay table references the read model and the read model references no pay table", async () => {
  const { rows } = await pool.query<{ child: string; parent: string }>(`SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent
    FROM pg_constraint WHERE contype = 'f' AND (conrelid::regclass::text LIKE 'legacy_pay_history_%' OR confrelid::regclass::text LIKE 'legacy_pay_history_%')`);
  const pay = /^(pay_|payroll|bank_|invoice|billing|finance|legacy_invoice)/;
  assert.ok(rows.length > 0);
  for (const r of rows) assert.ok(!pay.test(r.child) && !pay.test(r.parent), `${r.child} -> ${r.parent}`);
  // Outside its own tables, no view, function or trigger in the database names the read model.
  const { rows: uses } = await pool.query<{ name: string }>(`SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND strpos(p.prosrc, 'legacy_pay_history') > 0
    UNION ALL SELECT c.relname FROM pg_class c JOIN pg_rewrite w ON w.ev_class = c.oid WHERE c.relkind = 'v' AND strpos(pg_get_viewdef(c.oid), 'legacy_pay_history') > 0`);
  assert.deepEqual(uses, []);
});

test("M5_PAY_STORE_GROUPING: grouping is read from persisted parents and children, so copied digests and equal totals never certify it", async () => {
  // Two transfers planned together; stored with one line under the other transfer, every digest copied from the plan.
  const a = id(), b = id(), la = id(), lb = id();
  const p = plan({ transfer: [transfer(a), transfer(b)], transfer_candidate: [line(la, a), line(lb, b)] });
  const [ta, tb] = [p.transfers.find((t) => t.legacyRef === `lht:${a}`)!, p.transfers.find((t) => t.legacyRef === `lht:${b}`)!];
  const moved = await write([{ ...ta, lines: [] }, { ...tb, lines: [...tb.lines, ...ta.lines] }]);
  assert.equal(moved.inserted, 2);
  // A grouped transfer stored with its child under another status, digest copied.
  const g = grouped(), tg = g.transfers[0]!;
  assert.equal((await write([{ ...tg, children: tg.children.map((c) => ({ ...c, legacyStatus: "locked" as const })) }])).inserted, 1);
  // The whole stored model, unfiltered: other runs' rows are extra, and this run's grouping is still named exactly.
  const all = await store.stored();
  const r = reconcilePayHistory(p, all), rg = reconcilePayHistory(g, all);
  assert.deepEqual([r.transfers.changed, r.lines.changed, r.lines.amountDiffers, r.lines.settlementDiffers], [[], [], [], []]);
  assert.deepEqual([r.lines.groupingDiffers, r.transfers.childrenDiffer, r.storeMatchesPlan], [[`lhl:${la}`], [], false]);
  assert.deepEqual([rg.transfers.changed, rg.lines.groupingDiffers, rg.transfers.childrenDiffer, rg.storeMatchesPlan], [[], [], [tg.legacyRef], false]);
  // And the stored rows themselves name the persisted parent and child.
  assert.equal(all.lines.find((l) => l.legacyRef === `lhl:${la}`)!.transferRef, `lht:${b}`);
  assert.deepEqual(all.transfers.find((t) => t.legacyRef === tg.legacyRef)!.children.map((c) => c.legacyStatus), ["locked"]);
});

test("M5_PAY_STORE_LINK: a line whose legacy candidate is relinked, unlinked or unnamed since the plan is refused linkChanged, and nothing of its transfer is written", async () => {
  // A third candidate, linked to person3 when planned.
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person3, cand3, "a".repeat(64)]);
  const tid = id(), lid = id(), tid2 = id(), lid2 = id(), tid3 = id(), lid3 = id();
  const p = plan({ transfer: [transfer(tid), transfer(tid2), transfer(tid3)],
    transfer_candidate: [line(lid, tid, { candidate_id: cand3 }), line(lid2, tid2), line(lid3, tid3, { candidate_id: cand3 })] });
  assert.deepEqual(p.held.lines, []);
  const relinked = p.transfers.find((t) => t.legacyRef === `lht:${tid}`)!, kept = p.transfers.find((t) => t.legacyRef === `lht:${tid2}`)!;
  const unnamed = p.transfers.find((t) => t.legacyRef === `lht:${tid3}`)!;
  // After the plan read the link: cand3 is unlinked from person3 (a relink would unlink first; principal_id is the key).
  await pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [person3]);
  const noName = new Map([...lineCandidates].filter(([line]) => line !== `lhl:${lid3}`));
  const r = await store.importTransfers([relinked, kept, unnamed], noName);
  assert.deepEqual(r.refused, [{ legacyRef: `lht:${tid}`, code: "linkChanged" }, { legacyRef: `lht:${tid3}`, code: "linkChanged" }]);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts], [1, 0, []]);
  const { rows } = await pool.query("SELECT legacy_ref FROM legacy_pay_history_transfers WHERE legacy_ref = ANY($1) ORDER BY legacy_ref", [[`lht:${tid}`, `lht:${tid2}`, `lht:${tid3}`]]);
  assert.deepEqual(rows, [{ legacy_ref: `lht:${tid2}` }]);
  const { rows: lines } = await pool.query("SELECT count(*)::int AS n FROM legacy_pay_history_lines WHERE legacy_ref = ANY($1)", [[`lhl:${lid}`, `lhl:${lid3}`]]);
  assert.equal(lines[0].n, 0);
  // Relinked to another person: still refused, because the plan named person3.
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person3, String(id()), "a".repeat(64)]);
  const other = `m5-person-${randomUUID()}`;
  await pool.query("INSERT INTO principals(id) VALUES($1)", [other]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [other, cand3, "a".repeat(64)]);
  assert.deepEqual((await write([relinked])).refused, [{ legacyRef: `lht:${tid}`, code: "linkChanged" }]);
});

test("M5_PAY_STORE_LINK_REPLAY: an exact replay whose candidate was unlinked since the plan is refused linkChanged, not unchanged, and the stored rows stay identical", async () => {
  const candidate = String(id()), person = `m5-person-${randomUUID()}`;
  await pool.query("INSERT INTO principals(id) VALUES($1)", [person]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person, candidate, "a".repeat(64)]);
  const tid = id(), lid = id();
  const p = planPayHistory({ transfer: [transfer(tid)], transfer_candidate: [line(lid, tid, { candidate_id: candidate })], contract: [] },
    new Map([[candidate, person]]), new Map([["10", { storeId: store10, orgId: org7 }]]), new Map([["7", org7]]));
  assert.equal((await store.importTransfers(p.transfers, p.lineCandidates)).inserted, 1);
  const rows = async () => (await pool.query("SELECT row FROM (SELECT t::text AS row FROM legacy_pay_history_transfers t WHERE legacy_ref = $1 UNION ALL SELECT l::text FROM legacy_pay_history_lines l WHERE transfer_ref = $1) x ORDER BY 1", [`lht:${tid}`])).rows;
  const before = await rows();
  assert.deepEqual((await store.importTransfers(p.transfers, p.lineCandidates)).unchanged, 1, "a replay while the link holds is unchanged");
  await pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [person]);
  const r = await store.importTransfers(p.transfers, p.lineCandidates);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [0, 0, [], [{ legacyRef: `lht:${tid}`, code: "linkChanged" }]]);
  assert.deepEqual(await rows(), before, "the stored transfer and line are identical");
});
