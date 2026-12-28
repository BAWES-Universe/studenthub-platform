import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLegacyPayHistoryStore, type LegacyPayHistoryTransferRow } from "../src/import/legacy-pay-history.js";
import { PostgresLegacyLinkStore } from "../src/postgres-legacy-link-store.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-7 pay history link recheck at volume. `importTransfers(transfers, lineCandidates)` reads each transfer's lines'
// account links again, FOR SHARE, inside the write transaction and under the writer's advisory lock, so a relink or
// unlink after the run read its links cannot put history on the earlier person. This suite shows, at about production
// size, what that recheck costs and holds:
//   PAY_LINK_VOLUME_STATEMENTS: about 5,000 transfers and 50,000 lines over 10,000 linked candidates (many lines per
//     candidate, and one transfer of 2,000 lines) are written in one call with exactly one link read per transfer, a
//     fixed number of statements per transfer, and every link read naming each of its transfer's candidates once. The
//     wall time and the statement counts are reported, never asserted. An exact replay of the plan then finds every
//     transfer unchanged, again with one link read per transfer (a replay rechecks its links too) and nothing written.
//   PAY_LINK_VOLUME_PLAN: the recheck reads the links through the legacy_candidate_id unique index, for a transfer's
//     usual handful of candidates and for the 1,000 of the largest transfer, on the table at volume, analyzed; with the
//     plan forced generic too. The plan's shape is asserted, never its timing.
//   PAY_LINK_VOLUME_LOCKS: a staff unlink of a candidate a transfer has rechecked waits, on that link row, until the
//     import's whole call commits, and then goes through; an unlink or a relink committed before a transfer's recheck refuses that
//     transfer alone (linkChanged), and the transfers before and after it are written.
// Each test runs in a database of its own (helpers/isolated-import-database, prefix plvol_<run>_, where <run> is
// PAY_LINK_VOLUME_RUN or "local"), created, migrated and proven fresh, and dropped afterwards. Under the mutation
// harness, each database is also recorded in the run's ownership ledger. Synthetic data only: every id, ref and digest
// is invented. Named postgres-* so test:db runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.PAY_LINK_VOLUME_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,19}$/, "PAY_LINK_VOLUME_RUN is a short lower-case token");
const PREFIX = `plvol_${RUN}_`;
/**
 * The mutation harness's ownership ledger for this run (PAY_LINK_VOLUME_LEDGER, set only by the harness): `INTENT <name>`
 * before each CREATE and `CREATED <name>` once it has committed, so the harness drops exactly what this run made.
 */
const LEDGER = process.env.PAY_LINK_VOLUME_LEDGER;
if (LEDGER !== undefined && (process.env.PAY_LINK_VOLUME_RUN === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) {
  throw new Error("PAY_LINK_VOLUME_LEDGER is not this run's ledger");
}
function ownDatabase(t: TestContext, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX);
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, (drop) => t.after(drop), PREFIX, name, (created) => appendFileSync(LEDGER, `CREATED ${created}\n`), `${PREFIX}admin`);
}

const STAFF = "plvol-staff-principal";
const ORG = "plvol-org";
const STORE = "6f1c2b0e-4d5a-4c8e-9b7a-1e2d3c4b5a69";
/** The store's link recheck (a read of the links; a staff DELETE does not match). */
const LINK_READ = /^\s*SELECT\b[\s\S]*\bFROM legacy_account_links\b/;
const digest = (n: number, salt: string) => `${salt}${n.toString(16)}`.padStart(64, "0").slice(-64);
const person = (c: number) => `plvol-person-${c}`;
/** Legacy candidate ids: 1,000,001 upwards, as legacy's own are digits. */
const candidate = (c: number) => String(1_000_001 + c);

interface World { readonly db: IsolatedImportDatabase; readonly candidates: number }
/** `candidates` principals, each linked to its own legacy candidate (by staff), one organization and one store. */
async function world(t: TestContext, label: string, candidates: number): Promise<World> {
  const db = await ownDatabase(t, label);
  await db.pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Synthetic company')", [ORG]);
  await db.pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic shop', $3, $3)", [STORE, ORG, "a".repeat(64)]);
  const ids = Array.from({ length: candidates }, (_, c) => c);
  await db.pool.query("INSERT INTO principals (id) SELECT unnest($1::text[])", [ids.map(person)]);
  await db.pool.query(`INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method)
    SELECT p, c, $3, 'staff' FROM unnest($1::text[], $2::text[]) AS l(p, c)`, [ids.map(person), ids.map(candidate), "b".repeat(64)]);
  await db.pool.query("ANALYZE legacy_account_links");
  return { db, candidates };
}

