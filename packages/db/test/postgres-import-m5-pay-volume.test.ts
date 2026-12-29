import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { PostgresPayHistoryReads } from "../src/billing/postgres-pay-history-reads.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 pay history (`m4 payhistory`) end to end at legacy volume and above: the CLI reads synthetic rows shaped like
// legacy's `transfer`, `transfer_candidate` and `contract` tables, plans the history, writes it into the read model
// (migration 0664), reconciles the stored rows to the plan, and checks legacy's own totals against the read model's.
// The fixture is about 6,000 parent transfers (10% split over a sub-company child, one of 2,000 lines) and about
// 72,000 lines, over 300 companies, 60 sub-companies, 1,500 stores and 10,100 candidates (100 never linked):
//   M5_PAY_VOLUME_RUN: the first run plans exactly what an independent oracle over the same rows expects (planned
//     transfers and lines, settled lines, held transfers and lines, excluded lines), writes every planned transfer,
//     reconciles clean (nothing missing, extra or changed; totals agree; legacy's totals match with only the held
//     transfers as named gaps). Statements to the target grow with transfers, by a fixed number per transfer, and the
//     legacy copy is read whole a fixed number of times. A replay finds every transfer unchanged and writes nothing.
//     Wall time and heap growth are reported, never asserted.
//   M5_PAY_VOLUME_READS: on the written read model, the legacy totals read and the /pay earlier-pay page of the person
//     with the most lines, explained (analyzed): no subplan runs once per row, the page reads that person's lines
//     through the person index. Times are reported as diagnostics, never asserted.
//   M5_PAY_VOLUME_RERUN: in a world of its own, after the first run legacy moves on (500 new transfers, 20 stored ones
//     with a changed amount, 10 candidates of stored transfers linked to someone else, 50 candidates linked for the first
//     time). The second run plans what the oracle expects, inserts exactly the new and released transfers, holds every
//     stored transfer whose amount or person changed as a conflict, and overwrites no stored row. Its statements are the
//     same fixed set plus six per new transfer, two per unchanged stored one and one per conflict, and its sequential
//     scans of the transfers stay a small multiple of the table.
// Each world is a database of its own (helpers/isolated-import-database, prefix m5pv_<run>_, where <run> is
// M5_PAY_VOLUME_RUN_ID or "local"), created, migrated, proven fresh and dropped afterwards; under a mutation harness it
// is also recorded in the run's ownership ledger. Synthetic data only. Named postgres-* so test:db runs it serially.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.M5_PAY_VOLUME_RUN_ID ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "M5_PAY_VOLUME_RUN_ID is a short lower-case token");
const PREFIX = `m5pv_${RUN}_`;
const LEDGER = process.env.M5_PAY_VOLUME_LEDGER;
if (LEDGER !== undefined && (process.env.M5_PAY_VOLUME_RUN_ID === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) {
  throw new Error("M5_PAY_VOLUME_LEDGER is not this run's ledger");
}
type Cleanup = (drop: () => Promise<void>) => void;
function ownDatabase(cleanup: Cleanup, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, PREFIX);
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, cleanup, PREFIX, name, (created) => appendFileSync(LEDGER, `CREATED ${created}\n`), `${PREFIX}admin`);
}

const NOW = "2026-12-27T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Thousandths as a decimal string. */
const money = (m: number) => `${Math.floor(m / 1000)}.${String(m % 1000).padStart(3, "0")}`;
const STATUS_CODES = ["4", "1", "3", "5"] as const; // complete, payment sent, distributing, locked
// Every line is 8 h 30 m at 2.000 an hour, bonus 5.000 less 0.500 commission: 21.500 to the candidate, 30.000 billed.
const LINE_CANDIDATE = 21_500, LINE_COMPANY = 30_000;

interface Legacy { readonly transfer: Row[]; readonly transfer_candidate: Row[]; readonly contract: Row[] }
interface Shape {
  readonly companies: number; readonly subCompanies: number; readonly stores: number; readonly candidates: number; readonly unlinked: number;
  readonly transfers: number; readonly heavyLines: number; readonly seed: number;
}
interface Expected { transfers: number; lines: number; settledLines: number; heldTransfers: number; children: number; noLines: number; parentHeld: number; heldLines: number; excluded: number; heaviestPerson: number }

/**
 * The legacy rows. Companies 1..companies are parents' companies, the next subCompanies are sub-companies; each store
 * belongs to one of either. A tenth of the parents are split: a child transfer for one sub-company, which owns the
 * parent's lines at that sub-company's stores. 2% of lines are soft-deleted and 5% unpaid. Transfer ids run from
 * 100,000 + from (children 200,000 + from), line ids from lineBase; candidates above s.candidates are not linked.
 */
