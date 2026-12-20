import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { PERSONAS } from "./seed.js";

/**
 * Times the main pages over the real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in
 * login_sessions, every lane's real wiring and stores) against a seeded database of the run's own (release row X-5).
 * Each route is read `warmup` times unmeasured, then `iterations` times one after another; a sample is the time from
 * sending the request to having read the whole body. While a route is measured, every SQL statement the gateway runs
 * is timed too (pg's Client.query, wrapped in this process only), so a slow page names its slowest statement.
 */
export type Persona = "operator" | "owner" | "heavy";
export interface Route { readonly name: string; readonly persona: Persona; readonly path: string; readonly reads: readonly string[] }
export interface QueryTiming { readonly sql: string; readonly calls: number; readonly totalMs: number; readonly maxMs: number }
export interface RouteResult {
  readonly name: string; readonly path: string; readonly persona: Persona; readonly status: number; readonly cache: string | null; readonly bytes: number;
  /** The page's first heading, so the report shows which page answered (a refusal page is not a measurement). */
  readonly heading: string;
  /** Timed answers (2xx only), and the times; 0 ms when no answer was timed. */
  readonly samples: number; readonly p50Ms: number; readonly p95Ms: number; readonly maxMs: number;
  /** Answers that were not 2xx (an error page is not a measurement), never timed, and their statuses. */
  readonly failures: number; readonly failedStatuses: readonly number[];
  /** Rows, at measuring time, in each table the route's stores read. */
  readonly tableRows: Record<string, number>;
  /** SQL statements per request, and the slowest three statements by total time (text cut to 600 characters). */
  readonly queriesPerRequest: number; readonly slowest: readonly QueryTiming[];
}

const PEOPLE = ["principals", "person_profiles"];
const COMPANY = ["organizations", "organization_profiles", "organization_stores"];
/** The routes measured. `reads` lists the tables their stores read (from the stores' SQL), for the report's row counts. */
export function mainRoutes(transferId: string): readonly Route[] {
  return [
    { name: "workspace", persona: "operator", path: "/workspace", reads: ["grants", "organizations", "organization_profiles"] },
    { name: "people directory", persona: "operator", path: "/workspace/people", reads: [...PEOPLE, "legacy_account_links", "candidate_profile_records", "person_civil_ids", "person_locations"] },
    { name: "finance transfers", persona: "operator", path: "/finance/transfers", reads: ["pay_transfers", "pay_transfer_lines", ...COMPANY, "grants"] },
    { name: "finance transfers, page 40", persona: "operator", path: "/finance/transfers?page=40", reads: ["pay_transfers", "pay_transfer_lines", ...COMPANY, "grants"] },
    { name: "finance transfer detail", persona: "operator", path: `/finance/transfers/${transferId}`, reads: ["pay_transfers", "pay_transfer_lines", ...COMPANY, ...PEOPLE] },
    { name: "finance settled", persona: "operator", path: "/finance/settled", reads: ["transfer_invoice", "pay_transfers", ...COMPANY] },
    { name: "finance contracts", persona: "operator", path: "/finance/contracts", reads: ["pay_contracts", "catalogue_items", ...COMPANY, ...PEOPLE] },
    { name: "finance wrong hourly", persona: "operator", path: "/finance/wrong-hourly", reads: ["pay_transfers", "pay_transfer_lines", "pay_contracts", "catalogue_items", ...COMPANY] },
    { name: "finance bank files", persona: "operator", path: "/finance/bank-files", reads: ["pay_transfers", "pay_transfer_lines", ...COMPANY] },
    { name: "work logs", persona: "operator", path: "/work/logs", reads: ["work_sessions", "work_decisions", "work_assignments", ...COMPANY, ...PEOPLE] },
    { name: "work placements, largest company", persona: "operator", path: `/work/assignments?org=${PERSONAS.largestCompany}`, reads: ["work_assignments", "pay_contracts", ...COMPANY, ...PEOPLE] },
    { name: "recruit people search", persona: "operator", path: "/recruit/staff/people", reads: [...PEOPLE, "candidate_profile_records", "person_locations", "person_civil_ids", "catalogue_items"] },
    { name: "recruit people search, incomplete profiles too", persona: "operator", path: "/recruit/staff/people?includeIncomplete=1", reads: [...PEOPLE, "candidate_profile_records", "person_locations", "person_civil_ids", "catalogue_items"] },
    { name: "recruit requests", persona: "operator", path: "/recruit/staff/requests", reads: ["recruit_requests", "recruit_pipeline_cards", "recruit_invitations", ...COMPANY, ...PEOPLE] },
    { name: "company invoices, largest company", persona: "owner", path: `/organization/invoices/${PERSONAS.largestCompany}`, reads: ["transfer_invoice", "pay_transfers", "pay_transfer_lines", ...COMPANY] },
    { name: "company transfers, largest company", persona: "owner", path: `/organization/${PERSONAS.largestCompany}/transfers`, reads: ["pay_transfers", "pay_transfer_lines", ...COMPANY] },
    { name: "my pay, heaviest person", persona: "heavy", path: "/pay", reads: ["pay_transfer_lines", "pay_transfers", "legacy_pay_history_lines", "legacy_pay_history_transfers", ...COMPANY] },
    { name: "my work history, heaviest person", persona: "heavy", path: "/work/history", reads: ["work_sessions", "work_decisions", "work_assignments"] },
    { name: "my placement, heaviest person", persona: "heavy", path: "/work/assignment", reads: ["work_assignments", "pay_contracts", ...COMPANY] },
  ];
}