/** A planned transfer: line `i` of it is paid to candidate `of(i)`'s person. Refs are `lht:`/`lhl:` over fresh ids. */
let nextId = 1;
function transfer(lines: number, of: (i: number) => number, lineCandidates: Map<string, string>): LegacyPayHistoryTransferRow {
  const tid = nextId++;
  const rows = Array.from({ length: lines }, (_, i) => {
    const lid = nextId++, c = of(i);
    const legacyRef = `lhl:${lid}`;
    lineCandidates.set(legacyRef, candidate(c));
    return {
      legacyRef, legacyLineId: String(lid), personId: person(c), storeId: STORE, orgId: ORG, currencyCode: "KWD" as const,
      candidateTotal: "21.500", companyTotal: "30.000", contractType: "HOURLY" as const, paid: true, settled: true,
      arithmetic: "formula" as const, digest: digest(lid, "e"),
    };
  });
  return {
    source: "legacy", legacyRef: `lht:${tid}`, legacyTransferId: String(tid), orgId: ORG, periodStart: "2026-10-01", periodEnd: "2026-10-31",
    currencyCode: "KWD", legacyStatus: "complete", candidateTotal: (21.5 * lines).toFixed(3), companyTotal: (30 * lines).toFixed(3),
    children: [], lines: rows, digest: digest(tid, "d"),
  };
}

/** Every statement the store's own session sends, in order (text and parameters), with hooks before and after each. */
interface Recorded { readonly text: string; readonly values: readonly unknown[] | undefined }
interface Hooks { before?: (s: Recorded) => Promise<void> | void; after?: (s: Recorded) => Promise<void> | void }
function recordSessions(pool: pg.Pool, hooks: Hooks = {}): Recorded[] {
  const seen: Recorded[] = [];
  const wrapped = new WeakSet<object>();
  pool.on("acquire", (client) => {
    if (wrapped.has(client)) return;
    wrapped.add(client);
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      const [first, second] = args;
      const s: Recorded = typeof first === "string" ? { text: first, values: second as unknown[] | undefined } : { text: (first as { text: string }).text, values: (first as { values?: unknown[] }).values };
      seen.push(s);
      await hooks.before?.(s);
      const result = await query(...args);
      await hooks.after?.(s);
      return result;
    };
  });
  return seen;
}
const readCandidates = (s: Recorded) => (s.values?.[0] ?? []) as string[];