function generate(s: Shape, opts: { from?: number; count?: number; lineBase?: number; seed?: number } = {}): Legacy {
  const r = random(opts.seed ?? s.seed);
  const int = (n: number) => Math.floor(r() * n);
  const allCompanies = s.companies + s.subCompanies;
  const storeCompany = (st: number) => 1 + ((st * 7919) % allCompanies);
  const storesOf = new Map<number, number[]>();
  for (let st = 1; st <= s.stores; st++) storesOf.set(storeCompany(st), [...(storesOf.get(storeCompany(st)) ?? []), 1000 + st]);
  const transfer: Row[] = [], transfer_candidate: Row[] = [];
  const from = opts.from ?? 0;
  let lineId = opts.lineBase ?? 1_000_000;
  for (let k = from; k < from + (opts.count ?? s.transfers); k++) {
    const id = 100_000 + k, company = 1 + int(s.companies), status = k === 0 ? "4" : STATUS_CODES[int(4)]!;
    const month = 1 + int(12), year = 2025 + int(2);
    const period = { start_date: `${year}-${String(month).padStart(2, "0")}-01`, end_date: `${year}-${String(month).padStart(2, "0")}-28 23:59:59` };
    const split = k % 10 === 3 ? s.companies + 1 + int(s.subCompanies) : null;
    const n = k === 0 ? s.heavyLines : 1 + int(23);
    const lines: Row[] = [];
    for (let i = 0; i < n; i++) {
      const owner = split !== null && i % 3 === 1 ? split : company;
      const stores = storesOf.get(owner)!;
      // Transfer 0 is one person's: a long history of complete pay, for the earlier-pay page.
      const candidate = k === 0 ? 1 : 1 + int(s.candidates + s.unlinked);
      lines.push({
        tc_id: lineId++, deleted: r() < 0.02 ? 1 : 0, transfer_id: id, candidate_id: candidate, store_id: stores[int(stores.length)], company_id: owner,
        contract_uuid: null, candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
        candidate_total: money(LINE_CANDIDATE), company_total: money(LINE_COMPANY), currency_code: "KWD", paid: r() < 0.95 ? 1 : 0,
      });
    }
    const live = lines.filter((l) => l.deleted === 0);
    const sum = (rows: Row[]) => ({ total: money(rows.length * LINE_CANDIDATE), company_total: money(rows.length * LINE_COMPANY) });
    transfer.push({ transfer_id: id, parent_transfer_id: null, company_id: company, currency_code: "KWD", transfer_status: Number(status), deleted: 0, ...period, ...sum(live) });
    if (split !== null) {
      transfer.push({ transfer_id: 200_000 + k, parent_transfer_id: id, company_id: split, currency_code: "KWD", transfer_status: Number(status), deleted: 0,
        start_date: null, end_date: null, ...sum(live.filter((l) => l.company_id === split)) });
    }
    transfer_candidate.push(...lines);
  }
  return { transfer, transfer_candidate, contract: [{ contract_uuid: "c-hour", type: "HOURLY" }] };
}

/**
 * What the plan must be, worked out independently of the importer. A live line of an unlinked candidate is held
 * (no_person), and so is its whole transfer (lines_held); its other lines are not planned. Soft-deleted lines are
 * excluded wherever they sit; a transfer left with none is held (no_lines). A held parent's child is held with it
 * (parent_held). Settled: paid, on a complete transfer. `planned` maps each planned transfer id to its live candidates.
 */