export function percentile(samples: readonly number[], quantile: number): number {
  if (samples.length === 0) throw new Error("volume: no samples");
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)]!;
}
const ms = (value: number) => Math.round(value * 10) / 10;

/** Wraps pg.Client.prototype.query for this process; `take()` returns the statements timed since the last take. */
function sqlTimer(): { take(): Map<string, { calls: number; totalMs: number; maxMs: number }>; restore(): void } {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  let seen = new Map<string, { calls: number; totalMs: number; maxMs: number }>();
  const note = (text: string, took: number) => {
    const key = text.replace(/\s+/g, " ").trim().slice(0, 600);
    const s = seen.get(key) ?? { calls: 0, totalMs: 0, maxMs: 0 };
    s.calls++; s.totalMs += took; s.maxMs = Math.max(s.maxMs, took);
    seen.set(key, s);
  };
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text?: string } | undefined;
    const text = typeof first === "string" ? first : typeof first?.text === "string" ? first.text : "";
    const at = performance.now();
    const last = args.length - 1;
    if (text && typeof args[last] === "function") {
      const cb = args[last] as (...r: unknown[]) => unknown;
      args[last] = (...r: unknown[]) => { note(text, performance.now() - at); return cb(...r); };
      return original.apply(this, args);
    }
    const out = original.apply(this, args);
    if (text && out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(() => note(text, performance.now() - at), () => note(text, performance.now() - at));
    return out;
  };
  return { take() { const s = seen; seen = new Map(); return s; }, restore() { proto.query = original; } };
}

/**
 * `budgetMs`: once a route has 3 measured samples and its measured reads have taken this long in all, it stops early
 * (a page that takes a minute is a finding at 3 samples; its `samples` says how many were taken).
 */
export interface MeasureOptions { readonly warmup?: number; readonly iterations?: number; readonly budgetMs?: number; readonly routes?: readonly Route[]; readonly log?: (line: string) => void }

/**
 * Throws unless `iterations` is a whole number of at least 1, `warmup` a whole number of at least 0 and `budgetMs` a
 * finite number of at least 0. Zero or NaN samples would report a route as answered and ok with nothing measured.
 */
export function assertSampleCounts(options: Pick<MeasureOptions, "warmup" | "iterations" | "budgetMs">): void {
  const { warmup = 3, iterations = 30, budgetMs = 60_000 } = options;
  if (!(Number.isSafeInteger(iterations) && iterations >= 1)) throw new Error(`volume: iterations must be a whole number of at least 1, not ${iterations}`);
  if (!(Number.isSafeInteger(warmup) && warmup >= 0)) throw new Error(`volume: warmup must be a whole number of at least 0, not ${warmup}`);
  if (!(Number.isFinite(budgetMs) && budgetMs >= 0)) throw new Error(`volume: budgetMs must be a finite number of at least 0, not ${budgetMs}`);
}

