import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_FENCE_SQL, WRITER_SESSION_LIMITS_SQL, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { CANDIDATE_LINK_SQL, M5_CANDIDATE_BATCH } from "../../../tools/legacy-import/src/m5-candidate.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 candidate hours (`m4 candidatework`) end to end at legacy volume and above. The CLI reads synthetic rows shaped like
// legacy's `candidate`, `candidate_working_hour`, `candidate_work_log_feedback` and `candidate_working_date` tables, plans
// placements, sessions and decisions, writes them through the work lane's import store, reconciles each table, and
// compares legacy's day totals and its own hour totals with what was stored. The fixture: 3,000 linked candidates with
// hours over two years (one of them with two sessions every day), 100 never linked, 30 linked with a current store and no
// hours, 20,000 linked people with no legacy rows at all, 300 mapped stores and 10 unmapped. That is about 15,000
// placements, 150,000 hour rows and 40,000 feedback rows, with the edge rows a real copy has: an unlinked candidate's
// hours, a stretch at an unmapped store, a day with hours at two stores, an open session, two sessions of one person over
// the same time, an id two rows share, a total_time that differs from start to end, pending feedback, feedback on a
// session or day the run did not accept, a current store that is not where the hours end, and day totals that drift.
// The generator keeps its own book of what each row is for (`Expected`); it never runs the planner.
//   M5_CANDIDATE_VOLUME_RUN: into a database whose work tables were never analyzed, the first run does exactly what the
//     book says, per table and per code; legacy's day totals drift only where the fixture made them drift, and its hour
//     totals leave nothing unexplained. Every statement the target is sent is accounted for: a count per row of each
//     kind, per batch, and a fixed rest that is the same at 30 candidates as at volume. The person's link is reread FOR
//     SHARE once per row, through the primary key; the plan reads every link in one statement. No work table is
//     rescanned per row. A replay writes nothing; a rerun over changed hour rows holds exactly those rows and the
//     decisions on them, and writes nothing.
//   M5_CANDIDATE_VOLUME_LOCKS: a staff unlink of a person waits while the batch that reread that person's link is still
//     open, and goes through once that batch commits: the FOR SHARE hold lasts one batch (at most 500 rows), not the run.
//     The batch's open subtransactions are reported as a diagnostic.
//   M5_CANDIDATE_VOLUME_ANALYZED_EMPTY: at a third of the volume, into work tables analyzed while empty (as an operator
//     who runs ANALYZE after loading M-4 leaves them), the same book holds and no work table is rescanned per row.
// Wall time and heap growth are reported, never asserted.
// Each world is a database of its own (helpers/isolated-import-database, prefix m5cv_<run>_, where <run> is
// M5_CANDIDATE_VOLUME_RUN_ID or "local"), created, migrated, proven fresh and dropped afterwards; under a mutation
// harness it is also recorded in the run's ownership ledger. Synthetic data only. Named postgres-* so test:db runs it serially.