function oracle(rows: Legacy, linked: (candidate: number) => boolean): Expected & { planned: Map<number, Set<number>>; withChild: Set<number> } {
  const e: Expected = { transfers: 0, lines: 0, settledLines: 0, heldTransfers: 0, children: 0, noLines: 0, parentHeld: 0, heldLines: 0, excluded: 0, heaviestPerson: 0 };
  const planned = new Map<number, Set<number>>(), withChild = new Set<number>();
  const linesOf = new Map<number, Row[]>();
  for (const l of rows.transfer_candidate) linesOf.set(l.transfer_id as number, [...(linesOf.get(l.transfer_id as number) ?? []), l]);
  const split = new Set(rows.transfer.filter((t) => t.parent_transfer_id !== null).map((t) => t.parent_transfer_id as number));
  const perPerson = new Map<number, number>();
  for (const t of rows.transfer.filter((x) => x.parent_transfer_id === null)) {
    const id = t.transfer_id as number, status = String(t.transfer_status);
    const lines = linesOf.get(id) ?? [], live = lines.filter((l) => l.deleted === 0);
    const unlinked = live.filter((l) => !linked(l.candidate_id as number));
    e.excluded += lines.length - live.length;
    if (unlinked.length) {
      e.heldTransfers++;
      e.heldLines += unlinked.length;
      if (split.has(id)) e.parentHeld++;
    } else if (!live.length) {
      e.noLines++;
      if (split.has(id)) e.parentHeld++;
    } else {
      e.transfers++;
      planned.set(id, new Set(live.map((l) => l.candidate_id as number)));
      if (split.has(id)) { e.children++; withChild.add(id); }
      e.lines += live.length;
      e.settledLines += status === "4" ? live.filter((l) => l.paid === 1).length : 0;
      for (const l of live) if (l.paid === 1 && (status === "4" || status === "3")) perPerson.set(l.candidate_id as number, (perPerson.get(l.candidate_id as number) ?? 0) + 1);
    }
  }
  e.heaviestPerson = [...perPerson.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
  return { ...e, planned, withChild };
}

function legacy(s: Shape): { rows: Legacy; expected: Expected } {
  const rows = generate(s);
  return { rows, expected: oracle(rows, (c) => c <= s.candidates) };
}

/** Every statement text the target's clients send while a run is captured, and the backends that sent them. */
let capture: string[] | undefined, sessions: Set<number> | undefined;
const originalQuery = pg.Client.prototype.query;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(pg.Client.prototype as any).query = function (this: pg.Client & { processID?: number }, config: unknown, ...rest: unknown[]) {
  if (capture) capture.push(typeof config === "string" ? config : (config as { text?: string } | null)?.text ?? "");
  if (sessions && typeof this.processID === "number") sessions.add(this.processID);
  return (originalQuery as (...a: unknown[]) => unknown).call(this, config, ...rest);
};

interface World {
  readonly db: IsolatedImportDatabase; readonly person: (candidate: number) => string;
  readonly run: () => Promise<{ exit: number; receipt: M4Receipt; ms: number; heapMb: number; statements: string[]; reads: string[]; backends: number[]; report: () => any }>;
}
/** A database with the operator, mapped companies and stores, linked candidates, a staging marker and the CLI's deps. */
async function world(cleanup: Cleanup, label: string, s: Shape, rows: Legacy): Promise<World> {
  const db = await ownDatabase(cleanup, label);
  const { pool } = db;
  const operator = "m5pv-operator", org = (c: number) => `m5pv-org-${c}`, person = (c: number) => `m5pv-person-${c}`;
  const companies = Array.from({ length: s.companies + s.subCompanies }, (_, i) => i + 1);
  await pool.query("INSERT INTO organizations (id, name) SELECT unnest($1::text[]), 'Synthetic company'", [[operator, ...companies.map(org)]]);
  await pool.query(`INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest)
    SELECT 'company', l, 'organization', p, 'imported', $3 FROM unnest($1::text[], $2::text[]) AS m(l, p)`, [companies.map(String), companies.map(org), "b".repeat(64)]);
  const allCompanies = s.companies + s.subCompanies;
  const stores = Array.from({ length: s.stores }, (_, i) => ({ legacy: String(1001 + i), id: randomUUID(), org: org(1 + (((i + 1) * 7919) % allCompanies)) }));
  await pool.query(`INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) SELECT id, o, 'Synthetic store', $3, $3 FROM unnest($1::uuid[], $2::text[]) AS s(id, o)`,
    [stores.map((x) => x.id), stores.map((x) => x.org), "a".repeat(64)]);
  await pool.query(`INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest)
    SELECT 'store', l, 'store', p, 'imported', $3 FROM unnest($1::text[], $2::text[]) AS m(l, p)`, [stores.map((x) => x.legacy), stores.map((x) => x.id), "b".repeat(64)]);
  const linked = Array.from({ length: s.candidates }, (_, i) => i + 1);
  await pool.query("INSERT INTO principals (id) SELECT unnest($1::text[])", [linked.map(person)]);
  await pool.query(`INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) SELECT p, c, $3, 'staff' FROM unnest($1::text[], $2::text[]) AS l(p, c)`,
    [linked.map(person), linked.map(String), "c".repeat(64)]);
  await pool.query("ANALYZE");

  const dir = mkdtempSync(path.join(tmpdir(), `m5pv-${RUN}-`));
  cleanup(async () => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-27T01:00:00.000Z", finishedAt: "2026-12-27T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: s.candidates + s.unlinked } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const run = async () => {
    const reads: string[] = [];
    const deps: CliDeps = {
      env: { ...env, M4_INVOCATION: randomUUID() },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        reads.push(q);
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        const table = rows[/FROM `([a-z_]+)`$/.exec(q)![1]! as keyof Legacy];
        return q.includes("COUNT(*)") ? [{ n: table.length }] : table;
      } }),
      target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null, WRITER_SESSION_LIMITS_SQL),
      provenance: () => ({ head: revision, clean: true, artifact }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const heap = process.memoryUsage().heapUsed;
    capture = [];
    const ran = new Set<number>();
    sessions = ran;
    const started = performance.now();
    let exit: number, statements: string[] = [];
    try { exit = await main(["payhistory"], deps); } finally { statements = capture ?? []; capture = undefined; sessions = undefined; }
    const ms = performance.now() - started, heapMb = (process.memoryUsage().heapUsed - heap) / 2 ** 20;
    const receipt = JSON.parse(readFileSync(path.join(dir, "out", `${deps.env.M4_INVOCATION}.payhistory.receipt.json`), "utf8")) as M4Receipt;
    const report = () => JSON.parse(readFileSync(path.join(dir, "out", `${deps.env.M4_INVOCATION}.payhistory.report.json`), "utf8"));
    return { exit, receipt, ms, heapMb, statements, reads, backends: [...ran], report };
  };
  return { db, person, run };
}