test("PAY_LINK_VOLUME_STATEMENTS: 5,000 transfers and 50,000 lines are written with one link read per transfer and a fixed count of statements per transfer", { timeout: 180_000 }, async (t) => {
  const { db } = await world(t, "statements", 10_000);
  const lineCandidates = new Map<string, string>();
  // One transfer of 2,000 lines over 1,000 candidates, then 4,999 transfers of 10 or 9 lines: 50,000 lines in all, each
  // candidate paid on many transfers. A transfer's lines go to candidates spread over the whole range.
  const transfers = [transfer(2_000, (i) => (i * 7) % 1_000, lineCandidates)];
  for (let k = 1; k < 5_000; k++) transfers.push(transfer(k <= 3_009 ? 10 : 9, (i) => (k * 13 + i * 1_009) % 10_000, lineCandidates));
  const lines = transfers.reduce((n, tr) => n + tr.lines.length, 0);
  assert.equal(lines, 50_000, "the plan holds 50,000 lines");
  const store = new PostgresLegacyPayHistoryStore(db.pool);
  const seen = recordSessions(db.pool);
  const started = process.hrtime.bigint();
  const result = await store.importTransfers(transfers, lineCandidates);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.deepEqual([result.inserted, result.unchanged, result.conflicts, result.refused], [5_000, 0, [], []], "every transfer is written");
  const reads = seen.filter((s) => LINK_READ.test(s.text));
  assert.equal(reads.length, transfers.length, "one link read per transfer, never one per line");
  assert.ok(reads.every((s) => /\bFOR SHARE\b/.test(s.text)), "every link read locks what it reads (FOR SHARE)");
  // Each read names its own transfer's distinct candidates, each once, in plan order.
  reads.forEach((s, k) => {
    const want = [...new Set(transfers[k]!.lines.map((l) => lineCandidates.get(l.legacyRef)!))];
    assert.deepEqual(readCandidates(s), want, `the link read of transfer ${k} names its own candidates once each`);
  });
  assert.equal(readCandidates(reads[0]!).length, 1_000, "the largest transfer's read carries its 1,000 candidates in one array");
  // BEGIN, the writer's advisory lock and `SET LOCAL plan_cache_mode = force_custom_plan` (#1283), then per transfer:
  // its held digest, its link read, a savepoint, the transfer, its lines, the release; then COMMIT. Nothing grows with
  // a transfer's line count.
  const sent = seen.length;
  assert.equal(sent, 3 + 6 * transfers.length + 1, `a fixed count of statements per transfer (${sent} sent)`);
  const { rows: [stored] } = await db.pool.query<{ transfers: number; lines: number }>(
    "SELECT (SELECT count(*)::int FROM legacy_pay_history_transfers) AS transfers, (SELECT count(*)::int FROM legacy_pay_history_lines) AS lines");
  assert.deepEqual(stored, { transfers: 5_000, lines: 50_000 }, "everything planned is stored");
  t.diagnostic(`importTransfers: ${transfers.length} transfers, ${lines} lines, ${sent} statements (${reads.length} link reads) in ${ms.toFixed(0)} ms`);
  // An exact replay of the whole plan (the next run with nothing changed): every transfer is unchanged only after its
  // links are rechecked, so it also makes one link read per transfer, and only its held digest besides; nothing is written.
  const from = seen.length;
  const replayStarted = process.hrtime.bigint();
  const replay = await store.importTransfers(transfers, lineCandidates);
  const replayMs = Number(process.hrtime.bigint() - replayStarted) / 1e6;
  assert.deepEqual([replay.inserted, replay.unchanged, replay.conflicts, replay.refused], [0, 5_000, [], []], "the replay finds every transfer unchanged");
  const replayed = seen.slice(from);
  const replayReads = replayed.filter((s) => LINK_READ.test(s.text));
  assert.equal(replayReads.length, transfers.length, "the replay rechecks each transfer's links once, never once per line");
  replayReads.forEach((s, k) => assert.deepEqual(readCandidates(s), [...new Set(transfers[k]!.lines.map((l) => lineCandidates.get(l.legacyRef)!))], `the replay's link read of transfer ${k} names its own candidates once each`));
  // BEGIN, the writer lock and the plan cache setting (#1283), then per transfer its held digest and its link read, then COMMIT.
  assert.equal(replayed.length, 3 + 2 * transfers.length + 1, `the replay sends a fixed count of statements per transfer (${replayed.length} sent)`);
  assert.ok(!replayed.some((s) => /^\s*(INSERT|UPDATE|DELETE|SAVEPOINT)\b/.test(s.text)), "the replay writes nothing");
  t.diagnostic(`replay: ${transfers.length} unchanged, ${replayed.length} statements (${replayReads.length} link reads) in ${replayMs.toFixed(0)} ms`);
  await store.close();
});

