import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { M4_SOURCES, planM4, type M4Sources, type M4Table, type M4Writers } from "../src/m4-run.js";
import { ACCESS_DECISIONS_ENABLED, accessSettled, acceptWrite, acquireSharedLock, contactSetDigest, digestKeyFingerprint, documentSetDigest, main, PROMOTE_BATCH, promotionDestinationFingerprint, type CliDeps, type DocumentPromoter, type M4Receipt, type Provenance, type WriteTarget } from "../src/m4-cli.js";
import { DocumentPromotionError, type DocumentPromotionOutcome } from "../../../packages/private-documents/src/legacy-promotion.js";
import type { LegacyObjectReader } from "../src/m2-document-check.js";
import type { StagedDocument, StagingObjects } from "../src/m2-copy.js";
import { ContactPromotionError, LinkReportError, OwnerReportError, type OwnerReport, type ContactPromotionResult, type LegacyPayHistoryTransferRow, type LinkReport, type RecordOutcome } from "@studenthub/db/import";

// Synthetic legacy rows only. SECRET marks every value that must never reach a receipt or a log.
const SECRET = "Secret";
const REVISION = "a".repeat(40);
const ACTOR = "c".repeat(64);
const TARGET = "11111111-1111-4111-8111-111111111111";
const OPERATOR = "operator-org";
const ARTIFACT = "e".repeat(64);
// Synthetic keys: the contact digest key and a different civil ID key, canonical base64.
const DIGEST_KEY = Buffer.alloc(32, 1).toString("base64");
const CIVIL_KEY = Buffer.alloc(32, 2).toString("base64");
// The contact values candidate 31 holds; none may reach a receipt, report or log.
const CONTACT_VALUES = ["+96550001234", "96550001234", "50001234", "secret.handle", "290010112345", "secret.person", "Secret.Person"];
const REFRESH = { ok: true, startedAt: "2026-11-23T01:00:00.000Z", finishedAt: "2026-11-23T01:05:00.000Z", totalRows: 42 };
const MIRROR_ID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";
const STAGING_BUCKET_NAME = "sh-staging-legacy-docs";
const STAGING_ACCOUNT = "0123456789abcdef".repeat(2), OTHER_ACCOUNT = "fedcba9876543210".repeat(2), LIVE_ACCOUNT = "a1b2c3d4e5f60718".repeat(2);
const LIVE_DESTINATION = { account: LIVE_ACCOUNT, bucket: "sh-live-docs", org: "org-docs" };
const GENERATION_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

function sources(): M4Sources {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Record<string, unknown>[]>;
  return {
    ...empty,
    mall: [{ mall_uuid: "m-1", mall_name_en: `${SECRET} Mall` }],
    brand: [{ brand_uuid: "b-1", company_id: 7, brand_name_en: `${SECRET} Brand` }],
    company: [{ company_id: 7, parent_company_id: null, company_name: `${SECRET} Co`, deleted: 0 }],
    store: [{ store_id: 1, company_id: 7, brand_uuid: "b-1", mall_uuid: "m-1", store_name: `${SECRET} Store`, deleted: 0 }],
    contact: [{ contact_uuid: "p-1", contact_name: `${SECRET} Person`, contact_email: "secret@example.com", deleted: 0 }],
    company_contact: [{ company_contact_uuid: "l-1", contact_uuid: "p-1", company_id: 7, allow_access: 0 },
      { company_contact_uuid: "l-2", contact_uuid: "p-1", company_id: 7, allow_access: 1 }],
    candidate: [{ candidate_id: 31, deleted: 0, candidate_name: `${SECRET} Person`, candidate_birth_date: "2010-11-23",
      candidate_phone: "+96550001234", profile_url: "secret.handle", candidate_civil_id: "290010112345", candidate_civil_need_verification: 0,
      candidate_email: "Secret.Person@example.invalid", candidate_email_verification: 1 },
      { candidate_id: 32, deleted: 1, candidate_name: `${SECRET} Gone` }],
  };
}

const ok = (n: number) => ({ inserted: n, unchanged: 0, conflicts: [], refused: [] });

/** A target database shared by every harness built on it: one marker, one writer lock. */
interface FakeDb {
  marker: { environment: string; targetId: string } | null;
  /** What recordDecision answers (default: recorded). */
  decisionOutcome?: RecordOutcome;
  /** What recordDecision was asked: token, request, operator organization. */
  decisionAsked?: unknown[];
  operators: Set<string>;
  /** Whether migration 0653 (the people snapshot table) is applied. */
  schemaReady: boolean;
  /** Whether the latest-write stamp (0665) is migrated; only `write` needs it. */
  lastWriteReady?: boolean;
  accessReady?: boolean;
  accessPolicy?: "offer" | "staffOnly";
  policyReads?: number;
  writer: object | null;
  /** Set when the lock-holding session is lost: the lock is gone and that session is dead. */
  sessionLost: boolean;
  /** The civil ID key the target's check value was provisioned under (base64), or null. */
  civilKeyCheck: string | null;
  /** Whether migration 0659 (the promotion schema) is applied. */
  promotionReady: boolean;
  /** Principals the promotion would list as pending, and what promoting each returns. */
  pending: string[];
  promoted: Map<string, ContactPromotionResult | Error>;
  /** contactSetDigest over the staged table, as the target would compute it. */
  staged: string;
  /** Whether the link report's tables are migrated. */
  linkReportReady: boolean;
  /** What the link report reads, or an error to throw. */
  links: LinkReport | Error;
  /** Whether the no-owner report's tables are migrated, and what it reads (or an error to throw). */
  ownerReportReady?: boolean;
  owners?: OwnerReport | Error;
  /** Whether migration 0660 is applied, the bucket on the marker row, and the staged rows. */
  documentsReady: boolean;
  documentBucket: { account: string; bucket: string } | null;
  stagedDocuments: Map<string, StagedDocument>;
  /** The copy's checkpoint table, by key. */
  checkpoints: Map<string, { revision: number; checkpoint: unknown }>;
  /** How many times the copy loaded a checkpoint. */
  checkpointLoads: number;
  /** Whether migrations 0661 and 0662 are applied; the legacy links (principal to legacy id); the promotion record; outcomes to force. */
  docPromotionReady: boolean;
  docLinks: Map<string, string>;
  docLedger: Map<string, DocumentPromotionOutcome>;
  docOutcomes: Map<string, DocumentPromotionOutcome | Error>;
  /** Whether the M-5 staff migrations are applied; the principals a staff address can match; what the work store holds per table. */
  staffWorkReady: boolean;
  staffPeople: { id: string; email: string; verified: boolean; operator: boolean }[];
  staffImported: Map<string, Set<string>>;
  /** The candidate sessions the fake work store holds, by legacy ref, as first written. */
  candidateSessionRows?: Map<string, { placementLegacyRef: string; workDate: string; startedAt: string; endedAt: string; status: "pending" | "approved" | "rejected" }>;
  /** Seconds the fake hours totals read adds to every key: imported sessions that disagree with legacy. */
  hoursTotalsSkew?: number;
  candidateFailOn?: "totals";
  /** The target's latest-write stamp (0665), as `recordWrite` leaves it. */
  lastWrite?: { invocation: string; status: string } | null;
  /** The invocation whose legacy access was activated (0417), and a switch that makes activation fail. */
  activated?: string;
  activationFails?: boolean;
  /** The write whose access the import step reconciled (0417), and a hook run once the activation has committed. */
  reconciled?: string;
  afterActivate?: () => void;
  /** Hooks run when a write is stamped and when an activation starts (before it commits). */
  onRecordWrite?: (status: string) => void;
  beforeActivate?: () => void;
  /** Documents earlier runs promoted, as `promotedDocuments` reads them (M-7). */
  /** Earlier promotions; principalId defaults to PERSON, the person the accepted copy's pairs are linked to. */
  /** `linkedTo` null: the candidate has no link now (left out: the link map's person, else the promotion's own). */
  promotedDocs?: { principalId?: string; legacyId: string; kind: string; sha256: string; linkedTo?: string | null }[];
  /** Earlier contact promotions holding a promoted value, with their candidate's link now (null: unlinked). */
  promotedContacts?: { principalId: string; legacyId: string; linkedTo: string | null }[];
  /** The legacy candidate ids of the staged contact rows, as `stagedContactIds` reads them (M-7). */
  stagedIds?: string[];
  /** M-7 dispositions: `principal@org` pairs that are operator admins. */
  admins?: Set<string>;
  /** The staged set's digest with the given ids (joined by ",") removed; default "" (no match). */
  stagedWithout?: Record<string, string>;
  /** The id map rows the fake target holds for `mappedLegacyIds` (M-7 deletions). */
  mappedIds?: { legacyTable: string; entity: string; legacyId: string }[];
  /** A work import table whose write throws (a database error mid-run). */
  staffFailOn?: string;
  /** Whether the M-5 candidate migrations are applied; legacy candidate id to linked principal; legacy store id to platform store. */
  candidateWorkReady: boolean;
  candidateLinks: Map<string, string>;
  storeMap: Map<string, { storeId: string; orgId: string }>;
  /** Whether the pay history read model (0664) is migrated; legacy company id to organization; the read model's transfers by ref. */
  payHistoryReady: boolean;
  companyMap: Map<string, string>;
  payStored: Map<string, LegacyPayHistoryTransferRow>;
  /** Transfer refs the read model refuses (`missing_reference`); a pay history call that throws. */
  payRefuse: Set<string>;
  payFailOn?: "write" | "stored" | "loseAfterWrite" | "totals";
  /** Milli-units the fake totals read adds to every stored candidate total: a read model that disagrees with legacy. */
  payTotalsSkew?: bigint;
  /** The promotion destination recorded on the staging marker row (0662). */
  promotionDestination: { account: string; bucket: string; org: string } | null;
  /** What the promotion was handed: principal, kind, sha256 of the bytes. */
  docPromoted: [string, string, string][];
}
const fakeDb = (): FakeDb => ({ marker: { environment: "staging", targetId: TARGET }, operators: new Set([OPERATOR]), schemaReady: true, writer: null, sessionLost: false, civilKeyCheck: CIVIL_KEY,
  promotionReady: true, pending: [], promoted: new Map(), staged: "0".repeat(64), linkReportReady: true,
  links: { imported: 0, linked: 0, ids: { "link.unlinked": [], "link.notImported": [], "link.multiplePrincipals": [], "link.contactTaken": [], "link.emailMismatch": [] } },
  documentsReady: true, documentBucket: { account: STAGING_ACCOUNT, bucket: STAGING_BUCKET_NAME }, stagedDocuments: new Map(), checkpoints: new Map(), checkpointLoads: 0,
  docPromotionReady: true, promotionDestination: LIVE_DESTINATION, staffWorkReady: true, staffPeople: [], staffImported: new Map(),
  candidateWorkReady: true, candidateLinks: new Map(), storeMap: new Map(), payHistoryReady: true, companyMap: new Map(), payStored: new Map(), payRefuse: new Set(), docLinks: new Map(), docLedger: new Map(), docOutcomes: new Map(), docPromoted: [] });

interface HarnessOptions {
  env?: Record<string, string | undefined>;
  db?: FakeDb;
  lockHeld?: boolean;
  writers?: Partial<M4Writers>;
  rows?: M4Sources;
  dir?: string;
  provenance?: Partial<Provenance>;
  /** The run's clock, default 2026-11-23T02:00:00.000Z. */
  now?: string;
  /** The legacy bucket for doccheck; default: every object missing. */
  bucket?: LegacyObjectReader | (() => LegacyObjectReader);
  /** Added to the candidate count after the rows are read (a copy changing underneath). */
  countDrift?: number;
  /** The mirror's `@@server_uuid`; default MIRROR_ID. */
  mirrorId?: string;
  /** The schema the mirror reader is connected to; default legacy_mirror. */
  mirrorSchema?: string;
  /** The staging document bucket for doccopy; default an empty in-memory bucket. */
  staging?: StagingObjects | (() => StagingObjects);
  /** The mirror's generation marker rows; default [GENERATION_ID]. */
  markers?: readonly string[];
  /** The promotion for docpromote; default a fake over the FakeDb's links and record. */
  promoter?: () => DocumentPromoter;
}

interface Harness {
  readonly dir: string;
  readonly invocation: string;
  readonly deps: CliDeps;
  readonly calls: string[];
  readonly out: string[];
  readonly err: string[];
  readonly state: { locked: boolean; released: number; closed: number; reads: number; receiptAtRelease: string | undefined; halted: number[] };
  readonly file: (name: string) => string;
  readonly receipt: (mode: "plan" | "write" | "accessdecision" | "accessstatus" | "keycheck" | "promote" | "linkreport" | "ownerreport" | "doccheck" | "doccopy" | "docpromote" | "staffwork" | "candidatework" | "payhistory") => M4Receipt;
}

function harness(opts: HarnessOptions = {}): Harness {
  const dir = opts.dir ?? mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  const file = (name: string) => path.join(dir, name);
  if (!existsSync(file("refresh.json"))) writeFileSync(file("refresh.json"), JSON.stringify(REFRESH));
  const invocation = opts.env && "M4_INVOCATION" in opts.env ? opts.env.M4_INVOCATION ?? "" : randomUUID();
  const calls: string[] = [], out: string[] = [], err: string[] = [];
  const state = { locked: false, released: 0, closed: 0, reads: 0, receiptAtRelease: undefined as string | undefined, halted: [] as number[] };
  const rows = opts.rows ?? sources();
  const db = opts.db ?? fakeDb();
  const me = {};
  const writers: M4Writers = {
    catalogue: async (table, items) => { calls.push(`catalogue.${table}`); return { ...ok(items.length), merged: 0, adopted: 0 }; },
    companies: async (r) => { calls.push("company"); return ok(r.length); },
    brandLinks: async (r) => { calls.push("brand_company"); return ok(r.length); },
    stores: async (r) => { calls.push("store"); return ok(r.length); },
    contacts: async (r) => { calls.push("company_contact"); return ok(r.length); },
    legacyAccess: async (rows, id, policy) => {
      assert.deepEqual([id, policy], [invocation, db.accessPolicy ?? "staffOnly"]);
      calls.push("legacy_access");
      // Like importLegacyAccess: this write is reconciled, and any earlier activation is cleared.
      db.reconciled = id; db.activated = undefined;
      return { ...ok(rows.length), withdrawn: 0, stale: [], issues: rows.map((row) => ({
        rule: row.reason ?? (policy === "offer" ? "access.offered" : "access.staffOnlyPolicy"), legacyId: row.legacyId,
      })) };
    },
    people: async (r) => { calls.push("candidate"); return ok(r.length); },
    personContacts: async (r) => { calls.push("candidate_contact"); return ok(r.length); },
    ...opts.writers,
  };
  const target: WriteTarget = {
    marker: async () => db.marker,
    hasOperator: async (id) => db.operators.has(id),
    schemaReady: async () => db.schemaReady,
    lastWriteReady: async () => db.lastWriteReady ?? true,
    accessReady: async () => db.accessReady ?? true,
    accessPolicy: async () => {
      assert.equal(db.writer, me, "the write reads the policy on the writer session");
      db.policyReads = (db.policyReads ?? 0) + 1;
      return db.accessPolicy ?? "staffOnly";
    },
    recordDecision: async (token, request, operatorOrgId) => {
      assert.equal(db.writer, me);
      calls.push(`decision:${request.decision}`);
      db.decisionAsked = [token, request, operatorOrgId];
      return db.decisionOutcome ?? { kind: "recorded", revision: "7", recorder: "operator-a", authorizationId: "00000000-0000-4000-8000-000000000001" };
    },
    civilKey: async (key) => (db.civilKeyCheck === null ? "missing" : key.toString("base64") === db.civilKeyCheck ? "ok" : "mismatch"),
    provisionCivilKeyCheck: async (key, targetId) => {
      calls.push("keycheck");
      if (db.marker?.targetId !== targetId) return "mismatch";
      if (db.civilKeyCheck === null) { db.civilKeyCheck = key.toString("base64"); return "set"; }
      return key.toString("base64") === db.civilKeyCheck ? "ok" : "mismatch";
    },
    claimWriter: async () => { if (db.writer && db.writer !== me) return false; db.writer = me; return true; },
    writers: () => {
      assert.equal(db.writer, me, "writers are used only by the lock holder");
      // Like the session-bound pool: every batch first checks the session still holds the lock.
      const fenced = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
        if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
        return f(...a);
      };
      return { catalogue: fenced(writers.catalogue), companies: fenced(writers.companies), brandLinks: fenced(writers.brandLinks), stores: fenced(writers.stores), contacts: fenced(writers.contacts), legacyAccess: fenced(writers.legacyAccess), people: fenced(writers.people), personContacts: fenced(writers.personContacts) };
    },
    promotionReady: async () => db.promotionReady,
    promotedContacts: async () => {
      assert.equal(db.writer, me, "promoted contacts are read under the writer lock");
      calls.push("promotedContacts");
      return db.promotedContacts ?? [];
    },
    promoter: (exclude) => {
      assert.equal(db.writer, me, "the promoter is used only by the lock holder");
      if (exclude?.length) calls.push(`exclude:${exclude.join(",")}`);
      return {
        pending: async (limit, after) => {
          calls.push(`pending:${after ?? "-"}`);
          return [...db.pending].sort().filter((id) => after === undefined || id > after).slice(0, limit);
        },
        promote: async (id) => {
          calls.push("promote");
          if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
          const result = db.promoted.get(id) ?? { kind: "skipped", reason: "notStaged" };
          if (result instanceof Error) throw result;
          // Like the database: a promoted principal is no longer pending.
          if (result.kind === "promoted") db.pending = db.pending.filter((p) => p !== id);
          return result;
        },
      };
    },
    recordWrite: async (invocation, status) => {
      assert.equal(db.writer, me, "the latest write is stamped only by the lock holder");
      if (status === "started") { db.lastWrite = { invocation, status }; return; }
      if (db.lastWrite?.invocation !== invocation || db.lastWrite.status !== "started") throw new Error("m4.lastWrite");
      db.lastWrite = { invocation, status };
      db.onRecordWrite?.(status);
    },
    activateAccess: async (invocation) => {
      assert.equal(db.writer, me, "access is activated only by the lock holder");
      // Like 0417: only the latest write, once ok.
      db.beforeActivate?.();
      if (db.lastWrite?.invocation !== invocation || db.lastWrite.status !== "ok" || db.reconciled !== invocation || db.activationFails) throw new Error("m4.accessActivation");
      db.activated = invocation;
      db.afterActivate?.();
    },
    accessHandoff: async () => {
      assert.equal(db.writer, me, "the handoff row is read under the writer lock");
      return { reconciled: db.reconciled ?? null, activated: db.activated ?? null };
    },
    lastWrite: async () => { assert.equal(db.writer, me, "the latest write is read under the writer lock"); return db.lastWrite ?? null; },
    mappedLegacyIds: async (tables) => {
      assert.equal(db.writer, me, "the id map is read only by the lock holder");
      calls.push("mappedLegacyIds");
      return (db.mappedIds ?? []).filter((m) => tables.includes(m.legacyTable));
    },
    stagedContacts: async (exclude) => {
      assert.equal(db.writer, me, "the staged set is read under the writer lock");
      return exclude?.length ? db.stagedWithout?.[exclude.join(",")] ?? "" : db.staged;
    },
    operatorAdmins: async (ids, org) => { calls.push(`operatorAdmins:${ids.join(",")}`); return ids.length > 0 && ids.every((id) => db.admins?.has(`${id}@${org}`)); },
    stagedContactIds: async () => {
      assert.equal(db.writer, me, "the staged ids are read under the writer lock");
      calls.push("stagedContactIds");
      return db.stagedIds ?? [];
    },
    linkReportReady: async () => db.linkReportReady,
    linkReport: async () => {
      calls.push("linkReport");
      assert.equal(db.writer, null, "the link report takes no writer lock");
      if (db.links instanceof Error) throw db.links;
      return db.links;
    },
    ownerReportReady: async () => db.ownerReportReady ?? true,
    ownerReport: async () => {
      calls.push("ownerReport");
      assert.equal(db.writer, null, "the owner report takes no writer lock");
      if (db.owners instanceof Error) throw db.owners;
      if (!db.owners) throw new Error("no owners fixture");
      return db.owners;
    },
    documentsReady: async () => db.documentsReady,
    documentBucket: async () => db.documentBucket,
    promotionDestination: async () => db.promotionDestination,
    documentStaging: () => {
      assert.equal(db.writer, me, "the staging table is written only by the lock holder");
      return {
        get: async (id, kind, generation) => db.stagedDocuments.get(`${id}/${kind}/${generation}`) ?? null,
        insert: async (row) => {
          if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
          const k = `${row.legacyId}/${row.kind}/${row.generation}`;
          if (db.stagedDocuments.has(k)) return "exists";
          db.stagedDocuments.set(k, row);
          return "inserted";
        },
      };
    },
    copyCheckpoints: () => {
      assert.equal(db.writer, me, "the checkpoint is written only by the lock holder");
      return {
        load: async (key) => { db.checkpointLoads++; return db.checkpoints.get(JSON.stringify(key)) ?? null; },
        save: async (checkpoint, expected) => {
          if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
          const k = JSON.stringify(checkpoint.key), now = db.checkpoints.get(k);
          if ((now?.revision ?? null) !== expected) return "stale";
          db.checkpoints.set(k, { revision: (expected ?? 0) + 1, checkpoint: JSON.parse(JSON.stringify(checkpoint)) });
          return "saved";
        },
      };
    },
    docPromotionReady: async () => db.docPromotionReady,
    stagedGeneration: async (generation) => {
      assert.equal(db.writer, me, "the staged set is read under the writer lock");
      return [...db.stagedDocuments.values()].filter((d) => d.generation === generation);
    },
    pendingDocPromotions: async (generation, limit, after) => {
      assert.equal(db.writer, me, "pending pairs are read under the writer lock");
      calls.push(`docpending:${after ? `${after.principalId}/${after.kind}` : "-"}`);
      const pairs = [...db.docLinks].flatMap(([principalId, legacyId]) => [...db.stagedDocuments.values()]
        .filter((d) => d.generation === generation && d.legacyId === legacyId && !db.docLedger.has(`${principalId}/${d.kind}`))
        .map((d) => ({ principalId, legacyId, kind: d.kind })));
      // The database's C order: UTF-8 byte order.
      const cmp = (a: { principalId: string; kind: string }, b: { principalId: string; kind: string }) =>
        Buffer.compare(Buffer.from(a.principalId), Buffer.from(b.principalId)) || Buffer.compare(Buffer.from(a.kind), Buffer.from(b.kind));
      return pairs.sort(cmp).filter((x) => !after || cmp(x, after) > 0).slice(0, limit);
    },
    promotedDocuments: async () => {
      assert.equal(db.writer, me, "promoted documents are read under the writer lock");
      calls.push("promotedDocuments");
      // As the LEFT JOIN on legacy_account_links: the person linked to the candidate now. A fixture that links nobody else
      // keeps the candidate with the promotion's own person; one that unlinks it says so (`linkedTo: null`).
      const linkedTo = (d: NonNullable<FakeDb["promotedDocs"]>[number]) => d.linkedTo !== undefined ? d.linkedTo
        : [...db.docLinks].find(([, l]) => l === d.legacyId)?.[0] ?? d.principalId ?? PERSON;
      return (db.promotedDocs ?? []).map((d) => ({ principalId: d.principalId ?? PERSON, legacyId: d.legacyId, kind: d.kind, sha256: d.sha256, linkedTo: linkedTo(d) }));
    },
    staffWorkReady: async () => db.staffWorkReady,
    staffMatcher: () => async (candidates, org) => {
      calls.push(`staffmatch:${org}`);
      return candidates.flatMap((c) => db.staffPeople.filter((p) => p.email === c.email)
        .map((p) => ({ staffId: c.staffId, principalId: p.id, verified: p.verified, operatorStaff: p.operator })));
    },
    candidateWorkReady: async () => db.candidateWorkReady,
    candidateLinks: () => async (ids) => {
      calls.push(`candidatelinks:${ids.length}`);
      return new Map(ids.filter((i) => db.candidateLinks.has(i)).map((i) => [i, db.candidateLinks.get(i)!]));
    },
    storeMap: () => async (ids) => new Map(ids.filter((i) => db.storeMap.has(i)).map((i) => [i, db.storeMap.get(i)!])),
    workImport: () => {
      assert.equal(db.writer, me, "the work store is used only by the lock holder");
      const write = (table: string, step = "staffwork") => async (rows: readonly { legacyRef: string }[]) => {
        if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
        if (db.staffFailOn === table) throw new Error("synthetic write failure");
        calls.push(`${step}.${table}:${rows.length}`);
        const set = db.staffImported.get(table) ?? new Set<string>(); db.staffImported.set(table, set);
        let inserted = 0, unchanged = 0;
        for (const r of rows) {
          if (set.has(r.legacyRef)) { unchanged++; continue; }
          set.add(r.legacyRef); inserted++;
          if (table === "work_sessions" && step === "candidatework") (db.candidateSessionRows ??= new Map()).set(r.legacyRef, r as never);
        }
        return { inserted, unchanged, updated: 0, conflicts: [], refused: [] };
      };
      return {
        importStandupQuestions: write("work_standup_questions"), importStaffSessions: write("work_staff_sessions"),
        importStandupAnswers: write("work_standup_answers"), importStaffHours: write("work_staff_hours_per_day"),
        reconcileStaffImport: async (table, refs, reported = [], held = []) => ({ ...reconcile(table, refs, reported, held), table }),
        importPlacements: write("work_assignments", "candidatework"), importSessions: write("work_sessions", "candidatework"),
        importDecisions: write("work_decisions", "candidatework"),
        reconcileCandidateImport: async (table, refs, reported = [], held = []) => ({ ...reconcile(table, refs, reported, held), table }),
        // Every session this fake stored, as the work lane's import store reads it back: 2 November 09:00 to 10:00, approved.
        candidateSessionTotals: async (refs) => refs.filter((r) => (db.staffImported.get("work_sessions") ?? new Set()).has(r))
          .map((legacyRef) => ({ legacyRef, workDate: "2026-11-01", status: "approved" as const, seconds: 3600 })),
      };
      function reconcile(table: string, refs: readonly string[], reported: readonly string[], held: readonly string[]) {
        const here = db.staffImported.get(table) ?? new Set<string>();
        const missing = refs.filter((r) => !here.has(r) && !reported.includes(r)), skipped = refs.filter((r) => !here.has(r) && reported.includes(r));
        const h = refs.filter((r) => here.has(r) && held.includes(r)), extra = [...here].filter((r) => !refs.includes(r));
        const covered = refs.filter((r) => here.has(r)).length;
        return { legacy: refs.length, imported: here.size, missing, skipped, extra, covered, held: h, verified: covered - h.length,
          clean: !missing.length && !skipped.length && !extra.length && !h.length };
      }
    },
    // Like PostgresLegacyPayTotalsReads: the stored transfers totalled per legacy company (through the company map), period and status.
    payHistoryTotals: () => {
      assert.equal(db.writer, me, "the totals are read only by the lock holder");
      return async () => {
        calls.push("payhistory.totals");
        if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
        if (db.payFailOn === "totals") throw new Error("synthetic totals failure");
        const milli = (v: string) => BigInt(v.replace(".", ""));
        const text = (n: bigint) => `${n / 1000n}.${String(n % 1000n).padStart(3, "0")}`;
        const keys = new Map<string, { key: { legacyCompanyId: string | null; periodStart: string; periodEnd: string; status: string }; transfers: number; lines: number; c: bigint; co: bigint; sc: bigint }>();
        for (const t of db.payStored.values()) {
          const legacy = [...db.companyMap].filter(([, org]) => org === t.orgId).map(([id]) => id);
          const key = { legacyCompanyId: legacy.length === 1 ? legacy[0]! : null, periodStart: t.periodStart, periodEnd: t.periodEnd, status: t.legacyStatus };
          const k = JSON.stringify(key);
          const e = keys.get(k) ?? { key, transfers: 0, lines: 0, c: 0n, co: 0n, sc: 0n };
          e.transfers++;
          e.c += db.payTotalsSkew ?? 0n;
          for (const l of t.lines) { e.lines++; e.c += milli(l.candidateTotal); e.co += milli(l.companyTotal); if (l.settled) e.sc += milli(l.candidateTotal); }
          keys.set(k, e);
        }
        return [...keys.values()].map((e) => ({ key: e.key, totals: { transfers: e.transfers, lines: e.lines, candidate: text(e.c), company: text(e.co), settledCandidate: text(e.sc) } })) as never;
      };
    },
    // Like PostgresWorkLegacyHoursTotals: the imported sessions totalled per legacy candidate and store (read back from the
    // placement ref place:<candidate>:<store>:<start>), month and status.
    candidateWorkTotals: () => {
      assert.equal(db.writer, me, "the hours totals are read only by the lock holder");
      return async () => {
        calls.push("candidatework.totals");
        if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
        if (db.candidateFailOn === "totals") throw new Error("synthetic totals failure");
        const keys = new Map<string, { key: { legacyCandidateId: string; legacyStoreId: string; month: string; status: "pending" | "approved" | "rejected" }; sessions: number; seconds: number }>();
        for (const r of db.candidateSessionRows?.values() ?? []) {
          const [, cand, store] = r.placementLegacyRef.split(":");
          const key = { legacyCandidateId: cand!, legacyStoreId: store!, month: r.workDate.slice(0, 7), status: r.status };
          const e = keys.get(JSON.stringify(key)) ?? { key, sessions: 0, seconds: db.hoursTotalsSkew ?? 0 };
          e.sessions++; e.seconds += Math.round((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000);
          keys.set(JSON.stringify(key), e);
        }
        return [...keys.values()].map((e) => ({ key: e.key, totals: { sessions: e.sessions, seconds: e.seconds } }));
      };
    },
    payHistoryReady: async () => db.payHistoryReady,
    // The pay contract mode is driven end to end against a real database (postgres-import-m5-paycontracts-dry-run); here only its gates.
    payContractsReady: async () => false,
    contractPeople: () => { throw new Error("contract people are not faked"); },
    currencyMap: () => { throw new Error("currencies are not faked"); },
    payContracts: () => { throw new Error("the pay contract store is not faked"); },
    // The recruit mode is driven end to end against a real database (postgres-import-recruit-cli-dry-run); here only its gates.
    recruitReady: async () => false,
    recruitMaps: () => { throw new Error("recruit maps are not faked"); },
    recruitImport: () => { throw new Error("the recruit store is not faked"); },
    companyMap: () => async (ids) => new Map(ids.filter((i) => db.companyMap.has(i)).map((i) => [i, db.companyMap.get(i)!])),
    payHistory: () => {
      assert.equal(db.writer, me, "the read model is used only by the lock holder");
      return {
        // Like the store: same digest unchanged, another digest a conflict that overwrites nothing.
        importTransfers: async (transfers, lineCandidates) => {
          if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
          // The CLI names every planned line's legacy candidate, so the store can recheck each link at write time.
          for (const t of transfers) for (const l of t.lines) assert.equal(db.candidateLinks.get(lineCandidates.get(l.legacyRef) ?? ""), l.personId, l.legacyRef);
          if (db.payFailOn === "write") throw new Error("synthetic write failure");
          calls.push(`payhistory.import:${transfers.length}`);
          let inserted = 0, unchanged = 0;
          const conflicts: { legacyRef: string; existingDigest: string; incomingDigest: string }[] = [];
          const refused: { legacyRef: string; code: "missing_reference" }[] = [];
          for (const t of transfers) {
            const held = db.payStored.get(t.legacyRef);
            if (held) { if (held.digest === t.digest) unchanged++; else conflicts.push({ legacyRef: t.legacyRef, existingDigest: held.digest, incomingDigest: t.digest }); continue; }
            if (db.payRefuse.has(t.legacyRef)) { refused.push({ legacyRef: t.legacyRef, code: "missing_reference" }); continue; }
            db.payStored.set(t.legacyRef, structuredClone(t));
            inserted++;
          }
          // The batch committed, then the lock session was lost.
          if (db.payFailOn === "loseAfterWrite") db.sessionLost = true;
          return { inserted, unchanged, conflicts, refused };
        },
        stored: async () => {
          calls.push("payhistory.stored");
          if (db.sessionLost || db.writer !== me) throw new Error("m4.writerLost");
          if (db.payFailOn === "stored") throw new Error("synthetic read failure");
          const ts = [...db.payStored.values()];
          return {
            transfers: ts.map((t) => ({ legacyRef: t.legacyRef, digest: t.digest, children: t.children.map((c) => ({ ...c })) })),
            lines: ts.flatMap((t) => t.lines.map((l) => ({ legacyRef: l.legacyRef, digest: l.digest, transferRef: t.legacyRef,
              candidateTotal: l.candidateTotal, companyTotal: l.companyTotal, settled: l.settled }))),
          };
        },
      };
    },
    stillHeld: async () => db.writer === me && !db.sessionLost,
    lost: () => db.writer === me && db.sessionLost,
    close: async () => {
      state.closed++;
      // What the receipt said at the moment this invocation gave up the writer lock.
      if (db.writer === me) {
        const file = path.join(deps.env.M4_OUTPUT_DIR!, `${invocation}.write.receipt.json`);
        state.receiptAtRelease = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).status : "none";
        db.writer = null;
      }
    },
  };
  const deps: CliDeps = {
    env: {
      M4_INVOCATION: invocation, M4_OUTPUT_DIR: file("out"),
      M4_REVISION: REVISION, M4_ARTIFACT_DIGEST: ARTIFACT, M4_TARGET_ID: TARGET, M4_OPERATOR_ORG_ID: OPERATOR,
      LEGACY_REFRESH_REPORT: file("refresh.json"), LEGACY_REFRESH_LOCK: file("lock"),
      M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: "postgres://unused/x",
      M4_CONTACT_DIGEST_KEY: DIGEST_KEY, M4_CIVIL_ID_ENCRYPTION_KEY: CIVIL_KEY,
      ...opts.env,
    },
    lock: async () => {
      if (opts.lockHeld === false) return { held: false };
      state.locked = true;
      return { held: true, release: () => { state.locked = false; state.released++; } };
    },
    reader: () => ({
      rows: async (sql) => {
        // Every read happens with the refresh lock held.
        assert.equal(state.locked, true);
        state.reads++;
        if (sql.includes("@@server_uuid")) {
          const markers = opts.markers ?? [GENERATION_ID];
          return [{ id: opts.mirrorId ?? MIRROR_ID, schema: opts.mirrorSchema ?? "legacy_mirror", generation: [...markers].sort().at(-1) ?? null, markers: markers.length }];
        }
        const table = /FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table;
        if (sql.includes("COUNT(*)")) return [{ n: rows[table].length + (state.reads > 1 ? opts.countDrift ?? 0 : 0) }];
        return rows[table];
      },
    }),
    target: () => target,
    bucket: () => {
      const b = opts.bucket;
      if (typeof b === "function") return b();
      return b ?? { read: async () => { assert.equal(state.locked, true); return { kind: "missing" }; } };
    },
    staging: () => {
      const st = opts.staging;
      if (typeof st === "function") return st();
      return st ?? memoryStaging().objects;
    },
    promoter: () => opts.promoter?.() ?? {
      promote: async (principalId, staged, bytes) => {
        calls.push("docpromote");
        const k = `${principalId}/${staged.kind}`;
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(principalId)) return "ineligible";
        if (db.docLedger.has(k)) return "alreadyPromoted";
        if (db.docLinks.get(principalId) !== staged.legacyId) return "linkChanged";
        const out = db.docOutcomes.get(k) ?? "promoted";
        if (out instanceof Error) throw out;
        db.docPromoted.push([principalId, staged.kind, createHash("sha256").update(bytes).digest("hex")]);
        if (out === "promoted" || out === "personHeld") db.docLedger.set(k, out);
        // The ownership history sees what this journey promoted, as legacy_document_promotions would.
        if (out === "promoted") (db.promotedDocs ??= []).push({ principalId, legacyId: staged.legacyId, kind: staged.kind, sha256: staged.sha256 });
        return out;
      },
      close: async () => { calls.push("docpromote.close"); },
    },
    halt: (code) => { state.halted.push(code); },
    provenance: () => ({ head: REVISION, clean: true, artifact: ARTIFACT, ...opts.provenance }),
    now: () => new Date(opts.now ?? "2026-11-23T02:00:00.000Z"),
    log: (line) => out.push(line),
    error: (line) => {
      err.push(line);
    },
  };
  const receipt = (mode: "plan" | "write" | "accessdecision" | "accessstatus" | "keycheck" | "promote" | "linkreport" | "ownerreport" | "doccheck" | "doccopy" | "docpromote" | "staffwork" | "candidatework" | "payhistory") => JSON.parse(readFileSync(path.join(file("out"), `${invocation}.${mode}.receipt.json`), "utf8")) as M4Receipt;
  return { dir, invocation, deps, calls, out, err, state, file, receipt };
}

