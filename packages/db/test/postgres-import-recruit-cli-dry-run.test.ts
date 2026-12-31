import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { PostgresLegacyHeldPeople } from "@studenthub/db/access";

// The recruit import chain through the operator CLI (`m4 recruit`): requests, full-timers, suggestions and their
// stories, invitations, applications, interviews, jobs and their interests, checklist steps and their ticks, read by
// the CLI from synthetic rows shaped like the legacy tables, resolved through the M-4 and M-1 id maps and the M-5 staff
// rule, and written through PostgresRecruitImportStore on the writer session of a migrated test database. The run
// changes only the recruit import tables, sends nothing, leaves native rows alone, and a replay changes no row. A
// changed request is held as a conflict and holds its children down the chain; the run then ends incomplete (exit 3)
// and overwrites nothing. A source whose row count changes during its read is refused before any write. Receipts
// carry counts and codes only: no legacy uuid, person, organization, address, name, text or time.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging. The mode is dormant until the
// recruit activation gates are met.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and proven fresh before any
// write, used by the test and every CLI connection, and dropped afterwards, so the tables it compares whole are its
// own. Named postgres-* so test:db also runs it in the serial lane. Each journey builds its own world and passes alone.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-16T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
type Row = Record<string, unknown>;

/** The tables the recruit import store writes (packages/db/src/recruit/import-store.ts), and nothing else. */
const IMPORT_TABLES = [
  "public.recruit_checklist_items", "public.recruit_fulltimers", "public.recruit_interviews", "public.recruit_invitations", "public.recruit_job_applications",
  "public.recruit_jobs", "public.recruit_legacy_checklist_ticks", "public.recruit_legacy_stories", "public.recruit_pipeline_cards", "public.recruit_request_applications", "public.recruit_requests",
];
/** Anything that would send, announce or log: none of it may move. */
const SENDS = /outbox|event|notice|notification/;
const SLICES = ["requests", "fulltimers", "suggestions", "stories", "invitations", "applications", "interviews", "jobs", "interests", "steps", "ticks"] as const;
/** Every legacy table the CLI reads, in its read order. */
const SOURCES = ["request", "fulltimer", "fulltimer_tags", "fulltimer_skill", "fulltimer_experience", "suggestion", "story", "invitation", "request_application",
  "request_interview", "job", "job_skills", "job_interest", "request_checklist", "note", "staff"] as const;

interface World {
  readonly db: IsolatedImportDatabase;
  readonly operator: string;
  readonly org: string;
  readonly area: string;
  /** Legacy candidate id to person, as the sign-in links (`legacy_account_links`) hold them. */
  readonly people: ReadonlyMap<string, string>;
  /** The principal legacy staff 9 resolves to: issuer-verified address, staff grant on the operator. */
  readonly recruiter: { readonly id: string; readonly email: string };
  readonly nativeRequest: string;
  readonly nativeCard: string;
  /** Strings that must never appear in a receipt: every legacy uuid, person, organization, address, name and text this world uses. */
  readonly secrets: string[];
}

/**
 * A fresh database of this test's own: an operator, one company mapped from legacy company 7, an area mapped from
 * legacy area 77, three people mapped from legacy candidates 41 to 43, a recruiter legacy staff 9 resolves to, and one
 * native request with a native card. The id maps are seeded rows, as the M-4 and M-1 imports leave them.
 */
