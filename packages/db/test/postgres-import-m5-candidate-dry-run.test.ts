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

// M-5 candidate hours through the operator CLI (`candidatework`): legacy candidates' placements, work
// sessions, employer decisions and day totals, on synthetic rows shaped like the legacy `candidate`,
// `candidate_working_hour`, `candidate_work_log_feedback` and `candidate_working_date` tables, into the
// work lane's tables of a migrated test database. A candidate resolves only through the link its person
// made (legacy_account_links) and a store only through the M-4 id map; everything else is counted by
// reason. The run writes the planned rows, checks legacy day totals against the stored sessions, changes
// no other enumerated public table, a replay leaves their counts and digests unchanged, and a changed session is held as a conflict, never
// overwritten. Receipts carry counts and codes only: no person, store, company, legacy ref, place or time.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and proven fresh
// before any write, used by the test and every CLI connection, and dropped afterwards, so the tables it
// compares whole are its own. The file is named postgres-* so test:db also runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-10T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const WORK = ["public.work_assignments", "public.work_decisions", "public.work_sessions"];
const SOURCES = ["candidate", "candidate_working_hour", "candidate_work_log_feedback", "candidate_working_date"] as const;
type Row = Record<string, unknown>;

const CAND = "1001", GHOST = "1002", STORE = "501", UNMAPPED = "502";
const H1 = "c0a11011-0000-4000-8000-000000000001", H2 = "c0a11011-0000-4000-8000-000000000002", H3 = "c0a11011-0000-4000-8000-000000000003", H4 = "c0a11011-0000-4000-8000-000000000004";
const F1 = "f0a11011-0000-4000-8000-000000000001", D2 = "f0a11011-0000-4000-8000-000000000002";
const W1 = "d0a11011-0000-4000-8000-000000000001", W2 = "d0a11011-0000-4000-8000-000000000002", W3 = "d0a11011-0000-4000-8000-000000000003";
const REASON = "Synthetic late reason";