const cleanup = (...hs: Harness[]) => { for (const h of hs) rmSync(h.dir, { recursive: true, force: true }); };

async function planId(opts: HarnessOptions = {}): Promise<string> {
  const h = harness(opts);
  try {
    assert.equal(await main(["plan"], h.deps), 0);
    return h.receipt("plan").plan!;
  } finally { if (!opts.dir) cleanup(h); }
}

test("plan publishes its own counts-only receipt bound to the invocation, revision, artifact, refresh and destination", async () => {
  const h = harness();
  try {
    assert.equal(await main(["plan"], h.deps), 0);
    const r = h.receipt("plan");
    assert.deepEqual([r.schemaVersion, r.kind, r.status, r.invocation, r.revision, r.artifact, r.target, r.operator],
      [2, "plan", "ok", h.invocation, REVISION, ARTIFACT, TARGET, OPERATOR]);
    assert.deepEqual(r.refresh, { startedAt: REFRESH.startedAt, finishedAt: REFRESH.finishedAt, totalRows: 42 });
    assert.match(r.plan!, /^[0-9a-f]{64}$/);
    assert.equal(r.steps.length, 15);
    assert.equal(r.today, "2026-11-23");
    // M-1 on the run date: exactly 16 that day, and an archived candidate reported by rule only.
    assert.deepEqual(r.steps.at(-2), { step: "candidate", legacy: 2, mapped: 1, rules: { "candidate.archived": 1 } });
    // Its contact values are staged for the imported candidate only; the archived one is not read.
    assert.deepEqual(r.steps.at(-1), { step: "candidate_contact", legacy: 2, mapped: 1, rules: {} });
    assert.deepEqual(r.steps.find((s) => s.step === "company_contact")!.rules, { "contact.access": 1 });
    assert.deepEqual(h.calls, []);
    const out = h.file("out");
    assert.deepEqual(readdirSync(out).sort(), [`${h.invocation}.claim`, `${h.invocation}.plan.receipt.json`, `${h.invocation}.plan.report.json`]);
    for (const f of readdirSync(out)) assert.equal(statSync(path.join(out, f)).mode & 0o777, 0o600, f);
    // The receipt and the log carry no legacy id or value; the private report keeps ids by rule.
    // The invocation is a random UUID, which can itself contain a fixture id such as "b-1"; it is
    // checked exactly above, so it is removed before searching for leaked ids.
    const shared = (readFileSync(path.join(out, `${h.invocation}.plan.receipt.json`), "utf8") + h.out.join("\n")).replaceAll(h.invocation, "<invocation>");
    for (const id of ["l-1", "l-2", "p-1", "b-1", "m-1", SECRET, "example.com", DIGEST_KEY, CIVIL_KEY, ...CONTACT_VALUES]) assert.ok(!shared.includes(id), id);
    const report = readFileSync(path.join(out, `${h.invocation}.plan.report.json`), "utf8");
    assert.ok(report.includes("l-2") && !report.includes(SECRET));
    for (const value of [DIGEST_KEY, CIVIL_KEY, "example.invalid", ...CONTACT_VALUES]) assert.ok(!report.includes(value), value);
    assert.ok(h.out.includes(`m4 plan ok invocation=${h.invocation} plan=${r.plan}`));
    assert.equal(h.state.released, 1);
  } finally { cleanup(h); }
});

test("the plan identity follows the revision, the artifact, the refresh, the destination and every row's digest", async () => {
  const base = await planId();
  assert.equal(await planId(), base);
  const variants: HarnessOptions[] = [
    { env: { M4_REVISION: "b".repeat(40) }, provenance: { head: "b".repeat(40) } },
    { env: { M4_ARTIFACT_DIGEST: "f".repeat(64) }, provenance: { artifact: "f".repeat(64) } },
    { env: { M4_TARGET_ID: "22222222-2222-4222-8222-222222222222" } },
    { env: { M4_OPERATOR_ORG_ID: "another-operator" } },
    { rows: { ...sources(), company: [{ company_id: 7, parent_company_id: null, company_name: `${SECRET} Co renamed`, deleted: 0 }] } },
    // A staged contact value, and the key its HMAC is taken under.
    { rows: { ...sources(), candidate: sources().candidate.map((c) => (c.candidate_id === 31 ? { ...c, candidate_phone: "+96550001235" } : c)) } },
    { rows: { ...sources(), candidate: sources().candidate.map((c) => (c.candidate_id === 31 ? { ...c, candidate_email_verification: 0 } : c)) } },
    { env: { M4_CONTACT_DIGEST_KEY: Buffer.alloc(32, 3).toString("base64") } },
  ];
  for (const v of variants) assert.notEqual(await planId(v), base, JSON.stringify(v.env ?? "rows"));
  const h = harness();
  try {
    writeFileSync(h.file("refresh.json"), JSON.stringify({ ...REFRESH, totalRows: 43 }));
    assert.equal(await main(["plan"], h.deps), 0);
    assert.notEqual(h.receipt("plan").plan, base);
  } finally { cleanup(h); }
});

test("the plan binds the Kuwait run date: a write on the next Kuwait day is refused before any write", async () => {
  // 20:59Z is 23:59 on 23 Nov in Kuwait; 21:01Z is already 24 Nov there.
  const expected = await planId({ now: "2026-11-23T20:59:00.000Z" });
  assert.equal(await planId({ now: "2026-11-23T00:00:00.000Z" }), expected, "same Kuwait day, same plan");
  const late = harness({ env: { M4_EXPECTED_PLAN: expected }, now: "2026-11-23T21:01:00.000Z" });
  try {
    assert.equal(await main(["write"], late.deps), 2);
    assert.deepEqual(late.err, ["m4: refused.planMismatch"]);
    assert.deepEqual(late.calls, []);
    assert.equal(late.receipt("write").today, "2026-11-24");
  } finally { cleanup(late); }
  const same = harness({ env: { M4_EXPECTED_PLAN: expected }, now: "2026-11-23T20:59:30.000Z" });
  try { assert.equal(await main(["write"], same.deps), 0); } finally { cleanup(same); }
});

test("the plan binds the reconciliation: same mapped rows and digests with other issue evidence is refused before any write", async () => {
  const expected = await planId();
  const base = sources();
  const gone = base.candidate[1]!;
  const variants: [string, M4Sources][] = [
    // One more row the mapper sets aside: source count and issues change, mapped rows do not.
    ["extra excluded row", { ...base, candidate: [...base.candidate, { candidate_id: 33, deleted: 1, candidate_name: `${SECRET} Gone too` }] }],
    // Same source count, same mapped rows: the excluded row now fails another rule.
    ["other rule, same count", { ...base, candidate: [base.candidate[0]!, { ...gone, candidate_id: "not-an-id" }] }],
    // Same count, same rule: the excluded row is another legacy id.
    ["other excluded id", { ...base, candidate: [base.candidate[0]!, { ...gone, candidate_id: 34 }] }],
    // A lookup row the mapped candidates never reference.
    ["unreferenced lookup row", { ...base, country: [{ country_id: 9, country_nationality_name_en: `${SECRET}ian` }] }],
  ];
  const mapped = (rows: M4Sources) => { const p = planM4(rows, "2026-11-23", Buffer.from(DIGEST_KEY, "base64")); return [p.people.people, p.personContacts.contacts, p.catalogue.map((c) => c.items), p.companies.organizations, p.brandLinks.links, p.stores.stores, p.contacts.contacts, p.access.rows]; };
  for (const [label, rows] of variants) {
    assert.deepEqual(mapped(rows), mapped(base), `${label}: every mapped row and digest is the same`);
    const h = harness({ env: { M4_EXPECTED_PLAN: expected }, rows });
    try {
      assert.equal(await main(["write"], h.deps), 2, label);
      assert.deepEqual(h.err, ["m4: refused.planMismatch"], label);
      assert.deepEqual(h.calls, [], label);
      const r = h.receipt("write");
      assert.deepEqual([r.status, r.code], ["refused", "planMismatch"], label);
      assert.ok(!JSON.stringify(r).includes(SECRET), label);
    } finally { cleanup(h); }
  }
  // The same candidate row mapped the same way in both: the people step itself is unchanged.
  const h = harness({ env: { M4_EXPECTED_PLAN: expected } });
  try { assert.equal(await main(["write"], h.deps), 0); } finally { cleanup(h); }
});

test("ACCESS_HANDOFF a failed activation leaves the ok write's access unknown until reconciled, never off", async () => {
  const expected = await planId();
  const db = { ...fakeDb(), activationFails: true };
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    assert.equal(await main(["write"], h.deps), 1, "a write whose activation fails exits 1");
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code, r.access, db.activated], ["ok", "m4.accessActivation", "unknown", undefined],
      "the receipt keeps the ok stamp and says access is unknown until reconciled");
    assert.ok(h.err.some((l) => l === "m4: m4.accessActivation access=unknown"), "and so does the error line");
    assert.deepEqual(db.lastWrite, { invocation: h.invocation, status: "ok" }, "the write itself was stamped ok before the receipt");
    assert.ok(!acceptWrite(r, h.invocation, expected, 1), "and the operator has no passing receipt");
    // Reconciled from the durable row, without replaying the write.
    db.activationFails = false;
    const stamp = db.lastWrite;
    const s = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
    assert.equal(await main(["accessstatus"], s.deps), 0, "accessstatus reconciles the write");
    assert.equal(db.activated, h.invocation, "it finishes the activation");
    assert.deepEqual([s.calls, db.lastWrite], [[], stamp], "no write step ran again and the stamp is unchanged");
    assert.deepEqual([s.receipt("accessstatus").access, s.receipt("accessstatus").accessWrite], ["activated", h.invocation]);
    assert.deepEqual([h.receipt("write").status, h.receipt("write").access, h.receipt("write").code], ["ok", "activated", undefined],
      "the write's own receipt is rewritten, and the settled code is dropped");
    assert.ok(s.out.includes(`m4 accessstatus write=${h.invocation} access=activated receipt=updated`));
    cleanup(s);
  } finally { cleanup(h); }
});

test("ACCESS_HANDOFF_COMMITTED a failure after the activation commits leaves a pending receipt, and accessstatus recovers it", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  // Once the activation has committed, the next receipt write fails: its temporary file's path is taken by a directory.
  db.afterActivate = () => {
    const temp = path.join(h.dir, "out", `${h.invocation}.write.receipt.json.${process.pid}.tmp`);
    mkdirSync(temp); writeFileSync(path.join(temp, "x"), "");
  };
  try {
    assert.equal(await main(["write"], h.deps), 1, "a write whose final receipt fails exits 1");
    assert.equal(db.activated, h.invocation, "the activation committed");
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.access], ["ok", "pending"], "the receipt on disk says pending: unknown until reconciled, not off");
    assert.ok(h.err.some((l) => l.endsWith(" access=activated")), "the error line says what the process knew");
    assert.ok(!acceptWrite(r, h.invocation, expected, 1));
    rmSync(path.join(h.dir, "out", `${h.invocation}.write.receipt.json.${process.pid}.tmp`), { recursive: true });
    const stamp = db.lastWrite;
    const s = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
    assert.equal(await main(["accessstatus"], s.deps), 0);
    assert.deepEqual([s.calls, db.lastWrite], [[], stamp], "no write step ran again and the stamp is unchanged");
    assert.deepEqual([h.receipt("write").access, s.receipt("accessstatus").access], ["activated", "activated"], "the durable row decides");
    // A later write supersedes it: the earlier write can never be activated again, and accessstatus says so.
    db.afterActivate = undefined;
    const later = harness({ dir: h.dir, db, env: { M4_EXPECTED_PLAN: expected } });
    assert.equal(await main(["write"], later.deps), 0);
    const writeFile = path.join(h.dir, "out", `${h.invocation}.write.receipt.json`), text = readFileSync(writeFile, "utf8");
    // A receipt from another destination or build is never rewritten.
    for (const change of [{ target: randomUUID() }, { revision: "0".repeat(40) }, { artifact: "0".repeat(64) }, { plan: undefined }]) {
      writeFileSync(writeFile, JSON.stringify({ ...JSON.parse(text), ...change }));
      const foreign = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
      assert.equal(await main(["accessstatus"], foreign.deps), 2, `foreign receipt ${JSON.stringify(change)}`);
      assert.equal(foreign.receipt("accessstatus").code, "accessWriteReceipt");
    }
    writeFileSync(writeFile, "{");
    const corrupt = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
    assert.equal(await main(["accessstatus"], corrupt.deps), 2, "a corrupt receipt is refused, not treated as absent");
    writeFileSync(writeFile, JSON.stringify({ ...JSON.parse(text), code: "m4.accessActivation" }));
    const again = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
    assert.equal(await main(["accessstatus"], again.deps), 0);
    assert.deepEqual([h.receipt("write").access, h.receipt("write").code, db.activated], ["superseded", "m4.accessActivation", later.invocation],
      "superseded keeps the code, and the later write stays the active one");
    const bad = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: "not-a-uuid" } });
    assert.equal(await main(["accessstatus"], bad.deps), 2, "a malformed write id is refused");
    for (const x of [s, later, again, bad]) cleanup(x);
  } finally { cleanup(h); }
});

test("ACCESS_HANDOFF_EVIDENCE without the write's own ok receipt, accessstatus confirms an activation already recorded but never starts one", async () => {
  const expected = await planId();
  // Unactivated, and the write's receipt is gone: the ok stamp alone is no evidence the write was accepted.
  const db = { ...fakeDb(), activationFails: true };
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    assert.equal(await main(["write"], h.deps), 1);
    assert.deepEqual([db.lastWrite, db.reconciled, db.activated], [{ invocation: h.invocation, status: "ok" }, h.invocation, undefined]);
    db.activationFails = false;
    rmSync(path.join(h.dir, "out", `${h.invocation}.write.receipt.json`));
    const s = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
    assert.equal(await main(["accessstatus"], s.deps), 2, "no new activation without the write's receipt");
    assert.deepEqual([s.receipt("accessstatus").status, s.receipt("accessstatus").code], ["refused", "accessWriteUnaccepted"]);
    assert.equal(db.activated, undefined, "access stays off");
    assert.ok(!existsSync(path.join(h.dir, "out", `${h.invocation}.write.receipt.json`)), "and no write receipt is invented");
    cleanup(s);
  } finally { cleanup(h); }
  // Activated, and the write's receipt is gone: accessstatus confirms the recorded activation and changes nothing.
  const db2 = fakeDb();
  const w = harness({ env: { M4_EXPECTED_PLAN: expected }, db: db2 });
  try {
    assert.equal(await main(["write"], w.deps), 0);
    assert.equal(db2.activated, w.invocation);
    rmSync(path.join(w.dir, "out", `${w.invocation}.write.receipt.json`));
    let activations = 0;
    const activate = db2.beforeActivate;
    db2.beforeActivate = () => { activations++; activate?.(); };
    const s = harness({ dir: w.dir, db: db2, env: { M4_ACCESS_WRITE: w.invocation } });
    assert.equal(await main(["accessstatus"], s.deps), 0, "a recorded activation is confirmed");
    assert.deepEqual([s.receipt("accessstatus").access, s.receipt("accessstatus").accessWrite, activations, db2.activated],
      ["activated", w.invocation, 0, w.invocation], "confirmed from the handoff row, with no activation run");
    assert.ok(s.out.includes(`m4 accessstatus write=${w.invocation} access=activated receipt=absent`));
    // A receipt file that parses to something other than a receipt object is refused, never read as absent.
    for (const text of ["null", "false", "0", '""', "[]", "true", "7"]) {
      writeFileSync(path.join(w.dir, "out", `${w.invocation}.write.receipt.json`), text);
      const odd = harness({ dir: w.dir, db: db2, env: { M4_ACCESS_WRITE: w.invocation } });
      assert.equal(await main(["accessstatus"], odd.deps), 2, `receipt ${text} is refused`);
      assert.equal(odd.receipt("accessstatus").code, "accessWriteReceipt", `receipt ${text}: accessWriteReceipt`);
      assert.equal(readFileSync(path.join(w.dir, "out", `${w.invocation}.write.receipt.json`), "utf8"), text, `receipt ${text} is left as it is`);
    }
  } finally { cleanup(w); }
});

