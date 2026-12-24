import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { main, MIRROR_IDENTITY_SQL, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES } from "../../../tools/legacy-import/src/m4-run.js";
import type { LegacyObjectReader } from "../../../tools/legacy-import/src/m2-document-check.js";
import type { StagingObjects } from "../../../tools/legacy-import/src/m2-copy.js";
import { LegacyDocumentPromotion } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PostgresDocumentPartitions } from "../../../packages/private-documents/src/r2-storage.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-6 synthetic full baseline: every M-1 to M-5 operator mode, in PLAN order (docs/lanes/cutover/PLAN.md item 2), over one
// synthetic legacy fixture in one database: M-4 catalogues and organizations with M-1 people (keycheck, plan, write), the
// person-contact promote on that write, M-3 linkreport, M-2 doccheck, doccopy and docpromote, then M-5 staffwork,
// candidatework, recruit and payhistory. Each mode's receipt is pinned whole; the one receipt that is not clean (recruit) is
// pinned with its reason. A second full pass on the same legacy rows is pinned too: it inserts nothing, and changes no
// table but the doccopy checkpoints and the latest-write stamp. The dispose gate is not run. It is a characterization of
// today's CLI and stores, not a change to them, not a rehearsal on staging and not release verification.
//
// It runs in a database of its own (helpers/isolated-import-database, prefix m6_baseline_), created, migrated and proven
// fresh before any write, used by every CLI connection and the document promotion, and dropped afterwards. The legacy,
// staging and live document buckets are in memory. Synthetic data only: no legacy copy is read.