const URL = process.env.DATABASE_URL ?? "";
const RUN = process.env.M5_CANDIDATE_VOLUME_RUN_ID ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "M5_CANDIDATE_VOLUME_RUN_ID is a short lower-case token");
const PREFIX = `m5cv_${RUN}_`;
const LEDGER = process.env.M5_CANDIDATE_VOLUME_LEDGER;
if (LEDGER !== undefined && (process.env.M5_CANDIDATE_VOLUME_RUN_ID === undefined || path.basename(LEDGER) !== `${RUN}.ledger` || !path.isAbsolute(LEDGER))) {
  throw new Error("M5_CANDIDATE_VOLUME_LEDGER is not this run's ledger");
}
type Cleanup = (drop: () => Promise<void>) => void;
function ownDatabase(cleanup: Cleanup, label: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, PREFIX);
  const name = `${PREFIX}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  return isolatedImportDatabase(URL, label, cleanup, PREFIX, name, (created) => appendFileSync(LEDGER, `CREATED ${created}\n`), `${PREFIX}admin`);
}

const NOW = "2026-12-29T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;
const WORK_TABLES = ["work_assignments", "work_sessions", "work_decisions"] as const;
/** The store's per-row link recheck (postgres-work-import.ts), as the target is sent it. */
const LINK_HOLDS = "SELECT 1 FROM legacy_account_links WHERE principal_id = $1 AND legacy_candidate_id = $2 FOR SHARE";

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
const FIRST_DAY = Date.parse("2024-12-01T00:00:00Z");
const SPAN = 730;
const dayOf = (offset: number) => new Date(FIRST_DAY + offset * 86_400_000).toISOString().slice(0, 10);
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;
/** Ids that sort as they are made: a later row of a day has the larger legacy ref. */
const uuid = (tag: string, n: number) => `${n.toString(16).padStart(8, "0")}-${tag}-4000-8000-000000000000`;
const cidOf = (n: number) => String(10_000 + n);
const mappedStore = (k: number) => String(5001 + k), unmappedStore = (k: number) => String(9001 + k);

interface Legacy { readonly candidate: Row[]; readonly candidate_working_hour: Row[]; readonly candidate_work_log_feedback: Row[]; readonly candidate_working_date: Row[] }
interface Shape {
  readonly candidates: number; readonly unlinked: number; readonly idle: number; readonly bystanders: number;
  readonly stores: number; readonly unmapped: number; readonly heavy: boolean; readonly seed: number;
}
type Counts = Record<string, number>;
/** What the run must do, kept by the generator as it makes each row for a reason. */
interface Expected {
  looked: number; linked: number; people: number; unplaced: number; unplacedUnlinked: number; storesLooked: number; storesMapped: number;
  placements: number;
  sessions: { legacy: number; inserted: number; issues: Counts; refused: Counts };
  decisions: { legacy: number; inserted: number; dayInserted: number; issues: Counts };
  days: { compared: number; notCompared: number; drift: Counts };
  /** Placements per linked person in the order the run writes them (by legacy candidate id), for the per-batch principal locks. */
  placementsPerPerson: number[];
  /** Inserted sessions a rerun may change: ordinary rows of a linked person at a mapped store, with the decisions that then are held. */
  changeable: { ref: string; decisions: number; day: string }[];
  dayDecisions: Map<string, number>;
  heaviest: number;
}

/**
 * The legacy rows, and the book of what the run must do with them. Each candidate works a few stretches, one store
 * each, one after another with a gap; a stretch at an unmapped store still splits the others but is never placed. The
 * current store (legacy `candidate.store_id`) is where the hours end for 80% (an open-ended placement), another store for
 * 10% (unplaced), and a deleted row for the rest. Within a stretch a worked day has one session, or two (8%, and every
 * day for the heavy candidate). Edge rows go only on a linked person's day at a mapped store, never on a stretch's first
 * day (where two stores would leave the day to the store before), so each has one reason and the book stays exact.
 */
function legacy(s: Shape): { rows: Legacy; expected: Expected } {
  const r = random(s.seed);
  const int = (n: number) => Math.floor(r() * n);
  const rows: Legacy = { candidate: [], candidate_working_hour: [], candidate_work_log_feedback: [], candidate_working_date: [] };
  const add = (m: Counts, k: string, n = 1) => { m[k] = (m[k] ?? 0) + n; };
  const e: Expected = {
    looked: 0, linked: 0, people: 0, unplaced: 0, unplacedUnlinked: 0, storesLooked: 0, storesMapped: 0, placements: 0,
    sessions: { legacy: 0, inserted: 0, issues: {}, refused: {} }, decisions: { legacy: 0, inserted: 0, dayInserted: 0, issues: {} },
    days: { compared: 0, notCompared: 0, drift: {} }, placementsPerPerson: [], changeable: [], dayDecisions: new Map(), heaviest: 0,
  };
  let hourN = 1, feedbackN = 1, dayN = 1;
  const stores = new Set<string>();

  const hour = (cid: string, store: string, day: string, from: number, to: number | null, status: number, id = uuid("c0a1", hourN++)): Row => {
    const row: Row = {
      candidate_working_hour_uuid: id, candidate_id: cid, store_id: store, date: day, start_time: `${day} ${clock(from)}`, end_time: to === null ? null : `${day} ${clock(to)}`,
      total_time: to === null ? null : (to - from) * 60, start_location_lat: "29.371200", start_location_long: "47.978100",
      end_location_lat: to === null ? null : "29.371200", end_location_long: to === null ? null : "47.978100", note: null, status, via: "App",
    };
    rows.candidate_working_hour.push(row);
    stores.add(store);
    return row;
  };
  const feedback = (cid: string, store: string, day: string, session: string | null, status: number) => {
    rows.candidate_work_log_feedback.push({ cwlf_uuid: uuid("f0a1", feedbackN++), candidate_id: cid, store_id: store, date: day, candidate_working_hour_uuid: session, status,
      note: r() < 0.2 ? "Synthetic note" : null, reason: status === 2 ? "Synthetic reason" : null, is_public: int(2), rating: r() < 0.5 ? 1 + int(5) : null,
      created_by: 100 + int(50), created_at: `${day} 22:00:00` });
    e.decisions.legacy++;
    stores.add(store);
  };
  const pick = () => { const x = r(); return x < 0.15 ? 0 : x < 0.8 ? 1 : 2; };

  const person = (n: number, linked: boolean, heavy: boolean) => {
    const cid = cidOf(n);
    const stretches: { store: string; mapped: boolean; days: number[] }[] = [];
    let at = heavy ? 0 : int(200), prev = "";
    const k = heavy ? 3 : 2 + int(7);
    for (let i = 0; i < k && at < SPAN - 6; i++) {
      const mapped = heavy || r() >= 0.03;
      const draw = () => mapped ? mappedStore(int(s.stores)) : unmappedStore(int(s.unmapped));
      let store = draw();
      while (store === prev) store = draw();
      prev = store;
      const last = Math.min(at + (heavy ? Math.floor(SPAN / 3) : 5 + int(40)) - 1, SPAN - 1);
      const inner = Array.from({ length: Math.max(0, last - at - 1) }, (_, j) => at + 1 + j).filter(() => heavy || r() < 0.3);
      stretches.push({ store, mapped, days: [at, ...inner, last] });
      at = last + 1 + (heavy ? 0 : 1 + int(20));
    }
    let placements = 0;
    for (const st of stretches) {
      const here = linked && st.mapped;
      if (here) placements++;
      for (const [di, d] of st.days.entries()) {
        const day = dayOf(d);
        const made: { row: Row; seconds: number; status: number; accepted: boolean; ordinary: boolean }[] = [];
        const session = (from: number, to: number, status: number, accepted = true, ordinary = true) => {
          made.push({ row: hour(cid, st.store, day, from, to, status), seconds: (to - from) * 60, status, accepted, ordinary });
        };
        const first = 8 * 60 + int(60);
        session(first, first + 120 + int(150), pick());
        if (heavy || r() < 0.08) { const from = 14 * 60 + int(30); session(from, from + 120 + int(180), pick()); }
        // 2% say a total_time that differs from start to end: imported as is, and reported by the mapper whoever's row it is.
        for (const m of made) if (r() < 0.02) { m.row.total_time = (m.row.total_time as number) + 60; m.ordinary = false; add(e.sessions.issues, "total_time_mismatch"); }
        let edge: "overlap" | "open_session" | "two_stores_one_day" | "duplicate_ref" | undefined;
        if (here && !heavy && di > 0) {
          const x = r();
          if (x < 0.006) edge = "overlap"; else if (x < 0.012) edge = "open_session"; else if (x < 0.018) edge = "two_stores_one_day"; else if (x < 0.021) edge = "duplicate_ref";
        }
        if (edge === "overlap") session(first + 30, first + 90, 1, false, false); // the store refuses the later of two over the same time
        else if (edge === "open_session") hour(cid, st.store, day, 20 * 60, null, 0);
        else if (edge === "two_stores_one_day") {
          let other = mappedStore(int(s.stores));
          while (other === st.store) other = mappedStore(int(s.stores));
          hour(cid, other, day, 20 * 60, 21 * 60, 1);
        } else if (edge === "duplicate_ref") {
          const id = uuid("c0a1", hourN++);
          hour(cid, st.store, day, 20 * 60, 21 * 60, 1, id);
          hour(cid, st.store, day, 21 * 60 + 30, 22 * 60, 1, id);
        }
        if (edge === "overlap") add(e.sessions.refused, "overlap");
        else if (edge === "duplicate_ref") add(e.sessions.issues, "duplicate_ref", 2);
        else if (edge) add(e.sessions.issues, edge);
        if (!linked) add(e.sessions.issues, "no_person", made.length);
        else if (!st.mapped) add(e.sessions.issues, "no_store", made.length);
        else e.sessions.inserted += made.filter((m) => m.accepted).length;

        // Session feedback, with the session's own status, on half of the decided sessions and 5% of pending ones.
        const decisionsOn = new Map<string, number>();
        for (const m of made) {
          if (r() >= (m.status === 0 ? 0.05 : 0.5)) continue;
          feedback(cid, st.store, day, m.row.candidate_working_hour_uuid as string, m.status);
          if (m.status === 0) add(e.decisions.issues, "pending_feedback");
          else if (!linked) add(e.decisions.issues, "no_person");
          else if (!st.mapped) add(e.decisions.issues, "no_store");
          else if (!m.accepted) add(e.decisions.issues, "session_not_accepted");
          else { e.decisions.inserted++; decisionsOn.set(m.row.candidate_working_hour_uuid as string, 1); }
        }
        // Day feedback on 6% of days whose sessions are all decided; a day the run did not accept whole is reported.
        if (made.every((m) => m.status !== 0) && r() < 0.06) {
          feedback(cid, st.store, day, null, made[0]!.status);
          if (!linked) add(e.decisions.issues, "no_person");
          else if (!st.mapped) add(e.decisions.issues, "no_store");
          else if (edge === "overlap" || edge === "open_session" || edge === "duplicate_ref") add(e.decisions.issues, "day_not_accepted");
          else { e.decisions.inserted++; e.decisions.dayInserted++; e.dayDecisions.set(`${cid}|${day}`, 1); }
        }
        if (here && !edge) for (const m of made) if (m.ordinary) e.changeable.push({ ref: `cwh:${m.row.candidate_working_hour_uuid as string}`, decisions: decisionsOn.get(m.row.candidate_working_hour_uuid as string) ?? 0, day: `${cid}|${day}` });
        // Legacy's day totals: the closed sessions of the day it kept (the later of an overlapping pair never counted), and
        // a few days whose total legacy got wrong.
        const kept = made.filter((m) => m.accepted);
        const drift = here && r() < 0.003 ? 60 : 0;
        const count = (st2: number) => kept.filter((m) => m.status === st2).length;
        rows.candidate_working_date.push({ cwd_uuid: uuid("d0a1", dayN++), candidate_id: cid, store_id: st.store, date: day,
          total_time: kept.reduce((a, m) => a + m.seconds, 0) + drift, total_approved: count(1), total_pending: count(0), total_rejected: count(2) });
        if (here) e.days.compared++; else e.days.notCompared++;
        if (drift) add(e.days.drift, "total_time");
      }
    }
    // Every hour row is a legacy session ref; the duplicate pair is one.
    const tail = stretches[stretches.length - 1]!;
    const roll = r();
    let current: { store: string; deleted: boolean };
    if (roll < 0.8) current = { store: tail.store, deleted: false };
    else if (roll < 0.9) { let other = mappedStore(int(s.stores)); while (other === tail.store) other = mappedStore(int(s.stores)); current = { store: other, deleted: false }; }
    else current = { store: tail.store, deleted: true };
    rows.candidate.push({ candidate_id: cid, store_id: current.store, deleted: current.deleted ? 1 : 0 });
    stores.add(current.store);
    if (linked) {
      e.linked++;
      if (placements) e.people++;
      // Open-ended only where the hours end, at a mapped store; any other live current store is unplaced.
      if (!current.deleted && !(current.store === tail.store && tail.mapped)) e.unplaced++;
      e.placements += placements;
      e.placementsPerPerson.push(placements);
    } else if (!current.deleted) e.unplacedUnlinked++;
    e.looked++;
  };

  // Linked people first, then the unlinked, then the idle; ids sort as numbers do (all five digits).
  for (let n = 1; n <= s.candidates; n++) person(n, true, s.heavy && n === 1);
  for (let n = s.candidates + 1; n <= s.candidates + s.unlinked; n++) person(n, false, false);
  for (let n = s.candidates + s.unlinked + 1; n <= s.candidates + s.unlinked + s.idle; n++) {
    // Linked, at a store now, with no hours: legacy has no start date, so the person is reported, never placed.
    const store = mappedStore(int(s.stores));
    rows.candidate.push({ candidate_id: cidOf(n), store_id: store, deleted: 0 });
    stores.add(store);
    e.looked++; e.linked++; e.unplaced++; e.placementsPerPerson.push(0);
  }
  e.sessions.legacy = new Set(rows.candidate_working_hour.map((h) => h.candidate_working_hour_uuid)).size;
  e.storesLooked = stores.size;
  e.storesMapped = [...stores].filter((x) => Number(x) < 9000).length;
  e.heaviest = s.heavy ? 1 : 0;
  return { rows, expected: e };
}

/** Every statement the target's clients send while a run is captured, with its values, and the backends that sent them. */
interface Sent { readonly text: string; readonly values: readonly unknown[]; readonly pid?: number }
let capture: Sent[] | undefined, sessions: Set<number> | undefined;
/** A hook run before a statement reaches the server (the lock test's probes). */
let before: ((sent: Sent) => Promise<void>) | undefined, afterSent: ((sent: Sent) => Promise<void>) | undefined;
const originalQuery = pg.Client.prototype.query;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(pg.Client.prototype as any).query = function (this: pg.Client & { processID?: number }, config: unknown, ...rest: unknown[]) {
  const text = typeof config === "string" ? config : (config as { text?: string } | null)?.text ?? "";
  const values = (typeof config === "object" && config !== null && Array.isArray((config as { values?: unknown[] }).values) ? (config as { values: unknown[] }).values
    : Array.isArray(rest[0]) ? rest[0] : []) as unknown[];
  if (capture) capture.push({ text, values });
  if (sessions && typeof this.processID === "number") sessions.add(this.processID);
  const send = () => (originalQuery as (...a: unknown[]) => unknown).call(this, config, ...rest);
  const pre = before, post = afterSent;
  if (!pre && !post || typeof rest[rest.length - 1] === "function") return send();
  return (async () => {
    if (pre) await pre({ text, values, pid: this.processID });
    const result = await (send() as Promise<unknown>);
    if (post) await post({ text, values, pid: this.processID });
    return result;
  })();
};

interface RunResult { exit: number; receipt: M4Receipt; ms: number; heapMb: number; statements: Sent[]; reads: string[]; backends: number[] }
interface World {
  readonly db: IsolatedImportDatabase; readonly person: (n: number) => string;
  readonly run: (rows?: Legacy) => Promise<RunResult>;
}
/**
 * A database with the operator, companies and their mapped stores, linked people (and bystanders linked with no legacy
 * rows), a staging marker and the CLI's deps. `analyze` analyzes every table once set up, the empty work tables too.
 */
async function world(cleanup: Cleanup, label: string, s: Shape, rows: Legacy, analyze: boolean): Promise<World> {
  const db = await ownDatabase(cleanup, label);
  const { pool } = db;
  const operator = "m5cv-operator", org = (k: number) => `m5cv-org-${k}`, person = (n: number) => `m5cv-person-${n}`;
  const orgs = Math.max(1, Math.floor(s.stores / 5));
  await pool.query("INSERT INTO organizations (id, name) SELECT unnest($1::text[]), 'Synthetic company'", [[operator, ...Array.from({ length: orgs }, (_, k) => org(k))]]);
  const stores = Array.from({ length: s.stores }, (_, k) => ({ legacy: mappedStore(k), id: randomUUID(), org: org(k % orgs) }));
  await pool.query(`INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) SELECT id, o, 'Synthetic store', $3, $3 FROM unnest($1::uuid[], $2::text[]) AS s(id, o)`,
    [stores.map((x) => x.id), stores.map((x) => x.org), "a".repeat(64)]);
  await pool.query(`INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest)
    SELECT 'store', l, 'store', p, 'imported', $3 FROM unnest($1::text[], $2::text[]) AS m(l, p)`, [stores.map((x) => x.legacy), stores.map((x) => x.id), "b".repeat(64)]);
  // The people with hours and the idle ones are linked to their candidate; the bystanders to candidates legacy has no rows for.
  const linked = [...Array.from({ length: s.candidates }, (_, i) => i + 1), ...Array.from({ length: s.idle }, (_, i) => s.candidates + s.unlinked + 1 + i),
    ...Array.from({ length: s.bystanders }, (_, i) => 50_000 + i)];
  await pool.query("INSERT INTO principals (id) SELECT unnest($1::text[])", [linked.map(person)]);
  await pool.query(`INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) SELECT p, c, $3, 'staff' FROM unnest($1::text[], $2::text[]) AS l(p, c)`,
    [linked.map(person), linked.map((n) => n >= 50_000 ? String(100_000 + n) : cidOf(n)), "c".repeat(64)]);
  // Autovacuum is off on the work tables, so no analyze lands mid-run and replans the store's statements: every run
  // here plans as a run that outpaces autovacuum would, the same each time.
  for (const table of WORK_TABLES) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  if (analyze) await pool.query("ANALYZE");
  else for (const t of ["organizations", "organization_stores", "legacy_id_maps", "principals", "legacy_account_links"]) await pool.query(`ANALYZE ${t}`);

  const dir = mkdtempSync(path.join(tmpdir(), `m5cv-${RUN}-`));
  cleanup(async () => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-29T01:00:00.000Z", finishedAt: "2026-12-29T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: rows.candidate.length } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  const run = async (source = rows): Promise<RunResult> => {
    const reads: string[] = [];
    const deps: CliDeps = {
      env: { ...env, M4_INVOCATION: randomUUID() },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        reads.push(q);
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        const table = source[/FROM `([a-z_]+)`$/.exec(q)![1]! as keyof Legacy];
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
    let exit: number, statements: Sent[] = [];
    try { exit = await main(["candidatework"], deps); } finally { statements = capture ?? []; capture = undefined; sessions = undefined; }
    const ms = performance.now() - started, heapMb = (process.memoryUsage().heapUsed - heap) / 2 ** 20;
    const receipt = JSON.parse(readFileSync(path.join(dir, "out", `${deps.env.M4_INVOCATION}.candidatework.receipt.json`), "utf8")) as M4Receipt;
    return { exit, receipt, ms, heapMb, statements, reads, backends: [...ran] };
  };
  return { db, person, run };
}

/**
 * Sequential and index scans of the work tables and the links so far, and the rows sequential scans read, from the
 * database's own statistics. A backend flushes its counts when it exits, and the CLI releases its sessions without
 * waiting for that, so this first waits, bounded, until every backend the run used has gone. The counts are only real
 * when the server counts at all, so track_counts must be on.
 */
async function scans(url: string, backends: readonly number[]) {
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
    const { rows } = await client.query<{ relname: string; seq_scan: string; seq_tup_read: string; idx_scan: string; idx_tup_fetch: string }>(
      `SELECT relname, seq_scan::text, seq_tup_read::text, coalesce(idx_scan, 0)::text AS idx_scan, coalesce(idx_tup_fetch, 0)::text AS idx_tup_fetch FROM pg_stat_user_tables
        WHERE relname IN ('work_assignments', 'work_sessions', 'work_decisions', 'legacy_account_links') ORDER BY relname`);
    return Object.fromEntries(rows.map((r) => [r.relname, { seq: Number(r.seq_scan), seqRows: Number(r.seq_tup_read), idx: Number(r.idx_scan), idxRows: Number(r.idx_tup_fetch) }]));
  } finally { await client.end(); }
}

const VOLUME: Shape = { candidates: 3_000, unlinked: 100, idle: 30, bystanders: 20_000, stores: 300, unmapped: 10, heavy: true, seed: 20261229 };
const SMALL: Shape = { candidates: 30, unlinked: 3, idle: 2, bystanders: 20, stores: 6, unmapped: 2, heavy: false, seed: 7 };
const drops: (() => Promise<void>)[] = [];
after(async () => { for (const drop of drops.reverse()) await drop(); });
let fixture: ReturnType<typeof legacy> | undefined;
const volumeRows = () => (fixture ??= legacy(VOLUME));

/** Per statement text, how many times the run sent it. */
const shapes = (statements: readonly Sent[]) => statements.reduce((m, s) => m.set(s.text, (m.get(s.text) ?? 0) + 1), new Map<string, number>());
const first = (text: string) => text.trim().split("\n")[0]!.trim();
const batches = (n: number) => Math.ceil(n / M5_CANDIDATE_BATCH);
/** Distinct people per placement batch, summed: the principal locks the placement batches take. */
function principalLocks(perPerson: readonly number[]): number {
  let locks = 0, inBatch = 0;
  for (const n of perPerson) {
    let left = n;
    while (left > 0) {
      if (inBatch === M5_CANDIDATE_BATCH) inBatch = 0;
      const take = Math.min(left, M5_CANDIDATE_BATCH - inBatch);
      locks++; inBatch += take; left -= take;
    }
  }
  return locks;
}

/**
 * The statements of a run, by what drives them: per row of each kind, per batch, and the rest. A statement the store
 * sends per row or per batch is counted against the book; what is left must be one fixed set, the same at both sizes.
 */
function account(statements: readonly Sent[], e: Expected) {
  const P = e.placements, overlaps = e.sessions.refused.overlap ?? 0, S = e.sessions.inserted + overlaps, D = e.decisions.inserted, DAY = e.decisions.dayInserted;
  const batchCount = batches(P) + batches(S) + batches(D);
  const is = (t: string) => (q: string) => q === t;
  const starts = (t: string) => (q: string) => first(q).startsWith(t);
  const kinds: [string, (q: string) => boolean, number][] = [
    ["row savepoint", is("SAVEPOINT work_import_row"), P + S + D],
    ["row release", is("RELEASE SAVEPOINT work_import_row"), P + S + D],
    ["row rollback (the refused overlap)", is("ROLLBACK TO SAVEPOINT work_import_row"), overlaps],
    // Each write runs in a savepoint of its own too (guarded), so a refused one leaves the row's savepoint usable.
    ["write savepoint", is("SAVEPOINT work_write"), P + S + D],
    ["write release", is("RELEASE SAVEPOINT work_write"), P + S + D],
    ["write rollback (the refused overlap)", is("ROLLBACK TO SAVEPOINT work_write"), overlaps],
    ["link recheck FOR SHARE", is(LINK_HOLDS), P + S + D],
    ["placement held check", starts("SELECT id, legacy_digest, to_char(end_date"), P],
    ["placement pause check", starts("SELECT 1 FROM account_pauses"), P],
    ["placement insert", starts("INSERT INTO work_assignments"), P],
    ["session owner", starts("SELECT person_principal_id FROM work_assignments"), S],
    ["session held check", starts("SELECT legacy_digest FROM work_sessions"), S],
    ["session placement", starts("SELECT id, person_principal_id, org_id, store_id FROM work_assignments"), S],
    ["session insert", starts("INSERT INTO work_sessions"), S],
    ["decision day check", starts("SELECT legacy_ref FROM work_sessions WHERE source = 'import' AND person_principal_id = $1"), DAY],
    ["decision held check", starts("SELECT legacy_digest, session_ids"), D],
    ["decision store check", starts("SELECT 1 FROM organization_stores"), D],
    ["decision sessions", starts("SELECT id FROM work_sessions"), D],
    ["decision insert", starts("INSERT INTO work_decisions"), D],
    // Per batch: its transaction, its ref locks, its people's principal locks (placements only), the relink (decisions only).
    ["batch begin", is("BEGIN"), batchCount],
    ["batch plan mode", is("SET LOCAL plan_cache_mode = force_custom_plan"), batchCount],
    // and one more: the hour totals read runs in a read-only transaction of its own.
    ["batch commit", is("COMMIT"), batchCount + 1],
    ["batch ref locks", starts("SELECT pg_advisory_xact_lock(k)"), batchCount],
    ["principal locks, one per person per placement batch", is("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))"), principalLocks(e.placementsPerPerson)],
    ["decision relink", starts("WITH pick AS"), batches(D)],
    // Every checkout of the writer session first proves it still holds the writer lock: once per batch, and once for
    // each of the run's eight reads and checks on that session (reconciling three tables, the day and hour totals, and
    // the holds between them).
    ["writer fence", is(WRITER_FENCE_SQL), batchCount + 8],
  ];
  const per = kinds.map(([name, match, want]) => [name, statements.filter((q) => match(q.text)).length, want] as const);
  const rest = statements.filter((q) => !kinds.some(([, match]) => match(q.text)));
  return { per, rest: rest.length, restShapes: shapes(rest) };
}

/** The work tables of a world built without `analyze` have never been analyzed, by hand or by autovacuum. */
async function neverAnalyzed(w: World) {
  const { rows: stats } = await w.db.pool.query<{ n: number }>(
    "SELECT (coalesce(analyze_count, 0) + coalesce(autoanalyze_count, 0))::int AS n FROM pg_stat_user_tables WHERE relname = ANY($1::text[]) ORDER BY relname", [[...WORK_TABLES]]);
  assert.deepEqual(stats.map((x) => x.n), [0, 0, 0], "the work tables were never analyzed before the run");
}

/** The receipt's per table counts the book predicts, for the first run. */
function firstRunTables(e: Expected) {
  const sessionsSkipped = e.sessions.legacy - e.sessions.inserted;
  return {
    work_assignments: { legacy: e.placements, inserted: e.placements, unchanged: 0, updated: 0, conflicts: 0, refused: {}, issues: {}, imported: e.placements,
      covered: e.placements, verified: e.placements, missing: 0, skipped: 0, extra: 0, held: 0, unaccounted: 0, clean: true },
    work_sessions: { legacy: e.sessions.legacy, inserted: e.sessions.inserted, unchanged: 0, updated: 0, conflicts: 0, refused: e.sessions.refused, issues: e.sessions.issues,
      imported: e.sessions.inserted, covered: e.sessions.inserted, verified: e.sessions.inserted, missing: 0, skipped: sessionsSkipped, extra: 0, held: 0, unaccounted: 0, clean: sessionsSkipped === 0 },
    work_decisions: { legacy: e.decisions.legacy, inserted: e.decisions.inserted, unchanged: 0, updated: 0, conflicts: 0, refused: {}, issues: e.decisions.issues,
      imported: e.decisions.inserted, covered: e.decisions.inserted, verified: e.decisions.inserted, missing: 0, skipped: e.decisions.legacy - e.decisions.inserted, extra: 0, held: 0, unaccounted: 0,
      clean: e.decisions.legacy === e.decisions.inserted },
  };
}
const sorted = (c: Counts) => Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));
const normalize = (tables: Record<string, Record<string, unknown>>) => Object.fromEntries(Object.entries(tables).map(([t, c]) =>
  [t, { ...c, refused: sorted(c.refused as Counts), issues: sorted(c.issues as Counts) }]));

/** The first run against the book: the receipt, the stored rows, and every statement accounted for. */
async function checkFirstRun(w: World, rows: Legacy, e: Expected, r: RunResult) {
  const c = r.receipt.candidateWork!;
  assert.deepEqual([r.exit, r.receipt.status, c.complete, c.clean], [0, "ok", true, false],
    "the run completes: every row it did not write is named by a code (so the tables are not clean), none is missing, extra or held");
  assert.deepEqual(c.candidates, { looked: e.looked, linked: e.linked, people: e.people, unplaced: e.unplaced, unplacedUnlinked: e.unplacedUnlinked },
    "candidates looked up, linked, placed and unplaced are the book's");
  assert.deepEqual(c.stores, { looked: e.storesLooked, mapped: e.storesMapped }, "stores looked up and mapped are the book's");
  assert.deepEqual(normalize(c.tables as never), normalize(firstRunTables(e) as never), "per table: written, reported per code, refused and reconciled as the book says");
  assert.deepEqual(c.days, { compared: e.days.compared, notCompared: e.days.notCompared, drift: e.days.drift, clean: Object.keys(e.days.drift).length === 0 },
    "legacy's day totals drift only where the fixture made them drift");
  assert.deepEqual([c.legacyTotals.unexplained, c.legacyTotals.unreadable, c.legacyTotals.unusable], [0, 0, 0], "legacy's own hour totals leave nothing unexplained or unreadable");
  const { rows: [stored] } = await w.db.pool.query<{ a: number; s: number; d: number; open: number }>(`SELECT (SELECT count(*)::int FROM work_assignments) AS a,
    (SELECT count(*)::int FROM work_sessions) AS s, (SELECT count(*)::int FROM work_decisions) AS d, (SELECT count(*)::int FROM work_assignments WHERE end_date IS NULL) AS open`);
  assert.deepEqual([stored!.a, stored!.s, stored!.d], [e.placements, e.sessions.inserted, e.decisions.inserted], "the work tables hold exactly the rows the book says were written");
  assert.ok(stored!.open > 0 && stored!.open <= e.people, "current stores where the hours end are open-ended placements");
  void rows;
}

test("M5_CANDIDATE_VOLUME_RUN at legacy volume the candidate hours run does what the fixture's book says, every statement is accounted for, and a replay and a held rerun write nothing", async (t) => {
  const { rows, expected: e } = volumeRows();
  assert.ok(rows.candidate_working_hour.length >= 150_000 && e.placements >= 14_000 && e.looked >= 3_000, `legacy scale or above (${rows.candidate_working_hour.length} hour rows, ${e.placements} placements)`);
  assert.ok(Object.values(e.sessions.issues).every((n) => n >= 20) && (e.sessions.refused.overlap ?? 0) >= 20 && Object.values(e.decisions.issues).every((n) => n >= 20),
    `the fixture holds every edge many times (${JSON.stringify({ sessions: e.sessions, decisions: e.decisions.issues })})`);
  const w = await world((d) => drops.push(d), "volume", VOLUME, rows, false);
  await neverAnalyzed(w);
  const r = await w.run();
  await checkFirstRun(w, rows, e, r);

  const sc = await scans(w.db.url, r.backends);
  // Positive control: the writer's counts are in. Every placement and session looked its own ref up by key.
  assert.ok(sc.work_assignments!.idx >= e.placements + e.sessions.inserted, `the writer's scan counts are flushed (${JSON.stringify(sc.work_assignments)})`);
  // No work table is rescanned per row: a few scans while a table is small are fine, a count that grows with rows times rows is not.
  for (const [table, rowsOf] of [["work_assignments", e.placements], ["work_sessions", e.sessions.inserted], ["work_decisions", e.decisions.inserted]] as const) {
    assert.ok(sc[table]!.seqRows < 20 * rowsOf, `${table} is not rescanned per row (${sc[table]!.seqRows} rows read by sequential scans for ${rowsOf} rows)`);
  }
  assert.ok(sc.legacy_account_links!.seqRows < 5 * (VOLUME.candidates + VOLUME.idle + VOLUME.bystanders), `the links are never scanned per row (${JSON.stringify(sc.legacy_account_links)})`);

  // Statements: each per-row and per-batch statement is sent as often as the book says, and the rest is one fixed set,
  // the same texts and counts at 30 candidates as at volume.
  const big = account(r.statements, e);
  for (const [name, n, want] of big.per) assert.equal(n, want, `${name}: sent once per what drives it`);
  const small = legacy(SMALL);
  const sw = await world((d) => t.after(d), "small", SMALL, small.rows, false);
  const sr = await sw.run();
  await checkFirstRun(sw, small.rows, small.expected, sr);
  const little = account(sr.statements, small.expected);
  for (const [name, n, want] of little.per) assert.equal(n, want, `small run, ${name}: sent once per what drives it`);
  const differs = [...new Set([...big.restShapes.keys(), ...little.restShapes.keys()])].filter((q) => big.restShapes.get(q) !== little.restShapes.get(q))
    .map((q) => `${first(q).slice(0, 80)}: ${little.restShapes.get(q) ?? 0} small, ${big.restShapes.get(q) ?? 0} volume`);
  assert.deepEqual(differs, [], "everything else is one fixed set of statements, the same at both sizes");
  assert.equal(r.reads.length, sr.reads.length, "the legacy copy is read the same number of times at both sizes");

  // Links: the plan reads every looked-up link in one statement; each row rereads its person's link through a unique index.
  assert.equal(r.statements.filter((q) => q.text === CANDIDATE_LINK_SQL).length, 1, "the plan's link read is one statement");
  const linkPlan = await explainScans(w.db.pool, CANDIDATE_LINK_SQL, [rows.candidate.map((x) => String(x.candidate_id))]);
  const onePlan = await explainScans(w.db.pool, CANDIDATE_LINK_SQL, [[cidOf(1)]]);
  const holdPlan = await explainScans(w.db.pool, LINK_HOLDS, [w.person(1), cidOf(1)]);
  assert.ok(onePlan.some((x) => x.includes("legacy_account_links_legacy_candidate_id_key")), `one id is read through the legacy candidate index (${onePlan.join("; ")})`);
  // Either key names the one link: the planner may take the primary key or the legacy candidate's unique index.
  assert.ok(holdPlan.length === 1 && /^Index Scan on legacy_account_links using legacy_account_links_(pkey|legacy_candidate_id_key)$/.test(holdPlan[0]!),
    `the recheck reads the one link through a unique index (${holdPlan.join("; ")})`);

  // A replay finds every row unchanged and changes nothing: the work tables are the same, row for row. The only writes it
  // sends are the overlapping sessions the first run refused, tried again and refused again, each rolled back alone.
  const digest = async () => (await w.db.pool.query<{ t: string; n: number; d: string }>(WORK_TABLES.map((t) =>
    `SELECT '${t}' AS t, count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d FROM ${t} x`).join(" UNION ALL ") + " ORDER BY 1")).rows;
  const stored = await digest();
  const replay = await w.run();
  const rw = replay.receipt.candidateWork!;
  assert.deepEqual([replay.exit, replay.receipt.status, rw.complete], [0, "ok", true], "the replay completes");
  assert.deepEqual([rw.days, rw.legacyTotals], [r.receipt.candidateWork!.days, r.receipt.candidateWork!.legacyTotals], "and compares the same day and hour totals as the first run");
  const rc = rw.tables;
  assert.deepEqual([rc.work_assignments.unchanged, rc.work_sessions.unchanged, rc.work_decisions.unchanged, rc.work_assignments.inserted + rc.work_sessions.inserted + rc.work_decisions.inserted, rc.work_sessions.refused],
    [e.placements, e.sessions.inserted, e.decisions.inserted, 0, e.sessions.refused], "a replay finds every written row unchanged, and refuses the same overlaps again");
  const writes = (s: readonly Sent[]) => s.filter((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q.text) || /^\s*WITH\b[\s\S]*\bUPDATE\b/i.test(q.text))
    .filter((q) => !/legacy_import_(target|runs?|last_write)/.test(q.text)).map((q) => first(q.text).split("(")[0]!.trim());
  const tally = (xs: string[]) => xs.reduce<Counts>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});
  const retried = { "INSERT INTO work_sessions": e.sessions.refused.overlap ?? 0, "WITH pick AS": batches(e.decisions.inserted) };
  assert.deepEqual(tally(writes(replay.statements)), retried, "its only writes are the refused overlaps tried again, and each decision batch's relink");
  assert.deepEqual(await digest(), stored, "and the work tables are unchanged, row for row (the relinks changed no session)");

  // A rerun after legacy changed 25 hour rows the run wrote: each is a conflict, held, never overwritten, and so is
  // every decision on it or on its day; nothing changes.
  const r2 = random(5);
  const changed = new Set<string>();
  while (changed.size < 25) changed.add(e.changeable[Math.floor(r2() * e.changeable.length)]!.ref);
  const changedRows: Legacy = { ...rows, candidate_working_hour: rows.candidate_working_hour.map((h) => changed.has(`cwh:${h.candidate_working_hour_uuid as string}`) ? { ...h, start_location_lat: "29.371300" } : h) };
  const heldDecisions = e.changeable.filter((x) => changed.has(x.ref)).reduce((a, x) => a + x.decisions, 0)
    + new Set(e.changeable.filter((x) => changed.has(x.ref) && e.dayDecisions.has(x.day)).map((x) => x.day)).size;
  const rerun = await w.run(changedRows);
  const hc = rerun.receipt.candidateWork!.tables;
  assert.deepEqual([hc.work_sessions.conflicts, hc.work_sessions.held, hc.work_decisions.held, hc.work_assignments.held], [25, 25, heldDecisions, 0],
    "exactly the changed rows are held as conflicts, with the decisions on them and on their days");
  const relinks = tally(writes(rerun.statements))["WITH pick AS"] ?? 0;
  assert.deepEqual(tally(writes(rerun.statements)), { "INSERT INTO work_sessions": e.sessions.refused.overlap ?? 0, ...(relinks ? { "WITH pick AS": relinks } : {}) },
    "the rerun's only writes are the refused overlaps tried again, and the relinks");
  assert.deepEqual(await digest(), stored, "and the work tables are still unchanged, row for row");
  assert.notEqual(rerun.exit, 0, "a rerun with held rows never completes");

  t.diagnostic(`candidatework at volume: ${rows.candidate_working_hour.length} hour rows, ${rows.candidate_work_log_feedback.length} feedback rows, ${rows.candidate_working_date.length} day rows; ` +
    `wrote ${e.placements} placements, ${e.sessions.inserted} sessions, ${e.decisions.inserted} decisions; first run ${r.ms.toFixed(0)} ms, ${r.statements.length} statements ` +
    `(${big.rest} fixed), heap +${r.heapMb.toFixed(0)} MB; scans ${JSON.stringify(sc)}; plan link read for ${rows.candidate.length} ids: ${linkPlan.join("; ")}; ` +
    `replay ${replay.ms.toFixed(0)} ms, ${replay.statements.length} statements; held rerun ${rerun.ms.toFixed(0)} ms; small run ${sr.ms.toFixed(0)} ms, ${sr.statements.length} statements`);
});