test("ACCESS_HANDOFF_BOUNDARIES a write that stops at any receipt boundary leaves no ok receipt without an access state, and promote and dispose stay closed until accessstatus", async () => {
  const expected = await planId();
  // Each boundary: from that point on, every receipt write of the write fails, as if the process had ended there.
  type Stop = "stamped ok" | "first ok receipt on disk" | "activation not committed" | "activation committed";
  const stops: [Stop, string, boolean][] = [["stamped ok", "started", false], ["first ok receipt on disk", "pending", true],
    ["activation not committed", "pending", false], ["activation committed", "pending", true]];
  for (const [stop, onDisk, committed] of stops) {
    const db = fakeDb();
    const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
    const block = () => {
      const temp = path.join(h.dir, "out", `${h.invocation}.write.receipt.json.${process.pid}.tmp`);
      if (!existsSync(temp)) { mkdirSync(temp); writeFileSync(path.join(temp, "x"), ""); }
    };
    if (stop === "stamped ok") db.onRecordWrite = (status) => { if (status === "ok") block(); };
    if (stop === "activation not committed") db.beforeActivate = () => { block(); throw new Error("m4.accessActivation"); };
    if (stop === "activation committed") db.afterActivate = block;
    // Right after the first ok receipt is written: every publish reads the clock first, so the stop is armed at the
    // stamp and fires on the publish after the first one.
    let publishes = -1;
    if (stop === "first ok receipt on disk") db.onRecordWrite = (status) => { if (status === "ok") publishes = 0; };
    const deps: CliDeps = { ...h.deps, now: () => { if (publishes >= 0 && ++publishes === 2) block(); return h.deps.now(); } };
    try {
      assert.equal(await main(["write"], deps), 1, `${stop}: the write exits 1`);
      const r = h.receipt("write");
      assert.deepEqual([r.status === "ok" ? r.access : r.status, db.activated === h.invocation], [onDisk, committed], `${stop}: on disk`);
      assert.ok(r.status !== "ok" || r.access !== undefined, `${stop}: no ok receipt without an access state`);
      assert.ok(!acceptWrite(r, h.invocation, expected, 0) || !accessSettled(r), `${stop}: not a settled, accepted write`);
      const p = harness({ dir: h.dir, db, env: { M4_ACCEPTED_WRITE: h.invocation, M4_EXPECTED_PLAN: expected } });
      assert.equal(await main(["promote"], p.deps), 2, `${stop}: promote refuses`);
      assert.equal(p.receipt("promote").code, onDisk === "started" ? "acceptedWrite" : "accessUnreconciled", `${stop}: promote's reason`);
      rmSync(path.join(h.dir, "out", `${h.invocation}.write.receipt.json.${process.pid}.tmp`), { recursive: true, force: true });
      db.onRecordWrite = undefined; db.beforeActivate = undefined; db.afterActivate = undefined;
      if (onDisk === "pending") {
        const s = harness({ dir: h.dir, db, env: { M4_ACCESS_WRITE: h.invocation } });
        assert.equal(await main(["accessstatus"], s.deps), 0, `${stop}: accessstatus reconciles`);
        assert.equal(db.activated, h.invocation, `${stop}: activated`);
        const settled = h.receipt("write");
        assert.ok(accessSettled(settled) && acceptWrite(settled, h.invocation, expected, 0), `${stop}: settled only after reconciliation`);
        cleanup(s);
      }
      cleanup(p);
    } finally { cleanup(h); }
  }
});

test("ACCESS_HANDOFF_ORDER a write publishes ok, then pending, then activated", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  const seen: (string | undefined)[] = [];
  db.afterActivate = () => { seen.push(h.receipt("write").access); };
  try {
    assert.equal(await main(["write"], h.deps), 0);
    assert.deepEqual([...seen, h.receipt("write").access], ["pending", "activated"], "pending is on disk when the activation commits");
  } finally { cleanup(h); }
});
test("write imports in order under the writer lock and its own receipt passes acceptWrite with exit 0", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 0);
    assert.equal(h.calls.length, 17);
    assert.deepEqual(h.calls.slice(-3), ["candidate_contact", "mappedLegacyIds", "stagedContactIds"], "the id map and the staged contacts are read after every write");
    const r = h.receipt("write");
    assert.deepEqual([r.kind, r.status, r.plan, r.invocation, r.code, r.unconfirmed], ["write", "ok", expected, h.invocation, undefined, undefined]);
    assert.deepEqual(r.steps.map((s) => s.step), h.calls.slice(0, -2));
    assert.ok(Object.values(r.vanished!).every((n) => n === 0) && Object.keys(r.vanished!).length === 12, "nothing imported earlier is gone from legacy");
    assert.equal(r.accessPolicy, "staffOnly");
    assert.deepEqual(r.stale, { brand_company: 0, candidate_contact: 0, company_contact: 0, legacy_access: 0 }, "nothing earlier runs wrote is left unwritten by this plan");
    assert.ok(h.out.some((l) => l.startsWith("m4 write ok ok=true ")), "the log reports the final status");
    assert.deepEqual(db.lastWrite, { invocation: h.invocation, status: "ok" }, "the target's latest write is this one, ok");
    assert.deepEqual([db.activated, r.access], [h.invocation, "activated"], "legacy access is activated for this write, after its ok receipt");
    assert.ok(h.out.some((l) => l.startsWith("m4 write ok ok=true access=activated ")), "and the log says so");
    assert.ok(acceptWrite(r, h.invocation, expected, code));
    assert.ok(!acceptWrite(r, h.invocation, expected, 1));
    assert.ok(!acceptWrite(r, randomUUID(), expected, 0));
    assert.ok(!acceptWrite(r, h.invocation, "d".repeat(64), 0));
    assert.ok(!acceptWrite({ ...r, status: "started" }, h.invocation, expected, 0));
    assert.ok(!acceptWrite(undefined, h.invocation, expected, 0));
    assert.equal(db.writer, null, "the writer lock is released");
    assert.equal(h.state.receiptAtRelease, "ok", "the lock is held until the terminal receipt is published");
    assert.deepEqual([h.state.released, h.state.closed], [1, 1]);
  } finally { cleanup(h); }
});

test("write reports rows an earlier run imported that legacy no longer has as vanished, counts only, and exits 3 with a receipt acceptWrite refuses", async () => {
  const expected = await planId();
  const db = fakeDb();
  // The id map holds a store and a person that this legacy read no longer has, a store it still has, and another table's row.
  db.mappedIds = [
    { legacyTable: "store", entity: "organization_store", legacyId: "gone-store-77" },
    { legacyTable: "candidate", entity: "person_snapshot", legacyId: "990001" },
    { legacyTable: "transfer", entity: "legacy_pay_history", legacyId: "123" },
  ];
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 3);
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code], ["incomplete", undefined]);
    assert.deepEqual([r.vanished!.store, r.vanished!.candidate, r.vanished!.company], [1, 1, 0], "a table the step does not own is not counted");
    assert.ok(!acceptWrite(r, h.invocation, expected, code), "a write with vanished rows is not accepted for promotion");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.write.report.json`), "utf8"));
    assert.deepEqual([report.vanished.store, report.vanished.candidate], [["gone-store-77"], ["990001"]], "the private report names them");
    const pub = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    for (const v of ["gone-store-77", "990001"]) assert.ok(!pub.includes(v), `the receipt and log carry no ${v}`);
    assert.ok(h.out.includes("m4 write vanished=2 stale=0"), "the log counts vanished rows");
    assert.ok(h.out.some((l) => l.startsWith("m4 write incomplete ok=false ")), "the log reports the same final status as the receipt and the exit code");
    assert.ok(!h.out.some((l) => /ok=true/.test(l)), "no line reports the run as ok");
    assert.deepEqual(db.lastWrite, { invocation: h.invocation, status: "incomplete" }, "the target's latest write is stamped incomplete");
    assert.equal(db.writer, null, "the writer lock is released");
  } finally { cleanup(h); }
});

test("write reports brand links, staged contacts and company contacts its plan no longer writes (legacy cleared, archived, deleted or made them members) as stale, counts only, keeps them, and exits 3", async () => {
  const expected = await planId();
  const db = fakeDb();
  // Candidate 31 is staged by this plan; 990002 was staged by an earlier run and legacy no longer gives it contact values.
  db.stagedIds = ["31", "990002"];
  // A brand link an earlier run wrote for a brand this legacy read no longer links to a company. Company contacts an
  // earlier run imported: l-1 is still a contact (planned), l-2 is now a member (allow_access 1, stale), and l-9 legacy
  // deleted (vanished, never stale as well).
  db.mappedIds = [{ legacyTable: "brand_company", entity: "organization_brand", legacyId: "brand-unlinked-5" },
    ...["l-1", "l-2", "l-9"].map((legacyId) => ({ legacyTable: "company_contact", entity: "company_contact", legacyId }))];
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 3);
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code, r.stale], ["incomplete", undefined, { brand_company: 1, candidate_contact: 1, company_contact: 1, legacy_access: 0 }]);
    assert.ok(Object.entries(r.vanished!).every(([step, n]) => n === (step === "company_contact" ? 1 : 0)), "only the deleted company contact is gone");
    assert.ok(!acceptWrite(r, h.invocation, expected, code), "a write with stale staged contacts is not accepted for promotion");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.write.report.json`), "utf8"));
    assert.deepEqual(report.stale, { brand_company: ["brand-unlinked-5"], candidate_contact: ["990002"], company_contact: ["l-2"], legacy_access: [] }, "the private report names them by legacy id");
    assert.deepEqual(report.vanished.company_contact, ["l-9"]);
    const pub = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    for (const v of ["990002", "brand-unlinked-5", "l-2", "l-9"]) assert.ok(!pub.includes(v), `the receipt and log carry no ${v}`);
    assert.ok(h.out.includes("m4 write vanished=1 stale=3"));
    assert.ok(h.out.some((l) => l.startsWith("m4 write incomplete ok=false ")));
    assert.deepEqual(db.lastWrite, { invocation: h.invocation, status: "incomplete" });
  } finally { cleanup(h); }
});

test("M-7 dispose: a write with a stale brand link is not eligible, whether or not the entries list it, and nothing is recorded", async () => {
  const expected = await planId();
  const db = fakeDb();
  db.stagedIds = ["31", "990002"];
  db.mappedIds = [{ legacyTable: "brand_company", entity: "organization_brand", legacyId: "brand-unlinked-5" }];
  db.admins = new Set([`op-a@${OPERATOR}`]);
  const w = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    assert.equal(await main(["write"], w.deps), 3);
    const entry = (bucket: string, step: string, legacyId: string) => ({ mode: "write", bucket, step, legacyId, kind: null, decision: "exclude", reason: "cleared_in_legacy" });
    for (const [label, entries] of [
      ["contact only", [entry("stale", "candidate_contact", "990002")]],
      ["contact and brand link", [entry("stale", "candidate_contact", "990002"), entry("stale", "brand_company", "brand-unlinked-5")]],
    ] as const) {
      const input = path.join(w.dir, `input-${randomUUID()}.json`);
      writeFileSync(input, JSON.stringify({ entries }));
      const d = harness({ dir: w.dir, db, env: { M4_DISPOSE_WRITE: w.invocation, M4_EXPECTED_PLAN: expected, M4_DISPOSE_INPUT: input, M4_DISPOSE_OPERATOR: "op-a" } });
      assert.equal(await main(["dispose"], d.deps), 2, label);
      const r = JSON.parse(readFileSync(path.join(w.dir, "out", `${d.invocation}.dispose.receipt.json`), "utf8")) as M4Receipt;
      assert.deepEqual([r.status, r.code, r.disposition], ["refused", "notEligible", undefined], label);
      assert.ok(!existsSync(path.join(w.dir, "out", `${d.invocation}.dispose.report.json`)), `${label}: no record is written`);
      assert.ok(!d.calls.some((c) => c.startsWith("operatorAdmins:")), `${label}: refused before the target is opened`);
    }
  } finally { cleanup(w); }
});

test("M-7 dispose: usage is exactly `dispose` or `dispose --confirm`, and the gate's three settings go together", async () => {
  for (const argv of [["dispose", "--force"], ["dispose", "--confirm", "x"]]) {
    const h = harness();
    try {
      assert.equal(await main(argv, h.deps), 2);
      assert.deepEqual(h.err, ["m4: refused.usage"]);
    } finally { cleanup(h); }
  }
  for (const env of [{ M4_DISPOSITION: randomUUID() }, { M4_K6_BINDING: "/tmp/k6.json" }, { M4_DISPOSITION: randomUUID(), M4_DISPOSITION_CONFIRM: randomUUID() }]) {
    const h = harness({ env: { M4_ACCEPTED_WRITE: randomUUID(), M4_EXPECTED_PLAN: "a".repeat(64), ...env } });
    try {
      assert.equal(await main(["promote"], h.deps), 2);
      assert.equal(h.receipt("promote").code, "dispositionConfig");
    } finally { cleanup(h); }
  }
});

test("write fails m4.report.unsafe, publishing no report, when a staged contact id is not a safe legacy id", async () => {
  const expected = await planId();
  const db = fakeDb();
  db.stagedIds = ["31", "bad id\n"];
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
  try {
    assert.equal(await main(["write"], h.deps), 1);
    assert.deepEqual([h.receipt("write").status, h.receipt("write").code], ["failed", "m4.report.unsafe"]);
    assert.ok(!existsSync(path.join(h.file("out"), `${h.invocation}.write.report.json`)), "no report");
  } finally { cleanup(h); }
});