/**
 * Sequential and index scans of the read model so far, and the rows sequential scans read, from the database's own
 * statistics. A backend flushes its counts when it exits, and the CLI releases its sessions without waiting for that,
 * so this first waits, bounded, until every backend the run used has gone. The counts are only real when the server
 * counts at all, so track_counts must be on.
 */
async function readModelScans(url: string, backends: readonly number[]) {
  assert.ok(backends.length > 0, "the run's backends were seen");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows: [counting] } = await client.query<{ track_counts: string }>("SHOW track_counts");
    assert.equal(counting!.track_counts, "on", "the server counts table scans, or a scan count proves nothing");
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { rows: [left] } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1::int[])", [backends]);
      if (left!.n === 0) break;
      assert.ok(Date.now() < deadline, `the run's ${left!.n} backends exit within 30 s, so their scan counts are flushed`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await client.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await client.query<{ relname: string; seq_scan: string; seq_tup_read: string; idx_scan: string }>(
      "SELECT relname, seq_scan::text, seq_tup_read::text, coalesce(idx_scan, 0)::text AS idx_scan FROM pg_stat_user_tables WHERE relname LIKE 'legacy\\_pay\\_history\\_%' ORDER BY relname");
    return Object.fromEntries(rows.map((r) => [r.relname.replace("legacy_pay_history_", ""), { seq: Number(r.seq_scan), seqRows: Number(r.seq_tup_read), idx: Number(r.idx_scan) }]));
  } finally { await client.end(); }
}

const VOLUME: Shape = { companies: 300, subCompanies: 60, stores: 1_500, candidates: 10_000, unlinked: 100, transfers: 6_000, heavyLines: 2_000, seed: 20261227 };
const SMALL: Shape = { companies: 3, subCompanies: 1, stores: 6, candidates: 20, unlinked: 1, transfers: 30, heavyLines: 5, seed: 99 };
let shared: Promise<{ w: World; expected: Expected; rows: Legacy }> | undefined;
const drops: (() => Promise<void>)[] = [];
after(async () => { for (const drop of drops.reverse()) await drop(); });
/** The volume world, written once by its first run, for both tests. */
function volume() {
  shared ??= (async () => { const { rows, expected } = legacy(VOLUME); return { w: await world((d) => drops.push(d), "volume", VOLUME, rows), expected, rows }; })();
  return shared;
}
let firstRun: Promise<Awaited<ReturnType<World["run"]>>> | undefined;
async function written() { const v = await volume(); firstRun ??= v.w.run(); return { ...v, first: await firstRun }; }

/** The target statements of one run, grouped by their text's first line (values and ids differ only in parameters). */
const shapes = (statements: string[]) => statements.reduce((m, s) => m.set(s, (m.get(s) ?? 0) + 1), new Map<string, number>());

