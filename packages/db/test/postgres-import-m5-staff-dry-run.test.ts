import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-5 staff time through the operator CLI (`staffwork`): legacy internal staff, their work sessions,
// stand-up questions and answers, and hours per day, on synthetic rows shaped like the legacy `staff`,
// `staff_work_session`, `daily_standup_question` and `daily_standup_answer` tables, into the work lane's
// staff tables of a migrated test database. Legacy staff resolve to principals only by the issuer-verified
// address key with an operator staff or admin grant, one to one; everyone else is counted by reason. The
// run writes the planned rows and changes no other enumerated public table, a replay leaves every
// enumerated public table's count and digest unchanged, legacy closing an open session is the one update, and a changed question is held as a conflict, never overwritten. Receipts
// carry counts and codes only: no address, principal, legacy ref, text or time.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and proven fresh
// before any write, used by the test and every CLI connection, and dropped afterwards, so the tables it
// compares whole are its own. The file is named postgres-* so test:db also runs it in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-10T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const SOURCES = ["staff", "staff_work_session", "daily_standup_question", "daily_standup_answer"] as const;
const WORK = ["public.work_staff_hours_per_day", "public.work_staff_sessions", "public.work_standup_answers", "public.work_standup_questions"];
type Row = Record<string, unknown>;

const QUESTION = "What did you finish yesterday?";
const ANSWER = "Synthetic answer text";
const S1 = "5e551011-0000-4000-8000-000000000001", S2 = "5e551011-0000-4000-8000-000000000002", S3 = "5e551011-0000-4000-8000-000000000003";
const Q1 = "9e551011-0000-4000-8000-000000000001", A1 = "ae551011-0000-4000-8000-000000000001", A2 = "ae551011-0000-4000-8000-000000000002";

/**
 * Legacy staff 1 (Amna) and 2 (Bader) resolve: issuer-verified, with a staff or admin grant on the operator. 3 (Carla) has
 * an address no verification backs; 4 (Dalia) is verified but only a candidate; 5 is deleted; 6 has no address. Amna's
 * session is closed, Bader's is open; Carla's session has no principal. Amna answers the one question, and answers a
 * question legacy no longer holds. 7 and 8 share Farah's address, so neither is hers; 9 (Eman) was verified by a legacy
 * import, not by the issuer.
 */