test("the writer lock is held from before the first write until the terminal receipt is published", async () => {
  const expected = await planId();
  const db = fakeDb();
  const seen: { status: string; held: boolean }[] = [];
  let h: Harness;
  const watch = (step: string) => async (...args: unknown[]) => {
    seen.push({ status: JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.write.receipt.json`), "utf8")).status, held: db.writer !== null });
    h.calls.push(step);
    return step === "catalogue" ? { ...ok(0), merged: 0, adopted: 0 } : ok((args[0] as unknown[]).length);
  };
  h = harness({ env: { M4_EXPECTED_PLAN: expected }, db, writers: { catalogue: watch("catalogue") as M4Writers["catalogue"], contacts: watch("company_contact") as M4Writers["contacts"] } });
  try {
    assert.equal(await main(["write"], h.deps), 0);
    assert.deepEqual(seen[0], { status: "started", held: true });
    assert.ok(seen.every((s) => s.held && s.status === "started"));
    assert.equal(h.receipt("write").status, "ok");
  } finally { cleanup(h); }
});

test("a second writer on the same target is refused while the first holds it, and publishes its own refusal", async () => {
  const expected = await planId();
  const db = fakeDb();
  let second: Harness | undefined;
  let secondCode: number | undefined;
  const first = harness({ env: { M4_EXPECTED_PLAN: expected }, db, writers: {
    stores: async (rows) => {
      // Mid-run, a second invocation for the same plan and target tries to write.
      second = harness({ env: { M4_EXPECTED_PLAN: expected }, db });
      secondCode = await main(["write"], second.deps);
      return ok(rows.length);
    },
  } });
  try {
    assert.equal(await main(["write"], first.deps), 0);
    assert.equal(secondCode, 2);
    assert.deepEqual(second!.err, ["m4: refused.writerBusy"]);
    assert.deepEqual(second!.calls, []);
    const r = second!.receipt("write");
    assert.deepEqual([r.status, r.code, r.invocation, r.plan], ["refused", "writerBusy", second!.invocation, expected]);
    assert.ok(!acceptWrite(r, second!.invocation, expected, secondCode!));
    assert.equal(first.receipt("write").status, "ok");
  } finally { cleanup(first, ...(second ? [second] : [])); }
});

test("after a prior success, a same-plan retry is its own attempt: a refusal or a re-run never borrows the earlier pass", async () => {
  const expected = await planId();
  const db = fakeDb();
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  const shared = { env: { M4_EXPECTED_PLAN: expected }, db, dir };
  const first = harness(shared);
  try {
    assert.equal(await main(["write"], first.deps), 0);
    assert.ok(acceptWrite(first.receipt("write"), first.invocation, expected, 0));

    // A retry refused early (here the refresh holds its lock) publishes a refusal under its own name.
    const locked = harness({ ...shared, lockHeld: false });
    const lockedCode = await main(["write"], locked.deps);
    assert.equal(lockedCode, 2);
    assert.deepEqual([locked.receipt("write").status, locked.receipt("write").code], ["refused", "locked"]);
    assert.ok(!acceptWrite(locked.receipt("write"), locked.invocation, expected, lockedCode));

    // A retry whose target lost its marker is refused the same way.
    db.marker = null;
    const unmarked = harness(shared);
    assert.equal(await main(["write"], unmarked.deps), 2);
    assert.deepEqual([unmarked.receipt("write").status, unmarked.receipt("write").code], ["refused", "target"]);
    db.marker = { environment: "staging", targetId: TARGET };

    // Re-using the first run's name is refused outright and touches none of its files.
    const before = readFileSync(path.join(dir, "out", `${first.invocation}.write.receipt.json`), "utf8");
    const reused = harness({ ...shared, env: { ...shared.env, M4_INVOCATION: first.invocation } });
    assert.equal(await main(["write"], reused.deps), 2);
    assert.deepEqual(reused.err, ["m4: refused.invocationUsed"]);
    assert.equal(readFileSync(path.join(dir, "out", `${first.invocation}.write.receipt.json`), "utf8"), before);
    assert.deepEqual(reused.calls, []);

    // A fresh same-plan re-run is a new attempt with its own receipt; the rows are already in.
    const again = harness(shared);
    assert.equal(await main(["write"], again.deps), 0);
    assert.notEqual(again.invocation, first.invocation);
    assert.equal(again.receipt("write").invocation, again.invocation);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a write step with refused rows or conflicts ends refused_rows, exit 3, with counts only", async () => {
  const expected = await planId();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, writers: {
    stores: async (rows) => ({ inserted: 0, unchanged: 0, conflicts: rows.map((r) => ({ legacyId: r.legacyId, existingDigest: "a".repeat(64), incomingDigest: "b".repeat(64) })), refused: [] }),
    contacts: async (rows) => ({ inserted: 0, unchanged: 0, conflicts: [], refused: rows.map((r) => ({ legacyId: r.legacyId, code: "no_organization" as const })) }),
  } });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 3);
    const r = h.receipt("write");
    assert.equal(r.status, "refused_rows");
    assert.deepEqual(r.steps.find((s) => s.step === "company_contact")!.write!.refused, { no_organization: 1 });
    assert.equal(r.steps.find((s) => s.step === "store")!.write!.conflicts, 1);
    assert.ok(!acceptWrite(r, h.invocation, expected, code));
    assert.ok(!readFileSync(path.join(h.file("out"), `${h.invocation}.write.receipt.json`), "utf8").includes("l-1"));
  } finally { cleanup(h); }
});

test("a late failure ends failed, listing the confirmed steps and the unconfirmed ones from the step that failed", async () => {
  const expected = await planId();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, writers: {
    stores: async () => { throw new Error(`duplicate key value (${SECRET} Store)`); },
  } });
  try {
    assert.equal(await main(["write"], h.deps), 1);
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code, r.plan], ["failed", "m4.failed", expected]);
    assert.deepEqual(r.steps.map((s) => s.step), h.calls); // the failing stores writer records no call
    assert.deepEqual(r.unconfirmed, ["store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
    assert.deepEqual(h.err, ["m4: m4.failed"]);
    assert.ok(!acceptWrite(r, h.invocation, expected, 1));
    const shared = readFileSync(path.join(h.file("out"), `${h.invocation}.write.receipt.json`), "utf8") + h.err.join("\n") + h.out.join("\n");
    assert.ok(!shared.includes(SECRET));
    assert.deepEqual([h.state.released, h.state.closed], [1, 1]);
  } finally { cleanup(h); }
});

test("a step whose writer committed but whose result fails the checks is not counted as confirmed", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ db, env: { M4_EXPECTED_PLAN: expected }, writers: {
    brandLinks: async (rows) => { h.calls.push("brand_company"); return { inserted: 0, unchanged: 0, conflicts: [], refused: rows.map(() => ({ legacyId: `${SECRET} id`, code: "invalid" })) }; },
  } as Partial<M4Writers> });
  try {
    assert.equal(await main(["write"], h.deps), 1);
    const r = h.receipt("write");
    assert.equal(r.status, "failed");
    assert.deepEqual(db.lastWrite, { invocation: h.invocation, status: "started" }, "a failed write stays the latest, started, so it stops any earlier accepted write's promotion");
    assert.equal(r.code, "m4.report.unsafeRefusal");
    assert.equal(r.steps.at(-1)!.step, "company");
    assert.deepEqual(r.unconfirmed, ["brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  } finally { cleanup(h); }
});

test("every refusal exits 2 before any write; after the name is claimed it publishes its own refused receipt", async () => {
  const expected = await planId();
  const cases: { name: string; argv: string[]; opts: HarnessOptions; refresh?: unknown; receipt: boolean; reads: boolean }[] = [
    { name: "usage", argv: [], opts: {}, receipt: false, reads: false },
    { name: "usage", argv: ["import"], opts: {}, receipt: false, reads: false },
    { name: "invocation", argv: ["plan"], opts: { env: { M4_INVOCATION: undefined } }, receipt: false, reads: false },
    { name: "invocation", argv: ["write"], opts: { env: { M4_INVOCATION: "../x", M4_EXPECTED_PLAN: expected } }, receipt: false, reads: false },
    { name: "revision", argv: ["plan"], opts: { env: { M4_REVISION: "main" } }, receipt: true, reads: false },
    { name: "destination", argv: ["plan"], opts: { env: { M4_TARGET_ID: undefined } }, receipt: true, reads: false },
    { name: "destination", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_OPERATOR_ORG_ID: "" } }, receipt: true, reads: false },
    { name: "writeConfig", argv: ["write"], opts: {}, receipt: true, reads: false },
    { name: "writeConfig", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_IMPORT_ACTOR: "x" } }, receipt: true, reads: false },
    { name: "writeConfig", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_DATABASE_URL: undefined } }, receipt: true, reads: false },
    { name: "locked", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, lockHeld: false }, receipt: true, reads: false },
    { name: "locked", argv: ["plan"], opts: { lockHeld: false }, receipt: true, reads: false },
    { name: "refreshNotOk", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected } }, refresh: { ...REFRESH, ok: false }, receipt: true, reads: false },
    { name: "refreshNotOk", argv: ["plan"], opts: {}, refresh: "not json", receipt: true, reads: false },
    { name: "planMismatch", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: "d".repeat(64) } }, receipt: true, reads: true },
    { name: "planMismatch", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_REVISION: "b".repeat(40) }, provenance: { head: "b".repeat(40) } }, receipt: true, reads: true },
    { name: "planMismatch", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_ARTIFACT_DIGEST: "f".repeat(64) }, provenance: { artifact: "f".repeat(64) } }, receipt: true, reads: true },
    { name: "provenance", argv: ["plan"], opts: { env: { M4_ARTIFACT_DIGEST: undefined } }, receipt: true, reads: false },
    { name: "provenance", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected, M4_ARTIFACT_DIGEST: "nope" } }, receipt: true, reads: false },
    { name: "provenance", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, provenance: { artifact: "f".repeat(64) } }, receipt: true, reads: false },
    { name: "provenance", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, provenance: { artifact: null } }, receipt: true, reads: false },
    { name: "provenance", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, provenance: { head: "b".repeat(40) } }, receipt: true, reads: false },
    { name: "provenance", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, provenance: { head: null } }, receipt: true, reads: false },
    { name: "provenance", argv: ["plan"], opts: { provenance: { clean: false } }, receipt: true, reads: false },
    { name: "target", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), marker: null } }, receipt: true, reads: true },
    { name: "target", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), marker: { environment: "production", targetId: TARGET } } }, receipt: true, reads: true },
    { name: "target", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), marker: { environment: "staging", targetId: "33333333-3333-4333-8333-333333333333" } } }, receipt: true, reads: true },
    { name: "operator", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), operators: new Set(["someone-else"]) } }, receipt: true, reads: true },
    { name: "schema", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), schemaReady: false } }, receipt: true, reads: true },
    { name: "schema", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), lastWriteReady: false } }, receipt: true, reads: true },
    { name: "schema", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), accessReady: false } }, receipt: true, reads: true },
    { name: "writerBusy", argv: ["write"], opts: { env: { M4_EXPECTED_PLAN: expected }, db: { ...fakeDb(), writer: {} } }, receipt: true, reads: true },
  ];
  for (const c of cases) {
    const h = harness(c.opts);
    const label = `${c.name} ${c.argv.join(" ")}`;
    try {
      if (c.refresh !== undefined) writeFileSync(h.file("refresh.json"), typeof c.refresh === "string" ? c.refresh : JSON.stringify(c.refresh));
      assert.equal(await main(c.argv, h.deps), 2, label);
      assert.deepEqual(h.err, [`m4: refused.${c.name}`], label);
      assert.deepEqual(h.calls, [], label);
      const out = h.file("out");
      const files = existsSync(out) ? readdirSync(out).sort() : [];
      const mode = c.argv[0];
      assert.deepEqual(files, c.receipt ? [`${h.invocation}.claim`, `${h.invocation}.${mode}.receipt.json`] : [], label);
      if (c.receipt) {
        const r = h.receipt(mode as "plan" | "write");
        assert.deepEqual([r.status, r.code, r.invocation, r.steps], ["refused", c.name, h.invocation, []], label);
      }
      assert.equal(h.state.reads > 0, c.reads, label);
      assert.equal(h.state.locked, false, label);
    } finally { cleanup(h); }
  }
});

test("losing the lock session mid-write stops further writes, fails the attempt and keeps confirmed and unconfirmed apart", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db, writers: {
    brandLinks: async (rows) => { h.calls.push("brand_company"); db.sessionLost = true; throw new Error("Connection terminated unexpectedly"); },
  } });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 1);
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code], ["failed", "m4.writerLost"]);
    assert.equal(r.steps.at(-1)!.step, "company");
    assert.deepEqual(r.unconfirmed, ["brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
    assert.ok(!h.calls.includes("store") && !h.calls.includes("company_contact"));
    assert.ok(!acceptWrite(r, h.invocation, expected, code));
  } finally { cleanup(h); }
});

test("a lock lost after the last batch still fails the attempt: exclusivity is re-checked before the outcome is published", async () => {
  const expected = await planId();
  const db = fakeDb();
  const h = harness({ env: { M4_EXPECTED_PLAN: expected }, db, writers: {
    personContacts: async (rows) => { h.calls.push("candidate_contact"); db.sessionLost = true; return ok(rows.length); },
  } });
  try {
    const code = await main(["write"], h.deps);
    assert.equal(code, 1);
    const r = h.receipt("write");
    assert.deepEqual([r.status, r.code, r.steps.length, r.unconfirmed], ["failed", "m4.writerLost", 15, []]);
    assert.ok(!acceptWrite(r, h.invocation, expected, code));
  } finally { cleanup(h); }
});

test("the shared lock is refused while another process holds the refresh lock exclusively", async (t) => {
  const { spawn, spawnSync } = await import("node:child_process");
  if (spawnSync("flock", ["--version"]).status !== 0) { t.skip("flock not installed"); return; }
  const dir = mkdtempSync(path.join(tmpdir(), "m4-lock-"));
  const lockPath = path.join(dir, "lock");
  writeFileSync(lockPath, "");
  try {
    assert.equal((await acquireSharedLock(path.join(dir, "absent"))).held, false);
    const free = await acquireSharedLock(lockPath);
    assert.equal(free.held, true);
    // Two readers may share it.
    const second = await acquireSharedLock(lockPath);
    assert.equal(second.held, true);
    if (second.held) second.release();
    // While we hold it shared, the refresh cannot take it exclusively.
    assert.notEqual(spawnSync("flock", ["--exclusive", "--nonblock", lockPath, "true"]).status, 0);
    if (free.held) free.release();
    assert.equal(spawnSync("flock", ["--exclusive", "--nonblock", lockPath, "true"]).status, 0);
    // While the refresh holds it exclusively, we are refused.
    const holder = spawn("flock", ["--exclusive", lockPath, "sleep", "5"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && spawnSync("flock", ["--shared", "--nonblock", lockPath, "true"]).status === 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal((await acquireSharedLock(lockPath)).held, false);
    } finally { holder.kill(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the contact keys come from the environment only: a missing, malformed or shared key is refused before any read", async () => {
  const cases: [string, "plan" | "write", Record<string, string | undefined>][] = [
    ["no digest key", "plan", { M4_CONTACT_DIGEST_KEY: undefined }],
    ["short digest key", "plan", { M4_CONTACT_DIGEST_KEY: Buffer.alloc(31, 1).toString("base64") }],
    ["non-canonical base64", "plan", { M4_CONTACT_DIGEST_KEY: `${DIGEST_KEY}\n` }],
    ["no civil ID key for a write", "write", { M4_CIVIL_ID_ENCRYPTION_KEY: undefined, M4_EXPECTED_PLAN: "d".repeat(64) }],
    ["the same key twice", "write", { M4_CIVIL_ID_ENCRYPTION_KEY: DIGEST_KEY, M4_EXPECTED_PLAN: "d".repeat(64) }],
  ];
  for (const [label, mode, env] of cases) {
    const h = harness({ env });
    try {
      assert.equal(await main([mode], h.deps), 2, label);
      assert.deepEqual(h.err, ["m4: refused.contactKeys"], label);
      assert.deepEqual([h.calls, h.state.reads, h.state.locked], [[], 0, false], label);
      const r = h.receipt(mode);
      assert.deepEqual([r.status, r.code], ["refused", "contactKeys"], label);
      assert.ok(![DIGEST_KEY, CIVIL_KEY].some((k) => JSON.stringify(r).includes(k)), label);
    } finally { cleanup(h); }
  }
  // A plan needs only the digest key: the civil ID key is a write setting.
  const h = harness({ env: { M4_CIVIL_ID_ENCRYPTION_KEY: undefined } });
  try { assert.equal(await main(["plan"], h.deps), 0); } finally { cleanup(h); }
});

test("a write refuses before any step unless the civil ID key opens the target's provisioned check", async () => {
  const expected = await planId();
  const wrongKey = Buffer.alloc(32, 9).toString("base64");
  for (const [label, db, env] of [
    ["no check provisioned", { ...fakeDb(), civilKeyCheck: null }, {}],
    ["a well-formed wrong key", fakeDb(), { M4_CIVIL_ID_ENCRYPTION_KEY: wrongKey }],
  ] as [string, FakeDb, Record<string, string>][]) {
    const h = harness({ env: { M4_EXPECTED_PLAN: expected, ...env }, db });
    try {
      assert.equal(await main(["write"], h.deps), 2, label);
      assert.deepEqual(h.err, ["m4: refused.civilKey"], label);
      assert.deepEqual(h.calls, [], label);
      assert.equal(db.writer, null, label);
      const r = h.receipt("write");
      assert.deepEqual([r.status, r.code, r.steps], ["refused", "civilKey", []], label);
      assert.ok(![wrongKey, CIVIL_KEY, DIGEST_KEY].some((k) => JSON.stringify(r).includes(k)), label);
    } finally { cleanup(h); }
  }
});

test("keycheck provisions the target's check once, confirms the same key, and refuses another; it reads no legacy data", async () => {
  // keycheck does not need the latest-write stamp (0665): only write does.
  const db = { ...fakeDb(), civilKeyCheck: null, lastWriteReady: false };
  const run = async (env: Record<string, string | undefined>) => {
    const h = harness({ env, db });
    try {
      const code = await main(["keycheck"], h.deps);
      const r = h.receipt("keycheck" as "plan");
      assert.equal(h.state.reads, 0);
      assert.ok(![CIVIL_KEY, DIGEST_KEY, Buffer.alloc(32, 9).toString("base64")].some((k) => JSON.stringify(r).includes(k) || h.out.join().includes(k)));
      return { code, status: r.status, rcode: r.code, out: h.out, err: h.err, receipt: r };
    } finally { cleanup(h); }
  };
  const first = await run({});
  assert.deepEqual([first.code, first.status], [0, "ok"]);
  assert.ok(first.out.some((l) => l.endsWith(`target=${TARGET} revision=${REVISION} artifact=${ARTIFACT} check=set`)));
  assert.deepEqual([first.receipt.kind, first.receipt.target, first.receipt.revision, first.receipt.artifact], ["keycheck", TARGET, REVISION, ARTIFACT],
    "the receipt names the target and the exact verified build");
  assert.equal(db.civilKeyCheck, CIVIL_KEY);
  const again = await run({});
  assert.deepEqual([again.code, again.status], [0, "ok"]);
  assert.ok(again.out.some((l) => l.endsWith("check=matched")));
  const other = await run({ M4_CIVIL_ID_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") });
  assert.deepEqual([other.code, other.status, other.rcode, other.err], [2, "refused", "civilKey", ["m4: refused.civilKey"]]);
  assert.equal(db.civilKeyCheck, CIVIL_KEY, "never replaced");
  // Not staging, or another target: refused before any check is set.
  const elsewhere = await run({ M4_TARGET_ID: "22222222-2222-4222-8222-222222222222" });
  assert.deepEqual([elsewhere.code, elsewhere.rcode], [2, "target"]);
  const noKey = await run({ M4_CIVIL_ID_ENCRYPTION_KEY: undefined });
  assert.deepEqual([noKey.code, noKey.rcode], [2, "contactKeys"]);
});

test("a keycheck refused for provenance names no build: an unverified revision or artifact is never bound", async () => {
  const h = harness({ db: { ...fakeDb(), civilKeyCheck: null }, provenance: { artifact: "f".repeat(64) } });
  try {
    assert.equal(await main(["keycheck"], h.deps), 2);
    const r = h.receipt("keycheck" as "plan");
    assert.deepEqual([r.status, r.code, r.revision, r.artifact, r.target], ["refused", "provenance", undefined, undefined, undefined]);
    assert.deepEqual(h.calls, []);
  } finally { cleanup(h); }
});

const PRINCIPALS = ["principal-secret-a", "principal-secret-b", "principal-secret-c"];
const promotedAs = (legacyId: string, email: "promoted" | "answered" | "mismatch"): ContactPromotionResult =>
  ({ kind: "promoted", legacyId, outcomes: { phone: "promoted", handle: "personWritten", civilId: "promoted", email } });

/** A real plan and accepted write through the harness, in `dir`; the target's staged set then matches it. */
async function acceptedWrite(db: FakeDb, dir: string): Promise<{ invocation: string; plan: string; contacts: string }> {
  const plan = await planId({ dir, db });
  const w = harness({ dir, db, env: { M4_EXPECTED_PLAN: plan } });
  assert.equal(await main(["write"], w.deps), 0);
  const r = w.receipt("write");
  db.staged = r.contacts!;
  return { invocation: w.invocation, plan, contacts: r.contacts! };
}

test("a write receipt binds the staged contact set and the digest key's fingerprint, never a value or the key", async () => {
  const db = fakeDb();
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  try {
    const w = await acceptedWrite(db, dir);
    const r = JSON.parse(readFileSync(path.join(dir, "out", `${w.invocation}.write.receipt.json`), "utf8")) as M4Receipt;
    assert.match(r.contacts!, /^[0-9a-f]{64}$/);
    assert.equal(r.digestKey, digestKeyFingerprint(Buffer.from(DIGEST_KEY, "base64")));
    assert.notEqual(r.contacts, contactSetDigest([]), "the planned candidate's row is in the set");
    const text = JSON.stringify(r);
    assert.ok(![DIGEST_KEY, CIVIL_KEY, ...CONTACT_VALUES].some((v) => text.includes(v)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("promote consumes one accepted write and walks every pending principal under the writer lock, counts only", async () => {
  const db = { ...fakeDb(), pending: [...PRINCIPALS, "principal-secret-gone"] };
  db.promoted.set(PRINCIPALS[0]!, promotedAs("900000000031", "promoted"));
  db.promoted.set(PRINCIPALS[1]!, promotedAs("900000000032", "answered"));
  db.promoted.set(PRINCIPALS[2]!, promotedAs("900000000033", "mismatch"));
  // Unlinked meanwhile: still listed as pending, tried once, and the walk passes it.
  db.promoted.set("principal-secret-gone", { kind: "skipped", reason: "notLinked" });
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  try {
    const w = await acceptedWrite(db, dir);
    const h = harness({ dir, db, env: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: w.plan } });
    assert.equal(await main(["promote"], h.deps), 0);
    const r = h.receipt("promote");
    assert.deepEqual([r.kind, r.status, r.target, r.revision, r.artifact, r.plan, r.acceptedWrite], ["promote", "ok", TARGET, REVISION, ARTIFACT, w.plan, w.invocation]);
    assert.deepEqual(r.promotion, { promoted: 3, skipped: { notLinked: 1 }, phone: { promoted: 3 }, handle: { personWritten: 3 },
      civilId: { promoted: 3 }, email: { promoted: 1, answered: 1, mismatch: 1 } });
    assert.deepEqual(h.calls, ["pending:-", "promote", "promote", "promote", "promote", "pending:principal-secret-gone", "promotedContacts"]);
    assert.deepEqual(r.contactsSincePromoted, { moved: 0, unlinked: 0 }, "no earlier promotion lost its link");
    assert.equal(h.state.reads, 0, "no legacy read");
    assert.equal(h.state.locked, false, "no refresh lock needed");
    assert.equal(db.writer, null, "the writer lock is released");
    const seen = JSON.stringify(r) + h.out.join("\n") + h.err.join("\n");
    assert.ok(![...PRINCIPALS, "principal-secret", "9000000000", CIVIL_KEY, DIGEST_KEY].some((v) => seen.includes(v)), "no id, legacy id or key");
    assert.ok(h.out.includes(`m4 promote ok invocation=${h.invocation} target=${TARGET} revision=${REVISION} artifact=${ARTIFACT} write=${w.invocation} promoted=3`));
    assert.ok(h.out.includes("email answered=1 mismatch=1 promoted=1"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-7: promote reports earlier contact promotions whose candidate is now linked to another person or to nobody, ids only in the report, and ends incomplete", async () => {
  const db = { ...fakeDb(), pending: [PRINCIPALS[0]!] };
  db.promoted.set(PRINCIPALS[0]!, promotedAs("900000000031", "promoted"));
  // Earlier runs promoted 41 to principal-secret-a (now linked to principal-secret-b: relinked), 42 to principal-secret-c
  // (linked to nobody now) and 43 to principal-secret-d (still theirs).
  db.promotedContacts = [{ principalId: "principal-secret-a", legacyId: "41", linkedTo: "principal-secret-b" },
    { principalId: "principal-secret-c", legacyId: "42", linkedTo: null }, { principalId: "principal-secret-d", legacyId: "43", linkedTo: "principal-secret-d" }];
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  try {
    const w = await acceptedWrite(db, dir);
    const h = harness({ dir, db, env: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: w.plan } });
    assert.equal(await main(["promote"], h.deps), 3, h.err.join(" "));
    const r = h.receipt("promote");
    assert.deepEqual([r.status, r.promotion!.promoted, r.contactsSincePromoted], ["incomplete", 1, { moved: 1, unlinked: 1 }], "this run's walk is unchanged; the run is incomplete");
    const report = JSON.parse(readFileSync(path.join(dir, "out", `${h.invocation}.promote.report.json`), "utf8"));
    assert.deepEqual(report.contactsSincePromoted, { moved: ["41"], unlinked: ["42"] }, "the private report names the legacy ids only");
    const seen = JSON.stringify(r) + h.out.join("\n") + h.err.join("\n");
    assert.ok(!seen.includes('"41"') && !seen.includes('"42"') && !seen.includes("principal-secret"), "the receipt and log carry counts only");
    assert.ok(!JSON.stringify(report).includes("principal-secret"), "the report names no person");
    assert.ok(h.out.includes("promote sincePromoted moved=1 unlinked=1"));
    assert.ok(h.out.some((l) => l.startsWith("m4 promote incomplete ")));
    assert.equal(db.writer, null, "the writer lock is released");
    // The same promotions, read back unreadable: the run fails, never ok.
    const broken = { ...db, promotedContacts: [{ principalId: "principal-secret-a", legacyId: "41;x", linkedTo: null }] };
    const w2 = await acceptedWrite(broken, dir);
    const b = harness({ dir, db: broken, env: { M4_ACCEPTED_WRITE: w2.invocation, M4_EXPECTED_PLAN: w2.plan } });
    assert.equal(await main(["promote"], b.deps), 1);
    assert.deepEqual([b.receipt("promote").status, b.receipt("promote").code], ["failed", "m4.report.unsafe"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the walk advances past repeated and skipped principals: more than a batch of them never ends it early", async () => {
  const ids = Array.from({ length: PROMOTE_BATCH * 2 + 7 }, (_, i) => `p-${String(i).padStart(5, "0")}`);
  const db = { ...fakeDb(), pending: [...ids] };
  // Every one is skipped and stays pending, then one promotable principal sorts last.
  db.pending.push("z-last");
  db.promoted.set("z-last", promotedAs("900000000099", "promoted"));
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  try {
    const w = await acceptedWrite(db, dir);
    const h = harness({ dir, db, env: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: w.plan } });
    assert.equal(await main(["promote"], h.deps), 0);
    const r = h.receipt("promote");
    assert.deepEqual([r.promotion!.promoted, r.promotion!.skipped], [1, { notStaged: ids.length }]);
    assert.equal(h.calls.filter((c) => c === "promote").length, ids.length + 1, "every principal tried exactly once");
    assert.equal(h.calls.filter((c) => c.startsWith("pending:")).length, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("promote is refused before any promotion without an accepted same-target write, its key, its staged set, the schema, civil key and writer lock", async () => {
  const otherDigest = Buffer.alloc(32, 7).toString("base64");
  type Case = [string, (db: FakeDb, w: { invocation: string; plan: string }) => { env?: Record<string, string | undefined>; db?: Partial<FakeDb>; opts?: HarnessOptions; receipt?: (r: Record<string, unknown>) => void }, string];
  const cases: Case[] = [
    ["unverified build", () => ({ opts: { provenance: { artifact: "f".repeat(64) } } }), "provenance"],
    ["no accepted write named", () => ({ env: { M4_ACCEPTED_WRITE: undefined } }), "writeConfig"],
    ["no expected plan", () => ({ env: { M4_EXPECTED_PLAN: undefined } }), "writeConfig"],
    ["an unknown write", () => ({ env: { M4_ACCEPTED_WRITE: "33333333-3333-4333-8333-333333333333" } }), "acceptedWrite"],
    ["another plan", () => ({ env: { M4_EXPECTED_PLAN: "9".repeat(64) } }), "acceptedWrite"],
    ["a write that did not pass", () => ({ receipt: (r) => { r.status = "refused_rows"; } }), "acceptedWrite"],
    ["a write still started", () => ({ receipt: (r) => { r.status = "started"; } }), "acceptedWrite"],
    ["a write to another target", () => ({ receipt: (r) => { r.target = "22222222-2222-4222-8222-222222222222"; } }), "acceptedWrite"],
    ["a write by another build", () => ({ receipt: (r) => { r.artifact = "d".repeat(64); } }), "acceptedWrite"],
    ["a write receipt without the contact set", () => ({ receipt: (r) => { delete r.contacts; } }), "acceptedWrite"],
    // Legacy access not reconciled (0417): pending, unknown, or a run that ended with a code, even if it says activated.
    ["a write whose access is pending", () => ({ receipt: (r) => { r.access = "pending"; } }), "accessUnreconciled"],
    ["a write whose access is unknown", () => ({ receipt: (r) => { r.access = "unknown"; r.code = "m4.accessActivation"; } }), "accessUnreconciled"],
    ["a write that ended with a code", () => ({ receipt: (r) => { r.access = "activated"; r.code = "m4.failed"; } }), "accessUnreconciled"],
    ["a different digest key", () => ({ env: { M4_CONTACT_DIGEST_KEY: otherDigest } }), "digestKey"],
    ["staged rows not from that write", () => ({ db: { staged: "1".repeat(64) } }), "stagedInput"],
    // A later write on the target, with the staged set unchanged: it found rows legacy no longer has, is still
    // running or was killed, or passed; the older accepted write is no longer the latest either way.
    ["a later write that ended incomplete", () => ({ db: { lastWrite: { invocation: "44444444-4444-4444-8444-444444444444", status: "incomplete" } } }), "notLatestWrite"],
    ["a later write still started or killed", () => ({ db: { lastWrite: { invocation: "44444444-4444-4444-8444-444444444444", status: "started" } } }), "notLatestWrite"],
    ["a later write that passed", () => ({ db: { lastWrite: { invocation: "44444444-4444-4444-8444-444444444444", status: "ok" } } }), "notLatestWrite"],
    ["no latest write stamped", () => ({ db: { lastWrite: null } }), "notLatestWrite"],
    // The receipt says ok but the target never recorded that write as ok (an edited receipt, or a stamp lost).
    ["the accepted write's own stamp not ok", (_db, w) => ({ db: { lastWrite: { invocation: w.invocation, status: "started" } } }), "notLatestWrite"],
    ["not staging", () => ({ db: { marker: { environment: "production", targetId: TARGET } } }), "target"],
    ["no promotion schema", () => ({ db: { promotionReady: false } }), "promotionSchema"],
    ["no civil ID key", () => ({ env: { M4_CIVIL_ID_ENCRYPTION_KEY: undefined } }), "contactKeys"],
    ["no check provisioned", () => ({ db: { civilKeyCheck: null } }), "civilKey"],
    ["a wrong civil ID key", () => ({ env: { M4_CIVIL_ID_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") } }), "civilKey"],
    ["another writer", () => ({ db: { writer: {} } }), "writerBusy"],
  ];
  for (const [label, make, code] of cases) {
    const db = { ...fakeDb(), pending: [...PRINCIPALS] };
    const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
    try {
      const w = await acceptedWrite(db, dir);
      const c = make(db, w);
      if (c.receipt) {
        const file = path.join(dir, "out", `${w.invocation}.write.receipt.json`);
        const r = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        c.receipt(r);
        writeFileSync(file, JSON.stringify(r));
      }
      Object.assign(db, c.db ?? {});
      const h = harness({ ...c.opts, dir, db, env: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: w.plan, ...c.env } });
      assert.equal(await main(["promote"], h.deps), 2, label);
      const r = h.receipt("promote");
      assert.deepEqual([r.status, r.code, h.err], ["refused", code, [`m4: refused.${code}`]], label);
      assert.ok(!h.calls.some((x) => x === "promote" || x.startsWith("pending:")), `${label}: nothing promoted`);
      if (code === "provenance") assert.deepEqual([r.revision, r.artifact, r.target], [undefined, undefined, undefined], "no unverified build is bound");
      assert.ok(![otherDigest, DIGEST_KEY, CIVIL_KEY].some((k) => JSON.stringify(r).includes(k)), label);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a promote that fails part way publishes failed with the counts so far and the fixed code; a re-run finishes the rest", async () => {
  const db = { ...fakeDb(), pending: [...PRINCIPALS] };
  db.promoted.set(PRINCIPALS[0]!, promotedAs("900000000031", "promoted"));
  db.promoted.set(PRINCIPALS[1]!, new ContactPromotionError());
  db.promoted.set(PRINCIPALS[2]!, promotedAs("900000000033", "promoted"));
  const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  try {
    const w = await acceptedWrite(db, dir);
    const env = { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: w.plan };
    const h = harness({ dir, db, env });
    assert.equal(await main(["promote"], h.deps), 1);
    const r = h.receipt("promote");
    assert.deepEqual([r.status, r.code, r.promotion?.promoted, r.unconfirmed], ["failed", "m1.contact.promotionFailed", 1, undefined]);
    assert.deepEqual(h.err, ["m4: m1.contact.promotionFailed"]);
    assert.equal(db.writer, null);
    db.promoted.set(PRINCIPALS[1]!, promotedAs("900000000032", "promoted"));
    const again = harness({ dir, db, env });
    assert.equal(await main(["promote"], again.deps), 0);
    assert.equal(again.receipt("promote").promotion?.promoted, 2, "only the two not yet promoted");
    assert.deepEqual(db.pending, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const LINKS: LinkReport = { imported: 5, linked: 2, ids: { "link.unlinked": ["31", "40", "100"], "link.notImported": ["77"], "link.multiplePrincipals": ["40"], "link.contactTaken": [], "link.emailMismatch": ["31"] } };

test("linkreport reads the target only, writes ids to the private report and counts only to the receipt", async () => {
  const db = { ...fakeDb(), links: LINKS };
  const h = harness({ db, env: { M4_CONTACT_DIGEST_KEY: undefined, M4_CIVIL_ID_ENCRYPTION_KEY: undefined, M4_OPERATOR_ORG_ID: undefined } });
  try {
    assert.equal(await main(["linkreport"], h.deps), 0);
    assert.equal(h.state.reads, 0, "no legacy read");
    assert.equal(h.state.locked, false, "no refresh lock");
    assert.deepEqual(h.calls, ["linkReport"]);
    const r = h.receipt("linkreport");
    assert.deepEqual([r.kind, r.status, r.target, r.revision, r.artifact], ["linkreport", "ok", TARGET, REVISION, ARTIFACT]);
    assert.deepEqual(r.links, { imported: 5, linked: 2, rules: { "link.unlinked": 3, "link.notImported": 1, "link.multiplePrincipals": 1, "link.contactTaken": 0, "link.emailMismatch": 1 } });
    for (const id of ["31", "40", "100", "77"]) assert.ok(!JSON.stringify(r).includes(`"${id}"`), "no legacy id in the receipt");
    const reportFile = path.join(h.file("out"), `${h.invocation}.linkreport.report.json`);
    assert.equal(statSync(reportFile).mode & 0o777, 0o600);
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual([report.imported, report.linked, report.ids], [5, 2, LINKS.ids]);
    assert.deepEqual([report.target, report.revision, report.artifact, report.invocation], [TARGET, REVISION, ARTIFACT, h.invocation]);
    assert.ok(h.out.some((l) => l === "links imported=5 linked=2 link.unlinked=3 link.notImported=1 link.multiplePrincipals=1 link.contactTaken=0 link.emailMismatch=1"));
    assert.ok(h.out.some((l) => l.startsWith(`m4 linkreport ok invocation=${h.invocation} target=${TARGET}`)));
    assert.ok(!h.out.join("\n").replaceAll(h.invocation, "<invocation>").includes("100"), "no legacy id in the log");
  } finally { cleanup(h); }
});

test("linkreport is refused before any read without a verified build, its target or its schema; a failed read is failed with a fixed code", async () => {
  const run = async (opts: HarnessOptions, expect: [number, string, string]) => {
    const h = harness(opts);
    try {
      assert.equal(await main(["linkreport"], h.deps), expect[0]);
      const r = h.receipt("linkreport");
      assert.deepEqual([r.status, r.code], [expect[1], expect[2]]);
      assert.equal(r.links, undefined);
      assert.ok(!existsSync(path.join(h.file("out"), `${h.invocation}.linkreport.report.json`)), "no report");
      return h.calls;
    } finally { cleanup(h); }
  };
  assert.deepEqual(await run({ env: { M4_TARGET_ID: "not-a-uuid" } }, [2, "refused", "destination"]), []);
  assert.deepEqual(await run({ env: { M4_DATABASE_URL: undefined } }, [2, "refused", "writeConfig"]), []);
  assert.deepEqual(await run({ provenance: { clean: false } }, [2, "refused", "provenance"]), []);
  assert.deepEqual(await run({ provenance: { artifact: "f".repeat(64) } }, [2, "refused", "provenance"]), []);
  assert.deepEqual(await run({ db: { ...fakeDb(), marker: { environment: "production", targetId: TARGET } } }, [2, "refused", "target"]), []);
  assert.deepEqual(await run({ env: { M4_TARGET_ID: "22222222-2222-4222-8222-222222222222" } }, [2, "refused", "target"]), []);
  assert.deepEqual(await run({ db: { ...fakeDb(), linkReportReady: false } }, [2, "refused", "schema"]), []);
  assert.deepEqual(await run({ db: { ...fakeDb(), links: new LinkReportError() } }, [1, "failed", "m3.link.reportFailed"]), ["linkReport"]);
});

const OWNERS: OwnerReport = { imported: { companies: 4, stores: 3 },
  ids: { "owner.company": ["7", "91"], "owner.store": ["12", "305"], "owner.storeAndCompany": ["305"] } };

test("ownerreport reads the target only, writes ids to the private report and counts only to the receipt", async () => {
  const db = { ...fakeDb(), owners: OWNERS };
  const h = harness({ db, env: { M4_CONTACT_DIGEST_KEY: undefined, M4_CIVIL_ID_ENCRYPTION_KEY: undefined, M4_OPERATOR_ORG_ID: undefined } });
  try {
    assert.equal(await main(["ownerreport"], h.deps), 0);
    assert.equal(h.state.reads, 0, "no legacy read");
    assert.equal(h.state.locked, false, "no refresh lock");
    assert.deepEqual(h.calls, ["ownerReport"]);
    const r = h.receipt("ownerreport");
    assert.deepEqual([r.kind, r.status, r.target, r.revision, r.artifact], ["ownerreport", "ok", TARGET, REVISION, ARTIFACT]);
    assert.deepEqual(r.owners, { imported: { companies: 4, stores: 3 }, rules: { "owner.company": 2, "owner.store": 2, "owner.storeAndCompany": 1 } });
    for (const id of ["7", "91", "12", "305"]) assert.ok(!JSON.stringify(r).includes(`"${id}"`), "no legacy id in the receipt");
    const reportFile = path.join(h.file("out"), `${h.invocation}.ownerreport.report.json`);
    assert.equal(statSync(reportFile).mode & 0o777, 0o600);
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual([report.imported, report.ids], [OWNERS.imported, OWNERS.ids]);
    assert.deepEqual([report.target, report.revision, report.artifact, report.invocation, report.kind], [TARGET, REVISION, ARTIFACT, h.invocation, "ownerreport"]);
    assert.ok(h.out.some((l) => l === "owners companies=4 stores=3 owner.company=2 owner.store=2 owner.storeAndCompany=1"));
    assert.ok(h.out.some((l) => l.startsWith(`m4 ownerreport ok invocation=${h.invocation} target=${TARGET}`)));
    assert.ok(!h.out.join("\n").replaceAll(h.invocation, "<invocation>").includes("305"), "no legacy id in the log");
  } finally { cleanup(h); }
});

test("ownerreport is refused before any read without a verified build, its target or its schema; a failed read is failed with a fixed code", async () => {
  const run = async (opts: HarnessOptions, expect: [number, string, string]) => {
    const h = harness(opts);
    try {
      assert.equal(await main(["ownerreport"], h.deps), expect[0]);
      const r = h.receipt("ownerreport");
      assert.deepEqual([r.status, r.code], [expect[1], expect[2]]);
      assert.equal(r.owners, undefined);
      assert.ok(!existsSync(path.join(h.file("out"), `${h.invocation}.ownerreport.report.json`)), "no report");
      return h.calls;
    } finally { cleanup(h); }
  };
  const owners = { ...fakeDb(), owners: OWNERS };
  assert.deepEqual(await run({ db: owners, env: { M4_TARGET_ID: "not-a-uuid" } }, [2, "refused", "destination"]), []);
  assert.deepEqual(await run({ db: owners, env: { M4_DATABASE_URL: undefined } }, [2, "refused", "writeConfig"]), []);
  assert.deepEqual(await run({ db: owners, provenance: { clean: false } }, [2, "refused", "provenance"]), []);
  assert.deepEqual(await run({ db: owners, provenance: { artifact: "f".repeat(64) } }, [2, "refused", "provenance"]), []);
  assert.deepEqual(await run({ db: { ...owners, marker: { environment: "production", targetId: TARGET } } }, [2, "refused", "target"]), []);
  assert.deepEqual(await run({ db: owners, env: { M4_TARGET_ID: "22222222-2222-4222-8222-222222222222" } }, [2, "refused", "target"]), []);
  assert.deepEqual(await run({ db: { ...owners, ownerReportReady: false } }, [2, "refused", "schema"]), []);
  assert.deepEqual(await run({ db: { ...owners, owners: new OwnerReportError() } }, [1, "failed", "m4.owner.reportFailed"]), ["ownerReport"]);
});

// doccheck (M-2). Synthetic objects; "Secret" marks a stored name that must never leave memory.
const crc32 = (bytes: Buffer) => {
  let c = 0xffffffff;
  for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0); }
  return (c ^ 0xffffffff) >>> 0;
};
const pngChunk = (type: string, data: Buffer) => {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
};
const png = (color = 0) => {
  const h = Buffer.alloc(13); h.writeUInt32BE(1, 0); h.writeUInt32BE(1, 4); h[8] = 8; h[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", h), pngChunk("IDAT", deflateSync(Buffer.from([0, color, 0, 0]))), pngChunk("IEND", Buffer.alloc(0))]);
};
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A staging bucket in memory: create-only puts, never a delete. */
function memoryStaging(bucket = new Map<string, Buffer>()) {
  const puts: string[] = [];
  let reads = 0, lists = 0;
  const objects: StagingObjects = {
    async read(key, max) { reads++; const o = bucket.get(key); return !o ? { kind: "missing" } : o.length > max ? { kind: "tooLarge" } : { kind: "found", bytes: Buffer.from(o) }; },
    async put(key, bytes) { puts.push(key); if (bucket.has(key)) return "exists"; bucket.set(key, Buffer.from(bytes)); return "written"; },
    async list(prefix, page) {
      lists++;
      const keys = [...bucket.keys()].filter((k) => k.startsWith(prefix) && (page.after === undefined || k > page.after)).sort();
      return keys.length > page.limit ? { keys: keys.slice(0, page.limit), next: keys[page.limit - 1]! } : { keys };
    },
  };
  return { objects, bucket, puts, reads: () => reads, lists: () => lists };
}

/** M-4's fixture with document columns: the imported candidate 31 and the archived 32. */
function docSources(): M4Sources {
  const base = sources();
  return { ...base, candidate: [
    { ...base.candidate[0]!, candidate_personal_photo: "Secret-photo.png", candidate_resume: "Secret-cv.pdf", candidate_civil_photo_front: "../Secret.png" },
    { ...base.candidate[1]!, candidate_civil_photo_back: "Secret-archived.png" },
  ] };
}

/** Writes a refresh report with mirror, lock and table provenance into the harness directory. */
function withProvenance(dir: string, over: Record<string, unknown> = {}): string {
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ...REFRESH, mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: GENERATION_ID },
    lock: path.join(dir, "lock"), tables: { candidate: 2, country: 0 }, ...over }));
  return dir;
}
const provenancedDir = (over?: Record<string, unknown>) => withProvenance(mkdtempSync(path.join(tmpdir(), "m4-cli-")), over);

test("doccheck reads the whole candidate table and each object once under the refresh lock, and publishes counts and the set digest only", async () => {
  const photo = png();
  const reads: string[] = [];
  let state!: Harness["state"];
  const bucket: LegacyObjectReader = {
    read: async (key) => {
      assert.equal(state.locked, true, "objects are read under the refresh lock");
      reads.push(key);
      return key === "photos/Secret-photo.png" ? { kind: "found", bytes: photo } : { kind: "missing" };
    },
  };
  const h = harness({ dir: provenancedDir(), rows: docSources(), bucket, env: { M4_DATABASE_URL: undefined, M4_CONTACT_DIGEST_KEY: undefined, M4_CIVIL_ID_ENCRYPTION_KEY: undefined } });
  state = h.state;
  try {
    assert.equal(await main(["doccheck"], h.deps), 0);
    assert.deepEqual(reads, ["candidate-profile-photos/Secret-photo.png", "photos/Secret-photo.png", "candidate-resume/Secret-cv.pdf"]);
    assert.deepEqual(h.calls, [], "no target is touched");
    assert.equal(h.state.locked, false);
    assert.equal(h.state.released, 1);
    const checked = [{ legacyId: "31", kind: "personal-photo" as const, key: "photos/Secret-photo.png", mime: "image/png" as const, size: photo.length, sha256: sha256(photo) }];
    const r = h.receipt("doccheck");
    assert.deepEqual([r.kind, r.status, r.revision, r.artifact, r.today], ["doccheck", "ok", REVISION, ARTIFACT, "2026-11-23"]);
    assert.deepEqual(r.refresh, { startedAt: REFRESH.startedAt, finishedAt: REFRESH.finishedAt, totalRows: 42 });
    assert.deepEqual(r.documents, { candidates: 2, mapped: 2, checked: 1, bytes: photo.length, set: documentSetDigest(checked),
      rules: { "document.badKey": 1, "document.sharedObject": 0, "document.missing": 1, "document.tooLarge": 0, "document.admission": 0, "document.readFailed": 0 } });
    assert.ok(!JSON.stringify(r).includes('"31"'), "no legacy id in the receipt");
    const reportFile = path.join(h.file("out"), `${h.invocation}.doccheck.report.json`);
    assert.equal(statSync(reportFile).mode & 0o777, 0o600);
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual(report.documents, [{ legacyId: "31", kind: "personal-photo", mime: "image/png", size: photo.length, sha256: sha256(photo) }]);
    assert.deepEqual(report.issues, [
      { rule: "document.badKey", legacyId: "31", field: "candidate_civil_photo_front" },
      { rule: "document.missing", legacyId: "31", field: "candidate_resume" },
    ]);
    assert.equal(report.set, r.documents!.set);
    // Round trip: the receipt and the private report name the generation the refresh wrote and the
    // mirror held; the receipt carries the generation only, never the server or schema.
    const refreshed = JSON.parse(readFileSync(h.file("refresh.json"), "utf8"));
    assert.deepEqual(r.mirror, { generation: refreshed.mirror.generation });
    assert.deepEqual(report.mirror, refreshed.mirror);
    assert.equal(report.diagnostic, undefined);
    assert.ok(!JSON.stringify(r).includes(MIRROR_ID) && !JSON.stringify(r).includes("legacy_mirror"), "no server or schema in the receipt");
    assert.ok(h.out.some((l) => l.includes(` generation=${GENERATION_ID} `)));
    const everything = [readFileSync(reportFile, "utf8"), JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes("Secret") && !everything.includes(SECRET), "no stored name, key or value leaves the run");
    assert.ok(h.out.some((l) => l.startsWith(`m4 doccheck ok invocation=${h.invocation} set=${r.documents!.set}`)));
  } finally { cleanup(h); }
});

test("doccheck is refused before any object is read without a verified build, its bucket setting, the lock, an ok refresh or the whole candidate table", async () => {
  const run = async (opts: HarnessOptions, code: string) => {
    let objects = 0;
    const h = harness({ dir: provenancedDir(), rows: docSources(), bucket: { read: async () => { objects++; return { kind: "missing" }; } }, ...opts });
    try {
      assert.equal(await main(["doccheck"], h.deps), 2);
      const r = h.receipt("doccheck");
      assert.deepEqual([r.status, r.code, r.documents, r.mirror], ["refused", code, undefined, undefined], "a refused run binds no generation");
      assert.equal(objects, 0, "no object read");
      assert.ok(!existsSync(path.join(h.file("out"), `${h.invocation}.doccheck.report.json`)), "no report");
      assert.equal(h.state.locked, false);
      return h.state.reads;
    } finally { cleanup(h); }
  };
  assert.equal(await run({ provenance: { clean: false } }, "provenance"), 0);
  assert.equal(await run({ env: { M4_ARTIFACT_DIGEST: "f".repeat(64) } }, "provenance"), 0);
  assert.equal(await run({ bucket: () => { throw new Error("m2.bucket.config"); } }, "bucketConfig"), 0);
  assert.equal(await run({ lockHeld: false }, "locked"), 0);
  const notOk = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  writeFileSync(path.join(notOk, "refresh.json"), JSON.stringify({ ...REFRESH, ok: false }));
  assert.equal(await run({ dir: notOk }, "refreshNotOk"), 0);
  // The table grew between the read and the second count.
  assert.ok(await run({ countDrift: 1 }, "ownershipIncomplete") > 0);
  // The report describes another generation: another lock file, another mirror server, another count.
  assert.equal(await run({ dir: provenancedDir({ lock: "/var/lock/other-refresh.lock" }) }, "lockMismatch"), 0);
  assert.equal(await run({ mirrorId: "00000000-0000-1000-8000-000000000000" }, "mirrorMismatch"), 1);
  // Same server (one MySQL instance holds both schemas) and the same row count, another schema.
  assert.equal(await run({ mirrorSchema: "legacy_mirror_old" }, "mirrorMismatch"), 1);
  assert.equal(await run({ dir: provenancedDir({ mirror: { serverId: MIRROR_ID, schema: "legacy_mirror_old", generation: GENERATION_ID } }) }, "mirrorMismatch"), 1);
  // Same server, schema, lock path and count, another copy: the mirror's marker names another generation,
  // none (a refresh stopped part way), or two.
  assert.equal(await run({ markers: ["0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"] }, "generationMismatch"), 1);
  assert.equal(await run({ markers: [] }, "generationMismatch"), 1);
  assert.equal(await run({ markers: [GENERATION_ID, GENERATION_ID] }, "generationMismatch"), 1);
  assert.equal(await run({ dir: provenancedDir({ tables: { candidate: 3 } }) }, "staleCount"), 7);
});

test("doccheck against a refresh report without provenance runs as diagnostic only", async () => {
  // A report from before mirror, generation, lock and table provenance: no mirror read, and the receipt says diagnostic.
  for (const over of [{ mirror: undefined }, { mirror: { serverId: MIRROR_ID, schema: "legacy_mirror" } },
    { mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: "not-a-generation" } }, { lock: undefined }, { tables: {} }, null]) {
    const dir = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
    if (over) withProvenance(dir, over); else writeFileSync(path.join(dir, "refresh.json"), JSON.stringify(REFRESH));
    const sqls: string[] = [];
    const h = harness({ dir, rows: docSources() });
    try {
      const reader = h.deps.reader;
      const deps: CliDeps = { ...h.deps, reader: (env) => { const r = reader(env); return { rows: (sql, p) => { sqls.push(sql); return r.rows(sql, p); } }; } };
      assert.equal(await main(["doccheck"], deps), 0);
      const r = h.receipt("doccheck");
      assert.equal(r.documents!.diagnostic, true);
      assert.ok(!sqls.some((q) => q.includes("@@server_uuid")), "no mirror read without a recorded mirror");
      const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.doccheck.report.json`), "utf8"));
      assert.equal(report.diagnostic, true);
      assert.deepEqual([r.mirror, report.mirror], [undefined, undefined], "a diagnostic result names no generation");
      assert.ok(h.out.some((l) => l.includes(" diagnostic=true ")));
    } finally { cleanup(h); }
  }
  // With full provenance and the matching generation in the mirror, the result is not diagnostic.
  const h = harness({ dir: provenancedDir(), rows: docSources() });
  try {
    assert.equal(await main(["doccheck"], h.deps), 0);
    assert.equal(h.receipt("doccheck").documents!.diagnostic, undefined);
    assert.ok(!h.out.some((l) => l.includes("diagnostic")));
  } finally { cleanup(h); }
});