/** Starts the gateway on `url` (the run's own seeded database), measures every route, and stops it. */
export async function measurePages(url: string, options: MeasureOptions = {}): Promise<RouteResult[]> {
  assertSampleCounts(options);
  const warmup = options.warmup ?? 3, iterations = options.iterations ?? 30, budgetMs = options.budgetMs ?? 60_000, log = options.log ?? (() => undefined);
  const origin = "https://studenthub.test.invalid";
  const pool = new pg.Pool({ connectionString: url });
  const logins = new PostgresLoginStore({ connectionString: url });
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: url, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${origin}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${origin}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), WORK_LANE_ENABLED: "true",
  };
  const runtime = createRuntimeLoginFromEnv(env);
  if (!runtime) throw new Error("volume: the gateway's login runtime did not start");
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  const timer = sqlTimer();
  try {
    const sessions = {} as Record<Persona, string>;
    for (const persona of ["operator", "owner", "heavy"] as const) {
      sessions[persona] = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
      await logins.sessions.put({ id: sessions[persona], personId: PERSONAS[persona] });
    }
    const { rows: [newest] } = await pool.query<{ id: string }>(
      "SELECT id FROM pay_transfers WHERE company_id = $1 AND status = 'complete' ORDER BY period_end DESC LIMIT 1", [PERSONAS.largestCompany]);
    if (!newest) throw new Error("volume: the database is not seeded");
    const routes = options.routes ?? mainRoutes(newest.id);
    const tables = [...new Set(routes.flatMap((r) => r.reads))].sort();
    const counts: Record<string, number> = {};
    for (const t of tables) counts[t] = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("volume: no gateway address");
    const base = `http://127.0.0.1:${address.port}`;
    const get = async (route: Route) => {
      const at = performance.now();
      const res = await fetch(base + route.path, { redirect: "manual", headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[route.persona]}`, origin, "sec-fetch-site": "same-origin" } });
      const body = await res.arrayBuffer();
      const took = performance.now() - at;
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(Buffer.from(body).toString("utf8"))?.[1] ?? "";
      return { took, ok: res.ok, status: res.status, cache: res.headers.get("cache-control"), bytes: body.byteLength, heading: h1.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 120) };
    };
    const results: RouteResult[] = [];
    for (const route of routes) {
      for (let i = 0; i < warmup; i++) if ((await get(route)).took > budgetMs / 3) break;
      timer.take();
      const samples: number[] = [], failedStatuses = new Set<number>();
      let last = { status: 0, cache: null as string | null, bytes: 0, heading: "" }, failures = 0, spent = 0;
      for (let i = 0; i < iterations; i++) {
        const r = await get(route); last = r; spent += r.took;
        if (r.ok) samples.push(r.took); else { failures++; failedStatuses.add(r.status); }
        if (i + 1 >= 3 && spent >= budgetMs) break;
      }
      const timed = (quantile: number) => samples.length ? ms(percentile(samples, quantile)) : 0;
      const statements = [...timer.take().entries()].map(([sql, s]) => ({ sql, calls: s.calls, totalMs: ms(s.totalMs), maxMs: ms(s.maxMs) }));
      const calls = statements.reduce((sum, s) => sum + s.calls, 0);
      const result: RouteResult = {
        name: route.name, path: route.path, persona: route.persona, status: last.status, cache: last.cache, bytes: last.bytes, heading: last.heading, samples: samples.length,
        p50Ms: timed(0.5), p95Ms: timed(0.95), maxMs: samples.length ? ms(Math.max(...samples)) : 0, failures, failedStatuses: [...failedStatuses].sort((a, b) => a - b),
        tableRows: Object.fromEntries(route.reads.filter((t, i, all) => all.indexOf(t) === i).map((t) => [t, counts[t]!])),
        queriesPerRequest: Math.round((calls / (samples.length + failures)) * 10) / 10,
        slowest: statements.sort((a, b) => b.totalMs - a.totalMs).slice(0, 3),
      };
      log(`${route.name} ("${result.heading}"): ${result.status}, p50 ${result.p50Ms} ms, p95 ${result.p95Ms} ms, ${result.queriesPerRequest} statements a request${failures ? `, ${failures} FAILED (${result.failedStatuses.join(", ")})` : ""}`);
      results.push(result);
    }
    return results;
  } finally {
    timer.restore();
    try { server.closeAllConnections(); server.close(); } finally {
      try { await runtime.close(); } finally { try { await logins.close?.(); } finally { await pool.end(); } }
    }
  }
}
