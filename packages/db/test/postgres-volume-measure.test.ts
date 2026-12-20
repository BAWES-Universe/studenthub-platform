import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { LEGACY_TOTAL_ROWS, legacyVolumePlan, plannedRows } from "../../../tools/volume/src/plan.js";
import { PERSONAS, foreignKeyOrphans, seedVolume } from "../../../tools/volume/src/seed.js";
import { mainRoutes, measurePages, type RouteResult } from "../../../tools/volume/src/measure.js";
import { SLOW_MS, assertLocalDatabase, reportMarkdown, runVolume, type VolumeReport } from "../../../tools/volume/src/run.js";

// Synthetic check of the X-5 volume tools (tools/volume): the seeder writes exactly its plan, every foreign key holds,
// and nothing but synthetic values; the timing harness reads every main page through the real gateway and reports what
// it read. It runs at a hundredth of legacy volume so it stays quick; the measurement itself is the tool's run at
// scale 1 (docs/parity/volume/x5-volume-evidence.md). It is not release verification: X-5 stays open until the
// staging measurement.

const BASE_URL = process.env.DATABASE_URL ?? "";
const SCALE = 0.01;
const plan = legacyVolumePlan(SCALE);
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, pool: pg.Pool;
let seededRows: Record<string, number> = {}, seconds = 0;
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

