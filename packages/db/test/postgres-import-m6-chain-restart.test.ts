import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { before, test, type TestContext } from "node:test";
import pg from "pg";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, WRITER_LOCK_KEY, type CliDeps, type M4Receipt, type WriteTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES } from "../../../tools/legacy-import/src/m4-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-6 chain restart safety, on synthetic rows only: the whole M-1 to M-5 operator chain of the M-6 baseline
// (postgres-import-m6-baseline: keycheck, plan, write, promote, linkreport, doccheck, doccopy, docpromote, staffwork,
// candidatework, recruit, payhistory, in docs/lanes/cutover/PLAN.md order), stopped part way in three ways, then run
// again whole from keycheck with a fresh M4_INVOCATION for every mode, as PLAN tells the operator to:
//   - stopped between two modes: after doccopy, before docpromote (the operator stops the chain there);
//   - stopped inside one mode: staffwork's writer session is terminated while its stand-up answers transaction waits on
//     a row lock, so the mode ends failed (writerLost, exit 1) with every staff table unconfirmed, and the chain stops;
//   - stopped by a stuck writer: a session still holding the one-writer lock makes recruit refuse writerBusy (exit 2)
//     and change no row; the stuck session then ends and the chain stops.
// After the full re-run every mode exits 0 ok, and:
//   - the database matches a twin database that ran the chain once without a stop, row for row in every enumerated
//     public table (pg_tables), with the same exclusions as the per-mode restart suites (named below), and the staging and
//     live document buckets match the twin's object for object;
//   - no legacy row has two id-map rows, no person two contact promotions and no staged document two promotions;
//   - every receipt of every run, the stopped ones included, carries counts and codes only (no name, address, phone,
//     civil number, legacy uuid, document key or legacy text);
//   - a third full pass inserts nothing: no table changes but the doccopy checkpoints (one per doccopy run) and the
//     latest-write stamp.
// It is a characterization of today's CLI and stores, not a change to them, not a host restart, not a rehearsal on
// staging and not release verification. The stop is the test itself: it ends the chain, terminates the one session
// that holds the writer lock, or holds that lock from another session.
//
// Each journey and its twin run in databases of their own (helpers/isolated-import-database, prefix m6cr_<run>_, where
// <run> is M6_CHAIN_RESTART_RUN or "local"), created, migrated and proven fresh, used by every CLI connection and the
// document promotion, and dropped afterwards; the CLI's temporary directory is named m6cr-<run>-. The legacy, staging
// and live document buckets are in memory. Synthetic data only: no legacy copy is read.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (M6_CHAIN_RESTART_LEDGER, set only by the harness, with
 * M6_CHAIN_RESTART_RUN): before each CREATE the suite appends `INTENT <name>`, and once the CREATE has committed
 * `CREATED <name>`, so the harness drops exactly the databases this run made, and nothing it merely finds under the
 * run's prefix. Run directly, nothing is recorded.
 */