async function world(t: TestContext, label: string): Promise<World> {
  const db = await isolatedImportDatabase(URL, label, (drop) => t.after(drop));
  const { pool } = db;
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM recruit_requests) AS r")).rows, [{ p: 0, r: 0 }],
    "the test's own database starts with no person and no request");
  const operator = `rcli-ops-${randomUUID()}`, org = `rcli-org-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, $2, $3)", [org, `Company ${org}`, operator]);
  const map = (table: string, id: string, entity: string, platform: string) => pool.query(
    "INSERT INTO legacy_id_maps (legacy_table, legacy_id, entity, platform_id, outcome, digest) VALUES ($1, $2, $3, $4, 'imported', $5)", [table, id, entity, platform, "f".repeat(64)]);
  await map("company", "7", "organization", org);
  const people = new Map<string, string>();
  for (const legacyId of ["41", "42", "43"]) {
    const id = `rcli-person-${randomUUID()}`;
    await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [id, `${id}@example.invalid`]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [id, operator]);
    // What M-1 writes for a candidate: a snapshot map naming the legacy id, never a person. Only the sign-in link resolves one.
    await map("candidate", legacyId, "person_snapshot", legacyId);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacyId, "e".repeat(64)]);
    people.set(legacyId, id);
  }
  const recruiter = { id: `rcli-staff-${randomUUID()}`, email: `recruiter-${randomUUID().slice(0, 8)}@Example.invalid` };
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [recruiter.id, recruiter.email]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [recruiter.id, operator]);
  const area = randomUUID(), ref = "c".repeat(64);
  await pool.query(`INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES($1, 'area', $2, $2, NULL, 'active', $3, $3, now(), now())`, [area, `Import Test Area ${area.slice(0, 8)}`, ref]);
  await map("area", "77", "catalogue_item", area);
  // A native request with a native card, as a company and a recruiter make them: the import must never touch either.
  const storeId = randomUUID(), nativeRequest = randomUUID(), nativeCard = randomUUID();
  await pool.query("INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)", [storeId, org, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status)
    VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [nativeRequest, org, storeId]);
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'contacted')", [nativeCard, nativeRequest, people.get("43")]);
  return { db, operator, org, area, people, recruiter, nativeRequest, nativeCard,
    secrets: [operator, org, area, recruiter.id, recruiter.email, ...people.values(), "example.invalid"] };
}

/** Synthetic legacy rows for the whole chain, keyed by legacy table: two requests, each with children in every slice. Every uuid is unique per call. */
function legacy(w: World) {
  const u = (p: string) => `${p}-${randomUUID()}`;
  const R1 = u("rq"), R2 = u("rq"), F1 = u("ft"), A1 = u("ap"), A2 = u("ap"), J1 = u("jb"), J2 = u("jb"), C1 = u("rc"), C2 = u("rc");
  const S1 = u("sg"), S2 = u("sg"), S3 = u("sg");
  const ftName = `Import Test Fulltimer ${randomUUID()}`;
  const request = (uuid: string, title: string): Row => ({
    request_uuid: uuid, company_id: 7, request_position_type: 2, request_position_title: title, request_job_description: "Front till",
    request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
    request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
  });
  const rows: Record<typeof SOURCES[number], Row[]> = {
    request: [request(R1, "Import Test Cashier"), request(R2, "Import Test Barista")],
    fulltimer: [{
      fulltimer_uuid: F1, fulltimer_name: ftName, fulltimer_phone: "+96550000041", fulltimer_email: null, nationality_id: 0, country_id: 0, university_id: 0,
      fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null, fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1,
      fulltimer_driving_license: 2, fulltimer_current_salary: null, fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf",
      fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: null,
    }],
    fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [],
    suggestion: [
      { suggestion_uuid: S1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" },
      { suggestion_uuid: S2, request_uuid: R1, candidate_id: null, fulltimer_uuid: F1, suggestion_status: 3, suggestion_datetime: "2024-03-02 11:00:00" },
      { suggestion_uuid: S3, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, suggestion_status: 2, suggestion_datetime: "2024-03-02 12:00:00" },
    ],
    // One story on each card: two by legacy staff 9 (who resolves), one with none.
    story: [
      { story_uuid: u("st"), request_uuid: R1, suggestion_uuid: S1, staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 2, is_old: 0,
        story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" },
      { story_uuid: u("st"), request_uuid: R1, suggestion_uuid: S2, staff_id: null, story_status: 0, story_time_spent: null, number_of_employees: null, is_old: 1,
        story_created_at: "2024-03-02 11:30:00", story_last_updated_at: null },
      { story_uuid: u("st"), request_uuid: R2, suggestion_uuid: S3, staff_id: "9", story_status: "5", story_time_spent: "45", number_of_employees: "1", is_old: null,
        story_created_at: "2024-03-02 12:30:00", story_last_updated_at: "2024-03-04 08:00:00" },
    ],
    invitation: [R1, R2].map((r, i) => ({
      invitation_uuid: u("iv"), request_uuid: r, candidate_id: i ? 41 : 42, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00",
    })),
    request_application: [
      { application_uuid: A1, request_uuid: R1, candidate_id: 41, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { application_uuid: A2, request_uuid: R2, candidate_id: 42, fulltimer_uuid: null, status: 2, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_interview: [
      { request_interview_uuid: u("in"), request_uuid: R1, application_uuid: A1, candidate_id: 41, fulltimer_uuid: null, status: 1,
        interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
      { request_interview_uuid: u("in"), request_uuid: R2, application_uuid: A2, candidate_id: 42, fulltimer_uuid: null, status: 0,
        interview_at: "2024-03-05 14:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" },
    ],
    job: ([[J1, R1, 1], [J2, R2, 2]] as const).map(([j, r, s]) => ({
      job_uuid: j, request_uuid: r, area_uuid: "77", position: "Import Test Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: s, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null,
    })),
    job_skills: [],
    job_interest: [
      { job_interest_uuid: u("ji"), job_uuid: J1, candidate_id: 43, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
      { job_interest_uuid: u("ji"), job_uuid: J2, candidate_id: 41, status: "SHORTLISTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" },
    ],
    request_checklist: [
      { request_checklist_uuid: C1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" },
      { request_checklist_uuid: C2, is_require: 0, created_at: "2021-11-26 10:00:00", updated_at: null },
    ],
    note: [
      { note_uuid: u("nt"), request_uuid: R1, request_checklist_uuid: C1 },
      { note_uuid: u("nt"), request_uuid: R2, request_checklist_uuid: C2 },
    ],
    // Legacy staff: 9 resolves to the recruiter; 10 has no address.
    staff: [
      { staff_id: 9, staff_email: `  ${w.recruiter.email.toUpperCase()} `, deleted: 0, hours_per_day: 8 },
      { staff_id: 10, staff_email: null, deleted: 0, hours_per_day: 8 },
    ],
  };
  const uuids = Object.values(rows).flat().flatMap((r) => Object.entries(r).filter(([k, v]) => k.endsWith("_uuid") && typeof v === "string" && v.length > 2).map(([, v]) => v as string));
  w.secrets.push(...uuids, ftName, "+96550000041", "Import Test", "Front till", "KWD an hour", "cv/test.pdf", "2024-03", "2021-11");
  return { R1, R2, rows };
}
type Legacy = ReturnType<typeof legacy>["rows"];

/** A staging-marked target (or, with `otherTarget`, a run naming another target), a refresh report with mirror provenance, the CLI's deps, and the files it wrote. */
async function harness(t: TestContext, w: World, sourcesOf: () => Legacy, otherTarget = false) {
  const { pool } = w.db;
  const dir = mkdtempSync(path.join(tmpdir(), "rcli-dry-run-"));
  // Its removal is registered as soon as it exists, before the marker is read or any file is written.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-16T01:00:00.000Z", finishedAt: "2026-12-16T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: 3 } }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: otherTarget ? randomUUID() : marker!.target_id,
    M4_OPERATOR_ORG_ID: w.operator, LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_DATABASE_URL: w.db.url,
  };
  // The legacy reader answers only the CLI's own statements, from the synthetic rows; `shrink` drops a row from one table's
  // whole read (a cardinality change during the read, not an arbitrary edit).
  const reads: string[] = [];
  let shrink: string | undefined;
  const deps = (): CliDeps => ({
    env: { ...env, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (q) => {
      reads.push(q);
      if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
      const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
      if (table === "interview_evaluation") return [{ n: 0 }];
      const rows = sourcesOf()[table as keyof Legacy];
      assert.ok(rows, `the CLI reads only the recruit sources and staff: ${table}`);
      if (q.includes("COUNT(*)")) return [{ n: rows.length }];
      return table === shrink ? rows.slice(1) : rows;
    } }),
    // Every CLI connection is to this test's own database, or the run fails.
    target: (e) => postgresTarget(w.db.own(e.M4_DATABASE_URL), "c".repeat(64), w.operator, null),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.recruit.${what}.json`), "utf8"));
  const run = async () => {
    const d = deps();
    const exit = await main(["recruit"], d);
    return { exit, receipt: file(d, "receipt") as M4Receipt, report: () => file(d, "report") as Record<string, any> };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { run, files, reads, shrinkNext: (table: string | undefined) => { shrink = table; } };
}

