import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { LEGACY_TOTAL_ROWS, legacyVolumePlan, type VolumePlan } from "./plan.js";
import { seedVolume, type SeedResult } from "./seed.js";
import { assertSampleCounts, measurePages, type RouteResult } from "./measure.js";

/**
 * npm run build && node dist/tools/volume/src/run.js [--scale 1] [--iterations 30] [--warmup 3] [--out volume-report] [--after-seed SQL]...
 *
 * Creates a database of its own on the DATABASE_URL server (never touches another one), migrates it, seeds the plan,
 * measures the main pages over the real gateway, writes report.json and report.md to --out, and drops the database in
 * every case. Synthetic data only; DATABASE_URL must be a local or CI server, never staging or production.
 * A run that is killed (Ctrl-C, SIGKILL, a lost container) cannot drop its database: look for volume_x5_* databases
 * and drop them by hand. Answers that are not 2xx are counted as failures, never timed, and the report flags them.
 */
export interface VolumeReport {
  readonly measuredAt: string; readonly scale: number; readonly legacyTotalRows: number; readonly plan: VolumePlan;
  readonly seed: SeedResult; readonly seededRows: number; readonly warmup: number; readonly iterations: number;
  readonly postgres: string; readonly node: string; readonly afterSeed: readonly string[]; readonly routes: readonly RouteResult[];
}

/** p95 at or over this is a finding; at or over WATCH_MS it is listed to watch. */
export const SLOW_MS = 1_000;
export const WATCH_MS = 300;

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "postgres"];

/**
 * Throws unless every host the pg driver could connect to for `base` is local or CI. The driver also reads a `host`
 * query parameter (postgres://...@localhost/x?host=elsewhere connects to elsewhere), so the query string is checked
 * too: a `host` there must be a unix socket directory (an absolute path, local by definition), and `hostaddr` is refused.
 * An empty host is refused because the driver then falls back to PGHOST. IPv6 hosts are compared without brackets.
 */
export function assertLocalDatabase(base: string): void {
  let url: URL;
  try { url = new URL(base); } catch { throw new Error("volume: refusing a DATABASE_URL that is not a URL; run it on a local or CI database server only"); }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!LOCAL_HOSTS.includes(host)) throw new Error(`volume: refusing DATABASE_URL host ${host || "(none)"}; run it on a local or CI database server only`);
  for (const [key, value] of url.searchParams) {
    const k = key.toLowerCase();
    if (k === "hostaddr" || (k === "host" && !value.startsWith("/"))) throw new Error(`volume: refusing DATABASE_URL ${k} override ${value}; run it on a local or CI database server only`);
  }
}

/**
 * `afterSeed`: statements run on the seeded database before measuring (then ANALYZE), to try a candidate fix such as an
 * index without changing any migration; the report lists them, and a report with any is not the plain measurement.
 */
export async function runVolume(base: string, options: { scale?: number; iterations?: number; warmup?: number; afterSeed?: readonly string[]; log?: (line: string) => void } = {}): Promise<VolumeReport> {
  const scale = options.scale ?? 1, iterations = options.iterations ?? 30, warmup = options.warmup ?? 3, log = options.log ?? (() => undefined);
  assertLocalDatabase(base);
  // Checked before the database is created, so a bad count or scale never leaves work behind.
  assertSampleCounts({ iterations, warmup });
  const plan = legacyVolumePlan(scale);
  const name = `volume_x5_${process.pid}_${randomBytes(6).toString("hex")}`;
  const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    created = true;
    const url = at(name);
    const pool = new pg.Pool({ connectionString: url });
    pool.on("error", () => undefined);
    let seed: SeedResult, postgres: string;
    try {
      const quiet = console.log; console.log = () => undefined;
      try { await runMigrations(pool); } finally { console.log = quiet; }
      log(`seeding ${name} at scale ${scale}`);
      seed = await seedVolume(pool, plan, log);
      postgres = (await pool.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v;
      for (const sql of options.afterSeed ?? []) { log(`after seed: ${sql}`); await pool.query(sql); }
      if (options.afterSeed?.length) await pool.query("ANALYZE");
      const routes = await measurePages(url, { warmup, iterations, log });
      return {
        measuredAt: new Date().toISOString(), scale, legacyTotalRows: LEGACY_TOTAL_ROWS, plan, seed,
        seededRows: Object.values(seed.rows).reduce((a, b) => a + b, 0), warmup, iterations, postgres, node: process.version, afterSeed: options.afterSeed ?? [], routes,
      };
    } finally {
      await pool.end();
    }
  } finally {
    try {
      if (created) {
        await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      }
    } finally { await admin.end(); }
  }
}