const legacy = (emails: Record<"amna" | "bader" | "carla" | "dalia" | "eman" | "farah", string>): Record<string, Row[]> => ({
  staff: [
    // Legacy addresses as legacy held them: other case and outer spaces fold to the same key.
    { staff_id: 1, staff_email: `  ${emails.amna.toUpperCase()} `, deleted: 0, hours_per_day: 6 },
    { staff_id: 2, staff_email: emails.bader, deleted: 0, hours_per_day: 8 },
    { staff_id: 3, staff_email: emails.carla, deleted: 0, hours_per_day: 8 },
    { staff_id: 4, staff_email: emails.dalia, deleted: 0, hours_per_day: 8 },
    { staff_id: 5, staff_email: emails.amna, deleted: 1, hours_per_day: 8 },
    { staff_id: 6, staff_email: null, deleted: 0, hours_per_day: 8 },
    { staff_id: 7, staff_email: emails.farah, deleted: 0, hours_per_day: 8 },
    { staff_id: 8, staff_email: emails.farah.toLowerCase(), deleted: 0, hours_per_day: 8 },
    { staff_id: 9, staff_email: emails.eman, deleted: 0, hours_per_day: 8 },
  ],
  staff_work_session: [
    { work_session_uuid: S1, staff_id: 1, total_minutes: 90, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:30:00" },
    { work_session_uuid: S2, staff_id: 2, total_minutes: null, created_at: "2026-11-02 08:00:00", updated_at: "2026-11-02 08:00:00" },
    { work_session_uuid: S3, staff_id: 3, total_minutes: 60, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:00:00" },
  ],
  daily_standup_question: [{ question_uuid: Q1, question: QUESTION, created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" }],
  daily_standup_answer: [
    { answer_uuid: A1, staff_id: 1, question_uuid: Q1, question: QUESTION, answer: ANSWER, created_at: "2026-11-01 09:30:00" },
    { answer_uuid: A2, staff_id: 1, question_uuid: "9e551011-0000-4000-8000-0000000000ff", question: "A question legacy deleted?", answer: ANSWER, created_at: "2026-11-01 09:40:00" },
  ],
});

/** A fresh database of this test's own, with the operator and six principals with addresses. */
async function isolated(t: TestContext) {
  const db = await isolatedImportDatabase(URL, "m5staff", (drop) => t.after(drop));
  const { pool } = db;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM work_staff_sessions) AS s")).rows, [{ p: 0, s: 0 }],
    "the test's own database starts with no person and no staff session");
  const operator = `import-operator-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Synthetic', NULL)", [operator]);
  const people = {} as Record<"amna" | "bader" | "carla" | "dalia" | "eman" | "farah", { id: string; email: string }>;
  for (const [key, role, verified] of [["amna", "staff", "oidc"], ["bader", "admin", "oidc"], ["carla", "staff", null], ["dalia", "candidate", "oidc"], ["eman", "staff", "legacy_import"], ["farah", "staff", "oidc"]] as const) {
    const id = `m5staff-${key}-${randomUUID()}`, email = `${key}-${randomUUID().slice(0, 8)}@Example.invalid`;
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, email]);
    if (verified) await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, $3)", [id, email, verified]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, $3, 'subtree')", [id, operator, role]);
    people[key] = { id, email };
  }
  return Object.assign(db, { operator, people });
}

/** A staging-marked target (or, with `otherTarget`, a run naming another target), a refresh report with mirror provenance, the CLI's deps, and the files it wrote. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<string, Row[]>, otherTarget = false) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m5staff-dry-run-"));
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
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), "c".repeat(64), operator, null),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.staffwork.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main(["staffwork"], d);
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

test("M-5 staff time dry run: staffwork resolves staff by the verified address only, writes the planned rows into the work tables, changes no other enumerated public table, closes an open session once legacy does, and a replay or a changed question overwrites nothing", async (t) => {
  const db = await isolated(t), { pool, people } = db;
  const emails = Object.fromEntries(Object.entries(people).map(([k, p]) => [k, p.email])) as Record<keyof typeof people, string>;
  let sources = legacy(emails);
  const h = await harness(t, db, () => sources);
  const { named, digests, rows } = await tables(pool);
  for (const r of [...WORK, "public.legacy_import_target", "public.principals", "public.grants"]) assert.ok(named.includes(r), r);
  const work = async () => Object.fromEntries(await Promise.all(WORK.map(async (n) => [n, await rows(n)] as const)));
  try {
    const before = await digests();
    const first = await h.run();
    assert.deepEqual([first.exit, first.receipt.status], [0, "ok"]);
    const c = first.receipt.staffWork!;
    assert.deepEqual(c.staff, { rows: 9, resolved: 2, unresolved: { ambiguous: 2, deleted: 1, notOperatorStaff: 1, unresolved: 3 } },
      "Amna and Bader resolve; Carla (unverified), Eman (verified by an import) and the row with no address are unresolved; Dalia is not operator staff; 5 is deleted; 7 and 8 share one person");
    const counts = (name: keyof typeof c.tables) => { const x = c.tables[name]; return [x.legacy, x.inserted, x.unchanged, x.updated, x.conflicts, x.skipped, x.missing, x.extra, x.held]; };
    assert.deepEqual(counts("work_standup_questions"), [1, 1, 0, 0, 0, 0, 0, 0, 0], "questions: the one question written");
    assert.deepEqual(counts("work_staff_sessions"), [3, 2, 0, 0, 0, 1, 0, 0, 0], "sessions: Amna's and Bader's written, Carla's skipped");
    assert.deepEqual(counts("work_standup_answers"), [2, 1, 0, 0, 0, 1, 0, 0, 0], "answers: one written, the one to a deleted question skipped");
    assert.deepEqual(counts("work_staff_hours_per_day"), [9, 2, 0, 0, 0, 7, 0, 0, 0], "hours: Amna's and Bader's written, the seven unresolved rows skipped");
    assert.deepEqual([c.tables.work_staff_sessions.issues, c.tables.work_standup_answers.issues], [{ no_staff: 1 }, { no_question: 1 }]);
    assert.deepEqual([c.complete, c.clean], [true, false], "nothing unexplained, but skipped rows keep it from clean");

    // The work tables hold exactly the plan, for the resolved principals.
    const { rows: sessions } = await pool.query("SELECT legacy_ref, staff_principal_id, work_date::text, ended_at IS NULL AS open, source FROM work_staff_sessions ORDER BY legacy_ref");
    assert.deepEqual(sessions, [
      { legacy_ref: S1, staff_principal_id: people.amna.id, work_date: "2026-11-01", open: false, source: "import" },
      { legacy_ref: S2, staff_principal_id: people.bader.id, work_date: "2026-11-02", open: true, source: "import" },
    ]);
    const { rows: hours } = await pool.query("SELECT staff_principal_id, hours FROM work_staff_hours_per_day ORDER BY hours");
    assert.deepEqual(hours, [{ staff_principal_id: people.amna.id, hours: 6 }, { staff_principal_id: people.bader.id, hours: 8 }]);
    const { rows: answers } = await pool.query("SELECT legacy_ref, staff_principal_id FROM work_standup_answers");
    assert.deepEqual(answers, [{ legacy_ref: A1, staff_principal_id: people.amna.id }]);

    // Only the four work tables changed; principals, grants, verifications and everything else are untouched.
    const after = await digests();
    assert.deepEqual(named.filter((n) => JSON.stringify(after[n]) !== JSON.stringify(before[n])), WORK);

    // Unresolved staff ids by reason, and skipped refs per table, are named in the private report only.
    const report = first.report();
    assert.deepEqual(report.staff.unresolved, { ambiguous: ["7", "8"], deleted: ["5"], notOperatorStaff: ["4"], unresolved: ["3", "6", "9"] });
    assert.deepEqual([report.tables.work_staff_sessions.skipped, report.tables.work_standup_answers.skipped], [[S3], [A2]]);

    // A replay changes no row in any table.
    const replay = await h.run();
    assert.equal(replay.exit, 0);
    assert.deepEqual(WORK.map((n) => replay.receipt.staffWork!.tables[n.slice("public.".length) as keyof typeof c.tables].unchanged), [2, 2, 1, 1]);
    assert.deepEqual(await digests(), after, "a replay leaves every enumerated public table's count and digest unchanged");

    // Legacy closes Bader's session: the one update, and nothing else changes.
    sources = { ...sources, staff_work_session: sources.staff_work_session!.map((x) => x.work_session_uuid === S2 ? { ...x, total_minutes: 240, updated_at: "2026-11-02 12:00:00" } : x) };
    const closed = await h.run();
    assert.deepEqual([closed.exit, closed.receipt.staffWork!.tables.work_staff_sessions.updated, closed.receipt.staffWork!.tables.work_staff_sessions.inserted], [0, 1, 0]);
    assert.deepEqual((await pool.query("SELECT ended_at IS NOT NULL AS ended FROM work_staff_sessions WHERE legacy_ref = $1", [S2])).rows, [{ ended: true }], "Bader's session is now ended");
    const settled = await digests();
    assert.deepEqual(named.filter((n) => JSON.stringify(settled[n]) !== JSON.stringify(after[n])), ["public.work_staff_sessions"]);

    // Legacy edits the question: held as a conflict, the stored question and its answer not overwritten.
    const held = await work();
    sources = { ...sources, daily_standup_question: [{ ...sources.daily_standup_question![0]!, question: "Edited in legacy", updated_at: "2026-11-05 09:00:00" }] };
    const changed = await h.run();
    assert.deepEqual([changed.exit, changed.receipt.status], [3, "incomplete"]);
    assert.equal(changed.receipt.staffWork!.tables.work_standup_questions.conflicts, 1);
    assert.deepEqual(changed.report().tables.work_standup_questions.conflicts, [Q1]);
    assert.deepEqual(await work(), held, "row for row, nothing overwritten");
    assert.deepEqual(await digests(), settled);

    // Each source table is read whole once per run, counted before and after.
    const perRun = (n: string) => h.reads.filter((q) => new RegExp(`FROM \`${n}\`$`).test(q) && !q.includes("COUNT(*)")).length;
    assert.deepEqual(SOURCES.map(perRun), [4, 4, 4, 4]);

    // Nothing private leaves the run: receipts carry no address, principal, legacy ref, text or time.
    for (const f of h.files().filter((x) => x.name.endsWith(".receipt.json"))) {
      for (const p of Object.values(people)) for (const v of [p.id, p.email, p.email.toLowerCase(), p.email.toUpperCase()]) assert.ok(!f.text.includes(v), `${f.name} carries no person`);
      for (const v of [S1, S2, S3, Q1, A1, A2, QUESTION, ANSWER, "Edited in legacy", "2026-11", "Example.invalid", "example.invalid"]) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
    }
  } finally {
    await h.close();
  }
});

test("M-5 staff time dry run refusals: a run naming another target, and a source whose row count changes during its read, are refused before any write", async (t) => {
  for (const kind of ["otherTarget", "torn"] as const) {
    const db = await isolated(t), { pool, people } = db;
    const sources = legacy(Object.fromEntries(Object.entries(people).map(([k, p]) => [k, p.email])) as Record<keyof typeof people, string>);
    const { digests } = await tables(pool);
    const h = await harness(t, db, () => sources, kind === "otherTarget");
    try {
      const before = await digests();
      if (kind === "torn") h.shrinkNext("staff_work_session");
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