const hour = (uuid: string, candidate: string, store: string, day: string, status: number): Row => ({
  candidate_working_hour_uuid: uuid, candidate_id: candidate, store_id: store, date: day, start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`,
  total_time: 3600, start_location_lat: "29.3712", start_location_long: "47.9781", end_location_lat: "29.3712", end_location_long: "47.9781", note: null, status, via: "App",
});
/**
 * Candidate 1001 is linked and works at mapped store 501: an approved hour on 1 November with its own feedback, and a rejected
 * hour on 2 November with day feedback. Candidate 1002 is not linked; one of 1001's hours is at store 502, which M-4 never mapped.
 * Legacy day totals: 1001's two days, and 1002's day, which cannot be compared.
 */
const legacy = (): Record<string, Row[]> => ({
  candidate: [{ candidate_id: CAND, store_id: STORE, deleted: 0 }, { candidate_id: GHOST, store_id: STORE, deleted: 0 }],
  candidate_working_hour: [hour(H1, CAND, STORE, "2026-11-01", 1), hour(H2, CAND, STORE, "2026-11-02", 2), hour(H3, GHOST, STORE, "2026-11-01", 1), hour(H4, CAND, UNMAPPED, "2026-10-20", 1)],
  candidate_work_log_feedback: [
    { cwlf_uuid: F1, candidate_id: CAND, store_id: STORE, date: "2026-11-01", candidate_working_hour_uuid: H1, status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: "2026-11-01 12:00:00" },
    { cwlf_uuid: D2, candidate_id: CAND, store_id: STORE, date: "2026-11-02", candidate_working_hour_uuid: null, status: 2, note: null, reason: REASON, is_public: 0, rating: null, created_by: 9, created_at: "2026-11-02 12:00:00" },
  ],
  candidate_working_date: [
    { cwd_uuid: W1, candidate_id: CAND, store_id: STORE, date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 },
    { cwd_uuid: W2, candidate_id: CAND, store_id: STORE, date: "2026-11-02", total_time: 3600, total_approved: 0, total_pending: 0, total_rejected: 1 },
    { cwd_uuid: W3, candidate_id: GHOST, store_id: STORE, date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 },
  ],
});

/** A fresh database of this test's own, with the operator, a company with one store mapped from legacy store 501, a person linked to candidate 1001, and a bystander linked to 1999. */
async function isolated(t: TestContext) {
  const db = await isolatedImportDatabase(URL, "m5cand", (drop) => t.after(drop));
  const { pool } = db;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM work_sessions) AS s, (SELECT count(*)::int FROM legacy_account_links) AS l")).rows,
    [{ p: 0, s: 0, l: 0 }], "the test's own database starts with no person, session or link");
  const operator = `import-operator-${randomUUID()}`, org = `m5cand-org-${randomUUID()}`, store = randomUUID();
  for (const id of [operator, org]) await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [id]);
  await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Synthetic store', $3, $3)", [store, org, "a".repeat(64)]);
  await pool.query("INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ('store', $1, 'store', $2, 'imported', $3)", [STORE, store, "b".repeat(64)]);
  const person = `m5cand-person-${randomUUID()}`;
  await pool.query("INSERT INTO principals (id) VALUES ($1)", [person]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [person, CAND, "c".repeat(64)]);
  // Someone linked to a legacy candidate with no rows in these tables: never looked up, never placed.
  const bystander = `m5cand-bystander-${randomUUID()}`;
  await pool.query("INSERT INTO principals (id) VALUES ($1)", [bystander]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '1999', $2, 'legacy_login')", [bystander, "c".repeat(64)]);
  return Object.assign(db, { operator, org, store, person });
}

/** A staging-marked target (or, with `otherTarget`, a run naming another target), a refresh report with mirror provenance, the CLI's deps, and the files it wrote. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<string, Row[]>, otherTarget = false,
  opts: { wrap?: (target: WriteTarget) => WriteTarget; limits?: () => string } = {}) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m5cand-dry-run-"));
  // Its removal is registered as soon as it exists, before the marker is read or any file is written.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-10T01:00:00.000Z", finishedAt: "2026-12-10T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 4 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: otherTarget ? randomUUID() : marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: db.url,
  };
  // The legacy reader answers only the CLI's own statements, from the synthetic rows; `shrink` drops a row after the first count (a cardinality change, not an arbitrary edit).
  const reads: string[] = [];
  let shrink: string | undefined;
  const deps = (): CliDeps => ({
    env: { ...env, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      reads.push(q);
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      const table = /FROM `([a-z_]+)`$/.exec(q)![1]!;
      const rows = sourcesOf()[table]!;
      if (q.includes("COUNT(*)")) return [{ n: rows.length }];
      return table === shrink ? rows.slice(1) : rows;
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
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.candidatework.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main(["candidatework"], d);
    return { exit, receipt: file(d, "receipt") as M4Receipt, report: () => file(d, "report") as Record<string, any> };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  const close = async () => { rmSync(dir, { recursive: true, force: true }); };
  return { run, files, reads, close, shrinkNext: (table: string | undefined) => { shrink = table; } };
}

/** Every enumerated public table in the database (pg_tables, schema public), each row's whole content, as a count and an order-independent digest. */
async function tables(pool: IsolatedImportDatabase["pool"]) {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const named = all.map((x) => x.t);
  const digests = async () => Object.fromEntries(await Promise.all(named.map(async (n) => [n,
    (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${n} x`)).rows[0]] as const)));
  const rows = async (n: string) => (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${n} x ORDER BY 1`)).rows.map((x) => x.r);
  return { named, digests, rows };
}

test("M-5 candidate hours dry run: candidatework resolves people by their link and stores by the M-4 map, writes the planned placements, sessions and decisions, checks legacy day totals, changes no other enumerated public table, and a replay or a changed session overwrites nothing", async (t) => {
  const db = await isolated(t), { pool } = db;
  let sources = legacy();
  const h = await harness(t, db, () => sources);
  const { named, digests, rows } = await tables(pool);
  for (const r of [...WORK, "public.legacy_import_target", "public.legacy_account_links", "public.legacy_id_maps"]) assert.ok(named.includes(r), r);
  const work = async () => Object.fromEntries(await Promise.all(WORK.map(async (n) => [n, await rows(n)] as const)));
  try {
    const before = await digests();
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"]);
    const c = first.receipt.candidateWork!;
    assert.deepEqual([c.candidates, c.stores], [{ looked: 2, linked: 1, people: 1, unplaced: 0, unplacedUnlinked: 1 }, { looked: 2, mapped: 1 }],
      "1001 linked and placed; 1002 not linked; store 501 mapped, 502 not");
    const counts = (name: keyof typeof c.tables) => { const x = c.tables[name]; return [x.legacy, x.inserted, x.unchanged, x.updated, x.conflicts, x.skipped, x.missing, x.extra, x.held]; };
    assert.deepEqual(counts("work_assignments"), [1, 1, 0, 0, 0, 0, 0, 0, 0], "placements: 1001 at store 501");
    assert.deepEqual(counts("work_sessions"), [4, 2, 0, 0, 0, 2, 0, 0, 0], "sessions: 1001's two at store 501 written; 1002's and the unmapped store's skipped");
    assert.deepEqual(c.tables.work_sessions.issues, { no_person: 1, no_store: 1 });
    assert.deepEqual(counts("work_decisions"), [2, 2, 0, 0, 0, 0, 0, 0, 0], "decisions: the hour's feedback and the day feedback written");
    assert.deepEqual(c.days, { compared: 2, notCompared: 1, drift: {}, clean: true }, "1001's two days match legacy totals; 1002's day is not compared");
    assert.deepEqual([c.complete, c.clean], [true, false], "nothing unexplained, but skipped rows keep it from clean");
    assert.deepEqual(c.legacyTotals, { keys: 4, matching: 4, gaps: { no_person: 1, no_store: 1 }, unexplained: 0, unreadable: 0, unusable: 0, clean: true },
      "legacy's own hour totals (readLegacyHours) match the imported sessions' (PostgresWorkLegacyHoursTotals); the two skipped hours are named gaps");

    // The work tables hold exactly the plan, for the linked person at the mapped store.
    const { rows: placements } = await pool.query("SELECT person_principal_id, org_id, store_id::text, to_char(start_date,'YYYY-MM-DD') AS start_date, end_date, source FROM work_assignments");
    assert.deepEqual(placements, [{ person_principal_id: db.person, org_id: db.org, store_id: db.store, start_date: "2026-11-01", end_date: null, source: "import" }],
      "one placement, open where the hours end");
    const { rows: sessions } = await pool.query("SELECT legacy_ref, status, decision_id IS NOT NULL AS decided FROM work_sessions ORDER BY legacy_ref");
    assert.deepEqual(sessions, [{ legacy_ref: `cwh:${H1}`, status: "approved", decided: true }, { legacy_ref: `cwh:${H2}`, status: "rejected", decided: true }]);
    const { rows: decisions } = await pool.query("SELECT legacy_ref, array_length(session_ids, 1) AS n FROM work_decisions ORDER BY legacy_ref");
    assert.deepEqual(decisions, [{ legacy_ref: `cwlf:${F1}`, n: 1 }, { legacy_ref: `cwlf:${D2}`, n: 1 }], "each decision names exactly one session");

    // Only the three work tables changed; links, the id map, principals and everything else are untouched.
    const after = await digests();
    assert.deepEqual(named.filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), WORK);

    // The unlinked candidate and the skipped refs are named in the private report only.
    const report = first.report();
    assert.deepEqual([report.unplacedUnlinked, report.tables.work_sessions.issues], [[`candidate:${GHOST}`], { no_person: [`cwh:${H3}`], no_store: [`cwh:${H4}`] }]);

    // A replay changes no row in any table.
    const replay = await h.run();
    assert.equal(replay.exit, 0);
    assert.deepEqual(WORK.map((n) => replay.receipt.candidateWork!.tables[n.slice("public.".length) as keyof typeof c.tables].unchanged), [1, 2, 2]);
    assert.deepEqual(await digests(), after, "a replay leaves every enumerated public table's count and digest unchanged");

    // Legacy later lengthens hour 1: the session is held as a conflict, its decision held with it, nothing overwritten,
    // and 1 November now shows as day drift.
    const held = await work();
    sources = { ...sources, candidate_working_hour: sources.candidate_working_hour!.map((x) => x.candidate_working_hour_uuid === H1 ? { ...x, end_time: "2026-11-01 11:00:00", total_time: 7200 } : x) };
    const changed = await h.run();
    assert.deepEqual([changed.exit, changed.receipt.status], [3, "incomplete"]);
    assert.equal(changed.receipt.candidateWork!.tables.work_sessions.conflicts, 1);
    assert.deepEqual(changed.report().tables.work_sessions.conflicts, [`cwh:${H1}`]);
    assert.deepEqual([changed.receipt.candidateWork!.legacyTotals.matching, changed.receipt.candidateWork!.legacyTotals.unexplained, changed.receipt.candidateWork!.legacyTotals.clean], [3, 1, false],
      "the conflicting session's key no longer matches legacy's hour totals and stays unexplained");
    assert.equal(changed.receipt.candidateWork!.days.clean, false, "the held session's day no longer matches legacy");
    assert.deepEqual(await work(), held, "row for row, nothing overwritten");
    assert.deepEqual(await digests(), after);

    // Each source table is read whole once per run, counted before and after.
    const perRun = (n: string) => h.reads.filter((q) => new RegExp(`FROM \`${n}\`$`).test(q) && !q.includes("COUNT(*)")).length;
    assert.deepEqual(SOURCES.map(perRun), [3, 3, 3, 3]);

    // Nothing private leaves the run: receipts carry no person, company, store, legacy ref, place, text or time.
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) {
      for (const v of [db.person, db.org, db.store, H1, H2, H3, H4, F1, D2, W1, W2, W3, "cwh:", "cwlf:", "candidate:", "29.3712", "47.9781", REASON, "2026-11", "2026-10"]) {
        assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
      }
    }
  } finally {
    await h.close();
  }
});