test("PAY_LINK_VOLUME_PLAN: the link recheck reads through the legacy_candidate_id unique index, for a few candidates and for 1,000", { timeout: 180_000 }, async (t) => {
  const { db } = await world(t, "plan", 10_000);
  const { rows: [index] } = await db.pool.query<{ name: string }>(
    `SELECT i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class r ON r.oid = x.indrelid
     JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = x.indkey[0]
     WHERE r.relname = 'legacy_account_links' AND x.indisunique AND x.indnatts = 1 AND a.attname = 'legacy_candidate_id'`);
  assert.ok(index, "legacy_account_links has a unique index on legacy_candidate_id alone");
  // The recheck's own statement, as the store sends it (read from a recorded write, not copied).
  const lineCandidates = new Map<string, string>();
  const seen = recordSessions(db.pool);
  const store = new PostgresLegacyPayHistoryStore(db.pool);
  await store.importTransfers([transfer(3, (i) => i, lineCandidates)], lineCandidates);
  await store.close();
  const sql = seen.find((s) => LINK_READ.test(s.text))?.text;
  assert.ok(sql, "the store sent its link read");
  const client = await db.pool.connect();
  try {
    /** Every node of a JSON plan, flattened. */
    const nodes = (plan: Record<string, unknown>): Record<string, unknown>[] => [plan, ...((plan.Plans as Record<string, unknown>[] | undefined) ?? []).flatMap(nodes)];
    for (const size of [10, 1_000]) {
      const ids = Array.from({ length: size }, (_, i) => candidate((i * 9_973) % 10_000));
      for (const mode of ["auto", "force_generic_plan"]) {
        await client.query(`SET plan_cache_mode = ${mode}`);
        await client.query(`PREPARE recheck(text[]) AS ${sql}`);
        try {
          const literal = client.escapeLiteral(`{${ids.join(",")}}`);
          const { rows: [{ "QUERY PLAN": [explained] }] } = await client.query(`EXPLAIN (FORMAT JSON) EXECUTE recheck(${literal})`);
          const all = nodes(explained.Plan);
          const scans = all.filter((n) => n["Relation Name"] === "legacy_account_links" || n["Index Name"] === index.name);
          assert.ok(!all.some((n) => n["Node Type"] === "Seq Scan"), `${size} candidates (${mode}): no sequential scan of the links\n${JSON.stringify(explained.Plan)}`);
          assert.ok(scans.some((n) => n["Index Name"] === index.name), `${size} candidates (${mode}): the links are read through ${index.name}\n${JSON.stringify(explained.Plan)}`);
          assert.equal(all[0]!["Node Type"], "LockRows", `${size} candidates (${mode}): the read locks its rows`);
          t.diagnostic(`${size} candidates, ${mode}: ${all.map((n) => n["Node Type"]).join(" > ")}`);
        } finally { await client.query("DEALLOCATE recheck"); }
      }
    }
  } finally { await client.query("RESET plan_cache_mode").catch(() => undefined); client.release(); }
});