test("doccheck turns a failed object read into a counted issue, and a failed legacy read into a fixed failure", async () => {
  const h = harness({ dir: provenancedDir(), rows: docSources(), bucket: { read: async () => { throw new Error("Secret detail"); } } });
  try {
    assert.equal(await main(["doccheck"], h.deps), 0);
    assert.equal(h.receipt("doccheck").documents!.rules["document.readFailed"], 2);
  } finally { cleanup(h); }
  const broken = harness({ rows: docSources() });
  try {
    const deps: CliDeps = { ...broken.deps, reader: () => ({ rows: async (sql: string) => {
      if (sql.includes("COUNT(*)")) return [{ n: 2 }];
      if (sql.endsWith("`candidate`")) return docSources().candidate;
      throw new Error("Secret detail");
    } }) };
    assert.equal(await main(["doccheck"], deps), 1);
    const r = broken.receipt("doccheck");
    assert.deepEqual([r.status, r.code], ["failed", "m2.read.country"]);
    assert.ok(!broken.err.join("\n").includes("Secret"));
  } finally { cleanup(broken); }
});

// doccopy (M-2 copy step). Synthetic objects; an accepted doccheck is produced by a real doccheck run.
const copyEnv = { M4_STAGING_DOCUMENT_ACCOUNT_ID: STAGING_ACCOUNT, M4_STAGING_DOCUMENT_BUCKET: STAGING_BUCKET_NAME, M4_LEGACY_BUCKET: "sh-legacy-bucket", M4_LIVE_DOCUMENT_BUCKET: "sh-live-docs",
  M4_LIVE_DOCUMENT_ACCOUNT_ID: LIVE_ACCOUNT, M4_DOCUMENT_ORG_ID: "org-docs" };
async function acceptedDoccheck(photo: Buffer) {
  const dir = provenancedDir();
  const legacy: LegacyObjectReader = { read: async (key) => (key === "photos/Secret-photo.png" ? { kind: "found", bytes: photo } : { kind: "missing" }) };
  const check = harness({ dir, rows: docSources(), bucket: legacy });
  assert.equal(await main(["doccheck"], check.deps), 0, check.err.join(" "));
  return { dir, legacy, invocation: check.invocation, set: check.receipt("doccheck").documents!.set };
}

test("doccopy stages exactly the accepted documents under the verified generation, and a retry is unchanged", async () => {
  const photo = png();
  const { dir, legacy, invocation, set } = await acceptedDoccheck(photo);
  const db = fakeDb();
  const staging = memoryStaging();
  const h = harness({ dir, db, rows: docSources(), bucket: legacy, staging: staging.objects, env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation } });
  try {
    assert.equal(await main(["doccopy"], h.deps), 0, h.err.join(" "));
    const r = h.receipt("doccopy");
    assert.deepEqual([r.status, r.acceptedDoccheck, r.mirror, r.target], ["ok", invocation, { generation: GENERATION_ID }, TARGET]);
    assert.deepEqual({ ...r.copy, rules: undefined }, { approved: 1, handled: 1, approvedBytes: photo.length, checkpoint: { credit: "none", from: 0, next: 1 }, staged: set, matchesAccepted: true, complete: true,
      orphans: 0, orphansTruncated: false, rules: undefined });
    assert.equal(r.copy!.rules.staged, 1);
    const key = `legacy-import/${GENERATION_ID}/31/personal-photo/${sha256(photo)}`;
    assert.deepEqual([...staging.bucket.keys()], [key]);
    assert.deepEqual([...db.stagedDocuments.values()].map((d) => [d.legacyId, d.kind, d.generation, d.objectKey]), [["31", "personal-photo", GENERATION_ID, key]]);
    assert.equal(db.writer, null, "the writer lock is released");
    assert.equal(h.state.locked, false, "the refresh lock is released");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.doccopy.report.json`), "utf8"));
    assert.equal(statSync(path.join(h.file("out"), `${h.invocation}.doccopy.report.json`)).mode & 0o777, 0o600);
    assert.deepEqual(report.outcomes, [{ index: 0, legacyId: "31", kind: "personal-photo", rule: "staged" }]);
    assert.deepEqual(report.checkpoint, { credit: "none", from: 0, next: 1 });
    const [saved] = [...db.checkpoints.values()];
    assert.deepEqual([db.checkpoints.size, saved!.revision, (saved!.checkpoint as { key: { targetId: string } }).key.targetId], [1, 1, TARGET]);
    assert.deepEqual(report.orphans, { scanned: true, truncated: false, count: 0, tuples: [], unparsed: 0 });
    const everything = [readFileSync(path.join(h.file("out"), `${h.invocation}.doccopy.report.json`), "utf8"), JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes("Secret"), "no legacy key or name leaves the run");
    assert.ok(!JSON.stringify(r).includes('"31"'), "no legacy id in the receipt");
    assert.match(r.staging ?? "", /^[a-f0-9]{64}$/, "the receipt binds an opaque staging identity");
    assert.ok(![STAGING_ACCOUNT, STAGING_BUCKET_NAME].some((v) => everything.includes(v)), "no account or bucket leaves the run");
    assert.equal((saved!.checkpoint as { key: { bucket: string } }).key.bucket, `${STAGING_ACCOUNT}/${STAGING_BUCKET_NAME}`, "the checkpoint key carries the account and bucket");
  } finally { /* h shares the accepted doccheck's directory, removed below */ }
  // A retry with the same accepted doccheck resumes from the checkpoint and writes nothing.
  const again = harness({ dir: provenancedDir(), db, rows: docSources(), bucket: { read: async () => { throw new Error("no legacy read on retry"); } }, staging: staging.objects,
    env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: path.join(dir, "out") } });
  try {
    assert.equal(await main(["doccopy"], again.deps), 0, again.err.join(" "));
    const r = JSON.parse(readFileSync(path.join(dir, "out", `${again.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt;
    assert.deepEqual([r.status, r.copy!.checkpoint.credit, r.copy!.rules.staged, r.copy!.staged], ["ok", "resumed", 1, set]);
    assert.equal(staging.puts.length, 1, "no second write");
  } finally { cleanup(again); rmSync(dir, { recursive: true, force: true }); }
});