test("M-5 candidate hours dry run refusals: a run naming another target, and a source whose row count changes during its read, are refused before any write", async (t) => {
  for (const kind of ["otherTarget", "torn"] as const) {
    const db = await isolated(t);
    const { digests } = await tables(db.pool);
    const h = await harness(t, db, () => legacy(), kind === "otherTarget");
    try {
      const before = await digests();
      if (kind === "torn") h.shrinkNext("candidate_working_hour");
      const refused = await h.run();
      if (kind === "otherTarget") {
        assert.deepEqual([refused.exit, refused.receipt.status, refused.receipt.code], [2, "refused", "target"], "a run naming another target is refused");
        assert.equal(h.reads.length, 0, "a refused target reads nothing from legacy");
      } else {
        assert.deepEqual([refused.exit, refused.receipt.status, refused.receipt.code], [2, "refused", "inputIncomplete"], "a read whose row count differs from its count is refused");
      }
      assert.deepEqual(await digests(), before, `${kind}: every enumerated public table keeps its count and digest`);
    } finally { await h.close(); }
  }
});

test("M-5 candidate hours totals read failures on the real writer session: a read error the reader rolls back fails m5.candidate.totals with the writer still held, and a writer terminated during the read fails m4.writerLost", async (t) => {
  const db = await isolated(t), { pool } = db;
  let mode: TotalsReadFailure | null = null;
  const h = await harness(t, db, () => legacy(), false, {
    wrap: lockTotalsRead(pool, () => mode, "candidateWorkTotals", "work_sessions"),
    limits: () => mode === "recovered" ? SHORT_LOCK_LIMITS_SQL : WRITER_SESSION_LIMITS_SQL,
  });
  try {
    for (const [m, code] of [["recovered", "m5.candidate.totals"], ["lost", "m4.writerLost"]] as const) {
      mode = m;
      const failed = await h.run();
      assert.deepEqual([failed.exit, failed.receipt.status, failed.receipt.code, failed.receipt.candidateWork], [1, "failed", code, undefined], m);
      assert.equal(await advisoryLocks(pool), 0, `${m}: no writer lock is left held`);
    }
    mode = null;
    const after = await h.run();
    assert.deepEqual([after.exit, after.receipt.status, after.receipt.candidateWork!.legacyTotals.clean], [0, "ok", true], "a plain re-run reads the totals and completes");
  } finally { await h.close(); }
});