const URL = process.env.DATABASE_URL ?? "";
const NOW = "2026-12-24T06:00:00.000Z";
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const TARGET_ID = "6b2c0d4e-1f3a-4b5c-8d7e-9f0a1b2c3d4e";
const OPERATOR = "import-operator-m6-baseline";
const REVISION = "b".repeat(40), ARTIFACT = "d".repeat(64);
const ACTOR = createHash("sha256").update("legacy-import:m6-baseline").digest("hex");
const KEYS = { digest: createHash("sha256").update("m6-baseline:digest").digest(), civilId: createHash("sha256").update("m6-baseline:civil").digest() };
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
const u = (n: number) => `6e000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RECRUITER_EMAIL = "m6-recruiter@example.invalid";

function legacy(): Record<string, Row[]> {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []]));
  const person = (id: number, n: number, extra: Row = {}): Row => ({
    candidate_id: id, deleted: 0, candidate_name: "Baseline Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: 1, university_id: 1, candidate_area_uuid: "a1", store_id: STORE,
    candidate_phone: `+965510000${n}0`, profile_url: `m6-person-${n}`, candidate_civil_id: `29001010000${n}`, candidate_civil_need_verification: 0,
    candidate_email: `m6-person-${n}@example.invalid`, candidate_email_verification: 1,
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
    country: [{ country_id: 1, country_name_en: "Country M6", country_nationality_name_en: "National M6" }],
    university: [{ university_id: 1, university_name_en: "University M6", deleted: 0 }],
    area: [{ area_uuid: "a1", area_name_en: "Area M6" }],
    company: [{ company_id: COMPANY, parent_company_id: null, deleted: 0, company_name: "Company M6" }],
    store: [{ store_id: STORE, company_id: COMPANY, brand_uuid: null, mall_uuid: null, store_name: "Store M6", store_location: null, store_created_at: null, store_updated_at: null, deleted: 0 }],
    candidate: [person(C1, 1, { candidate_personal_photo: "m6-photo-41.png" }), person(C2, 2)],
    // M-5 staff time: legacy staff 9 is the recruiter.
    staff: [{ staff_id: 9, staff_email: RECRUITER_EMAIL, deleted: 0, hours_per_day: 8 }],
    staff_work_session: [{ work_session_uuid: u(11), staff_id: 9, total_minutes: 90, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:30:00" }],
    daily_standup_question: [{ question_uuid: u(12), question: "What did you finish yesterday?", created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" }],
    daily_standup_answer: [{ answer_uuid: u(13), staff_id: 9, question_uuid: u(12), question: "What did you finish yesterday?", answer: "Synthetic answer", created_at: "2026-11-01 09:30:00" }],
    // M-5 candidate hours: 41 at store 10.
    candidate_working_hour: [hour(u(21), "2026-11-01", 1)],
    candidate_work_log_feedback: [{ cwlf_uuid: u(22), candidate_id: String(C1), store_id: String(STORE), date: "2026-11-01", candidate_working_hour_uuid: u(21), status: 1, note: null, reason: null, is_public: 0, rating: 4, created_by: 9, created_at: "2026-11-01 12:00:00" }],
    candidate_working_date: [{ cwd_uuid: u(23), candidate_id: String(C1), store_id: String(STORE), date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 }],
    // M-5 pay history: one complete transfer for 41.
    transfer: [transfer(100)],
    transfer_candidate: [line(1000, 100)],
    contract: [],
    // Recruit: one request for company 7 with one of each child naming candidate 41.
    request: [{ request_uuid: R1, company_id: COMPANY, request_position_type: 2, request_position_title: "Baseline Cashier", request_job_description: "Front till",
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
    job: [{ job_uuid: J1, request_uuid: R1, area_uuid: "a1", position: "Baseline Barista", position_ar: null, hours_per_day: 6, days_per_week: 5,
      compensation_type: "HOURLY", compensation_amount: "1.750", min_age: 18, max_age: 30, gender: 4, available_from: "2024-03-01 00:00:00", available_to: "2024-04-01 00:00:00",
      status: 1, created_at: "2024-02-20 10:00:00", updated_at: "2024-02-21 11:00:00", deleted_at: null }],
    job_skills: [],
    job_interest: [{ job_interest_uuid: u(34), job_uuid: J1, candidate_id: C2, status: "INTERESTED", created_at: "2024-03-02 10:00:00", updated_at: "2024-03-03 11:00:00" }],
    request_checklist: [{ request_checklist_uuid: RC1, is_require: 1, created_at: "2021-11-26 10:00:00", updated_at: "2021-11-27 11:00:00" }],
    note: [{ note_uuid: u(35), request_uuid: R1, request_checklist_uuid: RC1 }],
  };
}
const OBJECTS = new Map([["candidate-profile-photos/m6-photo-41.png", PHOTO]]);

async function world(t: TestContext) {
  const db = await isolatedImportDatabase(URL, "full", (drop) => t.after(drop), "m6_baseline_");
  const { pool } = db;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [OPERATOR]);
  await pool.query(`INSERT INTO legacy_import_target (environment, target_id, document_account, document_bucket, promotion_account, promotion_bucket, promotion_org)
    VALUES ('staging', $1, $2, $3, $4, $5, $6)`, [TARGET_ID, STAGING.account, STAGING.bucket, LIVE.account, LIVE.bucket, LIVE.org]);
  // The recruiter legacy staff 9 resolves to: issuer-verified, staff on the operator.
  const recruiter = "m6-recruiter";
  await pool.query("INSERT INTO principals (id, email) VALUES ($1, $2)", [recruiter, RECRUITER_EMAIL]);
  await pool.query("INSERT INTO principal_email_verifications (principal_id, email, verified, source) VALUES ($1, principal_email_key($2), true, 'oidc')", [recruiter, RECRUITER_EMAIL]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'staff', 'subtree')", [recruiter, OPERATOR]);
  return db;
}

function cliOn(t: TestContext, db: Db, sources: Record<string, Row[]>) {
  const dir = mkdtempSync(path.join(tmpdir(), "m6-baseline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(), lock = path.join(dir, "lock");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-24T01:00:00.000Z", finishedAt: "2026-12-24T01:05:00.000Z", totalRows: 1,
    mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation }, lock, tables: { candidate: sources.candidate!.length } }));
  const staging = memoryBucket(), live = memoryBucket();
  const bucket: LegacyObjectReader = { read: async (key, max) => { const o = OBJECTS.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; } };
  const reads: string[] = [];
  const once = async (mode: string, extra: Record<string, string> = {}) => {
    const invocation = randomUUID();
    const d: CliDeps = {
      env: { M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET_ID, M4_OPERATOR_ORG_ID: OPERATOR,
        LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: lock, M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
        M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING.account, M4_STAGING_DOCUMENT_BUCKET: STAGING.bucket, M4_LEGACY_BUCKET: "sh-legacy-bucket",
        M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE.account, M4_LIVE_DOCUMENT_BUCKET: LIVE.bucket, M4_DOCUMENT_ORG_ID: LIVE.org, ...extra, M4_INVOCATION: invocation },
      lock: async () => ({ held: true, release: () => undefined }),
      reader: () => ({ rows: async (q) => {
        reads.push(q);
        if (q === MIRROR_IDENTITY_SQL) return [{ id: MIRROR_ID, schema: "legacy_mirror", generation, markers: 1 }];
        const table = /FROM `([a-z_]+)`/.exec(q)![1]!;
        if (table === "interview_evaluation") return [{ n: 0 }];
        const rows = sources[table];
        assert.ok(rows, `the fixture holds every table the CLI reads: ${table}`);
        return q.includes("COUNT(*)") ? [{ n: rows.length }] : rows;
      } }),
      target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, OPERATOR, { digest: KEYS.digest, civilId: KEYS.civilId }),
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
      error: (m) => { process.stderr.write(`ERR ${mode}: ${m}\n`); },
    };
    const exit = await main([mode], d);
    const file = (what: string) => JSON.parse(readFileSync(path.join(dir, "out", `${invocation}.${mode}.${what}.json`), "utf8"));
    return { exit, invocation, receipt: file("receipt") as M4Receipt, report: () => file("report") as Record<string, any> };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((n) => n.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  return { once, receipts, reads, staging, live };
}

async function link(pool: Db["pool"], principal: string, legacyId: number, email: string) {
  await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Baseline Person', $2)", [principal, email]);
  await pool.query("INSERT INTO grants (principal_id, org_id, role, scope) VALUES ($1, $2, 'candidate', 'self')", [principal, OPERATOR]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principal, String(legacyId), "a".repeat(64)]);
}

/**
 * What each mode's receipt says, pass by pass (the volatile digests and checkpoint bindings are checked apart). `write` is
 * [legacy, mapped, inserted, unchanged] for every step with legacy rows; `rules` the steps' rule counts.
 */
const FIRST = {
  write: {"catalogue.country": [1, 1, 1, 0], "catalogue.university": [1, 1, 1, 0], "catalogue.area": [1, 1, 1, 0], "company": [1, 1, 1, 0], "store": [1, 1, 1, 0], "candidate": [2, 2, 2, 0], "candidate_contact": [2, 2, 2, 0]},
  rules: {"catalogue.area": {"catalogue.areaDetailsSkipped": 1}},
  promotion: {"promoted": 2, "skipped": {}, "phone": {"promoted": 2}, "handle": {"promoted": 2}, "civilId": {"promoted": 2}, "email": {"promoted": 2}},
  links: {"imported": 2, "linked": 2, "rules": {"link.unlinked": 0, "link.notImported": 0, "link.multiplePrincipals": 0, "link.contactTaken": 0, "link.emailMismatch": 0}},
  documents: {"candidates": 2, "mapped": 1, "checked": 1, "bytes": 69, "rules": {"document.badKey": 0, "document.sharedObject": 0, "document.missing": 0, "document.tooLarge": 0, "document.admission": 0, "document.readFailed": 0}},
  copy: {"approved": 1, "handled": 1, "approvedBytes": 69, "rules": {"staged": 1, "adopted": 0, "unchanged": 0, "overCap": 0, "document.changed": 0, "document.missing": 0, "document.tooLarge": 0, "document.admission": 0, "document.readFailed": 0, "objectMismatch": 0, "conflict": 0}, "checkpoint": {"credit": "none", "from": 0, "next": 1}, "matchesAccepted": true, "complete": true, "orphans": 0, "orphansTruncated": false},
  docPromotion: {"selected": 1, "handled": 1, "rules": {"promoted": 1, "personHeld": 0, "alreadyPromoted": 0, "notLinked": 0, "linkChanged": 0, "stagedChanged": 0, "uploadInProgress": 0, "ineligible": 0, "stagingUnreadable": 0}, "complete": true, "bounded": false, "sincePromoted": {"changed": 0, "gone": 0}},
  staffWork: {"staff": {"rows": 1, "resolved": 1, "unresolved": {}}, "tables": {"work_standup_questions": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_staff_sessions": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_standup_answers": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_staff_hours_per_day": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}}, "clean": true, "complete": true},
  candidateWork: {"candidates": {"looked": 2, "linked": 2, "people": 1, "unplaced": 1, "unplacedUnlinked": 0}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_sessions": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_decisions": {"legacy": 1, "inserted": 1, "unchanged": 0, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}}, "days": {"compared": 1, "notCompared": 0, "drift": {}, "clean": true}, "legacyTotals": {"keys": 1, "matching": 1, "gaps": {}, "unexplained": 0, "unreadable": 0, "unusable": 0, "clean": true}, "clean": true, "complete": true},
  payHistory: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 1, "lines": 1, "settledLines": 1, "held": {"transfers": {}, "lines": {}}, "tracked": {}, "excluded": 0, "excludedUnaccounted": 0, "unaccounted": {"transfers": 0, "lines": 0}}, "write": {"inserted": 1, "unchanged": 0, "conflicts": 0, "refused": {}}, "reconciliation": {"transfers": {"missing": 0, "extra": 0, "changed": 0, "duplicated": 0, "childrenDiffer": 0}, "lines": {"missing": 0, "extra": 0, "changed": 0, "duplicated": 0, "badAmount": 0, "amountDiffers": 0, "settlementDiffers": 0, "groupingDiffers": 0}, "totalsAgree": true, "storeMatchesPlan": true, "sourceComplete": true}, "legacyTotals": {"keys": 1, "matching": 1, "gaps": {}, "unexplained": 0, "unreadable": 0, "excluded": {"transfers": 0, "lines": 0}, "orphanLines": 0, "unusable": {"transfers": 0, "lines": 0}, "clean": true}, "complete": true, "clean": true},
  recruit: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 2, "mapped": 0}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 1, "resolved": 1, "unresolved": {}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 1, "issues": {}, "inserted": 1, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "fulltimers": {"planned": 0, "issues": {}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "suggestions": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "stories": {"planned": 0, "issues": {"unresolved_card": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "invitations": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "applications": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "interviews": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "jobs": {"planned": 1, "issues": {}, "inserted": 1, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "interests": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "steps": {"planned": 1, "issues": {}, "inserted": 1, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "ticks": {"planned": 1, "issues": {}, "inserted": 1, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}}, "unaccounted": {"requests": 0, "fulltimers": 0, "fulltimerListRows": 0, "suggestions": 0, "stories": 0, "invitations": 0, "applications": 0, "interviews": 0, "jobs": 0, "interests": 0, "steps": 0, "ticks": 0}, "evaluationsHeld": 0, "stories": {"sourceRows": 1, "planned": 0, "heldRows": 1, "unaccounted": 0, "balanced": true}, "complete": true, "clean": false},
};
const SECOND = {
  write: {"catalogue.country": [1, 1, 0, 1], "catalogue.university": [1, 1, 0, 1], "catalogue.area": [1, 1, 0, 1], "company": [1, 1, 0, 1], "store": [1, 1, 0, 1], "candidate": [2, 2, 0, 2], "candidate_contact": [2, 2, 0, 2]},
  rules: {"catalogue.area": {"catalogue.areaDetailsSkipped": 1}},
  promotion: {"promoted": 0, "skipped": {}, "phone": {}, "handle": {}, "civilId": {}, "email": {}},
  links: {"imported": 2, "linked": 2, "rules": {"link.unlinked": 0, "link.notImported": 0, "link.multiplePrincipals": 0, "link.contactTaken": 0, "link.emailMismatch": 0}},
  documents: {"candidates": 2, "mapped": 1, "checked": 1, "bytes": 69, "rules": {"document.badKey": 0, "document.sharedObject": 0, "document.missing": 0, "document.tooLarge": 0, "document.admission": 0, "document.readFailed": 0}},
  copy: {"approved": 1, "handled": 1, "approvedBytes": 69, "rules": {"staged": 0, "adopted": 0, "unchanged": 1, "overCap": 0, "document.changed": 0, "document.missing": 0, "document.tooLarge": 0, "document.admission": 0, "document.readFailed": 0, "objectMismatch": 0, "conflict": 0}, "checkpoint": {"credit": "none", "from": 0, "next": 1}, "matchesAccepted": true, "complete": true, "orphans": 0, "orphansTruncated": false},
  docPromotion: {"selected": 1, "handled": 0, "rules": {"promoted": 0, "personHeld": 0, "alreadyPromoted": 0, "notLinked": 0, "linkChanged": 0, "stagedChanged": 0, "uploadInProgress": 0, "ineligible": 0, "stagingUnreadable": 0}, "complete": true, "bounded": false, "sincePromoted": {"changed": 0, "gone": 0}},
  staffWork: {"staff": {"rows": 1, "resolved": 1, "unresolved": {}}, "tables": {"work_standup_questions": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_staff_sessions": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_standup_answers": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_staff_hours_per_day": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}}, "clean": true, "complete": true},
  candidateWork: {"candidates": {"looked": 2, "linked": 2, "people": 1, "unplaced": 1, "unplacedUnlinked": 0}, "stores": {"looked": 1, "mapped": 1}, "tables": {"work_assignments": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_sessions": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}, "work_decisions": {"legacy": 1, "inserted": 0, "unchanged": 1, "updated": 0, "conflicts": 0, "refused": {}, "issues": {}, "imported": 1, "covered": 1, "verified": 1, "missing": 0, "skipped": 0, "extra": 0, "held": 0, "unaccounted": 0, "clean": true}}, "days": {"compared": 1, "notCompared": 0, "drift": {}, "clean": true}, "legacyTotals": {"keys": 1, "matching": 1, "gaps": {}, "unexplained": 0, "unreadable": 0, "unusable": 0, "clean": true}, "clean": true, "complete": true},
  payHistory: {"lookups": {"candidates": {"looked": 1, "linked": 1}, "stores": {"looked": 1, "mapped": 1}, "companies": {"looked": 1, "mapped": 1}}, "plan": {"transfers": 1, "lines": 1, "settledLines": 1, "held": {"transfers": {}, "lines": {}}, "tracked": {}, "excluded": 0, "excludedUnaccounted": 0, "unaccounted": {"transfers": 0, "lines": 0}}, "write": {"inserted": 0, "unchanged": 1, "conflicts": 0, "refused": {}}, "reconciliation": {"transfers": {"missing": 0, "extra": 0, "changed": 0, "duplicated": 0, "childrenDiffer": 0}, "lines": {"missing": 0, "extra": 0, "changed": 0, "duplicated": 0, "badAmount": 0, "amountDiffers": 0, "settlementDiffers": 0, "groupingDiffers": 0}, "totalsAgree": true, "storeMatchesPlan": true, "sourceComplete": true}, "legacyTotals": {"keys": 1, "matching": 1, "gaps": {}, "unexplained": 0, "unreadable": 0, "excluded": {"transfers": 0, "lines": 0}, "orphanLines": 0, "unusable": {"transfers": 0, "lines": 0}, "clean": true}, "complete": true, "clean": true},
  recruit: {"lookups": {"companies": {"looked": 1, "mapped": 1}, "people": {"looked": 2, "mapped": 0}, "catalogue": {"looked": 1, "mapped": 1}, "staff": {"rows": 1, "resolved": 1, "unresolved": {}, "referenced": 1, "referencedResolved": 1}}, "slices": {"requests": {"planned": 1, "issues": {}, "inserted": 0, "unchanged": 1, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "fulltimers": {"planned": 0, "issues": {}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "suggestions": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "stories": {"planned": 0, "issues": {"unresolved_card": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "invitations": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "applications": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "interviews": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "jobs": {"planned": 1, "issues": {}, "inserted": 0, "unchanged": 1, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "interests": {"planned": 0, "issues": {"no_person": 1}, "inserted": 0, "unchanged": 0, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "steps": {"planned": 1, "issues": {}, "inserted": 0, "unchanged": 1, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}, "ticks": {"planned": 1, "issues": {}, "inserted": 0, "unchanged": 1, "conflicts": 0, "refused": {}, "missing": 0, "changed": 0, "extra": 0, "held": 0, "edited": 0, "receiptMatchesPlan": true, "liveMatchesPlan": true}}, "unaccounted": {"requests": 0, "fulltimers": 0, "fulltimerListRows": 0, "suggestions": 0, "stories": 0, "invitations": 0, "applications": 0, "interviews": 0, "jobs": 0, "interests": 0, "steps": 0, "ticks": 0}, "evaluationsHeld": 0, "stories": {"sourceRows": 1, "planned": 0, "heldRows": 1, "unaccounted": 0, "balanced": true}, "complete": true, "clean": false},
};

/** The tables the first pass writes, and their row counts after it (the database is the journey's own, so they are whole). */
const WRITTEN = {
  "public.candidate_document_ids": 1, "public.candidate_document_object_reservations": 1, "public.candidate_document_partitions": 1, "public.candidate_document_slots": 1,
  "public.candidate_document_store_authority": 1, "public.catalogue_items": 3, "public.grants": 3, "public.legacy_account_links": 2, "public.legacy_candidate_contacts": 2,
  "public.legacy_candidate_documents": 1, "public.legacy_candidate_snapshots": 2, "public.legacy_company_snapshots": 1, "public.legacy_contact_promotions": 2,
  "public.legacy_document_copy_checkpoints": 1, "public.legacy_document_promotions": 1, "public.legacy_id_maps": 7, "public.legacy_import_last_write": 1, "public.legacy_import_target": 1,
  "public.legacy_pay_history_lines": 1, "public.legacy_pay_history_transfers": 1, "public.organization_stores": 1, "public.organizations": 2, "public.person_civil_ids": 2,
  "public.person_profiles": 2, "public.principal_email_verifications": 3, "public.principals": 3, "public.recruit_checklist_items": 1, "public.recruit_jobs": 1,
  "public.recruit_legacy_checklist_ticks": 1, "public.recruit_requests": 1, "public.work_assignments": 1, "public.work_decisions": 1, "public.work_sessions": 1,
  "public.work_staff_hours_per_day": 1, "public.work_staff_sessions": 1, "public.work_standup_answers": 1, "public.work_standup_questions": 1,
};

/** Every public table's rows as text, whole. */
async function exact(pool: Db["pool"]): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(tables.map(async ({ t }) =>
    [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
const changed = (a: Record<string, string[]>, b: Record<string, string[]>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => JSON.stringify(a[n] ?? []) !== JSON.stringify(b[n] ?? [])).sort();

type Cli = ReturnType<typeof cliOn>;
type Run = Awaited<ReturnType<Cli["once"]>>;
/**
 * One full pass in PLAN order (docs/lanes/cutover/PLAN.md item 2): M-4 catalogues and organizations with M-1 people in
 * one write (keycheck, plan, write), the person-contact promote on that write, M-3 linkreport, M-2 doccheck, doccopy and
 * docpromote, then M-5 staffwork, candidatework, recruit and payhistory. Every mode must exit 0 with status ok.
 */
async function pass(cli: Cli, before?: () => Promise<void>) {
  const runs: Record<string, Run> = {};
  const ok = (mode: string, r: Run) => { assert.deepEqual([r.exit, r.receipt.status, r.receipt.code], [0, "ok", undefined], `${mode} exits 0 with status ok`); runs[mode] = r; return r; };
  ok("keycheck", await cli.once("keycheck"));
  const plan = ok("plan", await cli.once("plan"));
  const write = ok("write", await cli.once("write", { M4_EXPECTED_PLAN: plan.receipt.plan! }));
  await before?.();
  ok("promote", await cli.once("promote", { M4_ACCEPTED_WRITE: write.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! }));
  ok("linkreport", await cli.once("linkreport"));
  const check = ok("doccheck", await cli.once("doccheck"));
  const copy = ok("doccopy", await cli.once("doccopy", { M4_ACCEPTED_DOCCHECK: check.invocation }));
  ok("docpromote", await cli.once("docpromote", { M4_ACCEPTED_DOCCOPY: copy.invocation, M4_EXPECTED_STAGED: check.receipt.documents!.set }));
  for (const mode of ["staffwork", "candidatework", "recruit", "payhistory"]) ok(mode, await cli.once(mode));
  return runs;
}
/** A pass's receipts in the shape of FIRST and SECOND, and the digests that must agree with each other. */
function blocks(runs: Record<string, Run>) {
  const r = (m: string) => runs[m]!.receipt;
  const steps = r("write").steps.filter((s) => s.legacy > 0);
  const { set, ...documents } = r("doccheck").documents!;
  const { staged, ...copy } = r("doccopy").copy!;
  const { staged: promoted, ...docPromotion } = r("docpromote").docPromotion!;
  assert.deepEqual([staged, promoted], [set, set], "doccopy staged and docpromote read exactly the set doccheck accepted");
  return {
    write: Object.fromEntries(steps.map((s) => [s.step, [s.legacy, s.mapped, s.write!.inserted, s.write!.unchanged]])),
    rules: Object.fromEntries(r("write").steps.filter((s) => Object.keys(s.rules).length > 0).map((s) => [s.step, s.rules])),
    promotion: r("promote").promotion, links: r("linkreport").links, documents, copy, docPromotion,
    staffWork: r("staffwork").staffWork, candidateWork: r("candidatework").candidateWork, payHistory: r("payhistory").payHistory, recruit: r("recruit").recruit,
  };
}
const SECRETS = ["Baseline Person", "@example.invalid", "+96551", "m6-person", "m6-recruiter", "29001010000", "Company M6", "Store M6", "Area M6", "m6-photo",
  "Baseline Cashier", "Baseline Barista", "Front till", "Synthetic answer", "6e000000-0000-4000-8000"];

test("M6_BASELINE_FULL_PASS every M-1 to M-5 mode runs in PLAN order on one synthetic legacy fixture, reconciles to it, and a second full pass changes nothing but the run stamps", async (t) => {
  const db = await world(t);
  const sources = legacy();
  const cli = cliOn(t, db, sources);
  const fresh = await exact(db.pool);

  // Pass 1. The two candidates are linked by staff after the write, as people sign in between import steps.
  const first = await pass(cli, async () => {
    await link(db.pool, "m6-person-41", C1, "m6-person-1@example.invalid");
    await link(db.pool, "m6-person-42", C2, "m6-person-2@example.invalid");
  });
  const got = blocks(first);
  for (const [k, v] of Object.entries(FIRST)) assert.deepEqual(got[k as keyof typeof got], v, `first pass: ${k}`);
  // The one receipt that is not clean, and why (the importer's finding, not waved through): recruit resolves people by
  // a 'person' entry in legacy_id_maps, but M-1 holds ('candidate', id) as 'person_snapshot' and the map's key is
  // (legacy_table, legacy_id), so the two imported and linked candidates map to no person.
  const recruit = first.recruit!.receipt.recruit!;
  assert.deepEqual([recruit.complete, recruit.clean, recruit.lookups.people], [true, false, { looked: 2, mapped: 0 }],
    "recruit is complete but not clean: neither imported, linked candidate maps to a person");
  const { rows: maps } = await db.pool.query("SELECT legacy_table, legacy_id, entity FROM legacy_id_maps WHERE legacy_table = 'candidate' ORDER BY legacy_id");
  assert.deepEqual(maps, [{ legacy_table: "candidate", legacy_id: "41", entity: "person_snapshot" }, { legacy_table: "candidate", legacy_id: "42", entity: "person_snapshot" }],
    "M-1's own map of the two candidates, the key recruit looks up as 'person'");
  // Every other mode's own clean flag.
  assert.deepEqual([got.staffWork!.clean, got.candidateWork!.clean, got.candidateWork!.legacyTotals.clean, got.payHistory!.clean, got.payHistory!.legacyTotals.clean],
    [true, true, true, true, true], "staff time, candidate hours (and legacy totals) and pay history (and legacy totals) are clean");
  const afterFirst = await exact(db.pool);
  assert.deepEqual(Object.fromEntries(changed(fresh, afterFirst).map((n) => [n, afterFirst[n]!.length])), WRITTEN,
    "the first pass writes exactly these tables, with these row counts");
  assert.deepEqual(cli.live.objects.size, 1, "the live document bucket holds the one promoted photo");

  // Pass 2: the same legacy rows, every mode again.
  const second = await pass(cli);
  const again = blocks(second);
  for (const [k, v] of Object.entries(SECOND)) assert.deepEqual(again[k as keyof typeof again], v, `second pass: ${k}`);
  assert.deepEqual([again.candidateWork!.legacyTotals.clean, again.payHistory!.legacyTotals.clean], [true, true], "the legacy totals checks are clean again");
  const afterSecond = await exact(db.pool);
  assert.deepEqual(changed(afterFirst, afterSecond), ["public.legacy_document_copy_checkpoints", "public.legacy_import_last_write"],
    "the second pass changes no table but the doccopy checkpoints and the latest-write stamp");
  assert.deepEqual((await db.pool.query("SELECT invocation::text AS invocation, status FROM legacy_import_last_write")).rows,
    [{ invocation: second.write!.invocation, status: "ok" }], "the stamp is the second write's, ok");
  const added = afterSecond["public.legacy_document_copy_checkpoints"]!.filter((r) => !afterFirst["public.legacy_document_copy_checkpoints"]!.includes(r));
  assert.deepEqual([afterSecond["public.legacy_document_copy_checkpoints"]!.length, added.length], [2, 1], "the first checkpoint stays; the second doccopy adds its own");
  assert.ok(added[0]!.includes(second.doccheck!.invocation) && added[0]!.includes('""rule"": ""unchanged""'), "the added checkpoint is the second doccheck's, and its one entry is unchanged");
  assert.deepEqual(cli.live.objects.size, 1, "and the live document bucket is unchanged");

  for (const f of cli.receipts()) for (const v of SECRETS) assert.ok(!f.text.includes(v), `${f.name} carries no ${v}`);
});