before(async () => {
  db = await isolatedImportDatabase(BASE_URL, "volume", (drop) => { dropDb = drop; }, "volume_measure_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  const seeded = await seedVolume(pool, plan);
  seededRows = seeded.rows; seconds = seeded.seconds;
});
after(async () => { await dropDb?.(); });

test("VOLUME_SEED writes exactly its plan, synthetic only, with every foreign key holding, and refuses a database that is not empty", async () => {
  assert.deepEqual(seededRows, plannedRows(plan), "each table has the plan's rows");
  assert.equal(seededRows.grants, 4, "the inventory counts the operator's three grants and the owner's one");
  const total = Object.values(seededRows).reduce((a, b) => a + b, 0);
  assert.equal(total, Math.round(LEGACY_TOTAL_ROWS * SCALE), "the rows add up to legacy's total at this scale");
  assert.ok(seconds >= 0);
  assert.deepEqual(await foreignKeyOrphans(pool, Object.keys(seededRows)), [], "no seeded row points at nothing");
  // Synthetic only: no e-mail, phone, civil id or bank detail anywhere, and every person and company name is synthetic.
  assert.equal(await count("SELECT count(*)::int AS n FROM principals WHERE email IS NOT NULL"), 0, "no e-mail address");
  assert.equal(await count("SELECT count(*)::int AS n FROM person_profiles WHERE phone IS NOT NULL OR birth_date IS NOT NULL"), 0, "no phone or birth date");
  for (const table of ["person_civil_ids", "candidate_bank_details", "person_locations"])
    assert.equal(await count(`SELECT count(*)::int AS n FROM ${table}`), 0, `nothing in ${table}`);
  assert.equal(await count("SELECT count(*)::int AS n FROM principals WHERE display_name NOT LIKE 'Synthetic %'"), 0, "every person's name is synthetic");
  assert.equal(await count("SELECT count(*)::int AS n FROM organization_profiles WHERE name_en NOT LIKE 'Synthetic Company %'"), 0, "every company's name is synthetic");
  // The heaviest reader and the largest company have what the plan says.
  assert.equal(await count("SELECT count(*)::int AS n FROM work_sessions WHERE person_principal_id = $1", [PERSONAS.heavy]), plan.heavySessions, "the heavy person's sessions");
  assert.equal(await count("SELECT count(*)::int AS n FROM pay_transfer_lines WHERE person_id = $1", [PERSONAS.heavy]), plan.heavyMonths, "a native line in each of company 1's months");
  assert.equal(await count("SELECT count(*)::int AS n FROM legacy_pay_history_lines WHERE person_id = $1", [PERSONAS.heavy]), plan.heavyMonths, "a legacy line in each older month");
  assert.equal(await count("SELECT count(*)::int AS n FROM pay_transfers WHERE company_id = $1", [PERSONAS.largestCompany]), plan.heavyMonths, "company 1's transfers");
  assert.equal(await count("SELECT count(*)::int AS n FROM pay_transfers WHERE status = 'draft'"), plan.companies, "each company's newest transfer is its one draft");
  assert.equal(await count("SELECT count(*)::int AS n FROM pay_transfers t WHERE NOT EXISTS (SELECT 1 FROM pay_transfer_lines l WHERE l.transfer_id = t.id)"), 0, "every transfer has lines");
  assert.equal(await count(`SELECT count(*)::int AS n FROM legacy_pay_history_transfers h
    WHERE company_total <> (SELECT sum(company_total) FROM legacy_pay_history_lines l WHERE l.transfer_ref = h.legacy_ref)`), 0, "legacy transfer totals are their lines'");
  assert.ok(await count("SELECT count(*)::int AS n FROM pay_transfer_lines WHERE calculation #>> '{input,rate,candidateHourlyRate}' = '1.000'") > 0, "some lines record another hourly rate");
  await assert.rejects(seedVolume(pool, plan), /the database is not empty/, "a second seed is refused");
  assert.deepEqual(Object.fromEntries(await Promise.all(Object.keys(seededRows).map(async (t) => [t, await count(`SELECT count(*)::int AS n FROM ${t}`)]))),
    plannedRows(plan), "the refused seed wrote nothing");
});

test("VOLUME_ORPHANS names a foreign key a row breaks", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`INSERT INTO pay_transfer_lines(id, transfer_id, person_id, store_id, currency_code, candidate_total, company_total, note, calculation)
      SELECT 'x5-orphan', 'no-such-transfer', person_id, store_id, currency_code, 1, 1, 'synthetic', '{}' FROM pay_transfer_lines LIMIT 1`);
    assert.deepEqual(await foreignKeyOrphans(client, ["pay_transfer_lines"]), ["pay_transfer_lines.pay_transfer_lines_transfer_id_currency_code_fkey: 1"],
      "the broken foreign key, and only it, is named");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

const HEADINGS: Record<string, string> = {
  "workspace": "Your workspaces.", "people directory": "People.", "finance transfers": "Transfers", "finance transfers, page 40": "Transfers",
  "finance transfer detail": "Transfer", "finance settled": "Settled", "finance contracts": "Contracts", "finance wrong hourly": "Transfers with wrong hourly",
  "finance bank files": "Bank files", "work logs": "Work logs", "work placements, largest company": "Placements", "recruit people search": "Find people.",
  "recruit people search, incomplete profiles too": "Find people.", "recruit requests": "All requests.", "company invoices, largest company": "Invoices",
  "company transfers, largest company": "Transfers", "my pay, heaviest person": "My pay", "my work history, heaviest person": "History",
  "my placement, heaviest person": "Placement",
};

test("VOLUME_MEASURE reads every main page through the real gateway and reports its samples, rows and statements", async () => {
  const query = pg.Client.prototype.query;
  const results: RouteResult[] = await measurePages(db!.own(db!.url), { warmup: 0, iterations: 2 });
  assert.equal(pg.Client.prototype.query, query, "the statement timer is removed afterwards");
  assert.deepEqual(results.map((r) => r.name), mainRoutes("-").map((r) => r.name), "every main route, in order");
  for (const r of results) {
    assert.deepEqual([r.status, r.cache, r.heading], [200, "no-store", HEADINGS[r.name]], `${r.name}: the page itself answered`);
    assert.deepEqual([r.samples, r.failures], [2, 0], `${r.name}: two samples, no failed answer`);
    assert.ok(r.p50Ms > 0 && r.p50Ms <= r.p95Ms && r.p95Ms <= r.maxMs, `${r.name}: p50 <= p95 <= max`);
    assert.ok(r.queriesPerRequest >= 1 && r.slowest.length >= 1, `${r.name}: its statements were timed`);
    for (const [table, rows] of Object.entries(r.tableRows)) assert.equal(rows, await count(`SELECT count(*)::int AS n FROM ${table}`), `${r.name}: ${table} rows`);
  }
  // A route that has used up its time budget stops after three samples.
  const budgeted = await measurePages(db!.own(db!.url), { warmup: 0, iterations: 10, budgetMs: 0, routes: [mainRoutes("-")[0]!] });
  assert.deepEqual(budgeted.map((r) => [r.name, r.samples]), [["workspace", 3]], "a spent budget stops at three samples");
  // An answer that is not 2xx is counted as a failure and never timed as a sample.
  const failing = await measurePages(db!.own(db!.url), { warmup: 0, iterations: 3, routes: [{ name: "no such page", persona: "operator", path: "/no-such-page", reads: [] }] });
  assert.deepEqual(failing.map((r) => [r.samples, r.failures, r.failedStatuses, r.p95Ms]), [[0, 3, [404], 0]], "a refused answer is a failure, not a sample");
  const detail = results.find((r) => r.name === "finance transfer detail")!;
  assert.match(detail.path, /^\/finance\/transfers\/[0-9a-f-]{36}$/, "the detail is a real transfer of company 1");
  const report: VolumeReport = { measuredAt: "2026-12-20T00:00:00.000Z", scale: SCALE, legacyTotalRows: LEGACY_TOTAL_ROWS, plan, seed: { rows: seededRows, seconds },
    seededRows: Object.values(seededRows).reduce((a, b) => a + b, 0), warmup: 0, iterations: 2, postgres: "17", node: process.version, afterSeed: [],
    routes: results.map((r, i) => i === 0 ? { ...r, p95Ms: SLOW_MS } : { ...r, p95Ms: 1 }) };
  const md = reportMarkdown(report);
  for (const r of results) assert.ok(md.includes(`\`${r.path}\``), `${r.name} is in the report`);
  assert.equal(md.match(/\| SLOW \|/g)?.length, 1, "a p95 at the slow mark is flagged SLOW, and only it");
  assert.ok(reportMarkdown({ ...report, routes: [...report.routes, { ...failing[0]!, path: "/no-such-page" }] }).includes("| FAILED 3 of 3 (404) |"), "a failing page is flagged FAILED");
  assert.ok(md.includes(`### ${results[0]!.name} (p95 ${SLOW_MS} ms)`), "the slow page is listed with its statements");
  assert.ok(md.includes("Nothing was changed after seeding."), "a plain run says so");
  assert.ok(reportMarkdown({ ...report, afterSeed: ["CREATE INDEX synthetic ON pay_transfers (id)"] }).includes("NOT THE PLAIN MEASUREMENT"), "a run with statements after seeding says so");
});

test("VOLUME_LOCAL_ONLY refuses a database server that is not local or CI, before connecting", async () => {
  await assert.rejects(runVolume("postgres://synthetic:synthetic@staging.example.invalid:5432/synthetic"), /refusing DATABASE_URL host staging\.example\.invalid/);
  // The pg driver connects to a host query parameter over the URL's host, so a local-looking URL can still go remote.
  await assert.rejects(runVolume("postgres://synthetic:synthetic@localhost:5432/synthetic?host=staging.example.invalid"), /refusing DATABASE_URL host override staging\.example\.invalid/,
    "a host query parameter is refused");
  assert.throws(() => assertLocalDatabase("postgres://synthetic@localhost/synthetic?sslmode=disable&HOST=staging.example.invalid"), /host override/, "in any case");
  assert.throws(() => assertLocalDatabase("postgres://synthetic@localhost/synthetic?hostaddr=192.0.2.1"), /hostaddr override/, "hostaddr is refused");
  assert.throws(() => assertLocalDatabase("postgres:///synthetic"), /refusing DATABASE_URL host \(none\)/, "no host (the driver would use PGHOST) is refused");
  assert.throws(() => assertLocalDatabase("not a url"), /not a URL/);
  for (const local of ["postgres://synthetic@localhost:5432/synthetic", "postgres://synthetic@127.0.0.1/synthetic", "postgres://synthetic@[::1]:5432/synthetic",
    "postgres://synthetic@postgres/synthetic", "postgres://synthetic@localhost/synthetic?host=/tmp", "postgres://synthetic@localhost/synthetic?options=-c%20search_path%3Dx"]) {
    assert.doesNotThrow(() => assertLocalDatabase(local), `${local} is local`);
  }
});

test("VOLUME_SAMPLE_COUNTS refuses zero, fractional or non-numeric sample counts before creating a database or starting the gateway", async () => {
  // Port 1 has no server: a run that got as far as connecting would fail with ECONNREFUSED instead.
  // An IPv4 literal, because "localhost" can resolve to ::1 and 127.0.0.1, and Node then rejects with an AggregateError whose message is empty.
  const nowhere = "postgres://synthetic:synthetic@127.0.0.1:1/synthetic";
  for (const iterations of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(runVolume(nowhere, { iterations }), /iterations must be a whole number of at least 1/, `the run refuses iterations ${iterations}`);
    await assert.rejects(measurePages(nowhere, { iterations }), /iterations must be a whole number of at least 1/, `measuring refuses iterations ${iterations}`);
  }
  for (const warmup of [-1, 0.5, Number.NaN]) {
    await assert.rejects(runVolume(nowhere, { warmup }), /warmup must be a whole number of at least 0/, `the run refuses warmup ${warmup}`);
    await assert.rejects(measurePages(nowhere, { warmup }), /warmup must be a whole number of at least 0/, `measuring refuses warmup ${warmup}`);
  }
  await assert.rejects(measurePages(nowhere, { budgetMs: Number.NaN }), /budgetMs must be a finite number/, "measuring refuses a NaN budget");
  await assert.rejects(runVolume(nowhere, { scale: 0.00025 }), /scale too small for the session floor/, "the run refuses a too-small scale before connecting");
  await assert.rejects(runVolume(nowhere, { iterations: 1, warmup: 0 }), /ECONNREFUSED/, "valid counts get as far as connecting");
});

test("VOLUME_PLAN_FLOOR plans enough sessions for every decision at any scale it accepts, and refuses one too small", () => {
  for (let scale = 0.0001; scale <= 0.02; scale += 0.00005) {
    let p;
    try { p = legacyVolumePlan(scale); } catch (error) { assert.match(String(error), /scale too small for the session floor/, `scale ${scale}`); continue; }
    // Each contracted person's newest session is pending (at most one each), so at most `contracts` sessions are never decided.
    assert.ok(p.sessions - p.contracts >= p.decisions, `scale ${scale}: ${p.sessions} sessions leave ${p.decisions} decisions room`);
    assert.ok(p.sessions - (p.contracts - 1) >= p.heavySessions, `scale ${scale}: the heavy person has all their sessions`);
  }
  assert.throws(() => legacyVolumePlan(0.00025), /scale too small for the session floor/, "24 sessions, 10 contracts and 15 decisions is refused");
});