test("M-5 candidate hours dry run, paused candidate: a placement the store refuses holds its sessions as placement_not_accepted, and the totals name them as that gap rather than unexplained", async (t) => {
  const db = await isolated(t), { pool } = db;
  // A paused person gets no current placement (the work store refuses it as paused), so the run sends none of their sessions.
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Synthetic pause', '[]', '[]')",
    [randomUUID(), db.person, "c".repeat(64)]);
  const h = await harness(t, db, () => legacy());
  try {
    const run = await h.run();
    const c = run.receipt.candidateWork!;
    assert.deepEqual([c.tables.work_assignments.refused, c.tables.work_assignments.inserted, c.tables.work_sessions.inserted], [{ paused: 1 }, 0, 0]);
    assert.deepEqual(c.tables.work_sessions.issues, { no_person: 1, no_store: 1, placement_not_accepted: 2 });
    assert.deepEqual([c.legacyTotals.unexplained, c.legacyTotals.unreadable, c.legacyTotals.clean], [0, 0, true], "every hour not imported is a named gap");
    assert.deepEqual(c.legacyTotals.gaps, { no_person: 1, no_store: 1, "held:placement_not_accepted": 2 });
    assert.deepEqual([run.exit, run.receipt.status, c.complete], [0, "ok", true], "an explained skip does not fail the totals");
  } finally { await h.close(); }
});


