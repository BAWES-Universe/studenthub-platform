import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { PostgresFinanceTransferReads, PostgresTransferInvoiceReads, operatorFinanceGate } from "@studenthub/db/billing";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { TRANSFER_INVOICE_VOID_ROLE, transferInvoiceReadDecision, transferInvoiceVoidDecision } from "../../billing/src/transfer-invoice-access.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { legacyVolumePlan } from "../../../tools/volume/src/plan.js";
import { PERSONAS, seedVolume } from "../../../tools/volume/src/seed.js";

// Migration 0597 indexes pay_transfer_lines by transfer_id. Every transfer list (Finance transfers and wrong hourly, a
// company's transfers) counts and totals each listed transfer's lines, and the transfer pages read one transfer's lines,
// all by transfer_id; at legacy volume, without the index, each did a whole-table scan per transfer (X-5 evidence).
// This suite runs the stores as the gateway wires them, on synthetic data from the X-5 volume seeder in a database of
// its own, captures every statement they send that reads pay_transfer_lines, and EXPLAINs each one under a generic plan
// on the store's own pool: every read of the lines must be an index scan on the new index, never a sequential scan.
// PAY_TRANSFERS_PAGE_FIRST: the Finance transfers list picks its page of transfers before counting and totalling their
// lines, so a later page reads the lines of that page's transfers only, not of every transfer it skips.
// WRONG_HOURLY_STORED_RATE: migration 0598 stores each line's recorded hourly rate (a generated column, by the rule the
// list used to apply per line), the stored rate equals that rule on every line, edge cases included, and the wrong
// hourly list and its lines never read a line's calculation JSON.

const BASE_URL = process.env.DATABASE_URL ?? "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, pool: pg.Pool;
let finance: PostgresFinanceTransferReads, company: PostgresTransferInvoiceReads;

before(async () => {
  db = await isolatedImportDatabase(BASE_URL, "paylines", (drop) => { dropDb = drop; }, "pay_lines_index_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  await seedVolume(pool, legacyVolumePlan(0.01));
  const voidDecision = (rows: Parameters<typeof transferInvoiceVoidDecision>[0], orgId: string, ancestors: readonly string[]) =>
    transferInvoiceVoidDecision(rows, orgId, ancestors, DEFAULT_OPERATOR_ORG_IDS);
  finance = new PostgresFinanceTransferReads(pool, operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE), voidDecision);
  company = new PostgresTransferInvoiceReads({ pool, decision: (rows, orgId, ancestors) => transferInvoiceReadDecision(rows, orgId, ancestors, DEFAULT_OPERATOR_ORG_IDS) });
});
after(async () => { await dropDb?.(); });

test("PAY_LINES_INDEX the migration adds exactly one index on pay_transfer_lines(transfer_id)", async () => {
  const { rows } = await pool.query<{ name: string; def: string }>(
    "SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE tablename = 'pay_transfer_lines' ORDER BY indexname");
  assert.deepEqual(rows.map((r) => r.def), [
    "CREATE INDEX pay_transfer_lines_by_transfer ON public.pay_transfer_lines USING btree (transfer_id)",
    "CREATE UNIQUE INDEX pay_transfer_lines_pkey ON public.pay_transfer_lines USING btree (id)",
  ]);
});

interface Sent { readonly text: string; readonly values: readonly unknown[] }
/** Runs `work` and returns every statement it sent (on any client) whose text reads pay_transfer_lines. */
async function captured(work: () => Promise<unknown>): Promise<Sent[]> {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query, sent: Sent[] = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text?: string; values?: unknown[] } | undefined;
    const text = typeof first === "string" ? first : first?.text ?? "";
    const values = (Array.isArray(args[1]) ? args[1] : typeof first === "object" ? first?.values : undefined) ?? [];
    if (/\bpay_transfer_lines\b/.test(text)) sent.push({ text, values });
    return original.apply(this, args);
  };
  try { await work(); } finally { proto.query = original; }
  return sent;
}