const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ");
export function reportMarkdown(r: VolumeReport): string {
  const status = (x: RouteResult) => x.failures ? `FAILED ${x.failures} of ${x.samples + x.failures} (${x.failedStatuses.join(", ")})` : x.p95Ms >= SLOW_MS ? "SLOW" : x.p95Ms >= WATCH_MS ? "watch" : "ok";
  const rows = r.routes.map((x) => `| ${cell(x.name)} | \`${cell(x.path)}\` | ${x.status} "${cell(x.heading)}" | ${x.samples} | ${x.p50Ms} | ${x.p95Ms} | ${x.maxMs} | ${x.queriesPerRequest} | ${Math.round(x.bytes / 1024)} KB | ${status(x)} |`);
  const slow = r.routes.filter((x) => x.p95Ms >= WATCH_MS).map((x) => [`### ${x.name} (p95 ${x.p95Ms} ms)`, "",
    `Rows in the tables it reads: ${Object.entries(x.tableRows).map(([t, n]) => `${t} ${n.toLocaleString("en-US")}`).join(", ")}.`, "",
    "Slowest statements over the measured requests (calls, total ms, max ms):", "",
    ...x.slowest.map((s) => `- ${s.calls} calls, ${s.totalMs} ms total, ${s.maxMs} ms max: \`${cell(s.sql)}\``), ""].join("\n"));
  return [`# Main pages at legacy volume`, "",
    `Measured ${r.measuredAt} at scale ${r.scale}: ${r.seededRows.toLocaleString("en-US")} synthetic rows (legacy total ${r.legacyTotalRows.toLocaleString("en-US")}), seeded in ${r.seed.seconds} s.`,
    `PostgreSQL ${r.postgres}, Node ${r.node}; ${r.warmup} unmeasured reads, then ${r.iterations} measured reads per route, one at a time.`,
    r.afterSeed.length ? `NOT THE PLAIN MEASUREMENT: after seeding, this run also ran ${r.afterSeed.map((s) => `\`${cell(s)}\``).join(", ")}.` : "Nothing was changed after seeding.", "",
    "| Page | Path | Answer | Samples | p50 ms | p95 ms | max ms | SQL a request | Size | |", "|---|---|---|---|---|---|---|---|---|---|", ...rows, "",
    `Rows per table: ${Object.entries(r.seed.rows).map(([t, n]) => `${t} ${n.toLocaleString("en-US")}`).join(", ")}.`, "",
    slow.length ? "## Pages at or over 300 ms\n" : "No page reached 300 ms at p95.\n", ...slow].join("\n");
}

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const base = process.env.DATABASE_URL;
  if (!base || process.argv.includes("--help")) {
    console.error("usage: DATABASE_URL=postgres://...@localhost/... node dist/tools/volume/src/run.js [--scale 1] [--iterations 30] [--warmup 3] [--out volume-report] [--after-seed SQL]...\n"
      + "Local or CI servers only. A killed run leaves its volume_x5_* database behind: drop it by hand.");
    process.exit(base ? 0 : 1);
  }
  const out = resolve(arg("--out", "volume-report"));
  const afterSeed = process.argv.flatMap((a, i) => a === "--after-seed" && process.argv[i + 1] ? [process.argv[i + 1]!] : []);
  const report = await runVolume(base, { scale: Number(arg("--scale", "1")), iterations: Number(arg("--iterations", "30")), warmup: Number(arg("--warmup", "3")), afterSeed, log: (l) => console.error(l) });
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(resolve(out, "report.md"), reportMarkdown(report));
  console.log(reportMarkdown(report));
  process.exit(0);
}