test("PAY_LINK_VOLUME_LOCKS: an unlink after a transfer's recheck waits for the whole call's commit; an unlink or relink committed before it refuses that transfer only", { timeout: 180_000 }, async (t) => {
  const { db } = await world(t, "locks", 30);
  // Staff act on a pool of their own, as the staff screen does: nothing they send is the import's session.
  const staff = new pg.Pool({ connectionString: db.url });
  staff.on("error", () => undefined);
  let staffEnded = false;
  const endStaff = async () => { if (!staffEnded) { staffEnded = true; await staff.end(); } };
  t.after(endStaff);
  const links = new PostgresLegacyLinkStore(staff, { readCandidate: async () => undefined });
  // 1. A staff unlink of a candidate whose transfer has been rechecked waits until the call commits.
  {
    const lineCandidates = new Map<string, string>();
    const first = transfer(3, (i) => i, lineCandidates); // candidates 0, 1, 2
    const second = transfer(2, (i) => 10 + i, lineCandidates); // candidates 10, 11
    let rechecked!: () => void, release!: () => void;
    const atFirstRecheck = new Promise<void>((r) => { rechecked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let readsSeen = 0;
    // The import pauses right after the second transfer's recheck: the first is written and its links are held.
    const seen = recordSessions(db.pool, { after: async (s) => { if (LINK_READ.test(s.text) && ++readsSeen === 2) { rechecked(); await gate; } } });
    const store = new PostgresLegacyPayHistoryStore(db.pool);
    const importing = store.importTransfers([first, second], lineCandidates);
    let unlinkedAt: number | undefined, unlinking: Promise<void> | undefined;
    // Whatever an assert below finds, the paused call is let go and awaited, so a regression fails here and never hangs.
    try {
      await Promise.race([atFirstRecheck, importing.then(() => { throw new Error("the call ended without a second link recheck"); })]);
      unlinking = links.unlink({ principalId: person(1), actor: STAFF }).then(() => { unlinkedAt = Date.now(); });
      // The unlink is waiting on a row lock (the link the first transfer's recheck holds), not running.
      let waiting: { wait_event_type: string | null; state: string | null } | undefined;
      for (let i = 0; i < 100; i++) {
        ({ rows: [waiting] } = await staff.query<{ wait_event_type: string | null; state: string | null }>("SELECT wait_event_type, state FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'DELETE FROM legacy_account_links%' AND state = 'active'"));
        if (waiting?.wait_event_type === "Lock") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(waiting?.wait_event_type, "Lock", "the unlink waits on a lock while the call that rechecked the link is open");
      assert.equal(unlinkedAt, undefined, "the unlink has not gone through");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(unlinkedAt, undefined, "the unlink still waits 0.3 s later: the lock is held until the call commits, not per transfer");
    } catch (error) { release(); await importing.catch(() => undefined); await unlinking?.catch(() => undefined); await store.close(); throw error; }
    const releasedAt = Date.now();
    release();
    const result = await importing;
    await unlinking;
    assert.deepEqual([result.inserted, result.refused], [2, []], "both transfers are written: their links held until the commit");
    assert.ok(unlinkedAt! >= releasedAt, "the unlink went through only after the call went on and committed");
    const { rows } = await db.pool.query("SELECT person_id FROM legacy_pay_history_lines WHERE transfer_ref = $1 ORDER BY legacy_ref", [first.legacyRef]);
    assert.deepEqual(rows.map((r) => r.person_id), [0, 1, 2].map(person), "the first transfer's history is on the persons its links named at the recheck");
    assert.equal((await links.status(person(1))).linked, false, "and the unlink itself then took effect");
    assert.ok(seen.some((s) => s.text === "COMMIT"), "the call committed");
    await store.close();
  }
  // 2. An unlink, or a relink to another person, committed before a transfer's recheck refuses that transfer alone.
  {
    const lineCandidates = new Map<string, string>();
    const before = transfer(2, (i) => 20 + i, lineCandidates); // 20, 21
    // Its unlinked candidate is the middle one of three, so a check that skips the first or the last still sees it.
    const changed = transfer(3, (i) => 22 + i, lineCandidates); // 22, 23, 24
    const afterIt = transfer(2, (i) => 25 + i, lineCandidates); // 25, 26
    const relinked = transfer(1, () => 28, lineCandidates); // 28, moved to another person (still linked, to someone else)
    const last = transfer(1, () => 29, lineCandidates); // 29
    await db.pool.query("INSERT INTO principals (id) VALUES ($1)", ["plvol-person-new"]);
    let reads = 0;
    // Just before the second transfer's recheck, staff unlink candidate 23; just before the fourth's, they move
    // candidate 28 to another person. Each on a session of their own, committed.
    recordSessions(db.pool, { before: async (s) => {
      if (!LINK_READ.test(s.text)) return;
      reads++;
      if (reads === 2) await links.unlink({ principalId: person(23), actor: STAFF });
      if (reads === 4) {
        await links.unlink({ principalId: person(28), actor: STAFF });
        await links.link({ principalId: "plvol-person-new", legacyCandidateId: candidate(28), actor: STAFF, method: "staff" });
      }
    } });
    const store = new PostgresLegacyPayHistoryStore(db.pool);
    const all = [before, changed, afterIt, relinked, last];
    const result = await store.importTransfers(all, lineCandidates);
    assert.deepEqual([result.inserted, result.unchanged, result.conflicts, result.refused], [3, 0, [], [{ legacyRef: changed.legacyRef, code: "linkChanged" }, { legacyRef: relinked.legacyRef, code: "linkChanged" }]],
      "only the transfers whose link changed before their recheck (unlinked, or linked to another person) are refused, as linkChanged");
    const { rows } = await db.pool.query("SELECT legacy_ref FROM legacy_pay_history_transfers WHERE legacy_ref = ANY($1::text[])", [all.map((x) => x.legacyRef)]);
    assert.deepEqual(rows.map((r) => r.legacy_ref).sort(), [before.legacyRef, afterIt.legacyRef, last.legacyRef].sort(), "the transfers around them are written; nothing of the refused ones");
    const { rows: [{ n }] } = await db.pool.query("SELECT count(*)::int AS n FROM legacy_pay_history_lines WHERE transfer_ref = ANY($1::text[])", [[changed.legacyRef, relinked.legacyRef]]);
    assert.equal(n, 0, "no line of a refused transfer is written");
    await store.close();
  }
  await endStaff();
});