/** A parameter as an SQL literal for EXECUTE (text arrays as array literals). */
function literal(client: pg.PoolClient, value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return client.escapeLiteral(`{${value.map((v) => `"${String(v).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`).join(",")}}`);
  return client.escapeLiteral(String(value));
}

/** The statement's plan under a generic plan (parameters not folded in), executed; sequential scans priced out unless `seqscan`. */
async function genericPlan(statement: Sent, i: number, seqscan = false, verbose = false): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL plan_cache_mode = force_generic_plan");
    if (!seqscan) await client.query("SET LOCAL enable_seqscan = off");
    await client.query(`PREPARE lines_${i} AS ${statement.text}`);
    const plan = (await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, ${verbose ? "VERBOSE, " : ""}COSTS OFF, TIMING OFF, SUMMARY OFF) EXECUTE lines_${i}(${statement.values.map((v) => literal(client, v)).join(", ")})`))
      .rows.map((r) => r["QUERY PLAN"]).join("\n");
    await client.query(`DEALLOCATE lines_${i}`);
    return plan;
  } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
}

/** The wrong hourly list statement: transfers that have a wrong hourly line. */
const WRONG_HOURLY_LIST = /AND EXISTS \(SELECT l\.transfer_id/;

test("PAY_LINES_PLANS every read of pay lines by the transfer lists and pages is an index scan on the new index", async () => {
  const { rows: [newest] } = await pool.query<{ id: string }>("SELECT id FROM pay_transfers WHERE company_id = $1 AND status = 'complete' ORDER BY period_end DESC LIMIT 1", [PERSONAS.largestCompany]);
  const reads: [string, () => Promise<unknown>][] = [
    ["finance transfers", async () => assert.ok((await finance.list(PERSONAS.operator))?.transfers.length, "finance sees transfers")],
    ["finance transfers, page 2", async () => assert.ok((await finance.list(PERSONAS.operator, { page: 2 }, 20))?.transfers.length, "a second page")],
    ["finance transfer", async () => assert.ok((await finance.transfer(PERSONAS.operator, newest!.id))?.lines.length, "the transfer's lines")],
    ["wrong hourly", async () => assert.ok((await finance.wrongHourly(PERSONAS.operator))?.transfers.length, "wrong hourly lists transfers")],
    ["company transfers", async () => assert.ok((await company.companyTransfers(PERSONAS.owner, PERSONAS.largestCompany))?.transfers.length, "the owner sees transfers")],
    ["company transfer", async () => assert.ok((await company.companyTransfer(PERSONAS.owner, PERSONAS.largestCompany, newest!.id))?.lines.length, "the owner sees lines")],
  ];
  let i = 0;
  for (const [name, work] of reads) {
    // The wrong hourly list checks every line of every transfer, so it reads the lines in one pass by design
    // (WRONG_HOURLY_ONE_PASS); its counts and totals and its lines query are checked here like every other read.
    const statements = (await captured(work)).filter((s) => !WRONG_HOURLY_LIST.test(s.text));
    assert.ok(statements.length >= 1, `${name}: it reads pay lines`);
    for (const statement of statements) {
      const plan = await genericPlan(statement, i++);
      const lines = plan.split("\n");
      const scans = lines.flatMap((l, at) => /Scan.* on pay_transfer_lines\b|Bitmap Index Scan on pay_transfer_lines/.test(l) ? [at] : []);
      assert.ok(scans.length >= 1, `${name}: the plan reads pay lines\n${plan}`);
      assert.doesNotMatch(plan, /Seq Scan on pay_transfer_lines\b/, `${name}: never a sequential scan of pay lines\n${plan}`);
      for (const at of scans) {
        const scan = lines[at]!;
        if (/Bitmap Heap Scan/.test(scan)) continue; // its Bitmap Index Scan child is checked as a scan of its own
        assert.match(scan, /Index (Only )?Scan using pay_transfer_lines_by_transfer on pay_transfer_lines|Bitmap Index Scan on pay_transfer_lines_by_transfer/,
          `${name}: pay lines are read through the transfer index\n${plan}`);
        // The transfer is the index condition (a range of the index), not a filter over all of it.
        const depth = scan.search(/\S/);
        const detail = lines.slice(at + 1).filter((_, k, rest) => rest.slice(0, k + 1).every((l) => l.search(/\S/) > depth && !/->/.test(l)));
        assert.ok(detail.some((l) => /Index Cond: \(+l(_\d+)?\.transfer_id = /.test(l) || /Index Cond: \(+transfer_id = /.test(l)),
          `${name}: the transfer is the index condition\n${plan}`);
      }
    }
  }
});

test("WRONG_HOURLY_ONE_PASS the wrong hourly list and its lines choose current contracts once, never once per line", async () => {
  let shown = 0;
  const statements = (await captured(async () => { shown = (await finance.wrongHourly(PERSONAS.operator))?.transfers.length ?? 0; }))
    .filter((s) => /\bpay_contracts\b/.test(s.text));
  assert.ok(shown > 0, "wrong hourly lists transfers");
  assert.equal(statements.length, 2, "the list and its lines both read contracts");
  assert.ok(statements.some((s) => WRONG_HOURLY_LIST.test(s.text)), "one of them is the list");
  let i = 100;
  for (const statement of statements) {
    const plan = await genericPlan(statement, i++, true);
    const lines = plan.split("\n");
    const contracts = lines.filter((l) => /Scan.* on pay_contracts\b|Scan on pay_contracts_\w+/.test(l));
    assert.ok(contracts.length >= 1, `the plan reads contracts\n${plan}`);
    for (const scan of contracts) assert.match(scan, /loops=1\)/, `contracts are read in one pass, never once per line\n${plan}`);
    const whole = lines.filter((l) => /Scan.* on pay_transfer_lines l\b/.test(l));
    for (const scan of whole) assert.match(scan, /loops=1\)/, `the lines it checks are read in one pass\n${plan}`);
  }
});

test("PAY_TRANSFERS_PAGE_FIRST a later page of Finance transfers counts and totals the lines of that page's transfers only", async () => {
  const size = 20, page = 3;
  const { rows: [{ n }] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pay_transfers WHERE NOT deleted");
  assert.ok(n > page * size, `the fixture has transfers past page ${page} (${n})`);
  const all = await finance.list(PERSONAS.operator, {}, 500);
  assert.equal(all?.transfers.length, n, "one page of 500 holds every transfer");
  let shown: Awaited<ReturnType<typeof finance.list>> = null;
  const statements = (await captured(async () => { shown = await finance.list(PERSONAS.operator, { page }, size); }))
    .filter((s) => /"lineCount"/.test(s.text));
  // The same transfers, in the same order, as the matching slice of the whole list.
  assert.deepEqual(shown, { transfers: all!.transfers.slice((page - 1) * size, page * size), page, more: true }, "the page is the matching slice of the whole list");
  assert.equal(statements.length, 1, "one statement lists the page");
  const plan = await genericPlan(statements[0]!, 200, true);
  const scans = plan.split("\n").filter((l) => /Scan.* on pay_transfer_lines\b|Bitmap Index Scan on pay_transfer_lines/.test(l));
  assert.ok(scans.length >= 3, `the plan counts and totals pay lines\n${plan}`);
  for (const scan of scans) {
    const loops = Number(/loops=(\d+)\)/.exec(scan)?.[1]);
    assert.ok(loops >= 1 && loops <= size + 1, `lines are read for the page's transfers only (${loops} loops, at most ${size + 1})\n${plan}`);
  }
});