test("doccopy is refused before any object read without a qualifying accepted doccheck, the staging target and bucket, or the same generation", async () => {
  const photo = png();
  const { dir, legacy, invocation } = await acceptedDoccheck(photo);
  const out = path.join(dir, "out");
  const receiptFile = path.join(out, `${invocation}.doccheck.receipt.json`), reportFile = path.join(out, `${invocation}.doccheck.report.json`);
  const original = { receipt: readFileSync(receiptFile, "utf8"), report: readFileSync(reportFile, "utf8") };
  const run = async (code: string, opts: HarnessOptions = {}, edit?: { receipt?: (r: Record<string, any>) => void; report?: (r: Record<string, any>) => void }) => {
    writeFileSync(receiptFile, original.receipt); writeFileSync(reportFile, original.report);
    if (edit?.receipt) { const r = JSON.parse(original.receipt); edit.receipt(r); writeFileSync(receiptFile, JSON.stringify(r)); }
    if (edit?.report) { const r = JSON.parse(original.report); edit.report(r); writeFileSync(reportFile, JSON.stringify(r)); }
    let legacyReads = 0;
    const staging = memoryStaging();
    const db = opts.db ?? fakeDb();
    const h = harness({ dir: provenancedDir(), db, rows: docSources(), staging: staging.objects, bucket: { read: async (k, m) => { legacyReads++; return legacy.read(k, m); } }, ...opts,
      env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: out, ...opts.env } });
    // Taken before the run, so a refused run that touched a seeded checkpoint is caught.
    const seeded = JSON.stringify([...db.checkpoints]);
    try {
      assert.equal(await main(["doccopy"], h.deps), 2, code);
      const r = JSON.parse(readFileSync(path.join(out, `${h.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt;
      assert.deepEqual([r.status, r.code, r.copy], ["refused", code, undefined], code);
      assert.deepEqual([legacyReads, staging.puts.length, staging.reads(), staging.lists(), db.stagedDocuments.size, db.checkpointLoads], [0, 0, 0, 0, 0, 0], `${code}: no object read or write, no checkpoint load`);
      assert.equal(JSON.stringify([...db.checkpoints]), seeded, `${code}: no checkpoint credit`);
      assert.equal(h.state.locked, false);
    } finally { cleanup(h); }
  };
  try {
    await run("acceptedDoccheck", { env: { M4_ACCEPTED_DOCCHECK: randomUUID() } });
    await run("acceptedDoccheck", {}, { receipt: (r) => { r.status = "failed"; } });
    await run("acceptedDoccheck", {}, { receipt: (r) => { delete r.mirror; } });
    await run("acceptedDoccheck", {}, { receipt: (r) => { r.documents.diagnostic = true; } });
    await run("acceptedDoccheck", {}, { report: (r) => { r.diagnostic = true; } });
    await run("acceptedDoccheck", {}, { receipt: (r) => { r.revision = "e".repeat(40); } });
    await run("acceptedDoccheck", {}, { report: (r) => { r.mirror.generation = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"; } });
    await run("acceptedDoccheck", {}, { receipt: (r) => { r.documents.set = "0".repeat(64); } });
    // A report whose documents were altered no longer recomputes to its own set.
    await run("acceptedDoccheck", {}, { report: (r) => { r.documents[0].size += 1; } });
    // A verified build other than the one that ran the doccheck does not qualify; an unverified one is refused first.
    await run("acceptedDoccheck", { provenance: { artifact: "f".repeat(64) }, env: { M4_ARTIFACT_DIGEST: "f".repeat(64) } });
    await run("provenance", { provenance: { clean: false } });
    await run("documentBucket", { env: { M4_STAGING_DOCUMENT_BUCKET: "sh-live-docs" } });
    await run("documentBucket", { env: { M4_STAGING_DOCUMENT_BUCKET: "sh-legacy-bucket" } });
    await run("documentBucket", { env: { M4_LIVE_DOCUMENT_BUCKET: undefined } });
    await run("documentBucket", { db: { ...fakeDb(), documentBucket: { account: STAGING_ACCOUNT, bucket: "sh-other-bucket" } } });
    await run("documentBucket", { db: { ...fakeDb(), documentBucket: null } });
    // The same bucket name in another account is another bucket: refused under the target gate, with a
    // checkpoint already present for the provisioned identity left untouched.
    const seededDb = () => ({ ...fakeDb(), checkpoints: new Map([["seed", { revision: 4, checkpoint: { seeded: true } }]]) });
    await run("documentBucket", { db: { ...seededDb(), documentBucket: { account: OTHER_ACCOUNT, bucket: STAGING_BUCKET_NAME } } });
    await run("documentBucket", { db: seededDb(), env: { M4_STAGING_DOCUMENT_ACCOUNT_ID: OTHER_ACCOUNT } });
    await run("documentBucket", { env: { M4_STAGING_DOCUMENT_ACCOUNT_ID: undefined } });
    await run("documentBucket", { env: { M4_STAGING_DOCUMENT_ACCOUNT_ID: "not-an-account" } });
    await run("stagingConfig", { staging: () => { throw new Error("m2.staging.config"); } });
    await run("target", { db: { ...fakeDb(), marker: { environment: "staging", targetId: randomUUID() } } });
    await run("schema", { db: { ...fakeDb(), documentsReady: false } });
    await run("writerBusy", { db: { ...fakeDb(), writer: {} } });
    await run("bounds", { env: { M4_DOCCOPY_MAX_DOCS: "0" } });
    await run("bounds", { env: { M4_DOCCOPY_MAX_APPROVED_BYTES: "1000", M4_DOCCOPY_MAX_OBJECT_BYTES: "1001" } });
    await run("bounds", { env: { M4_DOCCOPY_SETTLE_MS: "0" } });
    await run("bounds", { env: { M4_DOCCOPY_OP_TIMEOUT_MS: "-1" } });
    await run("locked", { lockHeld: false });
    // The mirror now holds another generation, or the refresh report names another one.
    await run("generationMismatch", { markers: ["0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"] });
    await run("generationMismatch", { dir: provenancedDir({ mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d" } }) });
    await run("staleCount", { dir: provenancedDir({ tables: { candidate: 3 } }) });
    // The fresh plan no longer names an approved document.
    const base = sources();
    await run("selection", { rows: { ...base, candidate: [{ ...base.candidate[0]!, candidate_personal_photo: null }, base.candidate[1]!] } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("doccopy that finds changed bytes or an object over the hard cap publishes incomplete and exits 3", async () => {
  const photo = png();
  const { dir, legacy, invocation } = await acceptedDoccheck(photo);
  const out = path.join(dir, "out");
  try {
    const changed = harness({ dir: provenancedDir(), rows: docSources(), bucket: { read: async (k) => (k === "photos/Secret-photo.png" ? { kind: "found", bytes: png(9) } : { kind: "missing" }) },
      env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: out } });
    assert.equal(await main(["doccopy"], changed.deps), 3);
    const r = JSON.parse(readFileSync(path.join(out, `${changed.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt;
    assert.deepEqual([r.status, r.copy!.rules["document.changed"], r.copy!.matchesAccepted, r.copy!.complete], ["incomplete", 1, false, true]);
    cleanup(changed);
    let reads = 0;
    const capped = harness({ dir: provenancedDir(), rows: docSources(), bucket: { read: async () => { reads++; return { kind: "missing" }; } }, staging: memoryStaging().objects,
      env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: out, M4_DOCCOPY_MAX_APPROVED_BYTES: "1", M4_DOCCOPY_MAX_OBJECT_BYTES: "1" } });
    assert.equal(await main(["doccopy"], capped.deps), 3, capped.err.join(" "));
    const b = JSON.parse(readFileSync(path.join(out, `${capped.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt;
    assert.deepEqual([b.status, b.copy!.rules.overCap, b.copy!.approvedBytes, b.copy!.complete, b.copy!.matchesAccepted, reads], ["incomplete", 1, 0, true, false, 0]);
    cleanup(capped);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("doccopy resumes from its own checkpoint in the target, and an unsettled write ends the process without releasing locks", async () => {
  const photo = png();
  const { dir, legacy, invocation, set } = await acceptedDoccheck(photo);
  const out = path.join(dir, "out");
  const db = fakeDb();
  const staging = memoryStaging();
  const go = (opts: HarnessOptions = {}) => harness({ dir: provenancedDir(), db, rows: docSources(), bucket: legacy, staging: staging.objects,
    env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: out }, ...opts });
  const receiptOf = (h: Harness) => JSON.parse(readFileSync(path.join(out, `${h.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt;
  try {
    const first = go();
    assert.equal(await main(["doccopy"], first.deps), 0, first.err.join(" "));
    cleanup(first);
    // A later run with nothing handed over finds the checkpoint under its key and reads nothing.
    let reads = 0;
    const again = go({ bucket: { read: async () => { reads++; return { kind: "missing" }; } } });
    assert.equal(await main(["doccopy"], again.deps), 0, again.err.join(" "));
    const r = receiptOf(again);
    assert.deepEqual([r.status, r.copy!.checkpoint, r.copy!.handled, r.copy!.staged, reads], ["ok", { credit: "resumed", from: 1, next: 1 }, 0, set, 0]);
    cleanup(again);
    // A put that ignores its abort: the run fails unsettled, publishes, and leaves the locks to the process exit.
    const stuck = memoryStaging();
    stuck.objects.put = () => new Promise<never>(() => {});
    const h = harness({ dir: provenancedDir(), db: fakeDb(), rows: docSources(), bucket: legacy, staging: stuck.objects,
      env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: invocation, M4_OUTPUT_DIR: out, M4_DOCCOPY_OP_TIMEOUT_MS: "5", M4_DOCCOPY_SETTLE_MS: "5" } });
    assert.equal(await main(["doccopy"], h.deps), 1);
    const u = receiptOf(h);
    assert.deepEqual([u.status, u.code, h.state.halted, h.state.closed, h.state.locked], ["failed", "m2.copy.unsettled", [1], 0, true]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// docpromote (M-2 promotion step). Synthetic objects; the accepted copy comes from real doccheck and doccopy runs.
function pdfBytes(): Buffer {
  let s = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, obj] of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"].entries()) {
    offsets.push(s.length);
    s += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const x = s.length;
  s += `xref\n0 4\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(s);
}
const PERSON = "principal-31";
async function acceptedCopy(withResume = false) {
  const photo = png(), cv = pdfBytes();
  const dir = provenancedDir(), out = path.join(dir, "out");
  const legacy: LegacyObjectReader = { read: async (key) => (key === "photos/Secret-photo.png" ? { kind: "found", bytes: photo }
    : withResume && key === "candidate-resume/Secret-cv.pdf" ? { kind: "found", bytes: cv } : { kind: "missing" }) };
  const check = harness({ dir, rows: docSources(), bucket: legacy });
  assert.equal(await main(["doccheck"], check.deps), 0, check.err.join(" "));
  const db = fakeDb(), staging = memoryStaging();
  const copy = harness({ dir: provenancedDir(), db, rows: docSources(), bucket: legacy, staging: staging.objects,
    env: { ...copyEnv, M4_ACCEPTED_DOCCHECK: check.invocation, M4_OUTPUT_DIR: out } });
  assert.equal(await main(["doccopy"], copy.deps), 0, copy.err.join(" "));
  const staged = (JSON.parse(readFileSync(path.join(out, `${copy.invocation}.doccopy.receipt.json`), "utf8")) as M4Receipt).copy!.staged;
  cleanup(copy);
  db.docLinks.set(PERSON, "31");
  return { dir, out, db, staging, accepted: copy.invocation, doccheck: check.invocation, staged, photo, cv };
}
const promoteHarness = (a: Awaited<ReturnType<typeof acceptedCopy>>, opts: HarnessOptions = {}) => harness({ dir: provenancedDir(), db: a.db, staging: a.staging.objects, ...opts,
  env: { ...copyEnv, M4_ACCEPTED_DOCCOPY: a.accepted, M4_EXPECTED_STAGED: a.staged, M4_OUTPUT_DIR: a.out, ...opts.env } });
const promoteReceipt = (a: { out: string }, h: Harness) => JSON.parse(readFileSync(path.join(a.out, `${h.invocation}.docpromote.receipt.json`), "utf8")) as M4Receipt;

test("docpromote refuses an accepted copy of an earlier mirror generation, with no ok refresh, or under another refresh lock, before any staged read", async () => {
  const a = await acceptedCopy();
  try {
    const cases: [string, string, Record<string, unknown> | "notOk"][] = [
      ["a later refresh recorded another generation", "generationMismatch", { mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: "0a1b2c3d-4e5f-4a60-8b7c-9d0e1f2a3b4c" } }],
      ["the last refresh is not ok", "refreshNotOk", "notOk"],
      ["the last ok refresh took another lock file", "lockMismatch", { lock: "/var/lock/other-refresh.lock" }],
    ];
    for (const [why, code, over] of cases) {
      const dir = over === "notOk" ? withProvenance(mkdtempSync(path.join(tmpdir(), "m4-cli-")), { ok: false }) : provenancedDir(over);
      const h = promoteHarness(a, { dir });
      assert.equal(await main(["docpromote"], h.deps), 2, `${why}: ${h.err.join(" ")}`);
      const r = promoteReceipt(a, h);
      assert.deepEqual([r.status, r.code], ["refused", code], why);
      assert.deepEqual(a.db.docPromoted, [], `${why}: nothing is promoted`);
      assert.deepEqual([h.state.locked, a.db.writer], [false, null], `${why}: the refresh lock and the writer lock are released`);
      cleanup(h);
    }
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("docpromote keeps the generation for the whole walk: the refresh lock is held at every promotion, and a generation that changes mid-walk stops it before the next pair", async () => {
  const a = await acceptedCopy(true);
  try {
    const dir = provenancedDir();
    let h!: Harness;
    const seen: boolean[] = [];
    h = promoteHarness(a, { dir, promoter: () => ({
      promote: async (principalId, staged, bytes) => {
        seen.push(h.state.locked);
        a.db.docPromoted.push([principalId, staged.kind, sha256(bytes)]);
        a.db.docLedger.set(`${principalId}/${staged.kind}`, "promoted");
        // A refresh that ignored the lock records a new generation after the first promotion.
        withProvenance(dir, { mirror: { serverId: MIRROR_ID, schema: "legacy_mirror", generation: "0a1b2c3d-4e5f-4a60-8b7c-9d0e1f2a3b4c" } });
        return "promoted";
      },
      close: async () => {},
    }) });
    assert.equal(await main(["docpromote"], h.deps), 1, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.code, r.docPromotion!.rules.promoted], ["failed", "m4.generationChanged", 1], "the walk stops at the next pair's boundary");
    assert.deepEqual(a.db.docPromoted.map((x) => x[1]), ["personal-photo"], "the resume after the change is not promoted");
    assert.deepEqual(seen, [true], "the refresh lock is held when the pair is promoted");
    assert.deepEqual([h.state.locked, h.state.released, a.db.writer], [false, 1, null], "both locks are released at the end");
    cleanup(h);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("docpromote promotes the accepted copy's staged documents into linked people's slots, once, with counts only", async () => {
  const a = await acceptedCopy();
  try {
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 0, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.acceptedCopy, r.acceptedDoccheck, r.mirror, r.target], ["ok", a.accepted, a.doccheck, { generation: GENERATION_ID }, TARGET]);
    assert.deepEqual({ ...r.docPromotion, rules: undefined }, { selected: 1, handled: 1, staged: a.staged, complete: true, bounded: false, rules: undefined, sincePromoted: { changed: 0, gone: 0, moved: 0, unlinked: 0 } });
    assert.equal(r.docPromotion!.rules.promoted, 1);
    assert.deepEqual(a.db.docPromoted, [[PERSON, "personal-photo", sha256(a.photo)]], "the staged bytes, read back from staging, reach the promotion");
    assert.deepEqual([h.state.locked, h.state.released], [false, 1], "the refresh lock is held for the run and released once, after the receipt");
    assert.equal(a.db.writer, null, "the writer lock is released");
    assert.ok(h.calls.includes("docpromote.close"));
    const everything = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes(PERSON) && !everything.includes('"31"') && !everything.includes("Secret"), "no principal, legacy id or key leaves the run");
    assert.ok(![STAGING_ACCOUNT, STAGING_BUCKET_NAME, "sh-live-docs", LIVE_ACCOUNT, "org-docs"].some((v) => everything.includes(v)), "no account, bucket or organization leaves the run");
    assert.equal(r.promotionDestination, promotionDestinationFingerprint(LIVE_DESTINATION), "the receipt names the destination by fingerprint only");
    assert.match(r.promotionDestination!, /^[0-9a-f]{64}$/);
    cleanup(h);
    // A re-run finds nothing pending and promotes nothing.
    const again = promoteHarness(a);
    assert.equal(await main(["docpromote"], again.deps), 0, again.err.join(" "));
    assert.deepEqual([promoteReceipt(a, again).docPromotion!.handled, a.db.docPromoted.length], [0, 1]);
    cleanup(again);
    // The candidate relinked to another person later: the file already went to the first person, so the new person's
    // pair is held, nothing is promoted a second time, and the earlier copy is reported moved.
    a.db.docLinks.set("principal-late", "31");
    a.db.docLinks.delete(PERSON);
    const late = promoteHarness(a);
    assert.equal(await main(["docpromote"], late.deps), 3, late.err.join(" "));
    const lr = promoteReceipt(a, late).docPromotion!;
    assert.deepEqual([lr.rules.promoted, lr.rules.promotedElsewhere, lr.sincePromoted], [0, 1, { changed: 0, gone: 0, moved: 1, unlinked: 0 }]);
    assert.equal(a.db.docPromoted.length, 1, "no second promotion");
    cleanup(late);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a promoted document whose candidate is now linked to another person, whose own slot is already filled, is reported moved though nothing is pending", async () => {
  const a = await acceptedCopy();
  try {
    // 31's photo went to an earlier person; 31 is now linked to PERSON, who already holds a photo (nothing pending).
    a.db.promotedDocs = [{ principalId: "earlier-person", legacyId: "31", kind: "personal-photo", sha256: sha256(a.photo) }];
    a.db.docLedger.set(`${PERSON}/personal-photo`, "promoted");
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h).docPromotion!;
    assert.deepEqual([r.handled, r.rules.promoted, r.sincePromoted], [0, 0, { changed: 0, gone: 0, moved: 1, unlinked: 0 }]);
    assert.deepEqual(a.db.docPromoted, [], "nothing is promoted");
    cleanup(h);
    // Unlinked, the same row is not reported moved (no one else holds the candidate), but it is reported unlinked: the
    // earlier person still holds a document of a candidate linked to nobody (M-7 dispositions v2, A2).
    a.db.docLinks.delete(PERSON);
    a.db.promotedDocs = [{ principalId: "earlier-person", legacyId: "31", kind: "personal-photo", sha256: sha256(a.photo), linkedTo: null }];
    const u = promoteHarness(a);
    assert.equal(await main(["docpromote"], u.deps), 3, u.err.join(" "));
    assert.deepEqual([promoteReceipt(a, u).status, promoteReceipt(a, u).docPromotion!.sincePromoted], ["incomplete", { changed: 0, gone: 0, moved: 0, unlinked: 1 }]);
    const report = JSON.parse(readFileSync(path.join(a.out, `${u.invocation}.docpromote.report.json`), "utf8"));
    assert.deepEqual(report.sincePromoted, { changed: [], gone: [], moved: [], unlinked: [{ legacyId: "31", kind: "personal-photo" }], movedTo: [] }, "the private report names it");
    assert.ok(!JSON.stringify(promoteReceipt(a, u)).includes('"31"') && !u.out.join("\n").includes("earlier-person"), "the receipt and log carry counts only");
    assert.ok(u.out.includes("docpromote sincePromoted changed=0 gone=0 moved=0 unlinked=1"));
    cleanup(u);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a shared-digest fan-out (many earlier owners of the staged file, many gone) is held with bounded work and a report that lists each destination once", async () => {
  const a = await acceptedCopy();
  try {
    // 25,000 earlier promotions of the exact staged photo under other legacy ids (one shared-digest bucket), and 25,000
    // promotions of other bytes legacy no longer selects.
    const ids = (from: number) => Array.from({ length: 25_000 }, (_, i) => String(from + ((i * 7919) % 25_000)));
    a.db.promotedDocs = [
      ...ids(100_000).map((legacyId) => ({ legacyId, kind: "personal-photo", sha256: sha256(a.photo) })),
      ...ids(200_000).map((legacyId, i) => ({ legacyId, kind: "resume", sha256: (i % 16).toString(16).repeat(64) })),
    ];
    const h = promoteHarness(a);
    const started = Date.now();
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    assert.ok(Date.now() - started < 10_000, "no per-pair or per-row copy of a digest bucket");
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.docPromotion!.rules.promoted, r.docPromotion!.rules.promotedElsewhere, a.db.docPromoted.length], [0, 1, 0], "the hold is kept");
    assert.deepEqual(r.docPromotion!.sincePromoted, { changed: 0, gone: 25_000, moved: 25_000, unlinked: 0 });
    const report = JSON.parse(readFileSync(path.join(a.out, `${h.invocation}.docpromote.report.json`), "utf8"));
    assert.deepEqual(report.sincePromoted.movedTo, [["31"]], "the destination group is listed once");
    assert.ok(report.sincePromoted.moved.every((m: { to: unknown }) => m.to === 0), "every moved row names it by group, a constant-size reference");
    for (const list of [report.sincePromoted.gone, report.sincePromoted.moved]) {
      const order = list.map((g: { legacyId: string }) => g.legacyId);
      assert.deepEqual(order, [...order].sort((x: string, y: string) => x.length - y.length || (x < y ? -1 : x > y ? 1 : 0)), "rows stay in legacy id order");
    }
    assert.ok(!readFileSync(path.join(a.out, `${h.invocation}.docpromote.report.json`), "utf8").includes(sha256(a.photo)), "the report carries no digest");
    cleanup(h);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a staged file already promoted to another legacy candidate is held, never promoted to a second person, and the earlier copy is reported as moved", async () => {
  const a = await acceptedCopy();
  try {
    // An earlier generation promoted this exact photo to legacy candidate 32; legacy now has it on 31's row only.
    a.db.promotedDocs = [{ legacyId: "32", kind: "personal-photo", sha256: sha256(a.photo) }];
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.docPromotion!.complete, r.docPromotion!.handled, r.docPromotion!.rules.promoted, r.docPromotion!.rules.promotedElsewhere],
      ["incomplete", false, 1, 0, 1], "held, not promoted; the walk is not complete");
    assert.deepEqual(r.docPromotion!.sincePromoted, { changed: 0, gone: 0, moved: 1, unlinked: 0 });
    assert.deepEqual(a.db.docPromoted, [], "nothing reaches the promotion: no second person gets the file");
    const report = JSON.parse(readFileSync(path.join(a.out, `${h.invocation}.docpromote.report.json`), "utf8"));
    assert.deepEqual(report.sincePromoted, { changed: [], gone: [], moved: [{ legacyId: "32", kind: "personal-photo", to: 0 }], unlinked: [], movedTo: [["31"]] }, "the private report says where it went, by group");
    const everything = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes('"31"') && !everything.includes('"32"') && !everything.includes(sha256(a.photo)), "the receipt and log carry counts only");
    assert.ok(h.out.includes("docpromote sincePromoted changed=0 gone=0 moved=1 unlinked=0"));
    cleanup(h);
    // The same file promoted earlier to the same legacy candidate is not "elsewhere".
    a.db.promotedDocs = [{ legacyId: "31", kind: "personal-photo", sha256: sha256(a.photo) }];
    const same = promoteHarness(a);
    assert.equal(await main(["docpromote"], same.deps), 0, same.err.join(" "));
    assert.deepEqual([promoteReceipt(a, same).docPromotion!.rules.promoted, promoteReceipt(a, same).docPromotion!.rules.promotedElsewhere], [1, 0]);
    cleanup(same);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a file already promoted to another person under the same legacy id (legacy relinked its candidate) is held and reported moved", async () => {
  const a = await acceptedCopy();
  try {
    // An earlier generation promoted 31's exact photo to another person; legacy has since relinked 31 to PERSON.
    a.db.promotedDocs = [{ principalId: "earlier-person", legacyId: "31", kind: "personal-photo", sha256: sha256(a.photo) }];
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.docPromotion!.rules.promoted, r.docPromotion!.rules.promotedElsewhere], ["incomplete", 0, 1], "held, not promoted");
    assert.deepEqual(r.docPromotion!.sincePromoted, { changed: 0, gone: 0, moved: 1, unlinked: 0 });
    assert.deepEqual(a.db.docPromoted, [], "no second person gets the file");
    const report = JSON.parse(readFileSync(path.join(a.out, `${h.invocation}.docpromote.report.json`), "utf8"));
    assert.deepEqual(report.sincePromoted, { changed: [], gone: [], moved: [{ legacyId: "31", kind: "personal-photo", to: 0 }], unlinked: [], movedTo: [["31"]] },
      "the earlier copy is reported moved, to the same legacy id: its candidate now links to someone else");
    assert.ok(![JSON.stringify(r), h.out.join("\n")].join("\n").includes("earlier-person"), "no person in the receipt or log");
    cleanup(h);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a held pair spends no document budget, so a bounded run still reaches the pairs after it", async () => {
  const a = await acceptedCopy(true);
  try {
    // The photo (first in C order) is held: its bytes were promoted to legacy candidate 32. The resume after it is clean.
    a.db.promotedDocs = [{ legacyId: "32", kind: "personal-photo", sha256: sha256(a.photo) }];
    const h = promoteHarness(a, { env: { M4_DOCPROMOTE_MAX_DOCS: "1" } });
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.docPromotion!.bounded, r.docPromotion!.handled, r.docPromotion!.rules.promotedElsewhere, r.docPromotion!.rules.promoted, r.docPromotion!.complete],
      [false, 2, 1, 1, false], "the resume is promoted within the bound of 1; the held photo keeps the run incomplete");
    assert.deepEqual(a.db.docPromoted.map((x) => x[1]), ["resume"]);
    cleanup(h);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: docpromote reports documents an earlier run promoted that legacy has since changed or no longer has, counts only, keeps them, and ends incomplete", async () => {
  const a = await acceptedCopy();
  try {
    // An earlier generation promoted 31's photo with other bytes, and 32's resume, which this selection no longer has.
    a.db.promotedDocs = [{ legacyId: "31", kind: "personal-photo", sha256: "0a1b2c3d".repeat(8) }, { legacyId: "32", kind: "resume", sha256: "4e5f6a7b".repeat(8) }];
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.docPromotion!.complete, r.docPromotion!.sincePromoted], ["incomplete", true, { changed: 1, gone: 1, moved: 0, unlinked: 0 }]);
    assert.equal(r.docPromotion!.rules.promoted, 1, "this run's own walk is unchanged");
    assert.equal(h.calls.filter((c) => c === "promotedDocuments").length, 2, "read before the walk (files promoted elsewhere) and once after it");
    const report = JSON.parse(readFileSync(path.join(a.out, `${h.invocation}.docpromote.report.json`), "utf8"));
    assert.deepEqual(report.sincePromoted, { changed: [{ legacyId: "31", kind: "personal-photo" }], gone: [{ legacyId: "32", kind: "resume" }], moved: [], unlinked: [], movedTo: [] }, "the private report names them");
    assert.ok(!JSON.stringify(report).includes("0a1b2c3d".repeat(8)), "the report carries no promoted digest");
    const everything = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes('"31"') && !everything.includes('"32"') && !everything.includes("0a1b2c3d".repeat(8)), "the receipt and log carry counts only");
    assert.ok(h.out.includes("docpromote sincePromoted changed=1 gone=1 moved=0 unlinked=0"));
    assert.ok(h.out.some((l) => l.startsWith("m4 docpromote incomplete ")));
    assert.equal(a.db.writer, null, "the writer lock is released");
    cleanup(h);
    // A promotion record naming something no document kind or legacy id can be: refused as unsafe, never reported.
    a.db.promotedDocs = [{ legacyId: "Secret 31", kind: "personal-photo", sha256: "0a1b2c3d".repeat(8) }];
    const bad = promoteHarness(a);
    assert.equal(await main(["docpromote"], bad.deps), 1);
    assert.deepEqual([promoteReceipt(a, bad).status, promoteReceipt(a, bad).code], ["failed", "m4.report.unsafe"]);
    cleanup(bad);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("docpromote is refused before any staging read or promotion without a complete accepted copy, its staging identity, a separate live bucket, the bound destination, the target and schema", async () => {
  const a = await acceptedCopy();
  const receiptFile = path.join(a.out, `${a.accepted}.doccopy.receipt.json`), reportFile = path.join(a.out, `${a.accepted}.doccopy.report.json`);
  const checkFile = path.join(a.out, `${a.doccheck}.doccheck.report.json`);
  const original = { receipt: readFileSync(receiptFile, "utf8"), report: readFileSync(reportFile, "utf8"), check: readFileSync(checkFile, "utf8") };
  const edited = (text: string, fn: (r: Record<string, any>) => void) => { const r = JSON.parse(text); fn(r); return JSON.stringify(r); };
  const run = async (code: string, opts: HarnessOptions & { db?: FakeDb } = {},
    edit: { receipt?: (r: Record<string, any>) => void; report?: (r: Record<string, any>) => void; check?: (r: Record<string, any>) => void } = {}) => {
    writeFileSync(receiptFile, edit.receipt ? edited(original.receipt, edit.receipt) : original.receipt);
    writeFileSync(reportFile, edit.report ? edited(original.report, edit.report) : original.report);
    writeFileSync(checkFile, edit.check ? edited(original.check, edit.check) : original.check);
    const db = opts.db ?? { ...a.db, docLedger: new Map(), docPromoted: [] };
    const staging = memoryStaging(new Map(a.staging.bucket));
    let built = 0;
    const h = promoteHarness({ ...a, db, staging }, { ...opts, promoter: () => { built++; return { promote: async () => { throw new Error("no promotion"); }, close: async () => {} }; } });
    const ledger = JSON.stringify([...db.docLedger]);
    try {
      assert.equal(await main(["docpromote"], h.deps), 2, code);
      const r = promoteReceipt(a, h);
      assert.deepEqual([r.status, r.code, r.docPromotion], ["refused", code, undefined], code);
      assert.deepEqual([staging.reads(), built, db.docPromoted.length], [0, 0, 0], `${code}: no staging read, no promotion`);
      assert.equal(JSON.stringify([...db.docLedger]), ledger, `${code}: nothing recorded`);
      if (code !== "writerBusy") assert.equal(db.writer, null, `${code}: the writer lock is released`);
    } finally { cleanup(h); }
  };
  try {
    await run("acceptedCopy", { env: { M4_ACCEPTED_DOCCOPY: randomUUID() } });
    await run("acceptedCopy", { env: { M4_EXPECTED_STAGED: "0".repeat(64) } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.status = "incomplete"; } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.copy.complete = false; } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.copy.matchesAccepted = false; } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.copy.orphansTruncated = true; } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.target = randomUUID(); } });
    await run("acceptedCopy", {}, { receipt: (r) => { r.revision = "f".repeat(40); } });
    await run("acceptedCopy", {}, { report: (r) => { r.staged = "0".repeat(64); } });
    await run("acceptedCopy", {}, { report: (r) => { r.mirror.generation = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"; } });
    // The doccheck's documents no longer recompute to the accepted staged set.
    await run("acceptedCopy", {}, { check: (r) => { r.documents[0].size += 1; } });
    await run("provenance", { provenance: { clean: false } });
    await run("bounds", { env: { M4_DOCPROMOTE_MAX_DOCS: "0" } });
    await run("documentBucket", { env: { M4_STAGING_DOCUMENT_ACCOUNT_ID: OTHER_ACCOUNT } });
    await run("documentBucket", { env: { M4_LIVE_DOCUMENT_BUCKET: STAGING_BUCKET_NAME } });
    await run("documentBucket", { env: { M4_LIVE_DOCUMENT_BUCKET: "sh-legacy-bucket" } });
    await run("documentBucket", { env: { M4_LIVE_DOCUMENT_BUCKET: undefined } });
    await run("documentBucket", { db: { ...a.db, docLedger: new Map(), docPromoted: [], documentBucket: { account: OTHER_ACCOUNT, bucket: STAGING_BUCKET_NAME } } });
    // The destination must be the one this database records: the same account (not only a bucket of
    // the same name in another account), the same bucket and the same organization.
    const rest = { ...a.db, docLedger: new Map(), docPromoted: [] };
    await run("promotionDestination", { env: { M4_LIVE_DOCUMENT_ACCOUNT_ID: OTHER_ACCOUNT } });
    await run("promotionDestination", { env: { M4_DOCUMENT_ORG_ID: "org-other" } });
    await run("promotionDestination", { env: { M4_LIVE_DOCUMENT_BUCKET: "sh-other-docs" } });
    await run("promotionDestination", { env: { M4_LIVE_DOCUMENT_ACCOUNT_ID: undefined } });
    await run("promotionDestination", { env: { M4_DOCUMENT_ORG_ID: undefined } });
    await run("promotionDestination", { env: { M4_DOCUMENT_ORG_ID: "org.with.dots" } });
    await run("promotionDestination", { db: { ...rest, promotionDestination: { ...LIVE_DESTINATION, account: OTHER_ACCOUNT } } });
    await run("promotionDestination", { db: { ...rest, promotionDestination: { ...LIVE_DESTINATION, org: "org-other" } } });
    await run("promotionDestination", { db: { ...rest, promotionDestination: null } });
    await run("target", { db: { ...a.db, docLedger: new Map(), docPromoted: [], marker: { environment: "staging", targetId: randomUUID() } } });
    await run("schema", { db: { ...a.db, docLedger: new Map(), docPromoted: [], docPromotionReady: false } });
    await run("writerBusy", { db: { ...a.db, docLedger: new Map(), docPromoted: [], writer: {} } });
    // A staged row that is not the selected one (another digest) is refused under the writer lock.
    const [[key, row]] = [...a.db.stagedDocuments];
    await run("stagedInput", { db: { ...a.db, docLedger: new Map(), docPromoted: [], stagedDocuments: new Map([[key!, { ...row!, sha256: "0".repeat(64) }]]) } });
    await run("stagedInput", { db: { ...a.db, docLedger: new Map(), docPromoted: [], stagedDocuments: new Map() } });
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("docpromote leaves what it cannot settle for a later run: an upload in progress, an unreadable staged object, a bound; a promotion failure fails the run", async () => {
  const a = await acceptedCopy(true);
  try {
    assert.equal(a.db.stagedDocuments.size, 2);
    a.db.docOutcomes.set(`${PERSON}/personal-photo`, "uploadInProgress");
    const busy = promoteHarness(a);
    assert.equal(await main(["docpromote"], busy.deps), 3, busy.err.join(" "));
    const b = promoteReceipt(a, busy);
    assert.deepEqual([b.status, b.docPromotion!.rules.uploadInProgress, b.docPromotion!.rules.promoted, b.docPromotion!.complete], ["incomplete", 1, 1, false]);
    cleanup(busy);
    // The next run takes the photo once the upload is gone.
    a.db.docOutcomes.clear();
    const next = promoteHarness(a);
    assert.equal(await main(["docpromote"], next.deps), 0, next.err.join(" "));
    assert.deepEqual([promoteReceipt(a, next).docPromotion!.handled, promoteReceipt(a, next).docPromotion!.rules.promoted], [1, 1]);
    cleanup(next);
    // A staged object that does not read back is counted and left; nothing is promoted from it.
    const c = await acceptedCopy(true);
    for (const k of c.staging.bucket.keys()) if (k.includes("/resume/")) c.staging.bucket.set(k, Buffer.from("changed"));
    const unreadable = promoteHarness(c);
    assert.equal(await main(["docpromote"], unreadable.deps), 3);
    const u = promoteReceipt(c, unreadable);
    assert.deepEqual([u.status, u.docPromotion!.rules.stagingUnreadable, u.docPromotion!.rules.promoted], ["incomplete", 1, 1]);
    assert.deepEqual(c.db.docPromoted.map((x) => x[1]), ["personal-photo"]);
    cleanup(unreadable); rmSync(c.dir, { recursive: true, force: true });
    // A bound stops between pairs.
    const d = await acceptedCopy(true);
    const capped = promoteHarness(d, { env: { M4_DOCPROMOTE_MAX_DOCS: "1" } });
    assert.equal(await main(["docpromote"], capped.deps), 3);
    assert.deepEqual([promoteReceipt(d, capped).docPromotion!.bounded, promoteReceipt(d, capped).docPromotion!.handled, promoteReceipt(d, capped).docPromotion!.complete], [true, 1, false]);
    cleanup(capped);
    // A promotion failure fails the run with its fixed code and the counts so far.
    d.db.docOutcomes.set(`${PERSON}/resume`, new DocumentPromotionError());
    const failing = promoteHarness(d);
    assert.equal(await main(["docpromote"], failing.deps), 1);
    const f = promoteReceipt(d, failing);
    assert.deepEqual([f.status, f.code, f.docPromotion!.handled], ["failed", "m2.promote.failed", 1]);
    assert.equal(d.db.writer, null);
    cleanup(failing); rmSync(d.dir, { recursive: true, force: true });
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("M-7: a principal the store cannot own is counted ineligible (settled), never held as promotedElsewhere, even when its file is promoted to someone else", async () => {
  const a = await acceptedCopy();
  try {
    a.db.docLinks.clear();
    a.db.docLinks.set("admin@example.test", "31");
    a.db.promotedDocs = [{ principalId: "earlier-person", legacyId: "32", kind: "personal-photo", sha256: sha256(a.photo) }];
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 3, h.err.join(" "));
    const r = promoteReceipt(a, h).docPromotion!;
    assert.deepEqual([r.handled, r.rules.ineligible, r.rules.promotedElsewhere, r.complete], [1, 1, 0, true], "settled ineligible, no open hold");
    assert.deepEqual(r.sincePromoted, { changed: 0, gone: 0, moved: 1, unlinked: 0 }, "the earlier copy is still reported moved");
    assert.ok(!h.calls.includes("docpromote"), "decided from the id alone: no staged read, no promotion call");
    cleanup(h);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

test("docpromote walks principals in the database's byte order and counts an id the store cannot own without stalling", async () => {
  const a = await acceptedCopy();
  try {
    // UTF-16 puts the emoji first; UTF-8 byte order (the database's C order) puts the fullwidth letter first.
    a.db.docLinks.clear();
    for (const p of ["\u{1F600}-person", "\uFF21-person", "admin@example.test"]) a.db.docLinks.set(p, "31");
    const h = promoteHarness(a);
    assert.equal(await main(["docpromote"], h.deps), 0, h.err.join(" "));
    const r = promoteReceipt(a, h);
    assert.deepEqual([r.status, r.docPromotion!.handled, r.docPromotion!.rules.ineligible, r.docPromotion!.complete], ["ok", 3, 3, true]);
    cleanup(h);
    // Nothing is recorded for them, so a later run meets them again and still ends.
    const again = promoteHarness(a);
    assert.equal(await main(["docpromote"], again.deps), 0, again.err.join(" "));
    assert.equal(promoteReceipt(a, again).docPromotion!.rules.ineligible, 3);
    cleanup(again);
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
});

// staffwork (M-5 staff time). Synthetic staff rows; the work store and matcher are fakes over the FakeDb.
const staffSources = (over: Record<string, Record<string, unknown>[]> = {}) => ({
  staff: [{ staff_id: 1, staff_email: `staff1-${SECRET}@example.invalid`, deleted: 0, hours_per_day: 8 }, { staff_id: 2, staff_email: "staff2@example.invalid", deleted: 0, hours_per_day: 7 }],
  staff_work_session: [
    { work_session_uuid: "s-1", staff_id: 1, total_minutes: 60, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 10:00:00" },
    { work_session_uuid: "s-2", staff_id: 2, total_minutes: 30, created_at: "2026-11-01 09:00:00", updated_at: "2026-11-01 09:30:00" },
  ],
  daily_standup_question: [{ question_uuid: "q-1", question: `${SECRET} question`, created_at: "2026-10-01 09:00:00", updated_at: "2026-10-01 09:00:00" }],
  daily_standup_answer: [{ answer_uuid: "a-1", staff_id: 1, question_uuid: "q-1", question: `${SECRET} question`, answer: `${SECRET} answer`, created_at: "2026-11-01 09:30:00" }],
  ...over,
}) as unknown as M4Sources;
const staffDb = () => ({ ...fakeDb(), staffPeople: [{ id: "principal-staff-1", email: `staff1-${SECRET}@example.invalid`, verified: true, operator: true }] });
const staffEnv = { M4_CONTACT_DIGEST_KEY: undefined, M4_CIVIL_ID_ENCRYPTION_KEY: undefined, M4_IMPORT_ACTOR: undefined };

test("staffwork imports the staff a verified address and operator grant resolve, reports the rest, and publishes counts only", async () => {
  const db = staffDb();
  const h = harness({ dir: provenancedDir(), db, rows: staffSources(), env: staffEnv });
  try {
    assert.equal(await main(["staffwork"], h.deps), 0, h.err.join(" "));
    const r = h.receipt("staffwork");
    assert.deepEqual([r.status, r.target, r.operator, r.mirror], ["ok", TARGET, OPERATOR, { generation: GENERATION_ID }]);
    assert.deepEqual(r.staffWork!.staff, { rows: 2, resolved: 1, unresolved: { unresolved: 1 } });
    const sessions = r.staffWork!.tables.work_staff_sessions;
    assert.deepEqual([sessions.legacy, sessions.inserted, sessions.skipped, sessions.missing, sessions.issues], [2, 1, 1, 0, { no_staff: 1 }]);
    assert.deepEqual([r.staffWork!.clean, r.staffWork!.complete], [false, true], "a reported staff member is explained, not clean");
    assert.ok(h.calls.indexOf("staffwork.work_standup_questions:1") < h.calls.indexOf("staffwork.work_standup_answers:1"), "questions before answers");
    assert.ok(h.calls.includes(`staffmatch:${OPERATOR}`));
    assert.equal(db.writer, null, "the writer lock is released");
    assert.equal(h.state.locked, false, "the refresh lock is released");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.staffwork.report.json`), "utf8"));
    assert.deepEqual(report.staff.unresolved, { unresolved: ["2"] });
    assert.deepEqual(report.tables.work_staff_sessions.skipped, ["s-2"]);
    const everything = [JSON.stringify(r), JSON.stringify(report), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes(SECRET) && !everything.includes("@example") && !everything.includes("principal-staff-1"), "no address, text or principal leaves the run");
    assert.ok(!JSON.stringify(r).includes("s-2"), "the receipt holds no legacy ref");
    cleanup(h);
    // A re-run writes nothing new.
    const again = harness({ dir: provenancedDir(), db, rows: staffSources(), env: staffEnv });
    assert.equal(await main(["staffwork"], again.deps), 0, again.err.join(" "));
    assert.deepEqual([again.receipt("staffwork").staffWork!.tables.work_staff_sessions.inserted, again.receipt("staffwork").staffWork!.tables.work_staff_sessions.unchanged], [0, 1]);
    cleanup(again);
  } finally { cleanup(h); }
});

test("a staffwork write that fails after some tables committed lists every table as unconfirmed", async () => {
  const db = { ...staffDb(), staffFailOn: "work_staff_sessions" };
  const h = harness({ dir: provenancedDir(), db, rows: staffSources(), env: staffEnv });
  try {
    assert.equal(await main(["staffwork"], h.deps), 1);
    const r = h.receipt("staffwork");
    assert.deepEqual([r.status, r.code, r.staffWork], ["failed", "m5.staff.write", undefined]);
    assert.deepEqual(r.unconfirmed, ["work_standup_questions", "work_staff_sessions", "work_standup_answers", "work_staff_hours_per_day"]);
    assert.equal(db.staffImported.get("work_standup_questions")?.size, 1, "the questions had committed");
    assert.equal(db.writer, null, "the writer lock is released");
  } finally { cleanup(h); }
});

test("staffwork is refused before any mirror read or write without its build, operator, target, schema, writer lock, refresh provenance or a whole read", async () => {
  const run = async (code: string, opts: HarnessOptions = {}, exit = 2) => {
    const db = opts.db ?? staffDb();
    const h = harness({ dir: opts.dir ?? provenancedDir(), rows: staffSources(), ...opts, db, env: { ...staffEnv, ...opts.env } });
    try {
      assert.equal(await main(["staffwork"], h.deps), exit, code);
      const r = h.receipt("staffwork");
      assert.deepEqual([r.status, r.code, r.staffWork], [exit === 2 ? "refused" : "failed", code, undefined], code);
      assert.equal(db.staffImported.size, 0, `${code}: nothing written`);
      if (code !== "writerBusy") assert.equal(db.writer, null, `${code}: the writer lock is released`);
      return h.state.reads;
    } finally { cleanup(h); }
  };
  assert.equal(await run("provenance", { provenance: { clean: false } }), 0);
  assert.equal(await run("destination", { env: { M4_OPERATOR_ORG_ID: undefined } }), 0);
  assert.equal(await run("destination", { env: { M4_DATABASE_URL: undefined } }), 0);
  assert.equal(await run("target", { db: { ...staffDb(), marker: { environment: "staging", targetId: randomUUID() } } }), 0);
  assert.equal(await run("operator", { db: { ...staffDb(), operators: new Set() } }), 0);
  assert.equal(await run("schema", { db: { ...staffDb(), staffWorkReady: false } }), 0);
  assert.equal(await run("writerBusy", { db: { ...staffDb(), writer: {} } }), 0);
  assert.equal(await run("locked", { lockHeld: false }), 0);
  const plain = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  writeFileSync(path.join(plain, "refresh.json"), JSON.stringify(REFRESH));
  assert.equal(await run("refreshProvenance", { dir: plain }), 0, "a refresh without provenance is not enough");
  assert.equal(await run("generationMismatch", { markers: ["0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"] }), 1);
  assert.ok(await run("inputIncomplete", { countDrift: 1 }) > 1);
});

// candidatework (M-5 candidate hours). Synthetic rows; links, store map and work store are fakes over the FakeDb.
const candidateSources = () => ({
  candidate: [{ candidate_id: 7, store_id: 3, deleted: 0 }, { candidate_id: 8, store_id: 3, deleted: 0 }],
  candidate_working_hour: [
    { candidate_working_hour_uuid: "h-7", candidate_id: 7, store_id: 3, date: "2026-11-01", start_time: "2026-11-01 09:00:00", end_time: "2026-11-01 10:00:00",
      total_time: 3600, start_location_lat: "29.37", start_location_long: "47.97", end_location_lat: "29.37", end_location_long: "47.97", note: `${SECRET} note`, status: 1, via: "App" },
    { candidate_working_hour_uuid: "h-8", candidate_id: 8, store_id: 3, date: "2026-11-01", start_time: "2026-11-01 09:00:00", end_time: "2026-11-01 10:00:00",
      total_time: 3600, start_location_lat: "29.37", start_location_long: "47.97", end_location_lat: "29.37", end_location_long: "47.97", note: null, status: 0, via: "App" },
  ],
  candidate_work_log_feedback: [{ cwlf_uuid: "f-7", candidate_id: 7, store_id: 3, date: "2026-11-01", candidate_working_hour_uuid: "h-7", status: 1,
    note: `${SECRET} feedback`, reason: null, is_public: 0, rating: 5, created_by: 4, created_at: "2026-11-01 12:00:00" }],
  // 1 November matches the imported session; legacy also counts an hour on 2 November nothing here holds; candidate 8 is unlinked.
  candidate_working_date: [
    { cwd_uuid: "cwd-7a", candidate_id: 7, store_id: 3, date: "2026-11-01", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 },
    { cwd_uuid: "cwd-7b", candidate_id: 7, store_id: 3, date: "2026-11-02", total_time: 3600, total_approved: 1, total_pending: 0, total_rejected: 0 },
    { cwd_uuid: "cwd-8", candidate_id: 8, store_id: 3, date: "2026-11-01", total_time: 3600, total_approved: 0, total_pending: 1, total_rejected: 0 },
  ],
}) as unknown as M4Sources;
const candidateDb = () => ({ ...fakeDb(), candidateLinks: new Map([["7", "principal-cand-7"]]),
  storeMap: new Map([["3", { storeId: "0b1c2d3e-4f50-4a6b-8c7d-8e9f0a1b2c3d", orgId: "company-3" }]]) });

test("candidatework imports linked candidates' hours at mapped stores, reports the rest, and publishes counts only", async () => {
  const db = candidateDb();
  const h = harness({ dir: provenancedDir(), db, rows: candidateSources(), env: staffEnv });
  try {
    assert.equal(await main(["candidatework"], h.deps), 0, h.err.join(" "));
    const r = h.receipt("candidatework");
    assert.deepEqual([r.status, r.target, r.operator, r.mirror], ["ok", TARGET, OPERATOR, { generation: GENERATION_ID }]);
    assert.deepEqual(r.candidateWork!.candidates, { looked: 2, linked: 1, people: 1, unplaced: 0, unplacedUnlinked: 1 });
    assert.deepEqual(r.candidateWork!.stores, { looked: 1, mapped: 1 });
    const sessions = r.candidateWork!.tables.work_sessions;
    assert.deepEqual([sessions.legacy, sessions.inserted, sessions.skipped, sessions.missing, sessions.issues], [2, 1, 1, 0, { no_person: 1 }]);
    assert.equal(r.candidateWork!.tables.work_assignments.inserted, 1);
    assert.equal(r.candidateWork!.tables.work_decisions.inserted, 1);
    assert.deepEqual([r.candidateWork!.clean, r.candidateWork!.complete], [false, true], "an unlinked candidate is explained, not clean");
    assert.deepEqual(r.candidateWork!.days, { compared: 2, notCompared: 1, drift: { missing_here: 1 }, clean: false }, "day totals: counts only");
    assert.deepEqual(r.candidateWork!.legacyTotals, { keys: 2, matching: 2, gaps: { no_person: 1 }, unexplained: 0, unreadable: 0, unusable: 0, clean: true },
      "legacy's hour totals agree with the imported sessions; the unlinked candidate's hour is a named gap");
    assert.ok(h.calls.indexOf("candidatework.totals") > h.calls.indexOf("candidatework.work_decisions:1"), "the totals are read back after every write");
    const order = ["work_assignments", "work_sessions", "work_decisions"].map((t) => h.calls.indexOf(`candidatework.${t}:1`));
    assert.ok(order.every((i) => i >= 0) && order[0]! < order[1]! && order[1]! < order[2]!, "placements, then sessions, then decisions");
    assert.equal(db.writer, null, "the writer lock is released");
    assert.equal(h.state.locked, false, "the refresh lock is released");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.candidatework.report.json`), "utf8"));
    assert.deepEqual(report.tables.work_sessions.skipped, ["cwh:h-8"]);
    assert.deepEqual(report.dayDrift.map((d: { legacyId: string; field: string }) => [d.legacyId, d.field]), [["cwd-7b", "missing_here"]], "the private report names the drifted day");
    const everything = [JSON.stringify(r), JSON.stringify(report), h.out.join("\n"), h.err.join("\n")].join("\n");
    assert.ok(!everything.includes(SECRET) && !everything.includes("29.37") && !everything.includes("principal-cand-7"), "no text, place or principal leaves the run");
    assert.ok(!JSON.stringify(r).includes("h-8") && !JSON.stringify(r).includes("cwd-"), "the receipt holds no legacy ref");
    cleanup(h);
    const again = harness({ dir: provenancedDir(), db, rows: candidateSources(), env: staffEnv });
    assert.equal(await main(["candidatework"], again.deps), 0, again.err.join(" "));
    const t = again.receipt("candidatework").candidateWork!.tables;
    assert.deepEqual([t.work_sessions.inserted, t.work_sessions.unchanged, t.work_assignments.unchanged], [0, 1, 1], "a re-run writes nothing new");
    cleanup(again);
  } finally { cleanup(h); }
});

test("candidatework whose imported sessions disagree with legacy's hour totals is incomplete, counted in the receipt and named only in the private report", async () => {
  const db = { ...candidateDb(), hoursTotalsSkew: 60 };
  const h = harness({ dir: provenancedDir(), db, rows: candidateSources(), env: staffEnv });
  try {
    assert.equal(await main(["candidatework"], h.deps), 3, h.err.join(" "));
    const r = h.receipt("candidatework");
    assert.equal(r.status, "incomplete");
    const c = r.candidateWork!;
    assert.equal(c.tables.work_sessions.missing, 0, "the per-reference reconciliation alone would pass");
    assert.deepEqual([c.legacyTotals.keys, c.legacyTotals.matching, c.legacyTotals.unexplained, c.legacyTotals.clean, c.complete, c.clean], [2, 1, 1, false, false, false],
      "the linked candidate's key is unexplained; the unlinked one still matches as a named gap");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.candidatework.report.json`), "utf8"));
    assert.equal(report.legacyTotals.unexplained.length, 1, "the private report names the unexplained key");
    const pub = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    for (const v of ["principal-cand-7", "2026-11-01", "h-7", "3660"]) assert.ok(!pub.includes(v), `the receipt and log carry no ${v}`);
  } finally { cleanup(h); }
});

test("a candidatework totals read that fails, or a lost writer lock during it, is published as failed", async () => {
  for (const [db, code] of [[{ ...candidateDb(), candidateFailOn: "totals" as const }, "m5.candidate.totals"]] as const) {
    const h = harness({ dir: provenancedDir(), db, rows: candidateSources(), env: staffEnv });
    try {
      assert.equal(await main(["candidatework"], h.deps), 1, code);
      const r = h.receipt("candidatework");
      assert.deepEqual([r.status, r.code, r.candidateWork], ["failed", code, undefined], code);
      assert.equal(db.writer, null, `${code}: the writer lock is released`);
    } finally { cleanup(h); }
  }
});

test("a candidatework write that fails after some tables committed lists every table as unconfirmed", async () => {
  const db = { ...candidateDb(), staffFailOn: "work_sessions" };
  const h = harness({ dir: provenancedDir(), db, rows: candidateSources(), env: staffEnv });
  try {
    assert.equal(await main(["candidatework"], h.deps), 1);
    const r = h.receipt("candidatework");
    assert.deepEqual([r.status, r.code, r.candidateWork], ["failed", "m5.candidate.write", undefined]);
    assert.deepEqual(r.unconfirmed, ["work_assignments", "work_sessions", "work_decisions"]);
    assert.equal(db.staffImported.get("work_assignments")?.size, 1, "the placements had committed");
    assert.equal(db.writer, null, "the writer lock is released");
  } finally { cleanup(h); }
});

test("candidatework is refused before any mirror read or write without its build, operator, target, schema, writer lock, refresh provenance or a whole read", async () => {
  const run = async (code: string, opts: HarnessOptions = {}, exit = 2) => {
    const db = opts.db ?? candidateDb();
    const h = harness({ dir: opts.dir ?? provenancedDir(), rows: candidateSources(), ...opts, db, env: { ...staffEnv, ...opts.env } });
    try {
      assert.equal(await main(["candidatework"], h.deps), exit, code);
      const r = h.receipt("candidatework");
      assert.deepEqual([r.status, r.code, r.candidateWork], [exit === 2 ? "refused" : "failed", code, undefined], code);
      assert.equal(db.staffImported.size, 0, `${code}: nothing written`);
      if (code !== "writerBusy") assert.equal(db.writer, null, `${code}: the writer lock is released`);
      return h.state.reads;
    } finally { cleanup(h); }
  };
  assert.equal(await run("provenance", { provenance: { clean: false } }), 0);
  assert.equal(await run("destination", { env: { M4_OPERATOR_ORG_ID: undefined } }), 0);
  assert.equal(await run("destination", { env: { M4_DATABASE_URL: undefined } }), 0);
  assert.equal(await run("target", { db: { ...candidateDb(), marker: { environment: "staging", targetId: randomUUID() } } }), 0);
  assert.equal(await run("operator", { db: { ...candidateDb(), operators: new Set() } }), 0);
  assert.equal(await run("schema", { db: { ...candidateDb(), candidateWorkReady: false } }), 0);
  assert.equal(await run("writerBusy", { db: { ...candidateDb(), writer: {} } }), 0);
  assert.equal(await run("locked", { lockHeld: false }), 0);
  const plain = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  writeFileSync(path.join(plain, "refresh.json"), JSON.stringify(REFRESH));
  assert.equal(await run("refreshProvenance", { dir: plain }), 0, "a refresh without provenance is not enough");
  assert.equal(await run("generationMismatch", { markers: ["0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"] }), 1);
  assert.ok(await run("inputIncomplete", { countDrift: 1 }) > 1);
});

// payhistory (M-5 finance history). Synthetic rows; links, store and company maps and the read model are fakes over the FakeDb.
const payTransfer = (id: number, extra: Record<string, unknown> = {}) => ({
  transfer_id: id, parent_transfer_id: null, company_id: 7, total: "21.500", company_total: "30.000", currency_code: "KWD", transfer_status: 4,
  start_date: "2026-10-01", end_date: "2026-10-31 23:59:59", deleted: 0, ...extra,
});
// 8 h 30 m at 2.000 an hour, bonus 5.000 less 0.500 commission: 21.500.
const payLine = (id: number, transferId: number, extra: Record<string, unknown> = {}) => ({
  tc_id: id, deleted: 0, transfer_id: transferId, candidate_id: 1, store_id: 10, company_id: 7, contract_uuid: null,
  candidate_hourly_rate: "2.000", hours: 8, minutes: 30, seconds: 0, bonus: "5.000", bonus_commission: "0.500",
  candidate_total: "21.500", company_total: "30.000", currency_code: "KWD", paid: 1, ...extra,
});
// Transfer 100 is linked, mapped and complete; transfer 200's only line is an unlinked candidate's, so 200 is held.
const paySources = (over: Record<string, unknown[]> = {}) => ({
  transfer: [payTransfer(100), payTransfer(200)],
  transfer_candidate: [payLine(1000, 100), payLine(2000, 200, { candidate_id: 2 })],
  contract: [{ contract_uuid: "c-hour", type: "HOURLY" }],
  ...over,
}) as unknown as M4Sources;
const payDb = () => ({ ...fakeDb(), candidateLinks: new Map([["1", "principal-pay-1"]]),
  storeMap: new Map([["10", { storeId: "0b1c2d3e-4f50-4a6b-8c7d-8e9f0a1b2c3d", orgId: "company-7" }]]), companyMap: new Map([["7", "company-7"]]) });

test("payhistory writes the planned transfers into the read model, reconciles them from the store, reports held rows privately and publishes counts only", async () => {
  const db = payDb();
  const h = harness({ dir: provenancedDir(), db, rows: paySources(), env: staffEnv });
  try {
    assert.equal(await main(["payhistory"], h.deps), 0, h.err.join(" "));
    const r = h.receipt("payhistory");
    assert.deepEqual([r.status, r.target, r.operator, r.mirror], ["ok", TARGET, OPERATOR, { generation: GENERATION_ID }]);
    const c = r.payHistory!;
    assert.deepEqual(c.lookups, { candidates: { looked: 2, linked: 1 }, stores: { looked: 1, mapped: 1 }, companies: { looked: 1, mapped: 1 } });
    assert.deepEqual([c.plan.transfers, c.plan.lines, c.plan.settledLines, c.plan.held], [1, 1, 1, { transfers: { lines_held: 1 }, lines: { no_person: 1 } }]);
    assert.deepEqual(c.write, { inserted: 1, unchanged: 0, conflicts: 0, refused: {} });
    assert.deepEqual([c.reconciliation.storeMatchesPlan, c.reconciliation.sourceComplete, c.reconciliation.totalsAgree], [true, false, true]);
    assert.deepEqual([c.complete, c.clean], [true, false], "a held transfer is reported for disposition, not clean");
    assert.deepEqual(h.calls.filter((x) => x.startsWith("payhistory.")), ["payhistory.import:1", "payhistory.stored", "payhistory.totals"], "one write, the read-back, then the totals read");
    assert.deepEqual(c.legacyTotals, { keys: 1, matching: 1, gaps: { "held:lines_held": 1 }, unexplained: 0, unreadable: 0, excluded: { transfers: 0, lines: 0 }, orphanLines: 0, unusable: { transfers: 0, lines: 0 }, clean: true }, "the independent legacy totals agree with the read model; the held transfer is a named gap");
    assert.deepEqual([...db.payStored.keys()], ["lht:100"]);
    assert.equal(db.writer, null, "the writer lock is released");
    assert.equal(h.state.locked, false, "the refresh lock is released");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.payhistory.report.json`), "utf8"));
    assert.deepEqual(report.held, { transfers: [{ legacyRef: "lht:200", code: "lines_held" }], lines: [{ legacyRef: "lhl:2000", code: "no_person" }] });
    assert.deepEqual(report.reconciliation.totals.stored, { candidate: "21.500", company: "30.000", settledCandidate: "21.500" }, "sums stay in the private report");
    const pub = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    for (const v of ["lht:", "lhl:", "principal-pay-1", "company-7", "21.500", "30.000", "2026-10", "0b1c2d3e"]) assert.ok(!pub.includes(v), `the receipt and log carry no ${v}`);
    cleanup(h);
    const again = harness({ dir: provenancedDir(), db, rows: paySources(), env: staffEnv });
    assert.equal(await main(["payhistory"], again.deps), 0, again.err.join(" "));
    assert.deepEqual(again.receipt("payhistory").payHistory!.write, { inserted: 0, unchanged: 1, conflicts: 0, refused: {} }, "a re-run writes nothing new");
    cleanup(again);
  } finally { cleanup(h); }
});

test("payhistory holds a changed transfer as a conflict and a refused one as refused, overwrites nothing and exits 3", async () => {
  const db = payDb();
  const first = harness({ dir: provenancedDir(), db, rows: paySources(), env: staffEnv });
  try { assert.equal(await main(["payhistory"], first.deps), 0, first.err.join(" ")); } finally { cleanup(first); }
  const before = structuredClone(db.payStored.get("lht:100"));
  // Legacy moves on: transfer 100 gains a bonus, and a new linked transfer 300 names a reference the store refuses.
  db.payRefuse.add("lht:300");
  const changed = paySources({
    transfer: [payTransfer(100, { total: "22.500" }), payTransfer(200), payTransfer(300)],
    transfer_candidate: [payLine(1000, 100, { bonus: "6.000", candidate_total: "22.500" }), payLine(2000, 200, { candidate_id: 2 }), payLine(3000, 300)],
  });
  const h = harness({ dir: provenancedDir(), db, rows: changed, env: staffEnv });
  try {
    assert.equal(await main(["payhistory"], h.deps), 3, h.err.join(" "));
    const r = h.receipt("payhistory");
    assert.equal(r.status, "incomplete");
    assert.deepEqual(r.payHistory!.write, { inserted: 0, unchanged: 0, conflicts: 1, refused: { missing_reference: 1 } });
    assert.deepEqual(r.payHistory!.reconciliation.transfers, { missing: 1, extra: 0, changed: 1, duplicated: 0, childrenDiffer: 0 });
    assert.deepEqual([r.payHistory!.reconciliation.storeMatchesPlan, r.payHistory!.complete], [false, false]);
    assert.deepEqual(db.payStored.get("lht:100"), before, "the stored transfer is not overwritten");
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.payhistory.report.json`), "utf8"));
    assert.deepEqual([report.write.conflicts.map((x: { legacyRef: string }) => x.legacyRef), report.write.refused], [["lht:100"], [{ legacyRef: "lht:300", code: "missing_reference" }]]);
    assert.ok(!JSON.stringify(r).includes("lht:"), "the receipt holds no ref");
  } finally { cleanup(h); }
});

