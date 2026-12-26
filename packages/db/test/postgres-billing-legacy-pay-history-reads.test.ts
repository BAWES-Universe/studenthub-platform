import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { LEGACY_STATEMENT_TIMEOUT_MS, PostgresPayHistoryReads } from "@studenthub/db/billing";
import { PostgresLegacyPayHistoryStore, type LegacyPayHistoryTransferRow } from "@studenthub/db/import";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// A person's pay from the previous system (the M-5 legacy pay history read model, migration 0664), read for the /pay page.
// Synthetic companies, stores, people and amounts only. The rows are written by the import store itself, in a database of
// this suite's own that is dropped afterwards.
const BASE_URL = process.env.DATABASE_URL;
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, reads: PostgresPayHistoryReads;
const store: Record<"A" | "B" | "C", string> = { A: "", B: "", C: "" };
const digest = (v: string) => createHash("sha256").update(v).digest("hex");

type Status = LegacyPayHistoryTransferRow["legacyStatus"];
type Line = { id: string; person: string; org: "A" | "B" | "C"; total: string; paid: boolean };
function transfer(id: string, org: "A" | "B" | "C", start: string, end: string, status: Status, lines: Line[], children: { id: string; org: "A" | "B" | "C"; status: Status }[] = []): LegacyPayHistoryTransferRow {
  return {
    source: "legacy", legacyRef: `lht:${id}`, legacyTransferId: id, orgId: org, periodStart: start, periodEnd: end, currencyCode: "KWD", legacyStatus: status,
    candidateTotal: "0.000", companyTotal: "0.000",
    children: children.map((c) => ({ legacyTransferId: c.id, orgId: c.org, legacyStatus: c.status })),
    lines: lines.map((l) => ({ legacyRef: `lhl:${l.id}`, legacyLineId: l.id, personId: l.person, storeId: store[l.org], orgId: l.org, currencyCode: "KWD",
      candidateTotal: l.total, companyTotal: "777.777", contractType: "HOURLY", paid: l.paid, settled: l.paid && status === "complete", arithmetic: "formula", digest: digest(`line ${l.id}`) })),
    digest: digest(`transfer ${id}`),
  };
}

before(async () => {
  db = await isolatedImportDatabase(BASE_URL, "legacypay", (drop) => { dropDb = drop; }, "billing_reads_");
  pool = db.pool;
  assert.deepEqual((await pool.query("SELECT count(*)::int AS n FROM legacy_pay_history_lines")).rows, [{ n: 0 }], "the suite's own database starts with no legacy line");
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('A','A legal','root'),('B','B legal','root'),('C','C legal','root')");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('A','Alpha Trading'),('B','  ')");
  for (const id of ["me", "other"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  for (const org of ["A", "B", "C"] as const) {
    store[org] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [store[org], org, `${org} mall shop`, "a".repeat(64)]);
  }
  // The account links the store rechecks at write time: "me" is legacy candidate 501, "other" 502.
  const candidateOf: Record<string, string> = { me: "501", other: "502" };
  for (const [person, candidate] of Object.entries(candidateOf)) {
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [person, candidate, "a".repeat(64)]);
  }
  const june = Array.from({ length: 10 }, (_, i) => ({ id: String(99 + i), person: "me", org: "A" as const, total: `${i + 1}.000`, paid: true }));
  const transfers = [
    // October 2025, complete: Me's paid line, another person's, and Me's unpaid one.
    transfer("1", "A", "2025-10-01", "2025-10-31", "complete", [{ id: "11", person: "me", org: "A", total: "120.500", paid: true }, { id: "12", person: "other", org: "A", total: "80.000", paid: true }, { id: "13", person: "me", org: "A", total: "5.000", paid: false }]),
    // November 2025, being distributed.
    transfer("2", "B", "2025-11-01", "2025-11-30", "distributing", [{ id: "21", person: "me", org: "B", total: "60.250", paid: true }]),
    // December 2025, payment sent but not yet distributed: not received.
    transfer("3", "A", "2025-12-01", "2025-12-31", "payment_sent", [{ id: "31", person: "me", org: "A", total: "33.000", paid: true }]),
    // September 2025, a complete parent split across B (complete) and C (still locked): legacy judged both lines by the
    // parent they sit on, so both show.
    transfer("4", "A", "2025-09-01", "2025-09-30", "complete", [{ id: "41", person: "me", org: "B", total: "10.000", paid: true }, { id: "42", person: "me", org: "C", total: "20.000", paid: true }],
      [{ id: "5", org: "B", status: "complete" }, { id: "6", org: "C", status: "locked" }]),
    // August 2025, a parent with payment sent split to B, whose own part is complete: the parent governs, so it doesn't show.
    transfer("9", "A", "2025-08-01", "2025-08-31", "payment_sent", [{ id: "91", person: "me", org: "B", total: "55.000", paid: true }], [{ id: "10", org: "B", status: "complete" }]),
    // June 2024, complete: ten lines, ids 99 to 108.
    transfer("8", "A", "2024-06-01", "2024-06-30", "complete", june),
  ];
  const lineCandidates = new Map(transfers.flatMap((t) => t.lines.map((l) => [l.legacyRef, candidateOf[l.personId]!] as const)));
  const result = await new PostgresLegacyPayHistoryStore(pool).importTransfers(transfers, lineCandidates);
  assert.deepEqual([result.inserted, result.refused, result.conflicts], [6, [], []], "the import store took every synthetic transfer");
  reads = new PostgresPayHistoryReads({ pool });
});
after(async () => { try { await reads?.close(); } finally { await dropDb?.(); } });