/** The rule the wrong hourly list applied to every line before 0598, kept here as the reference the stored rate must match. */
const RULE = `CASE WHEN calculation #>> '{input,rate,payModel}' = 'hourly'
  AND calculation #>> '{input,rate,candidateHourlyRate}' ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'
  THEN (calculation #>> '{input,rate,candidateHourlyRate}')::numeric(12,3) END`;

const READS_CALCULATION = /\bcalculation\b\)?\s*(#>>|#>|->>|->|\?|@>)/;

test("WRONG_HOURLY_STORED_RATE each line stores its recorded hourly rate, and wrong hourly never reads line calculations", async () => {
  const { rows: [column] } = await pool.query<{ type: string; generated: string; expression: string | null }>(`SELECT format_type(a.atttypid, a.atttypmod) AS type,
      a.attgenerated AS generated, pg_get_expr(d.adbin, d.adrelid) AS expression
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'pay_transfer_lines'::regclass AND a.attname = 'recorded_hourly_rate' AND NOT a.attisdropped`);
  assert.deepEqual([column?.type, column?.generated], ["numeric(12,3)", "s"], "the rate is a stored generated numeric(12,3) column");
  // Rates written in ways the rule treats differently, on lines at the usual rate (1.250): "1.25" is that rate, " 1.250"
  // and "1.2500" are not well-formed (no rate), "1.255" keeps its third decimal, and a monthly line has no hourly rate.
  const cases = [["1.25", "1.250"], [" 1.250", null], ["1.2500", null], ["1.255", "1.255"], ["monthly", null]] as const;
  const { rows: picked } = await pool.query<{ id: string }>(`SELECT l.id FROM pay_transfer_lines l
      WHERE l.calculation #>> '{input,rate,candidateHourlyRate}' = '1.250' ORDER BY l.id LIMIT ${cases.length}`);
  assert.equal(picked.length, cases.length, "lines at the usual rate");
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SET LOCAL session_replication_role = replica"); // past the draft-only guards, on this suite's own database
    for (const [k, [rate]] of cases.entries()) {
      const set = rate === "monthly" ? "jsonb_set(calculation, '{input,rate,payModel}', '\"monthly\"')" : "jsonb_set(calculation, '{input,rate,candidateHourlyRate}', to_jsonb($2::text))";
      await writer.query(`UPDATE pay_transfer_lines SET calculation = ${set} WHERE id = $1${rate === "monthly" ? " AND $2::text IS NOT NULL" : ""}`, [picked[k]!.id, rate]);
    }
    await writer.query("COMMIT");
  } finally { writer.release(); }
  const { rows: stored } = await pool.query<{ id: string; rate: string | null }>(
    "SELECT id, recorded_hourly_rate::text AS rate FROM pay_transfer_lines WHERE id = ANY($1::text[])", [picked.map((p) => p.id)]);
  assert.deepEqual(cases.map((_, k) => stored.find((r) => r.id === picked[k]!.id)?.rate ?? null), cases.map(([, want]) => want),
    "the stored rate is the line's recorded rate, by the rule");
  const { rows: [differ] } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pay_transfer_lines WHERE recorded_hourly_rate IS DISTINCT FROM (${RULE})`);
  assert.equal(differ!.n, 0, "the stored rate is the line's recorded rate, by the rule");

  let shown: Awaited<ReturnType<typeof finance.wrongHourly>> = null;
  const statements = (await captured(async () => { shown = await finance.wrongHourly(PERSONAS.operator, {}, 200); }))
    .filter((s) => /\bpay_contracts\b/.test(s.text));
  assert.ok(shown!.transfers.length > 0, "wrong hourly lists transfers");
  const listed = shown!.transfers.flatMap((t) => t.wrongLines.map((l) => l.lineId));
  assert.ok(!listed.includes(picked[0]!.id), "a line at the current rate is never listed, however the rate is written");
  assert.ok(listed.includes(picked[3]!.id), "a line whose rate differs in its third decimal is listed");
  assert.equal(statements.length, 2, "the list and its lines");
  let i = 300;
  for (const statement of statements) {
    // A read is any JSON operator on the calculation (a scan's Output lists every column, which reads nothing).
    assert.ok(!READS_CALCULATION.test(statement.text), "the statement never reads a line's calculation");
    const plan = await genericPlan(statement, i++, true, true);
    assert.ok(!READS_CALCULATION.test(plan), `the plan never reads a line's calculation\n${plan}`);
    assert.match(plan, /recorded_hourly_rate/, `the plan reads the stored rate\n${plan}`);
  }
});