test("M5_PAY_VOLUME_RUN at legacy volume the pay history run plans what an oracle expects, writes it, reconciles clean, and a replay writes nothing", async (t) => {
  const { w, expected, rows, first } = await written();
  assert.ok(rows.transfer_candidate.length >= 70_000 && expected.transfers >= 5_000, `legacy scale or above (${rows.transfer_candidate.length} lines)`);
  assert.ok(expected.heldTransfers > 100 && expected.excluded > 100, "the fixture holds and excludes many");
  assert.deepEqual([first.exit, first.receipt.status], [0, "ok"], "the run completes");
  const c = first.receipt.payHistory!;
  assert.deepEqual([c.plan.transfers, c.plan.lines, c.plan.settledLines, c.plan.excluded], [expected.transfers, expected.lines, expected.settledLines, expected.excluded],
    "planned transfers, lines, settled lines and excluded lines equal the oracle's");
  assert.deepEqual(c.plan.held, {
    transfers: { lines_held: expected.heldTransfers, no_lines: expected.noLines, parent_held: expected.parentHeld },
    lines: { no_person: expected.heldLines },
  }, "transfers with an unlinked candidate's line, transfers left with no line, and their children are held, and nothing else");
  assert.deepEqual(c.write, { inserted: expected.transfers, unchanged: 0, conflicts: 0, refused: {} }, "every planned transfer is written");
  assert.deepEqual([c.reconciliation.transfers, c.reconciliation.lines], [
    { missing: 0, extra: 0, changed: 0, duplicated: 0, childrenDiffer: 0 },
    { missing: 0, extra: 0, changed: 0, duplicated: 0, badAmount: 0, amountDiffers: 0, settlementDiffers: 0, groupingDiffers: 0 },
  ], "the stored read model reconciles to the plan");
  assert.deepEqual([c.reconciliation.totalsAgree, c.reconciliation.storeMatchesPlan, c.complete], [true, true, true], "totals agree, and the store matches the plan");
  assert.deepEqual([c.legacyTotals.unexplained, c.legacyTotals.unreadable, c.legacyTotals.orphanLines, c.legacyTotals.clean], [0, 0, 0, true],
    "legacy's own totals match the read model's, with only named gaps");
  const { rows: [stored] } = await w.db.pool.query<{ t: number; l: number }>("SELECT (SELECT count(*)::int FROM legacy_pay_history_transfers) AS t, (SELECT count(*)::int FROM legacy_pay_history_lines) AS l");
  assert.deepEqual([stored!.t, stored!.l], [expected.transfers, expected.lines], "the read model holds exactly the planned transfers and lines");

  const scans = await readModelScans(w.db.url, first.backends);
  // Positive control: the writer's counts are in. Every line's foreign-key check looked its transfer up, so the
  // transfers took at least one scan per line; a count read before the writer flushed would show next to none.
  assert.ok(scans.transfers!.idx + scans.transfers!.seq >= expected.lines, `the writer's scan counts are flushed (${JSON.stringify(scans.transfers)})`);
  // Each line's foreign-key check finds its transfer by key, not by scanning every transfer written so far: with the
  // read model analyzed while empty, a cached generic plan scanned them all (160 M rows here). A few early scans while
  // the table is small are fine; a quadratic count is not.
  assert.ok(scans.transfers!.seqRows < 20 * expected.lines, `the transfers are not rescanned per line (${scans.transfers!.seqRows} rows read by sequential scans)`);
  // The reconciliation reads every child once, grouped by transfer, not once per transfer: a correlated subquery
  // scanned all children for each of the 5,293 transfers (2.9 M rows here). It is read at least once, and its
  // sequential scans read a small multiple of the children, never children times transfers.
  assert.ok(scans.children!.seq >= 1, `the children are read (${JSON.stringify(scans.children)})`);
  assert.ok(scans.children!.seqRows <= 10 * expected.children, `the children are not rescanned per transfer (${scans.children!.seqRows} rows read by sequential scans)`);
  const { rows: [kids] } = await w.db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_pay_history_children");
  assert.equal(kids!.n, expected.children, "every planned split transfer's child is stored under it");

  // The same run on 30 transfers. The write is six statements per written transfer (its digest read, the FOR SHARE link
  // recheck, a savepoint, the transfer, its lines in one statement, the release) and one more for a transfer with
  // children; everything else is the same fixed set at both sizes. The legacy copy is read the same number of times.
  const small = legacy(SMALL);
  const sw = await world((d) => t.after(d), "small", SMALL, small.rows);
  const s1 = await sw.run();
  assert.deepEqual([s1.exit, s1.receipt.payHistory!.write.inserted], [0, small.expected.transfers], "the small run writes its plan");
  const fixed = s1.statements.length - 6 * small.expected.transfers - small.expected.children;
  assert.equal(first.statements.length, fixed + 6 * expected.transfers + expected.children,
    "statements grow by six per written transfer and one per child set, never with lines");
  const big = shapes(first.statements), little = shapes(s1.statements);
  const grows = [...big].filter(([q, n]) => n !== little.get(q)).map(([q, n]) => [q.split("\n")[0]!.trim(), little.get(q), n] as const);
  for (const [q, l, n] of grows) {
    assert.ok((l === small.expected.transfers && n === expected.transfers) || (l === small.expected.children && n === expected.children),
      `only per-transfer and per-child statements grow with the history (${q}: ${l} to ${n})`);
  }
  assert.equal(grows.length, 7, "six per transfer and one per child set");
  assert.deepEqual([...shapes(first.statements).keys()].sort(), [...shapes(s1.statements).keys()].sort(), "the same statement texts at both sizes");
  assert.equal(first.reads.length, s1.reads.length, "the legacy copy is read the same number of times at both sizes");

  const replay = await w.run();
  assert.deepEqual([replay.exit, replay.receipt.payHistory!.write], [0, { inserted: 0, unchanged: expected.transfers, conflicts: 0, refused: {} }], "a replay finds every transfer unchanged");
  const writes = replay.statements.filter((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q) && !/legacy_import_(target|runs?|last_write)/.test(q));
  assert.deepEqual(writes, [], "and writes nothing to the read model");
  t.diagnostic(`payhistory at volume: ${rows.transfer.length} legacy transfer rows, ${rows.transfer_candidate.length} lines; planned ${expected.transfers} transfers / ${expected.lines} lines ` +
    `(held ${expected.heldTransfers}, excluded ${expected.excluded}); first run ${first.ms.toFixed(0)} ms, ${first.statements.length} statements (${fixed} fixed, 6 per transfer, 1 per child set), ` +
    `heap +${first.heapMb.toFixed(0)} MB; read-model scans ${JSON.stringify(scans)}; replay ${replay.ms.toFixed(0)} ms, ${replay.statements.length} statements; small run ${s1.ms.toFixed(0)} ms, ${s1.statements.length} statements`);
});