interface PlanNode { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; Plans?: PlanNode[] }
/** The scans a statement's plan makes. */
async function explainScans(pool: IsolatedImportDatabase["pool"], text: string, values: unknown[]) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (FORMAT JSON) ${text}`, values);
    const out: string[] = [];
    const walk = (n: PlanNode) => {
      if (n["Relation Name"] || n["Index Name"]) out.push(`${n["Node Type"]}${n["Relation Name"] ? ` on ${n["Relation Name"]}` : ""}${n["Index Name"] ? ` using ${n["Index Name"]}` : ""}`);
      for (const c of n.Plans ?? []) walk(c);
    };
    walk(row!["QUERY PLAN"][0].Plan);
    return out;
  } finally { await client.query("ROLLBACK"); client.release(); }
}

test("M5_CANDIDATE_VOLUME_ANALYZED_EMPTY with the work tables analyzed while empty, the store's checks never rescan the rows written so far", async (t) => {
  // A third of the volume: enough that a check scanning every earlier row reads far past the bound, small enough that
  // the run is short once each check reads by key.
  const shape: Shape = { candidates: 1_000, unlinked: 30, idle: 10, bystanders: 5_000, stores: 100, unmapped: 4, heavy: true, seed: 20261230 };
  const { rows, expected: e } = legacy(shape);
  const w = await world((d) => t.after(d), "analyzed", shape, rows, true);
  const { rows: stats } = await w.db.pool.query<{ n: number; tuples: number }>(
    "SELECT (coalesce(s.analyze_count, 0))::int AS n, c.reltuples::int AS tuples FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.relname = ANY($1::text[]) ORDER BY s.relname", [[...WORK_TABLES]]);
  assert.deepEqual(stats, [{ n: 1, tuples: 0 }, { n: 1, tuples: 0 }, { n: 1, tuples: 0 }], "the work tables were analyzed once, while empty");
  const r = await w.run();
  await checkFirstRun(w, rows, e, r);
  const sc = await scans(w.db.url, r.backends);
  assert.ok(sc.work_assignments!.idx >= e.placements + e.sessions.inserted, `the writer's scan counts are flushed (${JSON.stringify(sc.work_assignments)})`);
  // On a cached generic plan each trigger check scans every row written so far: 105.6 M rows for 14,531 placements at volume.
  for (const [table, rowsOf] of [["work_assignments", e.placements], ["work_sessions", e.sessions.inserted], ["work_decisions", e.decisions.inserted]] as const) {
    assert.ok(sc[table]!.seqRows < 20 * rowsOf, `${table} is not rescanned per row (${sc[table]!.seqRows} rows read by sequential scans for ${rowsOf} rows)`);
  }
  t.diagnostic(`analyzed while empty: ${e.placements} placements, ${e.sessions.inserted} sessions; first run ${r.ms.toFixed(0)} ms; scans ${JSON.stringify(sc)}`);
});