test("payhistory whose read model totals differ from legacy's own rows is incomplete: the key is unexplained, counted in the receipt, named only in the private report", async () => {
  const db = { ...payDb(), payTotalsSkew: 1n };
  const h = harness({ dir: provenancedDir(), db, rows: paySources(), env: staffEnv });
  try {
    assert.equal(await main(["payhistory"], h.deps), 3, h.err.join(" "));
    const r = h.receipt("payhistory");
    assert.equal(r.status, "incomplete");
    const c = r.payHistory!;
    assert.equal(c.reconciliation.storeMatchesPlan, true, "the plan read-back alone would pass");
    assert.deepEqual([c.legacyTotals.keys, c.legacyTotals.matching, c.legacyTotals.unexplained, c.legacyTotals.clean], [1, 0, 1, false]);
    assert.deepEqual([c.complete, c.clean], [false, false]);
    const report = JSON.parse(readFileSync(path.join(h.file("out"), `${h.invocation}.payhistory.report.json`), "utf8"));
    assert.equal(report.legacyTotals.unexplained.length, 1, "the private report names the unexplained key");
    const pub = [JSON.stringify(r), h.out.join("\n"), h.err.join("\n")].join("\n");
    for (const v of ["company-7", "21.500", "21.501", "2026-10"]) assert.ok(!pub.includes(v), `the receipt and log carry no ${v}`);
  } finally { cleanup(h); }
});