interface PlanNode { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Parent Relationship"?: string; "Subplan Name"?: string; "Actual Loops": number; Plans?: PlanNode[] }
/** A statement's plan, analyzed: its time, the scans it made, and every subplan that ran more than once. */
async function explain(client: pg.PoolClient | pg.Pool, text: string, values: unknown[] = []) {
  const { rows: [row] } = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
  const [top] = row!["QUERY PLAN"];
  const scans: string[] = [], perRow: string[] = [];
  const walk = (n: PlanNode, sub: string | undefined) => {
    const inSub = n["Parent Relationship"] === "SubPlan" ? n["Subplan Name"] : sub;
    if (n["Relation Name"] || n["Index Name"]) scans.push(`${n["Node Type"]}${n["Relation Name"] ? ` on ${n["Relation Name"]}` : ""}${n["Index Name"] ? ` using ${n["Index Name"]}` : ""}`);
    // Any node of a subplan that loops counts, a Result, Function Scan or CTE Scan as much as a table scan.
    if (inSub && n["Actual Loops"] > 1) perRow.push(`${inSub}: ${n["Relation Name"] ?? n["Node Type"]} x${n["Actual Loops"]}`);
    for (const c of n.Plans ?? []) walk(c, inSub);
  };
  walk(top.Plan, undefined);
  return { ms: top["Execution Time"], scans, perRow };
}

test("M5_PAY_VOLUME_READS the legacy totals read and the heaviest person's earlier-pay page, explained on the written read model", async (t) => {
  const { w, expected, first } = await written();
  assert.equal(first.exit, 0, "the read model is written");
  const totals = first.statements.find((q) => q.includes("FROM legacy_pay_history_transfers t") && q.includes("GROUP BY"));
  assert.ok(totals, "the legacy totals read was captured from the run");
  const tot = await explain(w.db.pool, totals);
  assert.deepEqual(tot.perRow, [], "the totals read runs no subplan once per row");

  // The earlier-pay page (PostgresPayHistoryReads.legacyList), as /pay runs it, for the person with the most lines.
  const person = w.person(expected.heaviestPerson);
  const reads = new PostgresPayHistoryReads({ pool: w.db.pool });
  const pageStatements: string[] = [];
  capture = pageStatements;
  const started = performance.now();
  const page = await reads.legacyList(person, 1).finally(() => { capture = undefined; });
  const pageMs = performance.now() - started;
  assert.ok(page.total >= 1_500 && page.entries.length === 10, `the heaviest person has pages of history (${page.total} lines)`);
  const last = await reads.legacyList(person, page.pageCount);
  assert.ok(last.entries.length >= 1, "and the last page is read too");
  const [count, list] = pageStatements.filter((q) => q.includes("FROM legacy_pay_history_lines lp"));
  assert.ok(count && list, "both page statements were captured");
  const plans = [await explain(w.db.pool, count, [person]), await explain(w.db.pool, list, [person, 0]), await explain(w.db.pool, list, [person, (page.pageCount - 1) * 10])];
  for (const [i, p] of plans.entries()) {
    assert.ok(p.scans.some((s) => s.includes("using legacy_pay_history_lines_person")), `page statement ${i}: the person's lines through the person index (${p.scans.join("; ")})`);
    assert.ok(!p.scans.includes("Seq Scan on legacy_pay_history_lines"), `page statement ${i}: no scan of every line`);
    assert.deepEqual(p.perRow.filter((x) => x.startsWith("SubPlan")), [], `page statement ${i}: no subplan once per row`);
  }
  t.diagnostic(`totals read ${tot.ms.toFixed(0)} ms (${tot.scans.join("; ")}); earlier-pay page for a person with ${page.total} lines: ${pageMs.toFixed(0)} ms ` +
    `(count ${plans[0]!.ms.toFixed(1)} ms, first page ${plans[1]!.ms.toFixed(1)} ms, last page ${plans[2]!.ms.toFixed(1)} ms; ${plans[1]!.scans.join("; ")})`);
});

/** Every stored transfer, child and line, as its whole row's text, keyed by its ref. */
async function storedRows(pool: pg.Pool) {
  const all = new Map<string, string>();
  for (const [table, key] of [["legacy_pay_history_transfers", "legacy_ref"], ["legacy_pay_history_children", "legacy_transfer_id"], ["legacy_pay_history_lines", "legacy_ref"]] as const) {
    const { rows } = await pool.query<{ k: string; r: string }>(`SELECT ${key} AS k, x::text AS r FROM ${table} x`);
    for (const r of rows) all.set(`${table}:${r.k}`, r.r);
  }
  return all;
}

test("M5_PAY_VOLUME_RERUN after legacy moves on, a second run writes only what is new or released, holds every changed transfer as a conflict, overwrites nothing, and costs no more per stored transfer", async (t) => {
  const s = VOLUME;
  const rows = { ...generate(s) } as { transfer: Row[]; transfer_candidate: Row[]; contract: Row[] };
  const before = oracle(rows, (c) => c <= s.candidates);
  const w = await world((d) => t.after(d), "rerun", s, rows);
  const first = await w.run();
  assert.deepEqual([first.exit, first.receipt.payHistory!.write.inserted], [0, before.transfers], "the first run writes its plan");
  const fixed = first.statements.length - 6 * before.transfers - before.children;
  const scans1 = await readModelScans(w.db.url, first.backends);
  const kept = await storedRows(w.db.pool);

  // Legacy moves on. 500 new transfers; 20 stored ones gain a 1.000 bonus on one line; 10 linked candidates of stored
  // transfers are linked to someone else; 50 candidates never linked are linked now, releasing held transfers.
  const added = generate(s, { from: s.transfers, count: 500, lineBase: 9_000_000, seed: s.seed + 1 });
  const stored = [...before.planned.keys()].filter((id) => id !== 100_000 && !before.withChild.has(id));
  const changed = new Set(stored.filter((_, i) => i % 97 === 5).slice(0, 20));
  assert.equal(changed.size, 20);
  const bumped = new Set<number>(), bumpedLines = new Set<number>();
  rows.transfer_candidate = rows.transfer_candidate.map((l) => {
    const id = l.transfer_id as number;
    if (!changed.has(id) || bumped.has(id) || l.deleted !== 0) return l;
    bumped.add(id);
    bumpedLines.add(l.tc_id as number);
    return { ...l, bonus: "6.000", candidate_total: money(LINE_CANDIDATE + 1000) };
  });
  rows.transfer = rows.transfer.map((x) => changed.has(x.transfer_id as number) ? { ...x, total: money(Number(String(x.total).replace(".", "")) + 1000) } : x);
  rows.transfer = [...rows.transfer, ...added.transfer];
  rows.transfer_candidate = [...rows.transfer_candidate, ...added.transfer_candidate];
  const moved = [...new Set(stored.slice(1_000).flatMap((id) => [...before.planned.get(id)!]))].filter((c) => c !== 1).slice(0, 10);
  assert.equal(moved.length, 10);
  for (const c of moved) {
    await w.db.pool.query("DELETE FROM legacy_account_links WHERE legacy_candidate_id = $1", [String(c)]);
    await w.db.pool.query("INSERT INTO principals (id) VALUES ($1)", [`m5pv-moved-${c}`]);
    await w.db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [`m5pv-moved-${c}`, String(c), "c".repeat(64)]);
  }
  const newly = Array.from({ length: 50 }, (_, i) => s.candidates + 1 + i);
  await w.db.pool.query("INSERT INTO principals (id) SELECT unnest($1::text[])", [newly.map(w.person)]);
  await w.db.pool.query(`INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) SELECT p, c, $3, 'staff' FROM unnest($1::text[], $2::text[]) AS l(p, c)`,
    [newly.map(w.person), newly.map(String), "c".repeat(64)]);

  const after = oracle(rows, (c) => c <= s.candidates + 50);
  const movedSet = new Set(moved);
  const conflicts = [...before.planned.keys()].filter((id) => changed.has(id) || [...before.planned.get(id)!].some((c) => movedSet.has(c)));
  const inserted = [...after.planned.keys()].filter((id) => !before.planned.has(id));
  const released = inserted.filter((id) => id < 100_000 + s.transfers);
  const unchanged = before.transfers - conflicts.length;
  assert.ok(released.length > 0 && conflicts.length > changed.size, "the delta releases held transfers and moves links under stored ones");
  assert.ok([...before.planned.keys()].every((id) => after.planned.has(id)), "nothing stored drops out of the plan");

  const second = await w.run();
  const c = second.receipt.payHistory!;
  assert.deepEqual([second.exit, second.receipt.status], [3, "incomplete"], "conflicts leave the run incomplete");
  assert.deepEqual([c.plan.transfers, c.plan.lines, c.plan.settledLines, c.plan.excluded], [after.transfers, after.lines, after.settledLines, after.excluded], "the second plan equals the oracle's");
  assert.deepEqual(c.write, { inserted: inserted.length, unchanged, conflicts: conflicts.length, refused: {} },
    "only new and released transfers are written; every stored transfer whose amount or person changed is a conflict");
  assert.deepEqual(second.report().write.conflicts.map((x: { legacyRef: string }) => x.legacyRef).sort(), conflicts.map((id) => `lht:${id}`).sort(), "the conflicts are exactly those");
  assert.deepEqual([c.reconciliation.transfers.missing, c.reconciliation.transfers.extra, c.reconciliation.transfers.changed, c.reconciliation.storeMatchesPlan],
    [0, 0, conflicts.length, false], "the store holds the plan except the conflicting transfers, which keep their stored rows");
  assert.equal(c.reconciliation.transfers.childrenDiffer, 0, "every stored child, new or old, is the plan's");
  const changedLines = rows.transfer_candidate.filter((l) => l.deleted === 0 && before.planned.has(l.transfer_id as number)
    && (bumpedLines.has(l.tc_id as number) || movedSet.has(l.candidate_id as number))).length;
  assert.deepEqual([c.reconciliation.lines.missing, c.reconciliation.lines.extra, c.reconciliation.lines.changed, c.reconciliation.lines.amountDiffers],
    [0, 0, changedLines, bumpedLines.size], "the stored lines differ from the plan exactly where an amount or a person changed");

  // Nothing stored was overwritten: every row the first run wrote is there, byte for byte.
  const now = await storedRows(w.db.pool);
  assert.deepEqual([...kept].filter(([k, r]) => now.get(k) !== r), [], "no stored row changed");
  const { rows: [count] } = await w.db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_pay_history_transfers");
  assert.equal(count!.n, before.transfers + inserted.length, "the new and released transfers are added");
  const newChildren = inserted.filter((id) => after.withChild.has(id)).length;
  // Each new or released split transfer gains exactly its own child, for its sub-company and status.
  const childRow = (x: Row) => `${x.transfer_id}|lht:${x.parent_transfer_id}|m5pv-org-${x.company_id}|${String(x.transfer_status)}`;
  const insertedSet = new Set(inserted);
  const wantChildren = rows.transfer.filter((x) => x.parent_transfer_id !== null && insertedSet.has(x.parent_transfer_id as number)).map(childRow).sort();
  const { rows: gotChildren } = await w.db.pool.query<{ r: string }>(`SELECT c.legacy_transfer_id || '|' || c.transfer_ref || '|' || c.org_id || '|' || c.legacy_status AS r
    FROM legacy_pay_history_children c WHERE NOT (c.legacy_transfer_id = ANY($1::text[])) ORDER BY 1`, [[...kept.keys()].filter((k) => k.startsWith("legacy_pay_history_children:")).map((k) => k.split(":")[1]!)]);
  const STATUS_NAME: Record<string, string> = { "4": "complete", "1": "payment_sent", "3": "distributing", "5": "locked" };
  assert.equal(wantChildren.length, newChildren, "the oracle's new children are one per new split transfer");
  assert.deepEqual(gotChildren.map((x) => x.r).sort(), wantChildren.map((r) => { const p = r.split("|"); return `${p[0]}|${p[1]}|${p[2]}|${STATUS_NAME[p[3]!]}`; }).sort(),
    "the children added are exactly the new split transfers' own");
  const { rows: [kids] } = await w.db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM legacy_pay_history_children");
  assert.equal(kids!.n, before.children + newChildren, "and no other child is added");

  // The same fixed statements, six per new transfer and one per new child set, two per unchanged stored transfer (its
  // digest and its link recheck) and one per conflict (its digest).
  assert.equal(second.statements.length, fixed + 6 * inserted.length + newChildren + 2 * unchanged + conflicts.length, "statements grow only with what the run touches");
  // Scans: new lines find their transfer by key; sequential scans of the transfers stay a small multiple of the table.
  const scans2 = await readModelScans(w.db.url, second.backends);
  const seqRows = scans2.transfers!.seqRows - scans1.transfers!.seqRows, newLines = after.lines - before.lines;
  assert.ok(scans2.transfers!.idx - scans1.transfers!.idx >= newLines, `the second run's scan counts are flushed (${JSON.stringify(scans2.transfers)})`);
  assert.ok(seqRows < 10 * after.transfers + 20 * newLines, `stored transfers are not rescanned per new line (${seqRows} rows read by sequential scans)`);
  t.diagnostic(`rerun: ${inserted.length} inserted (${released.length} released), ${unchanged} unchanged, ${conflicts.length} conflicts; ` +
    `first ${first.ms.toFixed(0)} ms, second ${second.ms.toFixed(0)} ms, ${second.statements.length} statements (${fixed} fixed); transfers seq rows ${seqRows}; ` +
    `lines reconciliation ${JSON.stringify(c.reconciliation.lines)}`);
});