test("M5_CANDIDATE_VOLUME_LOCKS a staff unlink waits for the batch that reread the person's link, and only for that batch", async (t) => {
  const shape: Shape = { candidates: 400, unlinked: 5, idle: 2, bystanders: 50, stores: 40, unmapped: 2, heavy: false, seed: 11 };
  const { rows, expected: e } = legacy(shape);
  assert.ok(e.sessions.inserted > 3 * M5_CANDIDATE_BATCH, "several session batches");
  const w = await world((d) => t.after(d), "locks", shape, rows, false);
  const probe = new pg.Client({ connectionString: w.db.url });
  probe.on("error", () => undefined);
  await probe.connect();
  // An unlink as staff would send it, tried with a short lock timeout and always rolled back.
  const unlink = async (principal: string): Promise<"waits" | "goes"> => {
    await probe.query("BEGIN");
    try {
      await probe.query("SET LOCAL lock_timeout = '300ms'");
      await probe.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principal]);
      return "goes";
    } catch (error) {
      if ((error as { code?: string }).code === "55P03") return "waits";
      throw error;
    } finally { await probe.query("ROLLBACK"); }
  };
  // The person of a session row in the run's second session batch, not that batch's first row.
  const target = w.person(Number(rows.candidate_working_hour.filter((h) => Number(h.candidate_id) <= 10_000 + shape.candidates)[650]!.candidate_id) - 10_000);
  const seen: { at: string; result: string }[] = [];
  let sessionsStarted = false, armed = false, probing = false, writer: number | undefined, subxacts: { count: number; overflowed: boolean } | undefined;
  afterSent = async (sent) => {
    if (probing) return;
    if (first(sent.text).startsWith("INSERT INTO work_sessions")) sessionsStarted = true;
    if (sessionsStarted && !armed && seen.length === 0 && sent.text === LINK_HOLDS && sent.values[0] === target) {
      probing = true;
      try { seen.push({ at: "after its link recheck, batch open", result: await unlink(target) }); armed = true; writer = sent.pid; } finally { probing = false; }
    } else if (armed && sent.text === "COMMIT" && sent.pid === writer) {
      probing = true;
      try { seen.push({ at: "after that batch commits", result: await unlink(target) }); armed = false; } finally { probing = false; }
    }
  };
  before = async (sent) => {
    if (probing || !armed || sent.text !== "COMMIT" || sent.pid !== writer) return;
    probing = true;
    try {
      seen.push({ at: "at that batch's commit", result: await unlink(target) });
      const { rows: [x] } = await probe.query<{ subxact_count: number; subxact_overflowed: boolean }>(`SELECT s.subxact_count, s.subxact_overflowed
        FROM pg_stat_get_backend_idset() AS b(id), pg_stat_get_backend_subxact(b.id) AS s WHERE pg_stat_get_backend_pid(b.id) = $1`, [writer]);
      subxacts = x ? { count: x.subxact_count, overflowed: x.subxact_overflowed } : undefined;
    } finally { probing = false; }
  };
  let r: RunResult;
  try { r = await w.run(); } finally { before = undefined; afterSent = undefined; await probe.end(); }
  await checkFirstRun(w, rows, e, r);
  assert.deepEqual(seen.map((x) => [x.at, x.result]), [
    ["after its link recheck, batch open", "waits"],
    ["at that batch's commit", "waits"],
    ["after that batch commits", "goes"],
  ], "the unlink waits from the person's recheck to the end of that batch, and no longer");
  t.diagnostic(`lock hold per batch of ${M5_CANDIDATE_BATCH} rows; writer subtransactions open at the batch's commit: ${JSON.stringify(subxacts)}`);
});