test("LEGACY_PAY_HISTORY_READS_OWN a person sees only their own received lines from the previous system, newest first, the candidate side only", async () => {
  const first = await reads.legacyList("me", 1);
  assert.deepEqual([first.page, first.pageCount, first.total], [1, 2, 14], "fourteen received lines, two pages");
  assert.deepEqual(first.entries.slice(0, 4), [
    { companyName: "B legal", storeName: "B mall shop", periodStart: "2025-11-01", periodEnd: "2025-11-30", currencyCode: "KWD", total: "60.250", status: "paid", source: "legacy" },
    { companyName: "Alpha Trading", storeName: "A mall shop", periodStart: "2025-10-01", periodEnd: "2025-10-31", currencyCode: "KWD", total: "120.500", status: "paid", source: "legacy" },
    { companyName: "C legal", storeName: "C mall shop", periodStart: "2025-09-01", periodEnd: "2025-09-30", currencyCode: "KWD", total: "20.000", status: "paid", source: "legacy" },
    { companyName: "B legal", storeName: "B mall shop", periodStart: "2025-09-01", periodEnd: "2025-09-30", currencyCode: "KWD", total: "10.000", status: "paid", source: "legacy" },
  ], "newest period first; a split parent's lines by the parent's status; the line's own company, by its profile name or its legal name when that is blank");
  assert.deepEqual(first.entries.slice(4).map((e) => e.total), ["10.000", "9.000", "8.000", "7.000", "6.000", "5.000"], "within a period, the newest legacy line first");
  assert.deepEqual((await reads.legacyList("me", 2)).entries.map((e) => e.total), ["4.000", "3.000", "2.000", "1.000"], "line 100 before line 99: by number, not by text");
  assert.deepEqual((await reads.legacyList("me", 3)).entries, [], "a page past the end is empty");
  for (const page of [first, await reads.legacyList("me", 2)]) {
    const text = JSON.stringify(page);
    for (const hidden of ["777.777", "33.000", "55.000", "80.000", "lhl:", "lht:", "HOURLY", "formula"]) assert.equal(text.includes(hidden), false, `${hidden} never leaves the store`);
  }
  assert.deepEqual((await reads.legacyList("other", 1)).entries.map((e) => e.total), ["80.000"], "another person's own line");
  assert.deepEqual(await reads.legacyList("nobody", 1), { page: 1, pageCount: 1, total: 0, entries: [] }, "no history, no rows");
  assert.equal((await reads.list("me", 1)).total, 0, "legacy lines are never native pay");
  await assert.rejects(reads.legacyList("me", 0), RangeError);
});

test("LEGACY_PAY_HISTORY_READS_BOUNDED a slow earlier-pay read is cancelled by PostgreSQL and gives its connection back; native pay is unaffected", async () => {
  assert.equal(LEGACY_STATEMENT_TIMEOUT_MS, 2000, "the default bound matches the page's two-second wait");
  const bounded = new PostgresPayHistoryReads({ pool, legacyStatementTimeoutMs: 200 });
  // Another session holds the legacy lines table, so the earlier-pay read blocks until PostgreSQL cancels it.
  const holder = await pool.connect();
  let released = false;
  const release = async () => { if (!released) { released = true; await holder.query("ROLLBACK"); holder.release(); } };
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE legacy_pay_history_lines IN ACCESS EXCLUSIVE MODE");
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      bounded.legacyList("me", 1).then(() => "answered", (error: { code?: string }) => `refused ${error.code}`),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting"), 3000); }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(outcome, "refused 57014", "the blocked earlier-pay read is cancelled by its statement timeout");
    assert.ok(Date.now() - started < 1500, "cancelled near its own bound, well inside the page's two-second wait");
    // Native pay reads its own tables and still answers while the earlier pay is blocked.
    assert.equal((await reads.list("me", 1)).total, 0, "native pay answers while the earlier pay is blocked");
    assert.equal(pool.waitingCount, 0, "nobody waits for a connection");
    const { rows: [held] } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND query LIKE '%legacy_pay_history_lines lp%' AND pid <> pg_backend_pid()");
    assert.equal(held!.n, 0, "no earlier-pay statement is left running");
  } finally { await release(); }
  // Once the table is free, the same bounded reader answers in full.
  assert.equal((await bounded.legacyList("me", 1)).total, 14, "the bounded reader answers once the table is free");
});

test("LEGACY_PAY_HISTORY_READS_TIMEOUT_CHECKED a statement timeout PostgreSQL can't take is refused when the reader is built, not at its first read", async () => {
  for (const bad of [0, -1, 1.5, Number.NaN, 2_147_483_648, Number.MAX_SAFE_INTEGER])
    assert.throws(() => new PostgresPayHistoryReads({ pool, legacyStatementTimeoutMs: bad }), { name: "RangeError", message: "invalid_legacy_statement_timeout" }, `${bad} is refused`);
  // PostgreSQL's own ceiling is accepted, and a read under it answers.
  const widest = new PostgresPayHistoryReads({ pool, legacyStatementTimeoutMs: 2_147_483_647 });
  assert.equal((await widest.legacyList("me", 1)).total, 14, "the ceiling itself is a working timeout");
});