const LEDGER = process.env.M6_CHAIN_RESTART_LEDGER;
if (LEDGER !== undefined && (process.env.M6_CHAIN_RESTART_RUN === undefined || path.basename(LEDGER) !== `${process.env.M6_CHAIN_RESTART_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("M6_CHAIN_RESTART_LEDGER is not this run's ledger");
/**
 * M6_CHAIN_RESTART_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously,
 * between a CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.M6_CHAIN_RESTART_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's admin tag (`<run prefix>admin`), so the harness's sweep can end it by that tag
  // even before its CREATE shows in pg_stat_activity (helpers/run-database-ledger).
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.M6_CHAIN_RESTART_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "M6_CHAIN_RESTART_RUN is a short lower-case token");
const PREFIX = `m6cr_${RUN}_`;
before(() => {
  assert.ok(URL, "DATABASE_URL is required for the M-6 chain restart journeys");
});

const NOW = "2026-12-25T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
/** The mirror generation, fixed in every database: a promoted document's id and version derive from it, so the twin's match. */
const GENERATION = "9a7b5c3d-1e2f-4a6b-8c0d-2e4f6a8b0c1d";
const TARGET_ID = "7c3d1e5f-2a4b-4c6d-9e8f-0a1b2c3d4e5f";
const OPERATOR = "import-operator-m6-chain";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
const ACTOR = createHash("sha256").update("legacy-import:m6-chain-restart").digest("hex");
const KEYS = { digest: createHash("sha256").update("m6-chain:digest").digest(), civilId: createHash("sha256").update("m6-chain:civil").digest() };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
const STAGING = { account: "0123456789abcdef".repeat(2), bucket: "sh-staging-legacy-docs" };
const LIVE = { account: "a1b2c3d4e5f60718".repeat(2), bucket: "sh-live-docs", org: "org-docs" };
type Row = Record<string, unknown>;
type Db = IsolatedImportDatabase;

const crc32 = (bytes: Buffer) => { let c = 0xffffffff; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0); } return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => { const b = Buffer.alloc(data.length + 12); b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4); return b; };
const png = (color: number) => { const h = Buffer.alloc(13); h.writeUInt32BE(1, 0); h.writeUInt32BE(1, 4); h[8] = 8; h[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", h), chunk("IDAT", deflateSync(Buffer.from([0, color, 0, 0]))), chunk("IEND", Buffer.alloc(0))]); };

function memoryBucket() {
  const objects = new Map<string, Buffer>();
  const staging: StagingObjects = {
    async read(key, max) { const o = objects.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
    async put(key, bytes) { if (objects.has(key)) return "exists"; objects.set(key, Buffer.from(bytes)); return "written"; },
    async list(prefix, page) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (page.after === undefined || k > page.after)).sort();
      return keys.length > page.limit ? { keys: keys.slice(0, page.limit), next: keys[page.limit - 1]! } : { keys };
    },
  };
  const live = {
    read: async (k: string, n: number) => { const b = objects.get(k); if (!b || b.length > n) throw new Error("unavailable"); return Buffer.from(b); },
    writeImmutable: async (k: string, b: Buffer) => { const old = objects.get(k); if (old) { if (!old.equals(b)) throw new Error("unavailable"); return; } objects.set(k, Buffer.from(b)); },
  };
  return { objects, staging, live };
}

const C1 = 41, C2 = 42, COMPANY = 7, STORE = 10;
const PHOTO = png(10);
const u = (n: number) => `6c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RECRUITER_EMAIL = "m6cr-recruiter@example.invalid";

/** The M-6 baseline's synthetic legacy rows (postgres-import-m6-baseline), with names of this suite's own. */
function legacy(): Record<string, Row[]> {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []]));
  const person = (id: number, n: number, extra: Row = {}): Row => ({
    candidate_id: id, deleted: 0, candidate_name: "Chain Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: 1, university_id: 1, candidate_area_uuid: "a1", store_id: STORE,
    candidate_phone: `+965520000${n}0`, profile_url: `m6cr-person-${n}`, candidate_civil_id: `29001020000${n}`, candidate_civil_need_verification: 0,
    candidate_email: `m6cr-person-${n}@example.invalid`, candidate_email_verification: 1,
    candidate_personal_photo: null, candidate_resume: null, candidate_civil_photo_front: null, candidate_civil_photo_back: null, ...extra,
  });
  const hour = (uuid: string, day: string, status: number): Row => ({
    candidate_working_hour_uuid: uuid, candidate_id: String(C1), store_id: String(STORE), date: day, start_time: `${day} 09:00:00`, end_time: `${day} 10:00:00`,
    total_time: 3600, start_location_lat: "29.3712", start_location_long: "47.9781", end_location_lat: "29.3712", end_location_long: "47.9781", note: null, status, via: "App",
  });
  const transfer = (id: number, extra: Row = {}): Row => ({ transfer_id: id, parent_transfer_id: null, company_id: COMPANY, total: "21.500", company_total: "30.000",
    currency_code: "KWD", transfer_status: 4, start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra });
  const line = (id: number, transferId: number, extra: Row = {}): Row => ({ tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: C1, store_id: STORE, company_id: COMPANY,
    contract_uuid: null, candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
    candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra });
  const R1 = u(1), S1 = u(2), A1 = u(3), J1 = u(4), RC1 = u(5);
  return {
    ...empty,
    country: [{ country_id: 1, country_name_en: "Country Chain", country_nationality_name_en: "National Chain" }],
    university: [{ university_id: 1, university_name_en: "University Chain", deleted: 0 }],
    area: [{ area_uuid: "a1", area_name_en: "Area Chain" }],
    company: [{ company_id: COMPANY, parent_company_id: null, deleted: 0, company_name: "Company Chain" }],
    store: [{ store_id: STORE, company_id: COMPANY, brand_uuid: null, mall_uuid: null, store_name: "Store Chain", store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 }],
    candidate: [person(C1, 1, { candidate_personal_photo: "m6cr-photo-41.png" }), person(C2, 2)],
    // M-5 staff time: legacy staff 9 is the recruiter.
    staff: [{ staff_id: 9, staff_email: RECRUITER_EMAIL, deleted: 0, hours_per_day: 8 }],
    staff_work_session: [{ work_session_uuid: u(11), staff_id: 9, total_minutes: 90, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:30:00" }],
    daily_standup_question: [{ question_uuid: u(12), question: "What did you finish yesterday?", created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" }],
    daily_standup_answer: [{ answer_uuid: u(13), staff_id: 9, question_uuid: u(12), question: "What did you finish yesterday?", answer: "Synthetic chain answer", created_at: "2026-11-01 09:30:00" }],
    // M-5 candidate hours: 41 at store 10.
    candidate_working_hour: [hour(u(21), "2026-11-01", 1)],
    candidate_work_log_feedback: [{ cwlf_uuid: u(22), candidate_id: String(C1), store_id: String(STORE), date: "2026-11-01", candidate_working_hour_uuid: u(21), status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: "2026-11-01 12:00:00" }],
    candidate_working_date: [{ cwd_uuid: u(23), candidate_id: String(C1), store_id: String(STORE), date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 }],
    // M-5 pay history: one complete transfer for 41.
    transfer: [transfer(100)],
    transfer_candidate: [line(1000, 100)],
    contract: [],
    // Recruit: one request for company 7 with one of each child naming candidate 41 or 42.
    request: [{ request_uuid: R1, company_id: COMPANY, request_position_type: 2, request_position_title: "Chain Cashier", request_job_description: "Chain till",
      request_compensation: "3 KWD an hour", request_number_of_employees: 1, request_location: null, request_status: "started", request_priority: 1, gender: 0,
      request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null }],
    fulltimer: [], fulltimer_tags: [], fulltimer_skill: [], fulltimer_experience: [],
    suggestion: [{ suggestion_uuid: S1, request_uuid: R1, candidate_id: C1, fulltimer_uuid: null, suggestion_status: 1, suggestion_datetime: "2024-03-02 10:00:00" }],
    story: [{ story_uuid: u(31), request_uuid: R1, suggestion_uuid: S1, staff_id: 9, story_status: 2, story_time_spent: 30, number_of_employees: 1, is_old: 0,
      story_created_at: "2024-03-02 10:30:00", story_last_updated_at: "2024-03-03 09:00:00" }],
    invitation: [{ invitation_uuid: u(32), request_uuid: R1, candidate_id: C2, invitation_status: 1, invitation_seen_in: null, invitation_app_seen_at: null,
      invitation_created_at: "2024-03-02 10:00:00", invitation_updated_at: "2024-03-03 11:00:00" }],
    request_application: [{ application_uuid: A1, request_uuid: R1, candidate_id: C1, fulltimer_uuid: null, status: 1, created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" }],
    request_interview: [{ request_interview_uuid: u(33), request_uuid: R1, application_uuid: A1, candidate_id: C1, fulltimer_uuid: null, status: 1,
      interview_at: "2024-03-05 13:00:00", created_at: "2024-03-04 10:00:00", updated_at: "2024-03-06 09:00:00" }],
    job: [{ job_uuid: J1, request_uuid: R1, area_uuid: "a1", position: "Chain Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: 1, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null }],
    job_skills: [],
    job_interest: [{ job_interest_uuid: u(34), job_uuid: J1, candidate_id: C2, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" }],
    request_checklist: [{ request_checklist_uuid: RC1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" }],
    note: [{ note_uuid: u(35), request_uuid: R1, request_checklist_uuid: RC1 }],
  };
}
const OBJECTS = new Map([["candidate-profile-photos/m6cr-photo-41.png", PHOTO]]);
/** Strings that must never appear in a receipt: names, addresses, phones, civil numbers, handles, legacy uuids, keys and texts. */
const SECRETS = ["Chain Person", "@example.invalid", "+96552", "m6cr-person", "m6cr-recruiter", "29001020000", "Company Chain", "Store Chain", "Area Chain",
  "m6cr-photo", "candidate-profile-photos", "Chain Cashier", "Chain Barista", "Chain till", "Synthetic chain answer", "finish yesterday", "6c000000-0000-4000-8000"];

/** A fresh database of the journey's own, proven empty of people, with the operator, the staging marker and the recruiter. */
async function world(t: TestContext, label: string): Promise<Db> {
  const db = await ownDatabase(label, (drop) => t.after(drop), PREFIX);
  const { pool } = db;
  assert.equal((await pool.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, db.name, "every connection is to the journey's own database");
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows, [{ p: 0, m: 0 }],
    "the journey's own database starts with no person and no id map");
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await pool.query(`INSERT INTO legacy_import_target (environment, target_id, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5, $6)`, [TARGET_ID, STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  // The recruiter legacy staff 9 resolves to: issuer-verified, staff on the operator.
  const recruiter = "m6cr-recruiter";
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [recruiter, RECRUITER_EMAIL]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [recruiter, RECRUITER_EMAIL]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [recruiter, OPERATOR]);
  return db;
}

type Wrap = (target: WriteTarget) => WriteTarget;
/** The CLI on the journey's database, its buckets in memory; `once` runs one mode with a fresh invocation name. */
function cliOn(t: TestContext, db: Db) {
  const sources = legacy();
  const dir = mkdtempSync(path.join(tmpdir(), `m6cr-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = GENERATION, lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-25T01:00:00.000Z", finishedAt: "2026-12-25T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: sources.candidate!.length } }));
  const staging = memoryBucket(), live = memoryBucket();
  const bucket: LegacyObjectReader = { read: async (key, max) => { const o = OBJECTS.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; } };
  /** Each run's invocation name as its mode (`<doccheck>`), for the twin comparison: which run a row names is asserted on its own. */
  const names = new Map<string, string>();
  const once = async (mode: string, extra: Record<string, string> = {}, wrap?: Wrap) => {
    const invocation = randomUUID();
    names.set(invocation, `<${mode}>`);
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
        M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
        M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org, ...extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
        if (table === "interview_evaluation") return [{ n: 0 }];
        const rows = sources[table];
        assert.ok(rows, `the fixture holds every table the CLI reads: ${table}`);
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      // Every CLI connection is to the journey's own database, or the run fails.
      target: (e) => { const target = postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, OPERATOR, { digest: KEYS.digest, civilId: KEYS.civilId }); return wrap ? wrap(target) : target; },
      bucket: () => bucket,
      staging: () => staging.staging,
      promoter: (e) => {
        const partitions = new PostgresDocumentPartitions(db.own(e.M4_DATABASE_URL));
        const promotion = new LegacyDocumentPromotion({ partitions, objects: live.live, orgId: LIVE.org });
        return { promote: (p, s, b, binding) => promotion.promote(p, s, b, binding), close: async () => { await partitions.close(); } };
      },
      provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT }),
      now: () => new Date(NOW),
      log: () => undefined,
      error: () => undefined,
    };
    const exit = await main([mode], d);
    const receipt = JSON.parse(readFileSync(path.join(dir, "out", `${invocation}.${mode}.receipt.json`), "utf8")) as M4Receipt;
    return { exit, invocation, receipt };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((n) => n.endsWith(".receipt.json")).sort().map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { once, receipts, names, staging, live };
}
type Cli = ReturnType<typeof cliOn>;
type Run = Awaited<ReturnType<Cli["once"]>>;

/** The two candidates, linked by staff after the first write, as people sign in between import steps. */
async function link(pool: Db["pool"]) {
  for (const [principal, legacyId, email] of [["m6cr-person-41", C1, "m6cr-person-1@example.invalid"], ["m6cr-person-42", C2, "m6cr-person-2@example.invalid"]] as const) {
    await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Chain Person', $2)", [principal, email]);
    await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [principal, OPERATOR]);
    await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principal, String(legacyId), "a".repeat(64)]);
  }
}

/** The chain, in PLAN order (docs/lanes/cutover/PLAN.md item 2), as postgres-import-m6-baseline runs it. */
const MODES = ["keycheck", "plan", "write", "promote", "linkreport", "doccheck", "doccopy", "docpromote", "staffwork", "candidatework", "recruit", "payhistory"] as const;
type Mode = typeof MODES[number];
/** Where a first chain stops: the operator stops before `before`, or the run of `at` ends with `expect` (exit, status, code) and the chain stops there. */
type Stop = { readonly before: Mode } | { readonly at: Mode; readonly wrap?: Wrap; readonly setup?: () => Promise<void>; readonly expect: readonly [number, string, string] };
/**
 * One chain: each mode with a fresh invocation name and the accepted runs before it (the write for promote, the doccheck
 * for doccopy, the doccopy and the staged set for docpromote). Every mode that runs to the end exits 0 with status ok.
 * Returns the runs, and the stopped run when the chain ended inside a mode.
 */
async function chain(cli: Cli, options: { linkAfterWrite?: () => Promise<void>; stop?: Stop } = {}) {
  const runs: Partial<Record<Mode, Run>> = {};
  for (const mode of MODES) {
    if (options.stop && "before" in options.stop && options.stop.before === mode) return { runs };
    const extra: Record<string, string> = mode === "write" ? { M4_EXPECTED_PLAN: runs.plan!.receipt.plan! }
      : mode === "promote" ? { M4_ACCEPTED_WRITE: runs.write!.invocation, M4_EXPECTED_PLAN: runs.plan!.receipt.plan! }
      : mode === "doccopy" ? { M4_ACCEPTED_DOCCHECK: runs.doccheck!.invocation }
      : mode === "docpromote" ? { M4_ACCEPTED_DOCCOPY: runs.doccopy!.invocation, M4_EXPECTED_STAGED: runs.doccheck!.receipt.documents!.set }
      : {};
    if (mode === "promote") await options.linkAfterWrite?.();
    const stop = options.stop && "at" in options.stop && options.stop.at === mode ? options.stop : undefined;
    await stop?.setup?.();
    const r = await cli.once(mode, extra, stop?.wrap);
    if (stop) {
      assert.deepEqual([r.exit, r.receipt.status, r.receipt.code], [...stop.expect], `${mode} ends the chain as expected`);
      return { runs, stopped: r };
    }
    assert.deepEqual([r.exit, r.receipt.status, r.receipt.code], [0, "ok", undefined], `${mode} exits 0 with status ok`);
    runs[mode] = r;
  }
  return { runs };
}

/** Every public table's rows as text, whole. */
async function exact(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
const changed = (a: Record<string, string[]>, b: Record<string, string[]>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => JSON.stringify(a[n] ?? []) !== JSON.stringify(b[n] ?? [])).sort();

/**
 * Clock-default columns the import writes itself on every imported row, so they stay in the twin comparison (the union
 * of the per-mode restart suites' lists: postgres-import-write-restart-safety, -recruit-cli-restart and -restart-safety):
 * legacy times, or the run's fixed clock where legacy has none.
 */
const IMPORT_WRITTEN: Record<string, readonly string[]> = {
  "public.company_contacts": ["created_at", "updated_at"],
  "public.organization_stores": ["created_at", "updated_at"],
  "public.recruit_checklist_items": ["created_at", "updated_at"],
  "public.recruit_fulltimers": ["created_at", "updated_at"],
  "public.recruit_interviews": ["created_at"],
  "public.recruit_invitations": ["created_at", "updated_at"],
  "public.recruit_job_applications": ["created_at"],
  "public.recruit_jobs": ["created_at", "updated_at"],
  "public.recruit_pipeline_cards": ["created_at", "updated_at"],
  "public.recruit_request_applications": ["created_at"],
  "public.recruit_requests": ["created_at", "updated_at"],
  "public.work_decisions": ["decided_at"],
  "public.work_standup_answers": ["created_at"],
  "public.work_standup_questions": ["created_at", "updated_at"],
};
/**
 * Columns two databases can never agree on, each left out by the per-mode restart suite named: a value sealed with a
 * fresh nonce (write, promote), the keycheck's sealed check and its time (write), each database's own invocation names
 * (the latest-write stamp, write; a staged document's copy run, doccopy; a document promotion's run, docpromote), times
 * stamped from the clock by a statement rather than a default (promote, docpromote), and the civil ID OCR job docpromote
 * queues (docpromote). The doccopy checkpoints are compared on their own (`checkpoints`), as in -doccopy-restart: each
 * doccopy run keeps its own.
 */
const RANDOMIZED: Record<string, readonly string[]> = {
  "public.legacy_candidate_contacts": ["civil_number_ciphertext"],
  "public.legacy_import_target": ["civil_key_check", "civil_key_check_set_at"],
  "public.legacy_import_last_write": ["invocation"],
  "public.legacy_access_handoff": ["reconciled_invocation", "reconciled_at", "activated_invocation", "activated_at"],
  "public.person_civil_ids": ["number_ciphertext"],
  "public.person_profiles": ["phone_written_at", "profile_handle_written_at"],
  "public.candidate_document_store_authority": ["first_write_at"],
  "public.civil_id_ocr_jobs": ["created_at", "id", "not_before", "updated_at"],
};
/**
 * Digests over the platform ids the chain itself draws at random (the M-4 write's organization, store and catalogue ids,
 * the recruit and work rows' ids), so two databases can never agree on them. The per-mode suites compare these because
 * they seed those ids fixed; here the chain draws them, so they are left out, and only these. That a re-run and a third
 * pass keep every stored digest is shown by their counts (unchanged, never updated or conflicting) and by the third pass
 * changing no row.
 */
const ID_DIGESTS: Record<string, readonly string[]> = Object.fromEntries([
  ["public.legacy_pay_history_lines", ["digest"]], ["public.legacy_pay_history_transfers", ["digest"]],
  ...["interviews", "invitations", "job_applications", "jobs", "legacy_checklist_ticks", "legacy_stories", "pipeline_cards", "request_applications", "requests"]
    .map((n) => [`public.recruit_${n}`, ["legacy_digest"]] as const),
  ["public.work_assignments", ["legacy_digest"]], ["public.work_decisions", ["legacy_digest"]],
]);
const APART = ["public.legacy_document_copy_checkpoints"];
/** Every clock- or sequence-default column per public table, as the database reports them. */
async function defaultedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows } = await pool.query<{ t: string; cols: string[] }>(`SELECT format('%I.%I', table_schema, table_name) AS t, array_agg(column_name::text ORDER BY column_name) AS cols
    FROM information_schema.columns WHERE table_schema = 'public'
      AND (is_identity = 'YES' OR column_default ~* '(now\\(\\)|clock_timestamp\\(\\)|current_timestamp|transaction_timestamp|statement_timestamp|localtimestamp|nextval\\()')
    GROUP BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.cols]));
}
/** The columns left out of the twin comparison: clock- or sequence-filled on an imported row, or in RANDOMIZED. */
async function generatedColumns(pool: pg.Pool): Promise<Record<string, string[]>> {
  const defaulted = await defaultedColumns(pool);
  // Every column the import is said to write itself really has a clock default: otherwise the list is stale.
  for (const [t, cols] of Object.entries(IMPORT_WRITTEN)) for (const c of cols) assert.ok(defaulted[t]?.includes(c), `${t}.${c} is a clock-default column`);
  const { rows } = await pool.query<{ c: string }>("SELECT format('%I.%I.%I', table_schema, table_name, column_name) AS c FROM information_schema.columns WHERE table_schema = 'public'");
  const columns = new Set(rows.map((r) => r.c));
  for (const [t, cols] of Object.entries({ ...RANDOMIZED, ...ID_DIGESTS })) for (const c of cols) assert.ok(columns.has(`${t}.${c}`), `${t}.${c} exists: the left-out list is not stale`);
  const tables = new Set([...Object.keys(defaulted), ...Object.keys(RANDOMIZED), ...Object.keys(ID_DIGESTS)]);
  return Object.fromEntries([...tables].map((t) => [t, [...new Set([...(defaulted[t] ?? []).filter((c) => !(IMPORT_WRITTEN[t] ?? []).includes(c)), ...(RANDOMIZED[t] ?? []), ...(ID_DIGESTS[t] ?? [])])].sort()]));
}
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Recruit tables and the column holding each row's legacy uuid (postgres-import-recruit-cli-restart). */
const RECRUIT_LEGACY: Record<string, string> = {
  "public.recruit_checklist_items": "legacy_uuid", "public.recruit_fulltimers": "legacy_fulltimer_uuid", "public.recruit_interviews": "legacy_interview_uuid",
  "public.recruit_invitations": "legacy_invitation_uuid", "public.recruit_job_applications": "legacy_job_interest_uuid", "public.recruit_jobs": "legacy_job_uuid",
  "public.recruit_legacy_checklist_ticks": "legacy_note_uuid", "public.recruit_legacy_stories": "legacy_story_uuid", "public.recruit_pipeline_cards": "legacy_suggestion_uuid",
  "public.recruit_request_applications": "legacy_application_uuid", "public.recruit_requests": "legacy_request_uuid",
};
/**
 * Platform ids the import draws at random, each with a name for the legacy row it stands for (the union of the per-mode
 * suites' rules): every id map row's platform id, the id of every row that carries its own legacy_ref, and every recruit
 * row's id by its legacy uuid.
 */
async function randomIds(pool: pg.Pool): Promise<{ id: string; name: string }[]> {
  const { rows: maps } = await pool.query<{ id: string; name: string }>(
    "SELECT platform_id::text AS id, format('<%s:%s:%s>', entity, legacy_table, legacy_id) AS name FROM legacy_id_maps WHERE platform_id IS NOT NULL");
  const { rows: refTables } = await pool.query<{ t: string }>(`SELECT format('%I.%I', c.table_schema, c.table_name) AS t FROM information_schema.columns c
    JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name AND i.column_name = 'id'
    JOIN pg_tables p ON p.schemaname = c.table_schema AND p.tablename = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'legacy_ref' ORDER BY 1`);
  const refs = (await Promise.all(refTables.map(async ({ t }) =>
    (await pool.query<{ id: string; name: string }>(`SELECT id::text AS id, format('<%s:%s>', $1::text, legacy_ref) AS name FROM ${t} WHERE legacy_ref IS NOT NULL`, [t])).rows))).flat();
  const recruit = (await Promise.all(Object.entries(RECRUIT_LEGACY).map(async ([t, c]) =>
    (await pool.query<{ id: string; name: string }>(`SELECT id::text AS id, format('<%s:%s>', $1::text, ${c}) AS name FROM ${t} WHERE ${c} IS NOT NULL`, [t])).rows))).flat();
  return [...maps, ...refs, ...recruit].filter((x) => UUID_TEXT.test(x.id));
}
/** Every public table's rows as text, without the left-out columns, with each random platform id written as its legacy row; the checkpoints apart. */
async function comparable(pool: pg.Pool, names: ReadonlyMap<string, string>): Promise<Record<string, string[]>> {
  const skip = await generatedColumns(pool);
  const ids = [...await randomIds(pool), ...[...names].map(([id, name]) => ({ id, name }))];
  const named = (text: string) => ids.reduce((acc, x) => acc.replaceAll(x.id, x.name), text);
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.filter(({ t }) => !APART.includes(t)).map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT (to_jsonb(x) - $1::text[])::text AS r FROM ${t} x`, [skip[t] ?? []])).rows.map((x) => named(x.r)).sort()] as const)));
}
/** A bucket's objects, each key with the digest of its bytes. */
const objects = (bucket: Map<string, Buffer>) => [...bucket.entries()].map(([k, b]) => `${k} ${createHash("sha256").update(b).digest("hex")}`).sort();
/** The doccopy checkpoints, one per doccopy run: each run's accepted doccheck and its entries' rules. */
async function checkpoints(pool: pg.Pool) {
  const { rows } = await pool.query<{ checkpoint: { entries?: { rule?: string }[] } }>("SELECT checkpoint FROM legacy_document_copy_checkpoints");
  return rows.map((r) => (r.checkpoint.entries ?? []).map((e) => e.rule));
}
/** Legacy rows with two id-map rows, people with two contact promotions, staged documents with two promotions: all must be none. */
async function duplicates(pool: pg.Pool) {
  const q = async (sql: string) => (await pool.query<{ n: number }>(sql)).rows[0]!.n;
  return {
    idMaps: await q("SELECT count(*)::int AS n FROM (SELECT entity, legacy_table, legacy_id FROM legacy_id_maps GROUP BY 1, 2, 3 HAVING count(*) > 1) d"),
    contactPromotions: await q("SELECT count(*)::int AS n FROM (SELECT legacy_candidate_id FROM legacy_contact_promotions GROUP BY 1 HAVING count(*) > 1) d"),
    documentPromotions: await q("SELECT count(*)::int AS n FROM (SELECT legacy_candidate_id, kind FROM legacy_document_promotions GROUP BY 1, 2 HAVING count(*) > 1) d"),
  };
}

/** Every receipt of every run carries counts and codes only. */
function countsOnly(cli: Cli) {
  const files = cli.receipts();
  assert.ok(files.length > 0, "there are receipts to check");
  for (const f of files) for (const v of SECRETS) assert.ok(!f.text.includes(v), `every receipt carries counts and codes only: no ${v}`);
}

/** A twin database that ran the chain once, uninterrupted: the database and buckets as every journey should end. */
async function twin(t: TestContext) {
  const db = await world(t, "twin");
  const cli = cliOn(t, db);
  await chain(cli, { linkAfterWrite: () => link(db.pool) });
  assert.deepEqual(await duplicates(db.pool), { idMaps: 0, contactPromotions: 0, documentPromotions: 0 }, "the twin has no duplicate");
  return { rows: await comparable(db.pool, cli.names), checkpoints: await checkpoints(db.pool), staging: objects(cli.staging.objects), live: objects(cli.live.objects) };
}
type Twin = Awaited<ReturnType<typeof twin>>;

/** Holders of the CLI's writer lock in the fixture database only (advisory locks are per database; pg_locks lists the whole server). */
const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const WRITER_HELD = `l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = ${THIS_DATABASE}
  AND ((l.classid::bigint << 32) | l.objid::bigint) = ${WRITER_LOCK_KEY}`;
/** Writer lock holders once a session has ended: polled for up to 2 seconds, as the per-mode suites do. */
async function writerHoldersAfterExit(pool: pg.Pool): Promise<number> {
  const holders = async () => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l WHERE ${WRITER_HELD}`)).rows[0]!.n;
  let n = await holders();
  for (let i = 0; i < 100 && n !== 0; i++) { await new Promise((r) => setTimeout(r, 50)); n = await holders(); }
  return n;
}

/**
 * The full re-run after a stop, from keycheck with fresh names, then the checks: every mode ok, the database row for row
 * and both buckets object for object as the twin's, no duplicate, the checkpoints, receipts with counts and codes only,
 * and a third full pass that inserts nothing. `doccopies` is how many doccopy runs the journey made before the re-run.
 */
async function rerunConverges(db: Db, cli: Cli, theTwin: Twin, doccopies: number) {
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "before the re-run, no session in the fixture database holds the writer lock");
  const rerun = await chain(cli);
  assert.equal(await writerHoldersAfterExit(db.pool), 0, "the re-run released the writer lock");
  const mine = await comparable(db.pool, cli.names);
  assert.deepEqual(Object.keys(mine), Object.keys(theTwin.rows), "the same tables");
  for (const n of Object.keys(theTwin.rows)) assert.deepEqual(mine[n], theTwin.rows[n], `${n} matches the uninterrupted twin row for row`);
  assert.deepEqual(objects(cli.staging.objects), theTwin.staging, "the staging bucket matches the twin's object for object");
  assert.deepEqual(objects(cli.live.objects), theTwin.live, "the live bucket matches the twin's object for object");
  assert.deepEqual(await duplicates(db.pool), { idMaps: 0, contactPromotions: 0, documentPromotions: 0 }, "no legacy row has two id-map rows and nothing was promoted twice");
  // One checkpoint per doccopy run: the first staged the photo, every later one found it unchanged, as in the twin's one.
  assert.deepEqual((await checkpoints(db.pool)).sort(), [theTwin.checkpoints[0]!, ...Array.from({ length: doccopies }, () => ["unchanged"])].sort(),
    "one checkpoint per doccopy run: the first stages the photo, the re-run's finds it unchanged");
  assert.deepEqual(theTwin.checkpoints, [["staged"]], "the twin's one doccopy staged the photo");

  // A third full pass inserts nothing.
  const before = await exact(db.pool);
  const third = await chain(cli);
  const inserted: string[] = [];
  const walk = (v: unknown, at: string): void => {
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "inserted" || k === "promoted" || k === "staged" || k === "updated") && typeof x === "number" && x !== 0) inserted.push(`${at}.${k}`);
      walk(x, `${at}.${k}`);
    }
  };
  for (const [mode, r] of Object.entries(third.runs)) walk(r!.receipt, mode);
  assert.deepEqual(inserted, [], "the third pass reports nothing inserted, promoted, staged or updated");
  assert.deepEqual(changed(before, await exact(db.pool)), ["public.legacy_access_handoff", "public.legacy_document_copy_checkpoints", "public.legacy_import_last_write"],
    "the third pass changes no table but the doccopy checkpoints, the latest-write stamp and its access handoff");
  assert.deepEqual(objects(cli.live.objects), theTwin.live, "and the live bucket is unchanged");
  countsOnly(cli);
  return rerun.runs;
}

test("M6_CHAIN_RESTART_BETWEEN the chain stopped after doccopy, before docpromote, holds only the modes that ran, and a full re-run with fresh names converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await world(t, "between");
  const cli = cliOn(t, db);
  const first = await chain(cli, { linkAfterWrite: () => link(db.pool), stop: { before: "docpromote" } });
  assert.deepEqual(Object.keys(first.runs), ["keycheck", "plan", "write", "promote", "linkreport", "doccheck", "doccopy"], "the modes up to doccopy ran");
  const held = await exact(db.pool);
  assert.deepEqual([held["public.legacy_document_promotions"]!.length, held["public.work_staff_sessions"]!.length, held["public.work_sessions"]!.length,
    held["public.recruit_requests"]!.length, held["public.legacy_pay_history_transfers"]!.length], [0, 0, 0, 0, 0], "no mode after doccopy wrote a row");
  assert.deepEqual([held["public.legacy_candidate_documents"]!.length, held["public.legacy_contact_promotions"]!.length], [1, 2], "the photo is staged and both people promoted");
  assert.deepEqual([cli.staging.objects.size, cli.live.objects.size], [1, 0], "the photo is in staging, not live");
  const rerun = await rerunConverges(db, cli, theTwin, 1);
  // The staged row is create-only, so it keeps naming the stopped chain's doccheck and doccopy; the promotion names the
  // re-run's docpromote and the re-run's doccopy, the one it was given as accepted.
  assert.deepEqual((await db.pool.query("SELECT doccheck_invocation::text AS check, copy_invocation::text AS copy FROM legacy_candidate_documents")).rows,
    [{ check: first.runs.doccheck!.invocation, copy: first.runs.doccopy!.invocation }], "the staged photo still names the stopped chain's doccheck and doccopy");
  assert.deepEqual((await db.pool.query("SELECT invocation::text AS run, accepted_copy::text AS copy FROM legacy_document_promotions")).rows,
    [{ run: rerun.docpromote!.invocation, copy: rerun.doccopy!.invocation }], "the promotion names the re-run's docpromote and the doccopy it accepted");
});

test("M6_CHAIN_RESTART_KILLED staffwork's writer session terminated mid-write ends failed with every staff table unconfirmed, and a full re-run with fresh names converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await world(t, "killed");
  const cli = cliOn(t, db);
  // A second session that holds the stand-up question's row, so staffwork's answers write (which must key-share-lock its
  // question) waits inside its transaction; the one session holding the writer lock is then terminated there.
  const blocker = new pg.Client({ connectionString: db.url });
  blocker.on("error", () => undefined);
  t.after(() => blocker.end().catch(() => undefined));
  await blocker.connect();
  let killer: Promise<{ terminated: boolean; gone: boolean }> | undefined;
  const wrap: Wrap = (target) => ({ ...target, workImport: (links) => {
    const store = target.workImport(links);
    return new Proxy(store, { get: (s, key) => key === "importStandupAnswers"
      ? async (rows: Parameters<typeof store.importStandupAnswers>[0]) => {
        await blocker.query("BEGIN");
        await blocker.query("SELECT 1 FROM work_standup_questions FOR UPDATE");
        killer = terminateWriterWhenBlocked(db.pool, /work_standup_answers/i).finally(() => blocker.query("ROLLBACK"));
        return store.importStandupAnswers(rows);
      }
      : (() => { const v = Reflect.get(s, key, s) as unknown; return typeof v === "function" ? v.bind(s) : v; })() });
  } });
  let first;
  try {
    first = await chain(cli, { linkAfterWrite: () => link(db.pool), stop: { at: "staffwork", wrap, expect: [1, "failed", "m4.writerLost"] } });
  } finally { await killer?.catch(() => undefined); }
  assert.deepEqual(await killer, { terminated: true, gone: true }, "the writer-lock holder was terminated and its session is gone");
  assert.deepEqual(first.stopped!.receipt.unconfirmed, ["work_standup_questions", "work_staff_sessions", "work_standup_answers", "work_staff_hours_per_day"],
    "every staff table is unconfirmed, in write order");
  assert.equal(first.stopped!.receipt.staffWork, undefined, "a failed run reports no counts");
  const held = await exact(db.pool);
  assert.deepEqual(["work_standup_questions", "work_staff_sessions", "work_standup_answers", "work_staff_hours_per_day", "work_sessions", "recruit_requests", "legacy_pay_history_transfers"]
    .map((n) => held[`public.${n}`]!.length), [1, 1, 0, 0, 0, 0, 0], "questions and sessions committed; no answer, hours or later mode");
  assert.equal(held["public.legacy_document_promotions"]!.length, 1, "every mode before staffwork finished");
  await rerunConverges(db, cli, theTwin, 1);
});

test("M6_CHAIN_RESTART_STUCK a stuck writer holding the writer lock makes recruit refuse writerBusy and change nothing, and once it ends a full re-run with fresh names converges on an uninterrupted twin", { timeout: 240_000 }, async (t) => {
  const theTwin = await twin(t);
  const db = await world(t, "stuck");
  const cli = cliOn(t, db);
  // A stuck writer: another session of the fixture database that holds the CLI's writer lock until it is terminated.
  const stuck = new pg.Client({ connectionString: db.url });
  stuck.on("error", () => undefined);
  t.after(() => stuck.end().catch(() => undefined));
  await stuck.connect();
  let before: Record<string, string[]> = {};
  const first = await chain(cli, { linkAfterWrite: () => link(db.pool), stop: { at: "recruit", expect: [2, "refused", "writerBusy"], setup: async () => {
    // The previous step's CLI has exited, but its backend can still hold the session lock for a moment: wait (2 s bound)
    // until no session holds it, so the stuck session's single try is a real test of taking a free lock.
    assert.equal(await writerHoldersAfterExit(db.pool), 0, "the previous step's writer has released the writer lock");
    const { rows: [held] } = await stuck.query<{ held: boolean }>(`SELECT pg_try_advisory_lock(${WRITER_LOCK_KEY}) AS held`);
    assert.equal(held!.held, true, "the stuck session holds the writer lock");
    before = await exact(db.pool);
  } } });
  assert.equal(first.stopped!.receipt.recruit, undefined, "a refused run reports no counts");
  assert.deepEqual(changed(before, await exact(db.pool)), [], "the refused recruit changed no row of any table");
  assert.deepEqual(["work_sessions", "recruit_requests", "legacy_pay_history_transfers"].map((n) => before[`public.${n}`]!.length), [1, 0, 0],
    "candidatework finished; no recruit or pay row");
  // The stuck writer's process ends: its session closes, which releases the advisory lock.
  const { rows: [me] } = await stuck.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  await db.pool.query("SELECT pg_terminate_backend($1)", [me!.pid]);
  for (let j = 0; j < 200 && (await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [me!.pid])).rowCount !== 0; j++) await new Promise((r) => setTimeout(r, 10));
  await rerunConverges(db, cli, theTwin, 1);
});

/**
 * The intended writer: the one session in the fixture database that holds the CLI's writer lock, once it waits on a row
 * lock while running a statement that matches `pattern`. Then the session is terminated; the result says whether
 * termination succeeded and the session is gone.
 */
async function terminateWriterWhenBlocked(pool: pg.Pool, pattern: RegExp) {
  for (let i = 0; i < 400; i++) {
    const { rows } = await pool.query<{ pid: number; query: string; waiting: boolean }>(`SELECT a.pid, a.query, a.wait_event_type = 'Lock' AND a.state = 'active' AS waiting
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid WHERE a.datname = current_database() AND ${WRITER_HELD}`);
    assert.ok(rows.length <= 1, "at most one session holds the writer lock");
    const w = rows[0];
    if (w?.waiting && pattern.test(w.query)) {
      const { rows: [done] } = await pool.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [w.pid]);
      let gone = false;
      for (let j = 0; j < 200 && !gone; j++) {
        gone = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [w.pid])).rowCount === 0;
        if (!gone) await new Promise((r) => setTimeout(r, 10));
      }
      return { terminated: done!.ok, gone };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the writer never waited on the held row");
}