test("a payhistory write or read-back that fails, or a lost writer lock, is published as failed with the read model unconfirmed", async () => {
  for (const [failOn, code] of [["write", "m5pay.write"], ["stored", "m5pay.reconcile"], ["totals", "m5pay.totals"], ["loseAfterWrite", "m4.writerLost"]] as const) {
    const db = { ...payDb(), payFailOn: failOn };
    const h = harness({ dir: provenancedDir(), db, rows: paySources(), env: staffEnv });
    try {
      assert.equal(await main(["payhistory"], h.deps), 1, code);
      const r = h.receipt("payhistory");
      assert.deepEqual([r.status, r.code, r.payHistory, r.unconfirmed], ["failed", code, undefined, ["legacy_pay_history"]], code);
      assert.equal(db.writer, null, `${code}: the writer lock is released`);
      assert.ok(!h.calls.includes("payhistory.stored") || failOn === "stored" || failOn === "totals", `${code}: no read-back is evidence once the write failed or the lock was lost`);
      assert.ok(!h.calls.includes("payhistory.totals") || failOn === "totals", `${code}: totals are read only after a confirmed read-back`);
    } finally { cleanup(h); }
  }
});

test("payhistory is refused before any mirror read or write without its build, operator, target, schema, writer lock, refresh provenance or a whole read", async () => {
  const run = async (code: string, opts: HarnessOptions = {}, exit = 2) => {
    const db = opts.db ?? payDb();
    const h = harness({ dir: opts.dir ?? provenancedDir(), rows: paySources(), ...opts, db, env: { ...staffEnv, ...opts.env } });
    try {
      assert.equal(await main(["payhistory"], h.deps), exit, code);
      const r = h.receipt("payhistory");
      assert.deepEqual([r.status, r.code, r.payHistory], [exit === 2 ? "refused" : "failed", code, undefined], code);
      assert.equal(db.payStored.size, 0, `${code}: nothing written`);
      assert.ok(!h.calls.some((x) => x.startsWith("payhistory.")), `${code}: the read model is not touched`);
      if (code !== "writerBusy") assert.equal(db.writer, null, `${code}: the writer lock is released`);
      return h.state.reads;
    } finally { cleanup(h); }
  };
  assert.equal(await run("provenance", { provenance: { clean: false } }), 0);
  assert.equal(await run("destination", { env: { M4_OPERATOR_ORG_ID: undefined } }), 0);
  assert.equal(await run("destination", { env: { M4_DATABASE_URL: undefined } }), 0);
  assert.equal(await run("target", { db: { ...payDb(), marker: { environment: "staging", targetId: randomUUID() } } }), 0);
  assert.equal(await run("operator", { db: { ...payDb(), operators: new Set() } }), 0);
  assert.equal(await run("schema", { db: { ...payDb(), payHistoryReady: false } }), 0);
  assert.equal(await run("writerBusy", { db: { ...payDb(), writer: {} } }), 0);
  assert.equal(await run("locked", { lockHeld: false }), 0);
  const plain = mkdtempSync(path.join(tmpdir(), "m4-cli-"));
  writeFileSync(path.join(plain, "refresh.json"), JSON.stringify(REFRESH));
  assert.equal(await run("refreshProvenance", { dir: plain }), 0, "a refresh without provenance is not enough");
  assert.equal(await run("generationMismatch", { markers: ["0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"] }), 1);
  assert.ok(await run("inputIncomplete", { countDrift: 1 }) > 1);
});

test("plan binds manager, pointer and member verification without reading policy or disclosing personal details", async () => {
  const base = sources();
  const manager = { store_manager_uuid: "private-manager", store_id: 1, company_id: 7, name: "Sample Manager",
    email: "manager@example.invalid", email_verification: 1, updated_at: "2026-10-01" };
  const rows = { ...base, store_manager: [manager] };
  const db = fakeDb();
  const h = harness({ db, rows });
  try {
    assert.equal(await main(["plan"], h.deps), 0);
    const plan = h.receipt("plan");
    assert.equal(plan.accessPolicy, undefined);
    assert.equal(db.policyReads, undefined);
    assert.equal(h.state.closed, 0, "a plan opens no target");
    assert.deepEqual(plan.steps.find((s) => s.step === "legacy_access")?.rules, { "access.eligible": 1, "access.unverified": 1 });
    const publicText = JSON.stringify(plan) + h.out.join(" ");
    const privateText = readFileSync(h.file(`out/${h.invocation}.plan.report.json`), "utf8");
    assert.ok(!publicText.includes(manager.store_manager_uuid) && privateText.includes(manager.store_manager_uuid));
    for (const value of [manager.name, manager.email]) assert.ok(!(publicText + privateText).includes(value));
    for (const changed of [
      { ...rows, store_manager: [{ ...manager, email: "other@example.invalid" }] },
      { ...rows, store_manager: [{ ...manager, email_verification: 0 }] },
      { ...rows, store: [{ ...base.store[0], store_manager_uuid: "p-1" }] },
      { ...rows, contact: [{ ...base.contact[0], contact_email_verification: 1 }] },
    ]) assert.notEqual(await planId({ rows: changed }), plan.plan);
    for (const accessPolicy of ["staffOnly", "offer"] as const) {
      const db = { ...fakeDb(), accessPolicy };
      const w = harness({ db, rows, env: { M4_EXPECTED_PLAN: plan.plan } });
      try {
        assert.equal(await main(["write"], w.deps), 0);
        assert.equal(db.policyReads, 1);
        assert.equal(w.receipt("write").accessPolicy, accessPolicy);
        assert.deepEqual(w.receipt("write").steps.find((s) => s.step === "legacy_access")?.rules,
          { "access.unverified": 1, [accessPolicy === "offer" ? "access.offered" : "access.staffOnlyPolicy"]: 1 });
      } finally { cleanup(w); }
    }
  } finally { cleanup(h); }
});

test("held access blocks promotion and disposal even if a store conflict accompanies it", async () => {
  const expected = await planId();
  for (const conflict of [true, false]) {
    const db = fakeDb();
    const w = harness({ db, env: { M4_EXPECTED_PLAN: expected }, writers: {
      stores: async () => ({ ...ok(0), conflicts: conflict ? [{ legacyId: "1" }] : [] }),
      legacyAccess: async () => ({ ...ok(0), withdrawn: 0, issues: [], stale: ["private-access-id"] }),
    } });
    try {
      assert.equal(await main(["write"], w.deps), 3);
      const receipt = w.receipt("write");
      // Refused rows win: a conflict with held access is refused_rows, never the incomplete dispose and promote accept.
      const status = conflict ? "refused_rows" : "incomplete";
      assert.deepEqual([receipt.status, receipt.stale?.legacy_access, db.lastWrite?.status], [status, 1, status]);
      assert.ok(!JSON.stringify(receipt).includes("private-access-id"));
      const report = JSON.parse(readFileSync(w.file(`out/${w.invocation}.write.report.json`), "utf8"));
      assert.deepEqual(report.stale.legacy_access, ["private-access-id"]);
      const input = w.file("disposition.json");
      writeFileSync(input, JSON.stringify({ entries: [{ mode: "write", bucket: "stale", step: "legacy_access", legacyId: "private-access-id",
        kind: null, decision: "exclude", reason: "deleted_in_legacy" }] }));
      const d = harness({ dir: w.dir, db, env: { M4_DISPOSE_WRITE: w.invocation, M4_EXPECTED_PLAN: expected, M4_DISPOSE_INPUT: input, M4_DISPOSE_OPERATOR: "op-a" } });
      assert.equal(await main(["dispose"], d.deps), 2);
      assert.deepEqual(d.err, [conflict ? "m4: refused.dispositionWrite" : "m4: refused.notEligible"]);
      if (!conflict) {
        // An incomplete write never activates access, but a receipt that says pending, unknown or carries a code is refused.
        const file = w.file(`out/${w.invocation}.write.receipt.json`), text = readFileSync(file, "utf8");
        for (const change of [{ access: "pending" }, { access: "unknown" }, { code: "m4.failed" }]) {
          writeFileSync(file, JSON.stringify({ ...JSON.parse(text), ...change }));
          const u = harness({ dir: w.dir, db, env: { M4_DISPOSE_WRITE: w.invocation, M4_EXPECTED_PLAN: expected, M4_DISPOSE_INPUT: input, M4_DISPOSE_OPERATOR: "op-a" } });
          assert.equal(await main(["dispose"], u.deps), 2);
          assert.deepEqual(u.err, ["m4: refused.accessUnreconciled"], `dispose ${JSON.stringify(change)}`);
        }
        writeFileSync(file, text);
      }
      const p = harness({ dir: w.dir, db, env: { M4_ACCEPTED_WRITE: w.invocation, M4_EXPECTED_PLAN: expected } });
      assert.equal(await main(["promote"], p.deps), 2);
      assert.equal(p.receipt("promote").code, "acceptedWrite");
    } finally { cleanup(w); }
  }
});

test("accessdecision is dormant until a reviewed recorder design pins it", async () => {
  assert.equal(ACCESS_DECISIONS_ENABLED, false, "no decision is recordable from the command line");
  const env = { M4_ACCESS_DECISION: "D2", M4_ACCESS_VALUE: "offer",
    M4_ACCESS_DESK_URL: "https://github.com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-1", M4_ACCESS_LINEAR_ID: "TEST-10" };
  for (const deps of [(h: Harness) => h.deps, (h: Harness) => ({ ...h.deps, accessDecisions: false })]) {
    const db = fakeDb();
    const h = harness({ db, env: { ...env, M4_ACCESS_DECISIONS: "1", ACCESS_DECISIONS_ENABLED: "true" } });
    try {
      assert.equal(await main(["accessdecision"], deps(h)), 2);
      assert.equal(h.receipt("accessdecision").code, "decisionUnpinned");
      assert.deepEqual(h.calls, [], "no target is claimed and no decision is recorded");
      assert.equal(h.state.reads, 0);
      assert.equal(db.lastWrite, undefined);
    } finally { cleanup(h); }
  }
});

test("accessdecision reads no legacy data and cannot bypass the write target checks", async () => {
  const env = { M4_ACCESS_DECISION: "D2", M4_ACCESS_VALUE: "staffOnly", M4_ACCESS_AUTHORIZATION: "A".repeat(43),
    M4_ACCESS_DESK_URL: "https://github.com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-1", M4_ACCESS_LINEAR_ID: "TEST-10" };
  for (const [code, db] of [
    ["schema", { ...fakeDb(), accessReady: false }],
    ["target", { ...fakeDb(), marker: null }],
    ["operator", { ...fakeDb(), operators: new Set<string>() }],
    ["writerBusy", { ...fakeDb(), writer: {} }],
    ["civilKey", { ...fakeDb(), civilKeyCheck: null }],
    [undefined, fakeDb()],
  ] as const) {
    const h = harness({ db, env });
    try {
      assert.equal(await main(["accessdecision"], { ...h.deps, accessDecisions: true }), code ? 2 : 0);
      assert.equal(h.receipt("accessdecision").code, code);
      assert.deepEqual(h.calls, code ? [] : ["decision:D2"]);
      assert.equal(h.state.reads, 0);
      assert.equal(db.lastWrite, undefined);
      assert.ok(!JSON.stringify(h.receipt("accessdecision")).includes("TEST-10"));
      assert.ok(!JSON.stringify(h.receipt("accessdecision")).includes("A".repeat(43)), "the token never reaches the receipt");
    } finally { cleanup(h); }
  }
});

test("accessdecision records only from a one-time authorization, names its recorder, and passes every refusal through", async () => {
  const env = { M4_ACCESS_DECISION: "D3", M4_ACCESS_VALUE: "recruiter/self", M4_ACCESS_AUTHORIZATION: "A".repeat(43),
    M4_ACCESS_DESK_URL: "https://github.com/BAWES-Universe/studenthub-platform/pull/393#issuecomment-1", M4_ACCESS_LINEAR_ID: "TEST-10" };
  // No token: refused before any target is claimed. A typed operator setting is not read.
  {
    const { M4_ACCESS_AUTHORIZATION: _, ...rest } = env;
    const h = harness({ db: fakeDb(), env: { ...rest, M4_ACCESS_OPERATOR: "operator-a" } });
    try {
      assert.equal(await main(["accessdecision"], { ...h.deps, accessDecisions: true }), 2);
      assert.equal(h.receipt("accessdecision").code, "decision");
      assert.deepEqual(h.calls, []);
    } finally { cleanup(h); }
  }
  // Recorded: the receipt names the row, its recorder and the authorization; the store got exactly the settings.
  {
    const db = fakeDb();
    const h = harness({ db, env });
    try {
      assert.equal(await main(["accessdecision"], { ...h.deps, accessDecisions: true }), 0);
      const receipt = h.receipt("accessdecision");
      assert.deepEqual([receipt.status, receipt.decision], ["ok", { revision: "7", recorder: "operator-a", authorization: "00000000-0000-4000-8000-000000000001" }]);
      assert.deepEqual(db.decisionAsked, ["A".repeat(43), { decision: "D3", value: "recruiter/self", deskUrl: env.M4_ACCESS_DESK_URL, linearId: "TEST-10" }, receipt.operator]);
    } finally { cleanup(h); }
  }
  // Recorded, then the writer session is lost before the run confirms its lock: the run fails (m4.writerLost),
  // and its receipt still names the committed decision, whose one-time authorization is spent.
  {
    const db = fakeDb();
    Object.defineProperty(db, "decisionOutcome", { get() { db.sessionLost = true; return { kind: "recorded", revision: "8", recorder: "operator-b", authorizationId: "00000000-0000-4000-8000-000000000002" }; } });
    const h = harness({ db, env });
    try {
      assert.notEqual(await main(["accessdecision"], { ...h.deps, accessDecisions: true }), 0);
      const receipt = h.receipt("accessdecision");
      assert.deepEqual([receipt.status, receipt.code, receipt.decision], ["failed", "m4.writerLost",
        { revision: "8", recorder: "operator-b", authorization: "00000000-0000-4000-8000-000000000002" }], "a lost lock after the commit still names the decision");
    } finally { cleanup(h); }
  }
  // Every refusal the store gives is the run's refusal, with no decision bound.
  for (const code of ["decision", "decisionAuthorization", "decisionOperator", "decisionSigner", "decisionValue"] as const) {
    const db = { ...fakeDb(), decisionOutcome: { kind: "refused", code } as RecordOutcome };
    const h = harness({ db, env });
    try {
      assert.equal(await main(["accessdecision"], { ...h.deps, accessDecisions: true }), 2, code);
      const receipt = h.receipt("accessdecision");
      assert.deepEqual([receipt.status, receipt.code, receipt.decision], ["refused", code, undefined], code);
    } finally { cleanup(h); }
  }
});