/** Every public table of this test's own database, each one's row count and a digest of its whole rows. */
async function snapshot(w: World) {
  const { pool } = w.db;
  const { rows } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const tables = rows.map((x) => x.t);
  for (const t of IMPORT_TABLES) assert.ok(tables.includes(t), t);
  return Object.fromEntries(await Promise.all(tables.map(async (t) => [t,
    (await pool.query<{ n: number; digest: string }>(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${t} x`)).rows[0]!] as const)));
}
const changedTables = (a: Awaited<ReturnType<typeof snapshot>>, b: Awaited<ReturnType<typeof snapshot>>) =>
  Object.keys(b).filter((t) => a[t]!.n !== b[t]!.n || a[t]!.digest !== b[t]!.digest).sort();
const wholeRows = async (w: World, tables: readonly string[]) => Object.fromEntries(await Promise.all(tables.map(async (t) =>
  [t, (await w.db.pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
const nativeRows = async (w: World) => ({
  request: (await w.db.pool.query<{ r: string }>("SELECT x::text AS r FROM recruit_requests x WHERE id = $1", [w.nativeRequest])).rows.map((x) => x.r),
  card: (await w.db.pool.query<{ r: string }>("SELECT x::text AS r FROM recruit_pipeline_cards x WHERE id = $1", [w.nativeCard])).rows.map((x) => x.r),
});

/**
 * A receipt carries counts, booleans and codes only, besides the run's own binding (revision, artifact, target,
 * operator, refresh, mirror generation, today, invocation, time): no legacy uuid, person, organization, address,
 * name or text, at any depth.
 */
function countsOnly(receipt: M4Receipt, secrets: readonly string[]) {
  const text = JSON.stringify(receipt.recruit);
  for (const s of secrets) assert.ok(!JSON.stringify({ ...receipt, operator: undefined }).toLowerCase().includes(s.toLowerCase()), "a receipt carries a ref, a name or a text");
  assert.ok(text);
  const walk = (v: unknown, at: string): void => {
    if (typeof v === "number") return assert.ok(Number.isInteger(v) && v >= 0, at);
    if (typeof v === "boolean") return;
    assert.ok(v && typeof v === "object" && !Array.isArray(v), at);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) { assert.match(k, /^[A-Za-z_]+$/, at); walk(x, `${at}.${k}`); }
  };
  walk(receipt.recruit, "receipt.recruit");
}

const SIZES = { requests: 2, fulltimers: 1, suggestions: 3, stories: 3, invitations: 2, applications: 2, interviews: 2, jobs: 2, interests: 2, steps: 2, ticks: 2 };
const clean = (k: keyof typeof SIZES, inserted: number, unchanged: number) => ({ planned: SIZES[k], issues: {}, inserted, unchanged, conflicts: 0, refused: {},
  missing: 0, changed: 0, extra: 0, held: 0, edited: 0, receiptMatchesPlan: true, liveMatchesPlan: true });

test("RECRUIT_CLI_FIRST: m4 recruit resolves through the id maps and the staff rule, imports the whole chain, changes only the recruit import tables, sends nothing and leaves native rows alone", async (t) => {
  const w = await world(t, "rcli");
  const { rows } = legacy(w);
  const h = await harness(t, w, () => rows);
  const native = await nativeRows(w);
  assert.deepEqual([native.request.length, native.card.length], [1, 1], "the native request and card exist");
  const before = await snapshot(w);
  const sends = Object.keys(before).filter((n) => SENDS.test(n));
  assert.ok(sends.includes("public.recruit_outbox"), "the outbox is among the tables that must not move");

  const first = await h.run();
  assert.deepEqual([first.exit, first.receipt.status, first.receipt.code], [0, "ok", undefined], "the run completes");
  const c = first.receipt.recruit!;
  assert.deepEqual(c.lookups, {
    companies: { looked: 1, mapped: 1 }, people: { looked: 3, mapped: 3 }, catalogue: { looked: 1, mapped: 1 },
    staff: { rows: 2, resolved: 1, unresolved: { unresolved: 1 }, referenced: 1, referencedResolved: 1 },
  }, "every lookup resolves through its map; legacy staff 9 resolves, 10 (no address) does not");
  assert.deepEqual(c.slices, Object.fromEntries(SLICES.map((k) => [k, clean(k, SIZES[k], 0)])), "every slice planned whole, written whole and reconciled clean");
  assert.deepEqual([c.unaccounted, c.evaluationsHeld, c.stories], [Object.fromEntries(["requests", "fulltimers", "fulltimerListRows", "suggestions", "stories", "invitations",
    "applications", "interviews", "jobs", "interests", "steps", "ticks"].map((k) => [k, 0])), 0, { sourceRows: 3, planned: 3, heldRows: 0, unaccounted: 0, balanced: true }]);
  assert.deepEqual([c.complete, c.clean], [true, true], "complete and clean");
  assert.equal(first.receipt.today, "2026-12-16", "the run binds its Kuwait date");

  // The rows hold the mapped organization, people, area and the resolved recruiter.
  const { rows: requests } = await w.db.pool.query("SELECT org_id FROM recruit_requests WHERE legacy_request_uuid IS NOT NULL");
  assert.deepEqual(requests, [{ org_id: w.org }, { org_id: w.org }], "imported requests belong to the mapped organization");
  const { rows: cards } = await w.db.pool.query("SELECT person_principal_id AS p FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid IS NOT NULL AND person_principal_id IS NOT NULL ORDER BY 1");
  assert.deepEqual(cards.map((r) => r.p), [w.people.get("41"), w.people.get("42")].sort(), "cards name the mapped people");
  const { rows: stories } = await w.db.pool.query("SELECT legacy_recruiter_principal_id AS r FROM recruit_legacy_stories ORDER BY 1 NULLS LAST");
  assert.deepEqual(stories.map((r) => r.r), [w.recruiter.id, w.recruiter.id, null], "a story's recruiter is the principal legacy staff 9 resolves to");

  // Only the recruit import tables changed, each by exactly the planned rows; nothing sent, announced or logged.
  const after = await snapshot(w);
  for (const n of sends) assert.deepEqual(after[n], before[n], `nothing sent, announced or logged: ${n}`);
  assert.deepEqual(changedTables(before, after), IMPORT_TABLES, "only the recruit import tables changed");
  assert.deepEqual(Object.fromEntries(IMPORT_TABLES.map((n) => [n, after[n]!.n - before[n]!.n])), {
    "public.recruit_checklist_items": 2, "public.recruit_fulltimers": 1, "public.recruit_interviews": 2, "public.recruit_invitations": 2, "public.recruit_job_applications": 2,
    "public.recruit_jobs": 2, "public.recruit_legacy_checklist_ticks": 2, "public.recruit_legacy_stories": 3, "public.recruit_pipeline_cards": 3, "public.recruit_request_applications": 2, "public.recruit_requests": 2,
  }, "each import table gained exactly the planned rows");
  assert.deepEqual(await nativeRows(w), native, "native request status and native card stage unchanged");

  // The private report names the unresolved staff id and binds every planner revision; the receipt carries counts only.
  const report = first.report();
  assert.deepEqual(report.staff.unresolved, { unresolved: ["10"] });
  assert.deepEqual(Object.keys(report.revisions).sort(), ["applications", "fulltimers", "interviews", "invitations", "jobs", "requests", "steps", "stories", "suggestions", "ticks"]);
  countsOnly(first.receipt, w.secrets);
  // Each source table is read whole once, counted before and after.
  const whole = (n: string) => h.reads.filter((q) => new RegExp(`FROM \`${n}\`( WHERE|$)`).test(q) && !q.includes("COUNT(*)")).length;
  assert.deepEqual(SOURCES.map(whole), SOURCES.map(() => 1), "each source table is read whole once");
});

test("RECRUIT_CLI_REPLAY: a second m4 recruit over the same legacy rows writes nothing and leaves every table identical row for row", async (t) => {
  const w = await world(t, "rclireplay");
  const { rows } = legacy(w);
  const h = await harness(t, w, () => rows);
  const first = await h.run();
  assert.equal(first.exit, 0, "the first run completes");
  const settled = await snapshot(w);
  const whole = await wholeRows(w, Object.keys(settled));
  const replay = await h.run();
  assert.deepEqual([replay.exit, replay.receipt.status], [0, "ok"], "the replay completes");
  assert.deepEqual(replay.receipt.recruit!.slices, Object.fromEntries(SLICES.map((k) => [k, clean(k, 0, SIZES[k])])), "replay: every row unchanged, nothing written");
  assert.deepEqual(await wholeRows(w, Object.keys(settled)), whole, "replay: every table identical row for row");
  countsOnly(replay.receipt, w.secrets);
});

test("RECRUIT_CLI_HELD_PERSON: a candidate who never signed in resolves to their held person, whose suggestion card and history are written for them, and a takeover keeps them", async (t) => {
  const w = await world(t, "rcliheldp");
  // Candidate 42 never signed in: no link, but the heldpeople step held them.
  const held = "legacy-candidate-42";
  await w.db.pool.query("DELETE FROM legacy_account_links WHERE legacy_candidate_id = '42'");
  const client = await w.db.pool.connect();
  try { await client.query("BEGIN"); await PostgresLegacyHeldPeople.hold(client, "rcli-held", [{ legacyCandidateId: "42", displayName: null }]); await client.query("COMMIT"); }
  finally { client.release(); }
  const { rows } = legacy(w);
  const h = await harness(t, w, () => rows);
  const first = await h.run();
  assert.deepEqual([first.exit, first.receipt.status, first.receipt.code], [0, "ok", undefined], "the run completes");
  const c = first.receipt.recruit!;
  assert.deepEqual(c.lookups.people, { looked: 3, mapped: 3 }, "the held candidate resolves like a linked one");
  assert.deepEqual(c.slices, Object.fromEntries(SLICES.map((k) => [k, clean(k, SIZES[k], 0)])), "every slice planned whole, written whole and reconciled clean");
  const { rows: cards } = await w.db.pool.query("SELECT person_principal_id AS p FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid IS NOT NULL AND person_principal_id = $1", [held]);
  assert.equal(cards.length, 1, "the held person's suggestion card is theirs");
  countsOnly(first.receipt, [...w.secrets, held]);

  // A takeover links the held principal itself: a replay writes nothing.
  await w.db.pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, '42', $2, 'staff')", [held, "e".repeat(64)]);
  const replay = await h.run();
  assert.deepEqual([replay.exit, replay.receipt.recruit!.slices], [0, Object.fromEntries(SLICES.map((k) => [k, clean(k, 0, SIZES[k])]))], "after a takeover every row is unchanged");
});

test("RECRUIT_CLI_HELD: a changed request is held as a conflict and holds its children down the chain; the run ends incomplete and overwrites nothing", async (t) => {
  const w = await world(t, "rcliheld");
  const l = legacy(w);
  let rows = l.rows;
  const h = await harness(t, w, () => rows);
  assert.equal((await h.run()).exit, 0, "the first run completes");
  const before = await snapshot(w);
  const whole = await wholeRows(w, Object.keys(before));

  rows = { ...rows, request: rows.request.map((r) => r.request_uuid === l.R1 ? { ...r, request_position_title: "Import Test Cashier, renamed" } : r) };
  const second = await h.run();
  assert.deepEqual([second.exit, second.receipt.status], [3, "incomplete"], "a changed request makes the run incomplete");
  const c = second.receipt.recruit!;
  assert.deepEqual([c.slices.requests.conflicts, c.slices.requests.unchanged, c.slices.requests.changed], [1, 1, 1], "R1 is held as a conflict, R2 unchanged");
  assert.deepEqual(Object.fromEntries(SLICES.map((k) => [k, c.slices[k].issues])), {
    requests: {}, fulltimers: {}, steps: {},
    suggestions: { no_request: 2 }, stories: { unresolved_card: 2 }, invitations: { no_request: 1 }, applications: { no_request: 1 },
    interviews: { no_application: 1 }, jobs: { no_request: 1 }, interests: { no_job: 1 }, ticks: { unresolved_request: 1 },
  }, "every R1 child is held by its planner, down the chain");
  assert.ok(SLICES.every((k) => c.slices[k].conflicts === (k === "requests" ? 1 : 0) && Object.keys(c.slices[k].refused).length === 0),
    "children are held by the planners, so the store refuses none and meets no other conflict");
  const heldFirstRun = { suggestions: 2, stories: 2, invitations: 1, applications: 1, interviews: 1, jobs: 1, interests: 1, ticks: 1 };
  for (const [k, n] of Object.entries(heldFirstRun) as [keyof typeof heldFirstRun, number][]) {
    assert.equal(c.slices[k].held, n, `reported first-run children are kept and held: ${k}`);
  }
  assert.deepEqual([c.stories.heldRows, c.stories.balanced, c.complete, c.clean], [2, true, false, false], "the run is neither complete nor clean");
  assert.deepEqual(second.report().slices.requests.conflicts, [l.R1], "the private report names the held request");
  assert.deepEqual(changedTables(before, await snapshot(w)), [], "the second run changes no table");
  assert.deepEqual(await wholeRows(w, Object.keys(before)), whole, "the second run: every table identical row for row");
  countsOnly(second.receipt, w.secrets);
});

test("RECRUIT_CLI_REFUSED: a run naming another target, and a source whose row count changes during its read, are refused before any write", async (t) => {
  for (const kind of ["otherTarget", "tornStory", "tornStaff"] as const) {
    const w = await world(t, `rclir${kind.toLowerCase().slice(0, 7)}`);
    const { rows } = legacy(w);
    const h = await harness(t, w, () => rows, kind === "otherTarget");
    const before = await snapshot(w);
    if (kind === "tornStory") h.shrinkNext("story");
    if (kind === "tornStaff") h.shrinkNext("staff");
    const refused = await h.run();
    if (kind === "otherTarget") {
      assert.deepEqual([refused.exit, refused.receipt.status, refused.receipt.code], [2, "refused", "target"], "a run naming another target is refused");
      assert.equal(h.reads.length, 0, "a refused target reads nothing from legacy");
    } else {
      assert.deepEqual([refused.exit, refused.receipt.status, refused.receipt.code], [2, "refused", "inputIncomplete"], `${kind}: a read whose row count differs from its count is refused`);
    }
    assert.equal(refused.receipt.recruit, undefined, `${kind}: a refused run publishes no counts`);
    assert.deepEqual(changedTables(before, await snapshot(w)), [], `${kind}: every public table keeps its count and digest`);
  }
});