test("M-5 candidate hours dry run, held person: a payable candidate who never signed in resolves to their held person, the hours are written for them, and a takeover keeps them", async (t) => {
  const db = await isolated(t), { pool } = db;
  const held = `legacy-candidate-${GHOST}`;
  const client = await pool.connect();
  try { await client.query("BEGIN"); await PostgresLegacyHeldPeople.hold(client, "m5cand-held", [{ legacyCandidateId: GHOST, displayName: null }]); await client.query("COMMIT"); }
  finally { client.release(); }
  const h = await harness(t, db, legacy);
  try {
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"]);
    const c = first.receipt.candidateWork!;
    assert.deepEqual(c.candidates, { looked: 2, linked: 2, people: 2, unplaced: 0, unplacedUnlinked: 0 }, "the held candidate resolves like a linked one");
    assert.deepEqual(c.tables.work_sessions.issues, { no_store: 1 }, "no session is left without a person");
    const { rows } = await pool.query("SELECT s.legacy_ref, a.person_principal_id FROM work_sessions s JOIN work_assignments a ON a.id = s.assignment_id WHERE a.person_principal_id = $1", [held]);
    assert.deepEqual(rows, [{ legacy_ref: `cwh:${H3}`, person_principal_id: held }], "the held person's hour is theirs");
    assert.deepEqual(c.legacyTotals.gaps, { no_store: 1 }, "the held person's hours read back to their legacy candidate in the totals");

    // A takeover links the held principal itself: a replay finds every row unchanged.
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [held, GHOST, "c".repeat(64)]);
    const replay = await h.run();
    assert.deepEqual([replay.exit, replay.receipt.candidateWork!.tables.work_sessions.unchanged], [0, 3], "after a takeover the hours are unchanged");
  } finally {
    await h.close();
  }
});
