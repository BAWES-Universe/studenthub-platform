/**
 * M-4 importer CLI: organizations, stores, contacts, legacy access and catalogues from the refreshed legacy copy,
 * then M-1's approved profile snapshots (people) and their staged contact values (phone, handle,
 * civil ID sealed with the platform's civil ID key, verified address as an HMAC), in the same plan
 * and write.
 *
 * On the staging host (a Hermes card runs it, with a fresh M4_INVOCATION each time), only
 * through the launcher, which verifies the runtime before this module is loaded:
 *   tools/legacy-import/m4 plan
 *   tools/legacy-import/m4 write
 *   tools/legacy-import/m4 keycheck   (once per target: the civil ID key check)
 *   tools/legacy-import/m4 promote    (after a write: linked people's staged contacts, see `promote`)
 *   tools/legacy-import/m4 linkreport (M-3: the identity link report for staff, see `linkReport`)
 *   tools/legacy-import/m4 ownerreport (legacy access: imported companies and stores nobody can run, see `ownerReport`)
 *   tools/legacy-import/m4 doccheck   (M-2: each imported person's legacy documents, read-only, see `docCheck`)
 *   tools/legacy-import/m4 staffwork  (M-5: legacy staff time, stand-up and hours per day, see `staffWorkRun`)
 *   tools/legacy-import/m4 candidatework  (M-5: legacy candidates' placements, hours and decisions, see `candidateWorkRun`)
 *   tools/legacy-import/m4 payhistory  (M-5: legacy pay transfers into the legacy pay history read model, see `payHistoryRun`)
 *   tools/legacy-import/m4 recruit  (M-5: the recruit import chain, requests to checklist ticks, see `recruitRun`; dormant until its activation gates)
 *   tools/legacy-import/m4 accessdecision  (records one authorized D1, D2 or D3; pinned off: refused.decisionUnpinned until enabled)
 *   tools/legacy-import/m4 dispose [--confirm]  (M-7: an operator disposition of an incomplete write's stale staged contacts, see `dispose`; dormant)
 * (a shell entry that clears the environment and starts Node on tools/legacy-import/m4-launch.mjs).
 * This module is not an entry point: run directly, it evaluates its imports but never calls `main`.
 *
 * Build provenance. The launcher loads this module only from a clean git checkout whose HEAD is
 * M4_REVISION, with nothing untracked outside .gitignore, after a clean Node start, from a tree
 * the running user cannot change (owned by another user, no write bits, protected parent path,
 * links inside it) whose every file and symlink outside .git, together with the platform and Node
 * major version, hashes to M4_ARTIFACT_DIGEST, the digest CI printed for that same commit.
 * It hands the verified provenance in, and plan and write check it again against the pins.
 *
 * Every invocation is named by M4_INVOCATION (a fresh UUID) and owns its own files in
 * M4_OUTPUT_DIR: `<invocation>.<mode>.receipt.json` and `<invocation>.<mode>.report.json`. It
 * claims the name first (`<invocation>.claim`, created exclusively), so a reused name is refused
 * and nothing it writes can be mistaken for another run's. After the claim every outcome,
 * refusals included, tries to publish a terminal receipt for that invocation; if that write fails,
 * the exit code still says so and the receipt may stay `started` (never a pass).
 *
 * A write counts as passed only when `acceptWrite` holds: the invocation's own terminal receipt
 * says ok for the expected plan, and that same invocation exited 0. An older receipt never counts.
 *
 * Locks. The CLI takes the refresh's lock itself, shared and without waiting, and holds it until
 * it exits: the refresh identity and every legacy table are read under it. A write also takes the
 * target database's one-writer lock (a session advisory lock, independent of the refresh lock)
 * before its first write and holds it until its terminal receipt is published, so two writers
 * can never overlap on one staging database. Every import transaction runs on that same session
 * (WriterSessionPool), each checkout first re-checking there that the lock is still held, and the
 * lock is checked once more immediately before the outcome is published: if the session is lost,
 * the transaction in flight dies with it, no later batch starts, and the run ends `failed` with
 * `m4.writerLost`. That last check and the receipt file are not one atomic step; the database
 * lock is not held across the filesystem write.
 *
 *   plan   Reads the legacy copy and maps every table. Writes nothing to the platform. Publishes
 *          the plan identity: a domain-separated HMAC-SHA256 over the stated revision, the runtime digest,
 *          the refresh read, the destination (M4_TARGET_ID, M4_OPERATOR_ORG_ID), the run's
 *          Kuwait date with the M-1 mapper revision, the rows read per legacy table, and every
 *          mapped row's legacy id and digest and every issue's rule, legacy id and column, so the
 *          reconciliation a reviewer saw is part of what the write must match.
 *          The date is part of the identity because M-1's minimum-age rule is applied on it, so a
 *          write on another Kuwait day is refused as planMismatch and needs a fresh plan.
 *   write  Refuses unless M4_EXPECTED_PLAN equals the identity it computes now, the target
 *          database's legacy_import_target row says staging with target_id = M4_TARGET_ID
 *          (migration 0652), the operator organization exists there, migration 0656 (after
 *          0653 people snapshots, 0654 staged contacts and 0655) is applied there, the civil ID
 *          key opens the target's provisioned check, and no other writer holds the target. Then it publishes `started`, imports in order (catalogues, companies,
 *          brand links, stores, contacts, people, person contacts) and publishes the outcome. A failure lists the steps
 *          whose results were confirmed and the ones that were not; the first unconfirmed step
 *          may have committed in part.
 *
 *   keycheck  Once per target: seals a fixed, non-personal check value under
 *          M4_CIVIL_ID_ENCRYPTION_KEY into legacy_import_target.civil_key_check (set once), or
 *          confirms the key against it. Reads no legacy data and writes nothing else.
 *
 * Receipts carry the invocation, revision, artifact, refresh, destination, plan identity, status
 * and per-step counts and rule codes; no legacy id or value. The private report also lists
 * legacy ids by rule and stays on the host. Files are written whole (temporary file, rename),
 * mode 600. Errors print fixed codes only.
 * Exit 0 ok, 3 when a write step refused rows or found conflicts, 2 refused before any write,
 * 1 failed.
 *
 * Environment:
 *   M4_INVOCATION          a fresh UUID for this run
 *   M4_OUTPUT_DIR          default /var/lib/legacy-import/m4
 *   M4_LEGACY_MIRROR_URL   mysql://user:pass@host:port/legacy_mirror (read-only account)
 *   M4_REVISION            the 40-character platform commit this importer was built from
 *   M4_ARTIFACT_DIGEST     the runtime digest CI's "Pin the M-4 importer build" step printed for it
 *   M4_TARGET_ID           the staging database's legacy_import_target.target_id
 *   M4_OPERATOR_ORG_ID     the operator organization top-level companies hang under
 *   LEGACY_REFRESH_REPORT  the refresh's last-run.json; the run refuses unless it says ok
 *   LEGACY_REFRESH_LOCK    the refresh's lock file
 *   M4_CONTACT_DIGEST_KEY  canonical base64 of 32 bytes: the HMAC key for staged contact digests
 *                          and verified-address HMACs; the plan identity binds those HMACs only
 * For doccheck only (the read-only legacy bucket credential: GetObject and ListBucket on that bucket):
 *   M4_LEGACY_BUCKET, M4_LEGACY_BUCKET_REGION, M4_LEGACY_BUCKET_ACCESS_KEY_ID, M4_LEGACY_BUCKET_SECRET_ACCESS_KEY
 * For accessdecision: write settings except M4_EXPECTED_PLAN, and:
 *   M4_ACCESS_DECISION, M4_ACCESS_VALUE  one decision key and its reviewed value
 *   M4_ACCESS_DESK_URL, M4_ACCESS_LINEAR_ID  desk comment URL and Linear issue reference
 *   M4_ACCESS_AUTHORIZATION  the one-time token the gateway's authorize page issued for exactly this
 *                          decision, after the operator's fresh sign-in; the recorder is its principal
 * For write only:
 *   M4_EXPECTED_PLAN       the plan identity from the reviewed plan receipt
 *   M4_DATABASE_URL        staging PostgreSQL
 *   M4_IMPORT_ACTOR        sha256 hex recorded as the creator of imported rows
 *   M4_CIVIL_ID_ENCRYPTION_KEY  canonical base64 of 32 bytes: the platform's civil ID key, which
 *                          seals staged civil IDs; must differ from M4_CONTACT_DIGEST_KEY
 */

import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { activateLegacyAccess, importLegacyAccess, readAccessPolicy, recordAccessDecision, type DecisionRequest, type RecordOutcome } from "@studenthub/db/import";
import { CIVIL_KEY_CHECK, civilKeyOpens, linkReportCounts, readLinkReport, type LinkReport, ownerReportCounts, readOwnerReport, type OwnerReport, PostgresCatalogueImportStore, ContactPromotionError, PostgresContactPromotion, type ContactPromotionResult, PostgresContactImportStore, PostgresOrganizationImportStore, PostgresPersonContactImportStore, PostgresPersonSnapshotImportStore, PostgresStoreImportStore, PostgresLegacyPayHistoryStore, personContactDigest } from "@studenthub/db/import";
import { CivilIdVault, PROFILE_PARITY_REVISION } from "@studenthub/profile";
import { ORGANIZATION_PARITY_REVISION } from "@studenthub/organizations";
import { copyCounts, copyLegacyDocuments, M2_DOCUMENT_COPY_REVISION, M2CopyError, selectApproved, type CopyCheckpointStore, type CopyRule, type DocumentStagingStore, type StagingObjects } from "./m2-copy.js";
import { postgresCopyCheckpoints, postgresDocumentStaging, stagingBucket, stagingFingerprint, stagingIdentity } from "./m2-staging.js";
import { DEFAULT_REPORT_PATH as REFRESH_REPORT_PATH, GENERATION, lockPathFrom, MIRROR_GENERATION_TABLE, parseDatabaseUrl } from "./refresh.js";
import { refreshIdentity } from "./twin/cli.js";
import type { RefreshIdentity } from "./twin/report.js";
import type { LegacyReader } from "./twin/journey.js";
import { mirrorReader } from "./twin/staging.js";
import { legacyBucketReader } from "./m2-bucket.js";
import { checkLegacyDocuments, documentCheckCounts, documentSetDigest, M2_DOCUMENT_CHECK_REVISION, type CheckedDocument, type DocumentCheckRule, type LegacyObjectReader } from "./m2-document-check.js";
import { DOCUMENT_COLUMNS, M2_DOCUMENT_MAPPER_REVISION, type DocumentIssueRule } from "./m2-documents.js";
/** The document kinds a promotion record may name. */
const DOC_KINDS = new Set<string>(DOCUMENT_COLUMNS.map(([kind]) => kind));
import { M2InputError, planM2, readM2Sources } from "./m2-run.js";
import { M5_STAFF_REVISION, M5_STAFF_TABLES, M5InputError, planStaffWork, readM5StaffSources, resolveStaff, runStaffWork, staffCandidates, STAFF_MATCH_SQL,
  type StaffMatcher, type StaffUnresolved, type StaffWorkOutcome } from "./m5-staff.js";
import { CANDIDATE_LINK_SQL, M5_CANDIDATE_REVISION, M5_CANDIDATE_TABLES, M5CandidateInputError, STORE_MAP_SQL, candidateLookupIds, checkCandidateDays, planCandidateWork, readM5CandidateSources,
  runCandidateWork, type CandidateDayCounts, type CandidateLinkLookup, type CandidateWorkOutcome, type MappedStore, type StoreLookup } from "./m5-candidate.js";
import { PostgresWorkImportStore, PostgresWorkLegacyHoursTotals } from "@studenthub/db/work";
import { compareLegacyHours, readLegacyHours, type LegacyHoursReport, type StoredHoursTotals } from "../../../packages/work/src/index.js";
import { PostgresLegacyPayTotalsReads } from "@studenthub/db/billing";
import { compareLegacyPayTotals, readLegacyPayTotals, type LegacyPayTotalsReport, type StoredPayTotals } from "@studenthub/billing";
import { PostgresRecruitImportStore } from "@studenthub/db/recruit";
import { PostgresLegacyPayContractStore } from "@studenthub/db/import";
import { contractLookupIds, heldCounts as contractHeldCounts, M5_CONTRACT_REVISION, M5ContractInputError, planPayContracts, readM5ContractSources, reconcileContracts,
  PAY_MODELS, type ContractCurrencies, type ContractPeople } from "./m5-paycontracts.js";
import { bytesDigest, checkCoverage, k6Signed, K6_SIGNERS, decisionCounts, digestOf, disposedContactIds, findingsOfWriteReport, k6Binds, parseDispositionInput, PRINCIPAL_ID, readConfirmation, readRecord,
  DISPOSITION_REVISION, type DispositionConfirmation, type DispositionDecision, type DispositionRecord } from "./m4-dispose.js";
import { readRecruitSources, recruitLookupIds, RecruitRunInputError, RECRUIT_RUN_REVISIONS, RECRUIT_SLICES, runRecruitChain, type RecruitOutcome, type RecruitStore } from "./recruit-run.js";
import { catalogueKey, CATALOGUE_MAP_SQL, type FulltimerCatalogueTable } from "./recruit-fulltimers.js";
import { REQUEST_COMPANY_MAP_SQL } from "./recruit-requests.js";
import { APPLICATION_PERSON_MAP_SQL } from "./recruit-applications.js";
/** The recruit people map, row-locked so a staff unlink or relink waits for the run (design A3). */
export const APPLICATION_PERSON_MAP_SQL_FOR_SHARE = `${APPLICATION_PERSON_MAP_SQL} FOR SHARE`;
const LINK_HOLD_XACT_SQL = "SELECT pg_current_xact_id_if_assigned()::text AS xact";
import { COMPANY_MAP_SQL, M5_PAY_REVISION, M5PayInputError, payHistoryCounts, payLookupIds, planPayHistory, readM5PaySources, reconcilePayHistory,
  type HistoryReconciliation, type PayCompanyMap } from "./m5-pay.js";
import { DocumentPromotionError, LegacyDocumentPromotion, ownablePrincipal, type DocumentPromotionOutcome, type StagedLegacyDocument } from "../../../packages/private-documents/src/legacy-promotion.js";
import { PostgresDocumentPartitions, R2Objects } from "../../../packages/private-documents/src/r2-storage.js";
import type { StagedDocument } from "./m2-copy.js";
import { kuwaitDay, M4_ID_MAPPED, planIdentity, planM4, readM4Sources, receiptSafe, receiptStep, runM4, vanishedFromLegacy, type M4Report, type M4Step, type M4Writers, type MappedLegacyId, type ReceiptStep } from "./m4-run.js";

export const DEFAULT_M4_OUTPUT_DIR = "/var/lib/legacy-import/m4";

/**
 * The two keys the contact step needs, from the operator's environment only. Neither is ever
 * written to a receipt, report, log or process argument.
 */
export interface ContactKeys {
  /** HMAC key for the staged rows' digests and the verified-address HMAC (M4_CONTACT_DIGEST_KEY). */
  readonly digest: Buffer;
  /** The platform's civil ID key (CIVIL_ID_ENCRYPTION_KEY there), write only (M4_CIVIL_ID_ENCRYPTION_KEY). */
  readonly civilId: Buffer | null;
}

/** A 32-byte key given as canonical base64, or null. */
export function keyFrom(raw: string | undefined): Buffer | null {
  if (typeof raw !== "string" || raw === "") return null;
  const key = Buffer.from(raw, "base64");
  return key.length === 32 && key.toString("base64") === raw ? key : null;
}

export function contactKeysFrom(env: NodeJS.ProcessEnv, mode: "plan" | "write"): ContactKeys | null {
  const digest = keyFrom(env.M4_CONTACT_DIGEST_KEY);
  const civilId = keyFrom(env.M4_CIVIL_ID_ENCRYPTION_KEY);
  if (digest === null || (mode === "write" && civilId === null)) return null;
  // Separate keys: a digest must never be computable from the civil ID key or the other way round.
  if (civilId !== null && civilId.equals(digest)) return null;
  return { digest, civilId };
}

export function m4Writers(pool: pg.Pool, actorRef: string, operatorOrgId: string, keys: ContactKeys): M4Writers {
  if (keys.civilId === null) throw new Error("m4.contactKeys");
  const catalogue = new PostgresCatalogueImportStore(pool, actorRef);
  const organizations = new PostgresOrganizationImportStore(pool, ORGANIZATION_PARITY_REVISION, operatorOrgId);
  const stores = new PostgresStoreImportStore(pool, actorRef);
  const contacts = new PostgresContactImportStore(pool, actorRef);
  const people = new PostgresPersonSnapshotImportStore(pool, PROFILE_PARITY_REVISION);
  const personContacts = new PostgresPersonContactImportStore(pool, new CivilIdVault(keys.civilId), keys.digest);
  return {
    catalogue: (_table, items, now) => catalogue.importItems(items, now),
    companies: (rows) => organizations.importOrganizations(rows),
    brandLinks: (rows) => stores.importBrandLinks(rows),
    stores: (rows, now) => stores.importStores(rows, now),
    contacts: (rows, now) => contacts.importContacts(rows, now),
    legacyAccess: (rows, invocation, policy, removed) => importLegacyAccess(pool, rows, invocation, policy, keys.digest, removed),
    people: (rows) => people.importPeople(rows),
    personContacts: (rows) => personContacts.importContacts(rows),
  };
}

/** Our own fixed codes (`m4.read.store`, `m4.report.unsafeRefusal`) pass; anything else, which may quote legacy values, prints as `m4.failed`. */
export function errorCode(error: unknown): string {
  return error instanceof Error && /^m4(?:\.[A-Za-z_]+)+$/.test(error.message) ? error.message : "m4.failed";
}

/** One line per step: counts and rule codes only. */
export function receipt(report: M4Report): string[] {
  return report.steps.map((s) => {
    const rules = Object.entries(s.rules).map(([rule, n]) => `${rule}=${n}`).join(" ");
    const w = s.write;
    const write = w ? ` inserted=${w.inserted}${w.withdrawn === undefined ? "" : ` withdrawn=${w.withdrawn}`} merged=${w.merged} adopted=${w.adopted} unchanged=${w.unchanged} conflicts=${w.conflicts.length} refused=${Object.values(w.refused).reduce((n, ids) => n + ids.length, 0)}` : "";
    return `${s.step} legacy=${s.legacy} mapped=${s.mapped}${write}${rules ? ` ${rules}` : ""}`;
  });
}

export interface M4Receipt {
  readonly schemaVersion: 2;
  readonly invocation: string;
  readonly kind: "plan" | "write" | "keycheck" | "promote" | "linkreport" | "ownerreport" | "doccheck" | "doccopy" | "docpromote" | "staffwork" | "candidatework" | "payhistory" | "paycontracts" | "recruit" | "dispose" | "accessdecision" | "accessstatus";
  readonly status: "ok" | "started" | "refused_rows" | "incomplete" | "failed" | "refused";
  /**
   * Legacy access for an `ok` write (0417). `activated`: the handoff row names this write. `pending` (published just
   * before the activation) and `unknown` (the activation or its receipt failed): unknown until reconciled with
   * `m4 accessstatus`, which reads the durable handoff row, the authority, and never replays the write.
   * `superseded`: a later write replaced it, so it can never be activated. An `ok` write receipt is never "off".
   */
  readonly access?: "activated" | "pending" | "unknown" | "superseded";
  /** For `accessstatus`: the write whose access was reconciled. */
  readonly accessWrite?: string;
  readonly at: string;
  /** Set once the run got as far as computing them. */
  readonly revision?: string;
  readonly artifact?: string;
  readonly refresh?: RefreshIdentity;
  readonly target?: string;
  readonly operator?: string;
  /** For `accessdecision`: the row it recorded, its recorder (the authorized principal) and the authorization used. */
  readonly decision?: { readonly revision: string; readonly recorder: string; readonly authorization: string };
  /** The run's Kuwait date; the plan identity binds it (M-1's age rule). */
  readonly today?: string;
  /**
   * For `doccheck`: the mirror generation the run verified (refresh report and the mirror's own
   * marker agree), bound only after every equality check. Absent when the result is diagnostic.
   */
  readonly mirror?: { readonly generation: string };
  readonly plan?: string;
  /** Steps whose results were confirmed, in order. */
  readonly steps: readonly ReceiptStep[];
  /** For a failed write: the steps not confirmed; the first may have committed in part. */
  readonly unconfirmed?: readonly string[];
  /**
   * For a completed `write`: per id-mapped step, how many rows earlier runs imported that this run's legacy read no
   * longer has (hard-deleted in legacy). Counts only; the legacy ids are in the private report. Any makes the run
   * incomplete (exit 3): the platform rows are kept and each needs an operator disposition.
   */
  readonly vanished?: Readonly<Record<string, number>>;
  /**
   * For a completed `write`, per step: how many rows earlier runs wrote that this
   * run's plan no longer writes, although legacy may still have the row. `brand_company`: a brand link in the id map
   * whose brand legacy no longer links to a company (company cleared, or the brand deleted). `candidate_contact`: a
   * staged person contact row (legacy_candidate_contacts) whose candidate legacy cleared every contact value of,
   * archived or deleted; promotion would refuse it as `stagedInput`. Counts only; the legacy ids are in the private
   * report. `company_contact`: a company contact an earlier run imported whose legacy link is still there but is no
   * longer a contact (legacy now marks it a member, `allow_access` 1, or its access is unknown, null or any other
   * value), so this plan no longer writes it; a link legacy deleted is `vanished.company_contact` instead, never both.
   * `legacy_access`: a source under a claimed or assigned record changed, so its grant must be reviewed.
   * Any makes the run incomplete (exit 3): the rows are kept and each needs an operator disposition.
   */
  readonly stale?: Readonly<Record<"brand_company" | "candidate_contact" | "company_contact" | "legacy_access", number>>;
  /** Effective at the start of this write. Planning never opens the target. */
  readonly accessPolicy?: "offer" | "staffOnly";
  /** For a refused or failed run: the fixed code. */
  readonly code?: string;
  /** For `promote`: counts only, never a principal or legacy id. */
  readonly promotion?: PromotionCounts;
  /**
   * For a `promote` that walked to its end: earlier contact promotions that still hold a promoted value while their legacy
   * candidate is linked to another person now (`moved`) or to nobody (`unlinked`). Counts only (M-7 dispositions v2, A1).
   */
  readonly contactsSincePromoted?: { readonly moved: number; readonly unlinked: number };
  /**
   * For `write`: the staged contact set the plan writes (contactSetDigest over every planned
   * candidate_contact row's legacy id and keyed digest) and the digest key's fingerprint. A
   * `promote` requires both to match: the staged table holds exactly that set, under that key.
   */
  readonly contacts?: string;
  readonly digestKey?: string;
  /** For `promote`: the accepted write invocation it consumed. For `dispose`: the incomplete write it covers. */
  readonly acceptedWrite?: string;
  /**
   * For `dispose` (record or confirm) and a gated `promote` (M-7): how many findings the disposition covers, its
   * decisions as counts, and the record's digest; for `promote` also the K-6 binding's digest. Never an id.
   */
  readonly disposition?: { readonly step: "record" | "confirm" | "promote"; readonly findings: number;
    readonly decisions: Readonly<Record<DispositionDecision, number>>; readonly digest: string; readonly k6?: string };
  /** For `linkreport`: totals and counts per rule only; the ids are in the private report. */
  readonly links?: ReturnType<typeof linkReportCounts>;
  /** For `ownerreport`: imported totals and counts per rule only; the legacy ids are in the private report. */
  readonly owners?: ReturnType<typeof ownerReportCounts>;
  /** For `doccheck`: counts only and the checked set's digest; ids, kinds and hashes are in the private report. */
  readonly documents?: DocCheckCounts;
  /** For `doccopy`: the accepted doccheck it consumed. */
  readonly acceptedDoccheck?: string;
  /** For `doccopy`: an opaque fingerprint of the staging account and bucket it wrote to. */
  readonly staging?: string;
  /** For `doccopy`: counts per outcome, the staged set's digest and whether every approved document was handled. */
  readonly copy?: DocCopyCounts;
  /** For `docpromote`: the accepted doccopy it consumed. */
  readonly acceptedCopy?: string;
  /** For `docpromote`: an opaque fingerprint of the destination account, bucket and organization it promoted into. */
  readonly promotionDestination?: string;
  /** For `docpromote`: counts per outcome only, never a principal or legacy id. */
  readonly docPromotion?: DocPromotionCounts;
  /** For `staffwork` (M-5): staff resolution counts per reason, and per table counts per code only. */
  readonly staffWork?: StaffWorkCounts;
  /** For `candidatework` (M-5): people and store lookup counts, and per table counts per code only. */
  readonly candidateWork?: CandidateWorkCounts;
  /** For `payhistory` (M-5): lookup, plan, write and reconciliation counts per code only. */
  readonly payHistory?: PayHistoryCounts;
  readonly payContracts?: PayContractCounts;
  /** For `recruit` (M-5): lookup counts, and per slice plan, write and reconciliation counts per code only. */
  readonly recruit?: RecruitCounts;
}

/**
 * What `recruit` publishes: counts and codes only, never a legacy ref, uuid, principal, organization,
 * name or time. Refs per slice and code are in the private report.
 */
export interface RecruitCounts {
  readonly lookups: {
    readonly companies: { readonly looked: number; readonly mapped: number };
    readonly people: { readonly looked: number; readonly mapped: number };
    readonly catalogue: { readonly looked: number; readonly mapped: number };
    /** Every legacy staff row is resolved by the M-5 rule; `referenced` counts the ids requests and stories name. */
    readonly staff: { readonly rows: number; readonly resolved: number; readonly unresolved: Readonly<Partial<Record<StaffUnresolved, number>>>;
      readonly referenced: number; readonly referencedResolved: number };
  };
  readonly slices: RecruitOutcome["slices"];
  readonly unaccounted: RecruitOutcome["unaccounted"];
  readonly evaluationsHeld: number;
  readonly stories: RecruitOutcome["stories"];
  readonly complete: boolean;
  readonly clean: boolean;
}

/**
 * What `payhistory` publishes: counts per code only, never a legacy ref, principal, amount or date.
 * Refs, digests and sums are in the private report.
 */
/** The `paycontracts` receipt: counts and codes only. */
export interface PayContractCounts {
  readonly lookups: { readonly candidates: { readonly looked: number; readonly resolved: number }; readonly companies: { readonly looked: number; readonly mapped: number };
    readonly stores: { readonly looked: number; readonly mapped: number }; readonly currencies: { readonly looked: number; readonly mapped: number } };
  /** Per legacy type: legacy rows, not deleted, active on the run date by the weekly job's rule, planned and held. */
  readonly byType: Readonly<Record<string, { readonly legacy: number; readonly notDeleted: number; readonly activeToday: number; readonly planned: number; readonly held: number }>>;
  readonly held: Readonly<Record<string, number>>;
  readonly autoGenerateIgnored: number;
  readonly unexplained: number;
  readonly write: { readonly inserted: number; readonly unchanged: number; readonly conflicts: number; readonly refused: Readonly<Record<string, number>> };
  readonly reconciliation: { readonly missing: number; readonly changed: number; readonly vanished: number; readonly heldButStored: number; readonly storeMatchesPlan: boolean };
  readonly complete: boolean;
  readonly clean: boolean;
}

export interface PayHistoryCounts {
  readonly lookups: {
    readonly candidates: { readonly looked: number; readonly linked: number };
    readonly stores: { readonly looked: number; readonly mapped: number };
    readonly companies: { readonly looked: number; readonly mapped: number };
  };
  readonly plan: ReturnType<typeof payHistoryCounts>;
  readonly write: { readonly inserted: number; readonly unchanged: number; readonly conflicts: number; readonly refused: Readonly<Record<string, number>> };
  readonly reconciliation: {
    readonly transfers: Readonly<Record<"missing" | "extra" | "changed" | "duplicated" | "childrenDiffer", number>>;
    readonly lines: Readonly<Record<"missing" | "extra" | "changed" | "duplicated" | "badAmount" | "amountDiffers" | "settlementDiffers" | "groupingDiffers", number>>;
    readonly totalsAgree: boolean;
    readonly storeMatchesPlan: boolean;
    readonly sourceComplete: boolean;
  };
  /**
   * The read model's totals against an independent reading of legacy's own rows (compareLegacyPayTotals), per legacy
   * company, period and status: keys compared and matching, transfers per named gap reason, keys unexplained or
   * unreadable, and whether it is clean. Never a key, id or amount.
   */
  readonly legacyTotals: {
    readonly keys: number;
    readonly matching: number;
    readonly gaps: Readonly<Record<string, number>>;
    readonly unexplained: number;
    readonly unreadable: number;
    readonly excluded: { readonly transfers: number; readonly lines: number };
    readonly orphanLines: number;
    readonly unusable: { readonly transfers: number; readonly lines: number };
    readonly clean: boolean;
  };
  /** The store holds exactly this plan, the write refused nothing and met no conflict, and legacy's totals leave nothing unexplained or unreadable. */
  readonly complete: boolean;
  /** Complete, the plan covers the whole source (nothing held or unaccounted), and the totals comparison is clean. */
  readonly clean: boolean;
}

/** What `candidatework` publishes: counts only, never a legacy ref, principal, time or place. */
export interface CandidateWorkCounts {
  readonly candidates: { readonly looked: number; readonly linked: number; readonly people: number; readonly unplaced: number; readonly unplacedUnlinked: number };
  readonly stores: { readonly looked: number; readonly mapped: number };
  readonly tables: CandidateWorkOutcome["tables"];
  /** The day totals check against legacy `candidate_working_date`: days compared and not, drift per field. */
  readonly days: CandidateDayCounts;
  /**
   * The imported sessions' totals against an independent reading of legacy's own hour rows (compareLegacyHours), per
   * legacy candidate, store, Kuwait month and status: keys compared and matching, rows per named gap or adjustment,
   * keys unexplained or unreadable, and whether it is clean. Never a key, id or time.
   */
  readonly legacyTotals: {
    readonly keys: number;
    readonly matching: number;
    readonly gaps: Readonly<Record<string, number>>;
    readonly unexplained: number;
    readonly unreadable: number;
    readonly unusable: number;
    readonly clean: boolean;
  };
  /** Every table strictly clean and the totals comparison clean. */
  readonly clean: boolean;
  /** Nothing unexplained: no table has a missing, extra or held row, and legacy's totals leave nothing unexplained or unreadable. */
  readonly complete: boolean;
}

/** What `staffwork` publishes: counts only, never a legacy ref, principal, address or time. */
export interface StaffWorkCounts {
  readonly staff: { readonly rows: number; readonly resolved: number; readonly unresolved: Readonly<Partial<Record<StaffUnresolved, number>>> };
  readonly tables: StaffWorkOutcome["tables"];
  readonly clean: boolean;
  readonly complete: boolean;
}

/** Outcomes of one `docpromote` run. Terminal ones are recorded in legacy_document_promotions. */
export type DocPromotionRule = DocumentPromotionOutcome | "stagingUnreadable"
  /** The staged file is already promoted to another legacy candidate or another person (its bytes or its candidate's link moved): held, never promoted to a second person. */
  | "promotedElsewhere";
export interface DocPromotionCounts {
  /** Documents in the accepted copy (the selected set). */
  readonly selected: number;
  /** (person, kind) pairs this run handled. */
  readonly handled: number;
  readonly rules: Readonly<Record<DocPromotionRule, number>>;
  /** The staged set the run promoted from (equals the accepted copy's staged digest). */
  readonly staged: string;
  /** True when the walk reached the end and nothing it met is left to try again. */
  readonly complete: boolean;
  /** True when the walk stopped at M4_DOCPROMOTE_MAX_DOCS or M4_DOCPROMOTE_MAX_MS. */
  readonly bounded: boolean;
  /**
   * M-7: documents an earlier run promoted that this accepted selection no longer has as promoted. `changed`: legacy
   * now holds other bytes for that (legacy id, kind); `gone`: it is no longer selected (cleared, missing, refused or its
   * person gone). `moved`: no longer selected for that legacy id, and the same file is now selected under another legacy
   * id (legacy moved it to someone else; that promotion is held as `promotedElsewhere`). Counts only, read once the walk
   * ended; the private report names them. The promoted copy is kept.
   */
  readonly sincePromoted?: { readonly changed: number; readonly gone: number; readonly moved: number; readonly unlinked: number };
}

export interface DocCopyCounts {
  /** Approved documents in the accepted doccheck. */
  readonly approved: number;
  /** Documents this run handled. */
  readonly handled: number;
  /** Approved bytes this run handled against M4_DOCCOPY_MAX_APPROVED_BYTES. */
  readonly approvedBytes: number;
  /** Rule counts over the checkpoint. */
  readonly rules: Readonly<Record<CopyRule, number>>;
  /** How the run started: no checkpoint, an untrusted one (no credit), or resumed, from which canonical index to which. */
  readonly checkpoint: { readonly credit: "none" | "untrusted" | "resumed"; readonly from: number; readonly next: number };
  /** documentSetDigest over the documents the checkpoint verified; equals the accepted set only when all verified. */
  readonly staged: string;
  /** Whether staged equals the accepted doccheck's documents.set. */
  readonly matchesAccepted: boolean;
  readonly complete: boolean;
  /** Objects under this generation that no approved document accounts for ((legacy id, kind) pairs in the private report). */
  readonly orphans: number;
  /** True when the orphan scan stopped at its page bound before the last page. */
  readonly orphansTruncated: boolean;
}

export interface DocCheckCounts {
  /** Candidate rows read (the whole table, counted before and after). */
  readonly candidates: number;
  /** Documents the mapper names for imported people. */
  readonly mapped: number;
  readonly checked: number;
  readonly bytes: number;
  readonly rules: Readonly<Record<DocumentIssueRule | DocumentCheckRule, number>>;
  /** documentSetDigest over the checked documents: what a copy step must find again. */
  readonly set: string;
  /**
   * Present (true) when the refresh report predates mirror provenance (server, schema, generation,
   * lock and counts), so this run could not prove it read the copy the report describes.
   * Diagnostic only: never authorizes a copy.
   */
  readonly diagnostic?: true;
}

/** The mirror's own identity, read through the same reader as the sources. */
export const MIRROR_IDENTITY_SQL = "SELECT JSON_OBJECT('id', @@server_uuid, 'schema', DATABASE(), "
  + `'generation', (SELECT MAX(generation) FROM \`${MIRROR_GENERATION_TABLE}\`), 'markers', (SELECT COUNT(*) FROM \`${MIRROR_GENERATION_TABLE}\`))`;

/** What an ok refresh report says about the copy it made; undefined when the report predates it. */
export function refreshProvenance(last: unknown): { serverId: string; schema: string; generation: string; lock: string; candidates: number } | undefined {
  if (!last || typeof last !== "object") return undefined;
  const r = last as { mirror?: { serverId?: unknown; schema?: unknown; generation?: unknown }; lock?: unknown; tables?: Record<string, unknown> };
  const { serverId, schema, generation } = r.mirror ?? {};
  const candidates = r.tables?.candidate;
  if (typeof serverId !== "string" || !serverId || typeof schema !== "string" || !schema
    || typeof generation !== "string" || !GENERATION.test(generation) || typeof r.lock !== "string" || !r.lock
    || !Number.isSafeInteger(candidates) || (candidates as number) < 0) return undefined;
  return { serverId, schema, generation, lock: r.lock, candidates: candidates as number };
}

export { documentSetDigest };

/**
 * A digest of a staged contact set: sha256 over its (legacy id, keyed row digest) pairs, sorted
 * by id. No value and no key; the same function reads the plan (write) and the table (promote).
 */
export function contactSetDigest(pairs: readonly (readonly [string, string])[]): string {
  const sorted = [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(["m4-contact-set-v1", sorted])).digest("hex");
}

/** A non-secret fingerprint of the contact digest key: an HMAC of a fixed label under it. */
export function digestKeyFingerprint(key: Buffer): string {
  return createHmac("sha256", key).update("m4-contact-digest-key-check-v1").digest("hex");
}

/** What a `promote` run did, as counts per outcome; the per-principal record is in the database. */
export interface PromotionCounts {
  promoted: number;
  skipped: Record<string, number>;
  phone: Record<string, number>;
  handle: Record<string, number>;
  civilId: Record<string, number>;
  email: Record<string, number>;
}

/** Adds one promotion result to the counts. */
export function countPromotion(counts: PromotionCounts, result: ContactPromotionResult): void {
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  if (result.kind === "skipped") { bump(counts.skipped, result.reason); return; }
  counts.promoted++;
  bump(counts.phone, result.outcomes.phone);
  bump(counts.handle, result.outcomes.handle);
  bump(counts.civilId, result.outcomes.civilId);
  bump(counts.email, result.outcomes.email);
}

/** The promotion step, on the writer session. */
export interface ContactPromoter {
  /** Pending principals in id order, strictly after `after` when given. */
  pending(limit: number, after?: string): Promise<readonly string[]>;
  promote(principalId: string): Promise<ContactPromotionResult>;
}

/**
 * Whether a write invocation passed: its own terminal receipt says ok for the expected plan and
 * that invocation exited 0. The Hermes card applies exactly this; nothing else counts as a pass.
 */
export function acceptWrite(receiptJson: unknown, invocation: string, expectedPlan: string, exitCode: number | null): boolean {
  if (exitCode !== 0 || !receiptJson || typeof receiptJson !== "object") return false;
  const r = receiptJson as Partial<M4Receipt>;
  return r.schemaVersion === 2 && r.kind === "write" && r.invocation === invocation && r.status === "ok" && r.plan === expectedPlan;
}

/** A write receipt whose legacy access is settled: not `pending` or `unknown` (0417), and no failure code. */
export function accessSettled(write: Partial<M4Receipt>): boolean {
  return write.code === undefined && write.access !== "pending" && write.access !== "unknown";
}

/** Writes the whole file or nothing: a temporary file beside it, mode 600, then a rename. */
export function writeWhole(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Claims an invocation name: true only for the first claimant. */
export function claimInvocation(dir: string, invocation: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { closeSync(openSync(path.join(dir, `${invocation}.claim`), "wx", 0o600)); return true; } catch { return false; }
}

export type SharedLock = { readonly held: true; readonly release: () => void } | { readonly held: false };

/** The refresh's lock, shared and without waiting: the refresh takes it exclusively. Kept until release. */
export function acquireSharedLock(lockPath: string): Promise<SharedLock> {
  return new Promise((resolve) => {
    let fd: number;
    try { fd = openSync(lockPath, "r"); } catch { return resolve({ held: false }); }
    let settled = false;
    const settle = (held: boolean) => {
      if (settled) return;
      settled = true;
      if (!held) { closeSync(fd); return resolve({ held: false }); }
      resolve({ held: true, release: () => closeSync(fd) });
    };
    const helper = spawn("flock", ["--shared", "--nonblock", "3"], { env: { PATH: process.env.PATH, LANG: "C" }, stdio: ["ignore", "ignore", "ignore", fd] });
    helper.on("error", () => settle(false));
    helper.on("close", (code) => settle(code === 0));
  });
}

/** What the running build can prove about itself. */
export interface Provenance {
  /** The checkout's HEAD commit, or null when it is not a git checkout. */
  readonly head: string | null;
  /** No tracked file differs from HEAD. */
  readonly clean: boolean;
  /** The installed runtime digest the launcher computed, or null when the runtime is incomplete. */
  readonly artifact: string | null;
}


export interface WriteTarget {
  /** The legacy_import_target row, or null when the database has none or cannot be read. */
  marker(): Promise<{ readonly environment: string; readonly targetId: string } | null>;
  /** Whether the operator organization exists in this database. */
  hasOperator(orgId: string): Promise<boolean>;
  /** Whether every table the write needs is migrated (M4_REQUIRED_MIGRATION applied, its table present). */
  schemaReady(): Promise<boolean>;
  /** Whether the latest-write stamp (M4_LAST_WRITE_MIGRATION applied, its table present) is migrated; `write` needs it, `keycheck` does not. */
  lastWriteReady(): Promise<boolean>;
  accessReady(): Promise<boolean>;
  /**
   * Whether this civil ID key opens the target's provisioned check value (migration 0656):
   * "missing" when none is provisioned, "mismatch" when the key does not open it.
   */
  civilKey(key: Buffer): Promise<"ok" | "missing" | "mismatch">;
  /**
   * The `keycheck` step: provisions the check value under this key when the staging marker has
   * none (set once), else checks the key against it. Never replaces a provisioned value.
   */
  provisionCivilKeyCheck(key: Buffer, targetId: string): Promise<"set" | "ok" | "mismatch">;
  /** Takes the one-writer lock for this database without waiting; held until close. */
  claimWriter(): Promise<boolean>;
  /** Writers bound to the lock-holding session; only after claimWriter. */
  writers(): M4Writers;
  accessPolicy(): Promise<"offer" | "staffOnly">;
  /**
   * Records one decision from its one-time authorization on the writer session (migration 0416): the authorization
   * names the recorder, and must match this decision, this target and operator organization exactly.
   */
  recordDecision(token: string, request: DecisionRequest, operatorOrgId: string): Promise<RecordOutcome>;
  /** Whether the promotion schema is migrated (M4_PROMOTE_REQUIRED_MIGRATION applied, its table present). */
  promotionReady(): Promise<boolean>;
  /**
   * The promotion step bound to the lock-holding session; only after claimWriter. `exclude`: legacy candidate ids
   * under a confirmed M-7 disposition, never promoted (left out of pending, and skipped as `disposed` if asked).
   */
  promoter(exclude?: readonly string[]): ContactPromoter;
  /**
   * contactSetDigest over every staged legacy_candidate_contacts row, read on the writer session; with `exclude`,
   * over every row except those legacy candidate ids (the gated promotion's comparison).
   */
  stagedContacts(exclude?: readonly string[]): Promise<string>;
  /**
   * Whether every one of these distinct principals is an operator who may record or confirm an M-7 disposition: it
   * exists, its current address is OIDC-verified, and it holds an admin grant on the operator organization. One
   * statement, so all of them are judged on one snapshot. Read on the writer session once claimed, else on the pool.
   */
  operatorAdmins(principalIds: readonly string[], orgId: string): Promise<boolean>;
  /** The legacy candidate id of every staged legacy_candidate_contacts row, read on the writer session. */
  stagedContactIds(): Promise<readonly string[]>;
  /**
   * Stamps the latest write (0665) on the lock-holding session: "started" replaces any earlier write's row; a final
   * status is set only on this invocation's own started row, and throws when there is none.
   */
  recordWrite(invocation: string, status: "started" | "ok" | "incomplete" | "refused_rows"): Promise<void>;
  /**
   * The legacy access activation point (0417), on the lock-holding session, after the `ok` receipt is published:
   * throws unless this invocation is the latest write, is `ok`, and reconciled legacy access.
   */
  activateAccess(invocation: string): Promise<void>;
  /** The durable handoff row (0417) and the latest write stamp, read under the writer lock. */
  accessHandoff(): Promise<{ reconciled: string | null; activated: string | null }>;
  /** The latest write's invocation and status (0665), on the lock-holding session, or null when none ran. */
  lastWrite(): Promise<{ readonly invocation: string; readonly status: string } | null>;
  /** Every id map row of the given legacy tables, on the lock-holding session; only after claimWriter. */
  mappedLegacyIds(tables: readonly string[]): Promise<readonly MappedLegacyId[]>;
  /** Whether the link report's tables are migrated (LINK_REPORT_READY_SQL). */
  linkReportReady(): Promise<boolean>;
  /** The M-3 link report, read in one read-only snapshot; needs no writer lock. */
  linkReport(): Promise<LinkReport>;
  /** Whether the no-owner report's tables are migrated (OWNER_REPORT_READY_SQL). */
  ownerReportReady(): Promise<boolean>;
  /** The no-owner report, read in one read-only snapshot; needs no writer lock. */
  ownerReport(): Promise<OwnerReport>;
  /** Whether the document staging schema is migrated (M4_DOCCOPY_REQUIRED_MIGRATION applied, its table present). */
  documentsReady(): Promise<boolean>;
  /** The staging document account and bucket recorded on the staging marker row, or null when none is recorded. */
  documentBucket(): Promise<{ readonly account: string; readonly bucket: string } | null>;
  /** The staging table bound to the lock-holding session; only after claimWriter. */
  documentStaging(): DocumentStagingStore;
  /** The copy's checkpoint table on the same session; only after claimWriter. */
  copyCheckpoints(): CopyCheckpointStore;
  /** Whether the promotion record (0662) and the per-owner document store (0661, authoritative) are migrated. */
  docPromotionReady(): Promise<boolean>;
  /** The promotion destination recorded on the staging marker row (0662), or null when none is recorded. */
  promotionDestination(): Promise<PromotionDestination | null>;
  /** Every staged row of one generation, read on the writer session; only after claimWriter. */
  stagedGeneration(generation: string): Promise<readonly StagedDocument[]>;
  /**
   * Linked (person, staged document) pairs of one generation with no promotion record, in
   * (principal, kind) C order strictly after `after`, at most `limit`; on the writer session.
   */
  pendingDocPromotions(generation: string, limit: number, after?: { readonly principalId: string; readonly kind: string }): Promise<readonly PendingDocPromotion[]>;
  /** Every document an earlier run promoted (outcome promoted): legacy id, kind and the promoted bytes' sha256; on the writer session. */
  /** Every promoted document, with the person its legacy candidate is linked to now (`linkedTo`, null when unlinked). */
  /**
   * Every contact promotion that holds a promoted value, with the person its legacy candidate is linked to now
   * (`linkedTo`, null when unlinked). Read on the writer session.
   */
  promotedContacts(): Promise<readonly { readonly principalId: string; readonly legacyId: string; readonly linkedTo: string | null }[]>;
  promotedDocuments(): Promise<readonly { readonly principalId: string; readonly legacyId: string; readonly kind: string; readonly sha256: string; readonly linkedTo?: string | null }[]>;
  /** Re-checks, on the lock session itself, that it is alive and still holds the lock. */
  stillHeld(): Promise<boolean>;
  /** Whether the M-5 staff tables (0505, 0506, 0508, 0509) and the address key (0658) are migrated. */
  staffWorkReady(): Promise<boolean>;
  /** Matches legacy staff addresses to principals by the one address key; ids and flags come back. */
  staffMatcher(): StaffMatcher;
  /**
   * The work lane's import store on the lock-holding session; only after claimWriter. `links` is the candidatework
   * run's people map, rechecked per person inside each candidate write; the staff imports pass none.
   */
  workImport(links?: ReadonlyMap<string, string>): Pick<PostgresWorkImportStore, "importStandupQuestions" | "importStaffSessions" | "importStandupAnswers" | "importStaffHours" | "reconcileStaffImport"
    | "importPlacements" | "importSessions" | "importDecisions" | "reconcileCandidateImport" | "candidateSessionTotals">;
  /** Whether the work tables and import digests (0500 to 0504), the account links (0215) and the id maps (0650) are migrated. */
  candidateWorkReady(): Promise<boolean>;
  /** Legacy candidate ids to the principals that linked them; ids only. */
  candidateLinks(): CandidateLinkLookup;
  /** Legacy store ids to the platform store and its organization, through the M-4 id map. */
  storeMap(): StoreLookup;
  /** Whether the pay history read model (0664), the account links (0215), stores (0202) and id maps (0650) are migrated. */
  payHistoryReady(): Promise<boolean>;
  /** Legacy company ids to the platform organization, through the M-4 organization map. */
  companyMap(): (ids: readonly string[]) => Promise<PayCompanyMap>;
  /** The legacy pay history read model on the lock-holding session; only after claimWriter. */
  payHistory(): Pick<PostgresLegacyPayHistoryStore, "importTransfers" | "stored">;
  /** Whether pay contracts (0182), account links (0215), id maps (0650), stores (0202) and held people (0422) are migrated. */
  payContractsReady(): Promise<boolean>;
  /** Legacy candidate ids to their person: the live link, else the held person (CONTRACT_PEOPLE_SQL); ids only. */
  contractPeople(): (ids: readonly string[]) => Promise<ContractPeople>;
  /** Currency codes to the active catalogue currency item. */
  currencyMap(): (codes: readonly string[]) => Promise<ContractCurrencies>;
  /** The pay contract import store on the lock-holding session; only after claimWriter. */
  payContracts(): Pick<PostgresLegacyPayContractStore, "importContracts" | "stored">;
  /** The read model's totals per legacy company, period and status (PostgresLegacyPayTotalsReads), on the lock-holding session; only after claimWriter. */
  payHistoryTotals(): () => Promise<readonly StoredPayTotals[]>;
  /** The imported work sessions' totals per legacy candidate, store, month and status (PostgresWorkLegacyHoursTotals), on the lock-holding session; only after claimWriter. */
  candidateWorkTotals(): () => Promise<readonly StoredHoursTotals[]>;
  /** Whether the recruit tables, their import keys, ticks, stories, id maps and the address key are migrated (RECRUIT_READY_SQL). */
  recruitReady(): Promise<boolean>;
  /** The organization (M-4), person (M-1) and catalogue (M-4) id maps. */
  recruitMaps(): RecruitMaps;
  /** The recruit import store on the lock-holding session; only after claimWriter. */
  /** The recruit store on the writer session; `links` is the run's people map, rechecked per person inside each write. */
  recruitImport(links: ReadonlyMap<string, string>): RecruitStore;
  /** Whether the lock session was lost or broken at any point. Once true, stays true. */
  lost(): boolean;
  /** Releases the writer lock and the connections. */
  close(): Promise<void>;
}

/**
 * The newest migration a write needs: the civil ID key check (0656, after the people snapshot
 * table 0653, the contact table 0654 and its verified-address column 0655). Checked before
 * `started`, so a target that lacks it refuses before any step instead of failing at the last
 * steps after the others committed.
 */
export const M4_REQUIRED_MIGRATION = "0656_legacy_import_civil_key_check";
/**
 * M-7 disposition operators, all judged in one statement (one snapshot): true only when every distinct id in $1 is a
 * principal whose current address has an OIDC verification (the access lane's principal_email_verifications, keyed by
 * principal_email_key) and that holds an admin grant on the operator organization $2.
 */
export const OPERATOR_ADMIN_SQL = `SELECT count(*) = cardinality($1::text[]) AS ok FROM principals p
  WHERE p.id = ANY($1::text[])
    AND EXISTS (SELECT 1 FROM principal_email_verifications v
      WHERE v.principal_id = p.id AND v.email = principal_email_key(p.email) AND v.verified AND v.source = 'oidc')
    AND EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = p.id AND g.org_id = $2 AND g.role = 'admin')`;
/** The latest-write stamp (0665) that `write` sets and `promote` checks. */
export const M4_LAST_WRITE_MIGRATION = "0665_legacy_import_last_write";
/**
 * `m4 accessdecision` records a decision only from a one-time authorization (migration 0416, design
 * docs/parity/access/legacy-access-recorder-design.md). It stays pinned off (`refused.decisionUnpinned`)
 * until a separate enablement PR, after a staging run shows the issuer returns auth_time for max_age.
 * Until then no claim policy other than staffOnly and no member role can be recorded, so no legacy
 * grant is written.
 */
export const ACCESS_DECISIONS_ENABLED: boolean = false;

export const M4_ACCESS_REQUIRED_MIGRATION = "0419_legacy_access_signoff_lock";
export const ACCESS_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_ACCESS_REQUIRED_MIGRATION}')
  AND to_regclass('public.legacy_access_current') IS NOT NULL
  AND to_regclass('public.legacy_access_offers') IS NOT NULL
  AND to_regclass('public.legacy_access_review') IS NOT NULL
  AND to_regclass('public.legacy_access_key') IS NOT NULL
  AND to_regclass('public.legacy_access_decisions') IS NOT NULL
  AND to_regclass('public.legacy_access_decision_authorizations') IS NOT NULL AS ready`;
/** The legacy access handoff (0417), checked beside ACCESS_READY_SQL: without it the write refuses `schema`. */
export const M4_ACCESS_HANDOFF_MIGRATION = "0417_legacy_access_handoff";
export const ACCESS_HANDOFF_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_ACCESS_HANDOFF_MIGRATION}')
  AND to_regclass('public.legacy_access_handoff') IS NOT NULL AS ready`;
export const SCHEMA_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_REQUIRED_MIGRATION}')
  AND to_regclass('public.legacy_candidate_snapshots') IS NOT NULL
  AND to_regclass('public.legacy_candidate_contacts') IS NOT NULL AS ready`;
/** What `write` needs beyond SCHEMA_READY_SQL: the latest-write stamp (0665). `keycheck` does not need it. */
export const LAST_WRITE_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_LAST_WRITE_MIGRATION}')
  AND to_regclass('public.legacy_import_last_write') IS NOT NULL AS ready`;

/**
 * The newest migration `promote` needs: 0659 (after the promotion record 0657 and the shared ASCII
 * address key 0658). Without it the promotion would decide addresses by the old rule.
 */
export const M4_PROMOTE_REQUIRED_MIGRATION = "0659_drop_principal_email_rekey";
/** The newest migration `doccopy` needs: the staging table and the target's document bucket (0660). */
export const M4_DOCCOPY_REQUIRED_MIGRATION = "0660_legacy_candidate_documents";
/**
 * `ownerreport` (legacy access, before-enable item 5): the imported companies and stores nobody can run once
 * the write and the legacy access step are done (readOwnerReport): a company with no org-owner or recruiter
 * grant (its own, or a subtree grant above it), no open unexpired company offer and no open or assigned staff
 * item; a store with no live store manager grant, no open unexpired store offer and no open or assigned store
 * item; and those stores whose company is ownerless too. It reads the target only, in one read-only snapshot,
 * takes no lock and writes nothing to the database. The private report holds legacy company and store ids by
 * rule; the receipt holds totals and counts per rule only. Exit 0 when the report was written (ownerless
 * companies are findings for staff, not a failure), 2 when refused, 1 when the read failed (`m4.owner.reportFailed`).
 */
async function ownerReport(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, owners?: M4Receipt["owners"]) => void,
  track: (target: WriteTarget) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  if (!UUID.test(targetId)) return refuse("destination");
  if (!env.M4_DATABASE_URL) return refuse("writeConfig");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const bound = { revision, artifact, target: targetId };
  bind(bound);
  const target = deps.target(env);
  track(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.ownerReportReady()) return refuse("schema");
  let report: OwnerReport;
  try { report = await target.ownerReport(); } catch {
    deps.error("m4: m4.owner.reportFailed");
    try { publish("failed", "m4.owner.reportFailed"); } catch { /* the exit code still says failed */ }
    return 1;
  }
  const counts = ownerReportCounts(report);
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "ownerreport", at: deps.now().toISOString(), ...bound, ...report });
  bind(bound, counts);
  publish("ok");
  deps.log(`owners companies=${counts.imported.companies} stores=${counts.imported.stores} ${Object.entries(counts.rules).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  deps.log(`m4 ownerreport ok invocation=${env.M4_INVOCATION} target=${targetId} revision=${revision} artifact=${artifact}`);
  return 0;
}

export const DOCUMENTS_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_DOCCOPY_REQUIRED_MIGRATION}')
  AND to_regclass('public.legacy_candidate_documents') IS NOT NULL AS ready`;
export const PROMOTION_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_PROMOTE_REQUIRED_MIGRATION}')
  AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_LAST_WRITE_MIGRATION}')
  AND to_regclass('public.legacy_contact_promotions') IS NOT NULL
  AND to_regclass('public.legacy_import_last_write') IS NOT NULL
  AND to_regprocedure('public.principal_email_key(text)') IS NOT NULL AS ready`;
/**
 * What `linkreport` reads: the snapshots (0653), the links (0215) and the promotion record (0657),
 * at the promotion's schema (0659), so its outcome codes are the ones the report names.
 */
export const LINK_REPORT_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_PROMOTE_REQUIRED_MIGRATION}')
  AND to_regclass('public.legacy_candidate_snapshots') IS NOT NULL
  AND to_regclass('public.legacy_account_links') IS NOT NULL
  AND to_regclass('public.legacy_account_link_events') IS NOT NULL
  AND to_regclass('public.legacy_contact_promotions') IS NOT NULL AS ready`;
/**
 * What `ownerreport` reads: the id maps (0650), stores (0202), store manager grants (0403) and the legacy
 * access offers and review items with expiry (OWNER_REPORT_REQUIRED_MIGRATION).
 */
/** The report needs offers with expiry (0415), not the decision recorder or anything later the write may require. */
export const OWNER_REPORT_REQUIRED_MIGRATION = "0415_legacy_access_offer_expiry";
export const OWNER_REPORT_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${OWNER_REPORT_REQUIRED_MIGRATION}')
  AND to_regclass('public.legacy_id_maps') IS NOT NULL
  AND to_regclass('public.organization_stores') IS NOT NULL
  AND to_regclass('public.store_manager_access') IS NOT NULL
  AND to_regclass('public.legacy_access_offers') IS NOT NULL
  AND to_regclass('public.legacy_access_review') IS NOT NULL AS ready`;
/** What `docpromote` needs: the promotion record (0662) on the per-owner document store (0661), with its digest index (0666) for the one-person check. */
export const M4_DOCPROMOTE_REQUIRED_MIGRATION = "0666_legacy_document_promotion_digest";
/** The migrations `staffwork` needs: the work lane's staff tables and import digests, and the address key. */
export const M5_STAFF_REQUIRED_MIGRATIONS = ["0505_work_staff_time", "0506_work_standup", "0508_work_staff_import", "0509_work_staff_hours_per_day", "0658_principal_email_ascii_key"] as const;
export const STAFF_WORK_READY_SQL = `SELECT (SELECT count(*) FROM schema_migrations WHERE version = ANY($1::text[])) = ${M5_STAFF_REQUIRED_MIGRATIONS.length}
  AND to_regclass('public.work_staff_hours_per_day') IS NOT NULL AND to_regprocedure('principal_email_key(text)') IS NOT NULL AS ready`;
/** The migrations `candidatework` needs: stores, account links, the work tables with import digests, and the id maps. */
export const M5_CANDIDATE_REQUIRED_MIGRATIONS = ["0202_organization_stores", "0215_legacy_account_links", "0500_work_assignments", "0501_work_sessions",
  "0502_work_decisions", "0504_work_legacy_import", "0650_legacy_id_maps"] as const;
export const CANDIDATE_WORK_READY_SQL = `SELECT (SELECT count(*) FROM schema_migrations WHERE version = ANY($1::text[])) = ${M5_CANDIDATE_REQUIRED_MIGRATIONS.length}
  AND to_regclass('public.legacy_id_maps') IS NOT NULL AND to_regclass('public.legacy_account_links') IS NOT NULL AS ready`;
export const M5_PAY_REQUIRED_MIGRATIONS = ["0202_organization_stores", "0215_legacy_account_links", "0650_legacy_id_maps", "0664_legacy_pay_history"] as const;
export const PAY_HISTORY_READY_SQL = `SELECT (SELECT count(*) FROM schema_migrations WHERE version = ANY($1::text[])) = ${M5_PAY_REQUIRED_MIGRATIONS.length}
  AND to_regclass('public.legacy_pay_history_transfers') IS NOT NULL AND to_regclass('public.legacy_pay_history_lines') IS NOT NULL
  AND to_regclass('public.legacy_pay_history_children') IS NOT NULL AND to_regclass('public.legacy_id_maps') IS NOT NULL
  AND to_regclass('public.legacy_account_links') IS NOT NULL AS ready`;
export const M5_CONTRACT_REQUIRED_MIGRATIONS = ["0182_pay_contracts", "0202_organization_stores", "0215_legacy_account_links", "0422_legacy_held_people", "0650_legacy_id_maps"] as const;
export const PAY_CONTRACTS_READY_SQL = `SELECT (SELECT count(*) FROM schema_migrations WHERE version = ANY($1::text[])) = ${M5_CONTRACT_REQUIRED_MIGRATIONS.length}
  AND to_regclass('public.pay_contracts') IS NOT NULL AND to_regclass('public.legacy_held_people') IS NOT NULL
  AND to_regclass('public.legacy_id_maps') IS NOT NULL AND to_regclass('public.legacy_account_links') IS NOT NULL AS ready`;
/** The person for each legacy candidate: the live link, else the held person (PostgresLegacyHeldPeople.personFor, in bulk). */
export const CONTRACT_PEOPLE_SQL = `SELECT id AS legacy_candidate_id,
    COALESCE((SELECT l.principal_id FROM legacy_account_links l WHERE l.legacy_candidate_id = id),
             (SELECT h.principal_id FROM legacy_held_people h WHERE h.legacy_candidate_id = id)) AS principal_id
  FROM unnest($1::text[]) AS id ORDER BY id`;
export const CURRENCY_MAP_SQL = `SELECT code, id::text AS id FROM catalogue_items
  WHERE catalogue_type = 'currency' AND status = 'active' AND code = ANY($1::text[]) ORDER BY code`;
/**
 * The migrations `recruit` needs: the recruit tables and their import keys (0450 to 0468), checklist
 * ticks (0710) and stories (0711), the id maps (0650) and the address key the staff rule uses (0658).
 */
export const RECRUIT_REQUIRED_MIGRATIONS = ["0450_recruit_requests", "0451_recruit_pipeline", "0452_recruit_checklist_notes", "0453_recruit_invitations",
  "0454_recruit_employer_document_views", "0455_recruit_interviews", "0456_recruit_jobs", "0457_recruit_fulltimers", "0458_recruit_request_applications",
  "0459_recruit_import_fulltimers", "0460_recruit_import_keys", "0461_recruit_import_requests", "0462_recruit_imported_history", "0463_recruit_import_suggestions",
  "0464_recruit_import_invitations", "0465_recruit_import_applications", "0466_recruit_import_interviews", "0467_recruit_import_jobs", "0468_recruit_import_checklist",
  "0650_legacy_id_maps", "0658_principal_email_ascii_key", "0710_recruit_import_checklist_ticks", "0711_recruit_import_stories"] as const;
export const RECRUIT_READY_SQL = `SELECT (SELECT count(*) FROM schema_migrations WHERE version = ANY($1::text[])) = ${RECRUIT_REQUIRED_MIGRATIONS.length}
  AND to_regclass('public.legacy_id_maps') IS NOT NULL AND to_regclass('public.recruit_legacy_stories') IS NOT NULL
  AND to_regclass('public.recruit_legacy_checklist_ticks') IS NOT NULL AND to_regprocedure('principal_email_key(text)') IS NOT NULL AS ready`;
/** The lookups `recruit` makes, each through one id map; ids in, ids out. */
export interface RecruitMaps {
  companies(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /**
   * Legacy candidate to principal, read FOR SHARE in a transaction of its own that stays open until
   * the target closes: no link it returns can be unlinked or moved while the run writes. Once per target.
   */
  people(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** True while the transaction that read `people` still holds its links (false before the read and once lost). */
  peopleHeld(): Promise<boolean>;
  /** Keyed `<table>:<legacy id>` (catalogueKey); only the pairs asked for come back. */
  catalogue(items: readonly { readonly table: FulltimerCatalogueTable; readonly legacyId: string }[]): Promise<ReadonlyMap<string, string>>;
}
export const DOC_PROMOTION_READY_SQL = `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '${M4_DOCPROMOTE_REQUIRED_MIGRATION}')
  AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0661_candidate_document_partitions')
  AND to_regclass('public.legacy_document_promotions') IS NOT NULL
  AND to_regclass('public.candidate_document_partitions') IS NOT NULL
  AND EXISTS (SELECT 1 FROM candidate_document_store_authority WHERE singleton AND store = 'partitioned') AS ready`;
/** The document store a promotion writes into: account, bucket and the candidate documents' organization. */
export interface PromotionDestination { readonly account: string; readonly bucket: string; readonly org: string }
const DESTINATION_ACCOUNT = /^[a-f0-9]{32}$/, DESTINATION_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, DESTINATION_ORG = /^[A-Za-z0-9_-]{1,128}$/;
/** An opaque fingerprint of a promotion destination, for receipts. */
export const promotionDestinationFingerprint = (d: PromotionDestination): string =>
  createHash("sha256").update(`m2-promotion-destination-v1\n${d.account}/${d.bucket}\n${d.org}`).digest("hex");
export interface PendingDocPromotion { readonly principalId: string; readonly legacyId: string; readonly kind: string }
/** How many pending principals `promote` takes at a time. */
export const PROMOTE_BATCH = 500;

/** One writer per target database, across every batch and the terminal receipt. */
export const WRITER_LOCK_KEY = "hashtextextended('legacy-import:m4-writer', 0)";
export const WRITER_LOCK_SQL = `SELECT pg_try_advisory_lock(${WRITER_LOCK_KEY}) AS held`;
/** Waits on the writer session are bounded: a lock wait, a statement or an idle transaction. */
export const WRITER_SESSION_LIMITS_SQL = "SET lock_timeout = '60s'; SET statement_timeout = '15min'; SET idle_in_transaction_session_timeout = '15min'";
/** True only on the session that holds the writer lock. */
export const WRITER_FENCE_SQL = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
  AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = ${WRITER_LOCK_KEY}) AS held`;

/**
 * A pool of exactly one session: the one holding the writer lock. Every import transaction runs
 * on it, so the lock and the writes share one session: if the session is lost, the transaction in
 * flight dies with it and no later write can start, because every checkout first re-checks on
 * that session that it still holds the lock. A store that releases the session as broken marks
 * it lost. A subclass so the import stores accept it as a pool.
 */
export class WriterSessionPool extends pg.Pool {
  #session: pg.PoolClient | null;
  #busy = false;
  #lost = false;
  constructor(session: pg.PoolClient) {
    super({ max: 1 });
    this.#session = session;
    session.on("error", () => { this.#lost = true; });
    const self = this;
    Object.defineProperty(this, "connect", { value: async () => self.#checkout() });
    Object.defineProperty(this, "query", { value: async (...args: unknown[]) => {
      const client = await self.#checkout();
      try { return await (client.query as (...a: unknown[]) => Promise<unknown>)(...args); } finally { client.release(); }
    } });
    Object.defineProperty(this, "end", { value: async () => undefined });
  }

  get lost(): boolean { return this.#lost; }

  async fence(): Promise<boolean> {
    if (this.#lost || !this.#session) return false;
    try {
      const { rows: [row] } = await this.#session.query<{ held: boolean }>(WRITER_FENCE_SQL);
      if (row?.held === true) return true;
    } catch { /* lost below */ }
    this.#lost = true;
    return false;
  }

  async #checkout(): Promise<pg.PoolClient> {
    if (this.#busy) throw new Error("m4.writerSessionBusy");
    this.#busy = true;
    if (!await this.fence()) { this.#busy = false; throw new Error("m4.writerLost"); }
    const session = this.#session!;
    let released = false;
    const client = {
      query: (...args: unknown[]) => (session.query as (...a: unknown[]) => Promise<unknown>)(...args),
      release: (broken?: unknown) => {
        if (released) return;
        released = true;
        this.#busy = false;
        if (broken) this.#lost = true;
      },
    };
    return client as unknown as pg.PoolClient;
  }

  /** Ends the session, which also releases its advisory lock. */
  close(): void {
    const session = this.#session;
    this.#session = null;
    this.#lost = true;
    session?.release(true);
  }
}

/** `sessionLimits` exists for tests that need a shorter wait; production uses the default. */
export function postgresTarget(url: string, actorRef: string, operatorOrgId: string, keys: ContactKeys | null, sessionLimits = WRITER_SESSION_LIMITS_SQL): WriteTarget {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  // An idle connection the server ends (a restart, or a terminated backend while the pool closes)
  // is removed by pg-pool, which then emits `error` on the pool; with no listener that is an
  // uncaught exception. The next query opens a fresh connection, and the writer session keeps its
  // own listener, which marks the run lost.
  pool.on("error", () => undefined);
  let writer: WriterSessionPool | undefined;
  let wasLost = false;
  let closed = false;
  // The recruit people map's transaction: open from the read until close, so its links stay put.
  let linkHold: pg.PoolClient | undefined;
  let linkHoldLost = false;
  let linkHoldXact: string | null = null;
  return {
    marker: async () => {
      try {
        const { rows } = await pool.query<{ environment: string; target_id: string }>("SELECT environment, target_id::text FROM legacy_import_target");
        return rows.length === 1 ? { environment: rows[0]!.environment, targetId: rows[0]!.target_id } : null;
      } catch { return null; }
    },
    hasOperator: async (orgId) => {
      try { return (await pool.query("SELECT 1 FROM organizations WHERE id = $1", [orgId])).rowCount === 1; } catch { return false; }
    },
    schemaReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(SCHEMA_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    lastWriteReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(LAST_WRITE_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    accessReady: async () => {
      try {
        return (await pool.query<{ ready: boolean }>(ACCESS_READY_SQL)).rows[0]?.ready === true
          && (await pool.query<{ ready: boolean }>(ACCESS_HANDOFF_READY_SQL)).rows[0]?.ready === true;
      } catch { return false; }
    },
    accessPolicy: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return readAccessPolicy(writer);
    },
    recordDecision: async (token, request, operatorOrgId) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return recordAccessDecision(writer, token, request, operatorOrgId);
    },
    civilKey: async (key) => {
      let check: Buffer | null | undefined;
      try { check = (await pool.query<{ check: Buffer | null }>("SELECT civil_key_check AS check FROM legacy_import_target")).rows[0]?.check; } catch { return "missing"; }
      if (!check) return "missing";
      return civilKeyOpens(new CivilIdVault(key), check) ? "ok" : "mismatch";
    },
    provisionCivilKeyCheck: async (key, targetId) => {
      const vault = new CivilIdVault(key);
      const sealed = vault.seal(CIVIL_KEY_CHECK.ref, CIVIL_KEY_CHECK.country, CIVIL_KEY_CHECK.number);
      const { rowCount } = await pool.query(
        `UPDATE legacy_import_target SET civil_key_check = $1, civil_key_check_version = $2, civil_key_check_set_at = clock_timestamp()
          WHERE civil_key_check IS NULL AND environment = 'staging' AND target_id = $3`, [sealed.ciphertext, sealed.keyVersion, targetId]);
      if (rowCount === 1) return "set";
      const { rows: [row] } = await pool.query<{ check: Buffer | null }>(
        "SELECT civil_key_check AS check FROM legacy_import_target WHERE environment = 'staging' AND target_id = $1", [targetId]);
      return row?.check && civilKeyOpens(vault, row.check) ? "ok" : "mismatch";
    },
    claimWriter: async () => {
      if (writer) return !writer.lost;
      let client: pg.PoolClient;
      try { client = await pool.connect(); } catch { return false; }
      client.on("error", () => { wasLost = true; });
      try {
        const { rows: [row] } = await client.query<{ held: boolean }>(WRITER_LOCK_SQL);
        if (row?.held) {
          // Bounded waits on the writer session: a batch blocked by another transaction fails,
          // rolls back and ends the run `failed` instead of holding both run-wide locks forever.
          await client.query(sessionLimits);
          writer = new WriterSessionPool(client);
          return true;
        }
      } catch { /* refused below */ }
      client.release(true);
      return false;
    },
    writers: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      if (!keys) throw new Error("m4.contactKeys");
      return m4Writers(writer, actorRef, operatorOrgId, keys);
    },
    promotionReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(PROMOTION_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    promoter: (exclude = []) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      if (!keys?.civilId) throw new Error("m4.contactKeys");
      const promotion = new PostgresContactPromotion(writer, new CivilIdVault(keys.civilId), keys.digest);
      const out = [...exclude];
      return { pending: (limit, after) => promotion.pending(limit, after, out), promote: (id) => promotion.promote(id, out) };
    },
    recordWrite: async (invocation, status) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      if (status === "started") {
        await writer.query(`INSERT INTO legacy_import_last_write (singleton, invocation, status) VALUES (true, $1, 'started')
          ON CONFLICT (singleton) DO UPDATE SET invocation = EXCLUDED.invocation, status = 'started', at = clock_timestamp()`, [invocation]);
        return;
      }
      const { rowCount } = await writer.query(
        "UPDATE legacy_import_last_write SET status = $2, at = clock_timestamp() WHERE invocation = $1 AND status = 'started'", [invocation, status]);
      if (rowCount !== 1) throw new Error("m4.lastWrite");
    },
    activateAccess: async (invocation) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      if (!await activateLegacyAccess(writer, invocation)) throw new Error("m4.accessActivation");
    },
    accessHandoff: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<{ reconciled: string | null; activated: string | null }>(
        "SELECT reconciled_invocation::text AS reconciled, activated_invocation::text AS activated FROM legacy_access_handoff WHERE singleton");
      return rows[0] ?? { reconciled: null, activated: null };
    },
    lastWrite: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<{ invocation: string; status: string }>("SELECT invocation::text AS invocation, status FROM legacy_import_last_write");
      return rows[0] ?? null;
    },
    mappedLegacyIds: async (tables) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<MappedLegacyId>(
        `SELECT legacy_table AS "legacyTable", entity, legacy_id AS "legacyId" FROM legacy_id_maps WHERE legacy_table = ANY($1::text[])`, [tables]);
      return rows;
    },
    stagedContacts: async (exclude = []) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<{ id: string; digest: string }>(
        "SELECT legacy_candidate_id AS id, digest FROM legacy_candidate_contacts WHERE NOT (legacy_candidate_id = ANY($1::text[]))", [[...exclude]]);
      return contactSetDigest(rows.map((r) => [r.id, r.digest] as const));
    },
    operatorAdmins: async (principalIds, orgId) => {
      if (principalIds.length === 0 || new Set(principalIds).size !== principalIds.length) return false;
      try {
        const { rows } = await (writer ?? pool).query<{ ok: boolean }>(OPERATOR_ADMIN_SQL, [[...principalIds], orgId]);
        return rows[0]?.ok === true;
      } catch { return false; }
    },
    stagedContactIds: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<{ id: string }>("SELECT legacy_candidate_id AS id FROM legacy_candidate_contacts ORDER BY 1");
      return rows.map((r) => r.id);
    },
    linkReportReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(LINK_REPORT_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    linkReport: () => readLinkReport(pool),
    ownerReportReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(OWNER_REPORT_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    ownerReport: () => readOwnerReport(pool),
    documentsReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(DOCUMENTS_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    documentBucket: async () => {
      try {
        const { rows } = await pool.query<{ account: string | null; bucket: string | null }>(
          "SELECT document_account AS account, document_bucket AS bucket FROM legacy_import_target WHERE environment = 'staging'");
        const r = rows.length === 1 ? rows[0]! : null;
        return r?.account && r.bucket ? { account: r.account, bucket: r.bucket } : null;
      } catch { return null; }
    },
    documentStaging: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return postgresDocumentStaging(writer);
    },
    copyCheckpoints: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return postgresCopyCheckpoints(writer);
    },
    promotionDestination: async () => {
      try {
        const { rows } = await pool.query<{ account: string | null; bucket: string | null; org: string | null }>(
          "SELECT promotion_account AS account, promotion_bucket AS bucket, promotion_org AS org FROM legacy_import_target WHERE environment = 'staging'");
        const r = rows.length === 1 ? rows[0]! : null;
        return r?.account && r.bucket && r.org ? { account: r.account, bucket: r.bucket, org: r.org } : null;
      } catch { return null; }
    },
    docPromotionReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(DOC_PROMOTION_READY_SQL)).rows[0]?.ready === true; } catch { return false; }
    },
    stagedGeneration: async (generation) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const { rows } = await writer.query<{ id: string; kind: StagedDocument["kind"]; mime: StagedDocument["mime"]; size: number; sha256: string; object_key: string }>(
        `SELECT legacy_candidate_id AS id, kind, mime, size, sha256, object_key FROM legacy_candidate_documents WHERE generation = $1`, [generation]);
      return rows.map((r) => ({ legacyId: r.id, kind: r.kind, generation, mime: r.mime, size: Number(r.size), sha256: r.sha256, objectKey: r.object_key }));
    },
    pendingDocPromotions: async (generation, limit, after) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new TypeError("limit must be 1 to 10000");
      const { rows } = await writer.query<{ principal_id: string; legacy_candidate_id: string; kind: string }>(
        `SELECT l.principal_id, d.legacy_candidate_id, d.kind FROM legacy_candidate_documents d
           JOIN legacy_account_links l ON l.legacy_candidate_id = d.legacy_candidate_id
          WHERE d.generation = $1
            AND NOT EXISTS (SELECT 1 FROM legacy_document_promotions p WHERE p.principal_id = l.principal_id AND p.kind = d.kind)
            AND ($3::text IS NULL OR (l.principal_id COLLATE "C", d.kind COLLATE "C") > ($3::text COLLATE "C", $4::text COLLATE "C"))
          ORDER BY l.principal_id COLLATE "C", d.kind COLLATE "C" LIMIT $2`, [generation, limit, after?.principalId ?? null, after?.kind ?? null]);
      return rows.map((r) => ({ principalId: r.principal_id, legacyId: r.legacy_candidate_id, kind: r.kind }));
    },
    promotedContacts: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      // legacy_account_links is unique on legacy_candidate_id: at most one current person per promotion row. A row whose
      // every value is none, taken, personWritten or another non-promoted outcome holds nothing of the candidate's.
      const { rows } = await writer.query<{ principal_id: string; legacy_candidate_id: string; linked_principal: string | null }>(
        `SELECT p.principal_id, p.legacy_candidate_id, l.principal_id AS linked_principal
           FROM legacy_contact_promotions p LEFT JOIN legacy_account_links l ON l.legacy_candidate_id = p.legacy_candidate_id
          WHERE 'promoted' IN (p.phone, p.handle, p.civil_id, p.email)`);
      return rows.map((r) => ({ principalId: r.principal_id, legacyId: r.legacy_candidate_id, linkedTo: r.linked_principal }));
    },
    promotedDocuments: async () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      // legacy_account_links is unique on legacy_candidate_id: at most one current person per promotion row.
      const { rows } = await writer.query<{ principal_id: string; legacy_candidate_id: string; kind: string; sha256: string; linked_to: string | null }>(
        `SELECT p.principal_id, p.legacy_candidate_id, p.kind, p.sha256, l.principal_id AS linked_to
           FROM legacy_document_promotions p LEFT JOIN legacy_account_links l ON l.legacy_candidate_id = p.legacy_candidate_id
          WHERE p.outcome = 'promoted'`);
      return rows.map((r) => ({ principalId: r.principal_id, legacyId: r.legacy_candidate_id, kind: r.kind, sha256: r.sha256, linkedTo: r.linked_to }));
    },
    stillHeld: async () => (writer ? writer.fence() : false),
    staffWorkReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(STAFF_WORK_READY_SQL, [M5_STAFF_REQUIRED_MIGRATIONS])).rows[0]?.ready === true; } catch { return false; }
    },
    staffMatcher: () => async (candidates, operatorOrgId) => {
      const { rows } = await pool.query<{ staff_id: string; principal_id: string; verified: boolean; operator_staff: boolean }>(
        STAFF_MATCH_SQL, [JSON.stringify(candidates.map((c) => ({ staff_id: c.staffId, email: c.email }))), operatorOrgId]);
      return rows.map((r) => ({ staffId: r.staff_id, principalId: r.principal_id, verified: r.verified === true, operatorStaff: r.operator_staff === true }));
    },
    candidateWorkReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(CANDIDATE_WORK_READY_SQL, [M5_CANDIDATE_REQUIRED_MIGRATIONS])).rows[0]?.ready === true; } catch { return false; }
    },
    candidateLinks: () => async (ids) => {
      const { rows } = await pool.query<{ legacy_candidate_id: string; principal_id: string }>(CANDIDATE_LINK_SQL, [[...ids]]);
      return new Map(rows.map((r) => [r.legacy_candidate_id, r.principal_id]));
    },
    storeMap: () => async (ids) => {
      const { rows } = await pool.query<{ legacy_id: string; store_id: string; org_id: string }>(STORE_MAP_SQL, [[...ids]]);
      return new Map<string, MappedStore>(rows.map((r) => [r.legacy_id, { storeId: r.store_id, orgId: r.org_id }]));
    },
    workImport: (links) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return new PostgresWorkImportStore(writer, links === undefined ? {} : { links });
    },
    payHistoryReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(PAY_HISTORY_READY_SQL, [M5_PAY_REQUIRED_MIGRATIONS])).rows[0]?.ready === true; } catch { return false; }
    },
    companyMap: () => async (ids) => {
      const { rows } = await pool.query<{ legacy_id: string; org_id: string }>(COMPANY_MAP_SQL, [[...ids]]);
      return new Map(rows.map((r) => [r.legacy_id, r.org_id]));
    },
    payHistory: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return new PostgresLegacyPayHistoryStore(writer);
    },
    payContractsReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(PAY_CONTRACTS_READY_SQL, [M5_CONTRACT_REQUIRED_MIGRATIONS])).rows[0]?.ready === true; } catch { return false; }
    },
    contractPeople: () => async (ids) => {
      const { rows } = await pool.query<{ legacy_candidate_id: string; principal_id: string | null }>(CONTRACT_PEOPLE_SQL, [[...ids]]);
      return new Map(rows.filter((r) => r.principal_id !== null).map((r) => [r.legacy_candidate_id, r.principal_id!]));
    },
    currencyMap: () => async (codes) => {
      const { rows } = await pool.query<{ code: string; id: string }>(CURRENCY_MAP_SQL, [[...codes]]);
      const seen = new Map<string, number>();
      for (const r of rows) seen.set(r.code, (seen.get(r.code) ?? 0) + 1);
      // A code with two active items is ambiguous, so it maps to nothing and its contracts are held.
      return new Map(rows.filter((r) => seen.get(r.code) === 1).map((r) => [r.code, r.id]));
    },
    payContracts: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return new PostgresLegacyPayContractStore(writer);
    },
    payHistoryTotals: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const reads = new PostgresLegacyPayTotalsReads({ pool: writer });
      return () => reads.totals();
    },
    candidateWorkTotals: () => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      const reads = new PostgresWorkLegacyHoursTotals({ pool: writer });
      return () => reads.totals();
    },
    recruitReady: async () => {
      try { return (await pool.query<{ ready: boolean }>(RECRUIT_READY_SQL, [RECRUIT_REQUIRED_MIGRATIONS])).rows[0]?.ready === true; } catch { return false; }
    },
    recruitMaps: () => ({
      companies: async (ids) => {
        const { rows } = await pool.query<{ legacy_id: string; org_id: string }>(REQUEST_COMPANY_MAP_SQL, [[...ids]]);
        return new Map(rows.map((r) => [r.legacy_id, r.org_id]));
      },
      people: async (ids) => {
        if (linkHold || linkHoldLost) throw new Error("m4.peopleReadTwice");
        const client = await pool.connect();
        client.on("error", () => { linkHoldLost = true; });
        try {
          await client.query(sessionLimits);
          await client.query("BEGIN");
          const { rows } = await client.query<{ legacy_id: string; principal_id: string }>(APPLICATION_PERSON_MAP_SQL_FOR_SHARE, [[...ids]]);
          // Locking a row gives the transaction its id; the same id later proves the same transaction.
          linkHoldXact = (await client.query<{ xact: string | null }>(LINK_HOLD_XACT_SQL)).rows[0]?.xact ?? null;
          linkHold = client;
          return new Map(rows.map((r) => [r.legacy_id, r.principal_id]));
        } catch (error) {
          linkHoldLost = true;
          client.release(true);
          throw error;
        }
      },
      peopleHeld: async () => {
        if (!linkHold || linkHoldLost) return false;
        try {
          const { rows: [row] } = await linkHold.query<{ xact: string | null }>(LINK_HOLD_XACT_SQL);
          return row !== undefined && row.xact === linkHoldXact && !linkHoldLost;
        } catch { linkHoldLost = true; return false; }
      },
      catalogue: async (items) => {
        const wanted = new Set(items.map((i) => catalogueKey(i.table, i.legacyId)));
        const { rows } = await pool.query<{ legacy_table: FulltimerCatalogueTable; legacy_id: string; platform_id: string }>(CATALOGUE_MAP_SQL,
          [[...new Set(items.map((i) => i.table))], [...new Set(items.map((i) => i.legacyId))]]);
        return new Map(rows.map((r) => [catalogueKey(r.legacy_table, r.legacy_id), r.platform_id] as const).filter(([key]) => wanted.has(key)));
      },
    }),
    recruitImport: (links) => {
      if (!writer) throw new Error("m4.writerNotClaimed");
      return new PostgresRecruitImportStore({ pool: writer, links });
    },
    lost: () => wasLost || (writer?.lost ?? false),
    close: async () => {
      if (writer) { wasLost ||= writer.lost; writer.close(); writer = undefined; }
      if (linkHold) {
        const held = linkHold;
        linkHold = undefined;
        // Read only: ending the transaction is all that releases the links.
        try { await held.query("ROLLBACK"); held.release(); } catch { held.release(true); }
      }
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}

export interface CliDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly lock: (lockPath: string) => Promise<SharedLock>;
  readonly reader: (env: NodeJS.ProcessEnv) => LegacyReader;
  readonly target: (env: NodeJS.ProcessEnv) => WriteTarget;
  /** The legacy bucket, read-only (doccheck only; default envBucket). Throws m2.bucket.config on a bad setting. */
  readonly bucket?: (env: NodeJS.ProcessEnv) => LegacyObjectReader;
  /** The staging document bucket (doccopy only; default envStaging). Throws on a bad setting. */
  readonly staging?: (env: NodeJS.ProcessEnv) => StagingObjects;
  /** The promotion step over the live document store (docpromote only; default envPromoter). Throws on a bad setting. */
  readonly promoter?: (env: NodeJS.ProcessEnv) => DocumentPromoter;
  /**
   * Ends the process at once (default process.exit). Used only when a storage write did not settle
   * after it was aborted: the locks are then not released in-process, and ending the process
   * closes their connections.
   */
  readonly halt?: (code: number) => void;
  readonly provenance: () => Provenance;
  /** Whether `m4 accessdecision` may record (default ACCESS_DECISIONS_ENABLED, pinned off in code); tests inject true. Not an env setting. */
  readonly accessDecisions?: boolean;
  /** The K-6 signers the promotion gate trusts (default K6_SIGNERS, pinned in code); tests inject their own. Not an env setting. */
  readonly k6Signers?: readonly string[];
  readonly now: () => Date;
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

/** The legacy bucket adapter from the run's environment (doccheck only). */
export const envBucket = (e: NodeJS.ProcessEnv): LegacyObjectReader => legacyBucketReader({ bucket: e.M4_LEGACY_BUCKET ?? "",
  region: e.M4_LEGACY_BUCKET_REGION ?? "", accessKeyId: e.M4_LEGACY_BUCKET_ACCESS_KEY_ID ?? "", secretAccessKey: e.M4_LEGACY_BUCKET_SECRET_ACCESS_KEY ?? "" });

/** The staging document bucket from the run's environment (doccopy only). */
export const envStaging = (e: NodeJS.ProcessEnv): StagingObjects => stagingBucket({ accountId: e.M4_STAGING_DOCUMENT_ACCOUNT_ID ?? "",
  bucket: e.M4_STAGING_DOCUMENT_BUCKET ?? "", accessKeyId: e.M4_STAGING_DOCUMENT_ACCESS_KEY_ID ?? "", secretAccessKey: e.M4_STAGING_DOCUMENT_SECRET_ACCESS_KEY ?? "" });

/** The promotion step `docpromote` drives: one staged document into one person's slot. */
export interface DocumentPromoter {
  promote(principalId: string, staged: StagedLegacyDocument, bytes: Buffer, binding: { readonly acceptedCopy: string; readonly invocation: string }): Promise<DocumentPromotionOutcome>;
  close(): Promise<void>;
}

/**
 * The promotion over the target's per-owner document store and the live document bucket
 * (M4_LIVE_DOCUMENT_ACCOUNT_ID, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY) for the candidate
 * documents' organization (M4_DOCUMENT_ORG_ID). Throws on a bad setting.
 */
export const envPromoter = (e: NodeJS.ProcessEnv): DocumentPromoter => {
  const objects = new R2Objects({ accountId: e.M4_LIVE_DOCUMENT_ACCOUNT_ID ?? "", bucket: e.M4_LIVE_DOCUMENT_BUCKET ?? "",
    accessKeyId: e.M4_LIVE_DOCUMENT_ACCESS_KEY_ID ?? "", secretAccessKey: e.M4_LIVE_DOCUMENT_SECRET_ACCESS_KEY ?? "" });
  if (!e.M4_DATABASE_URL) throw new Error("m2.promote.config");
  const partitions = new PostgresDocumentPartitions(e.M4_DATABASE_URL);
  const promotion = new LegacyDocumentPromotion({ partitions, objects, orgId: e.M4_DOCUMENT_ORG_ID ?? "" });
  return { promote: (p, s, b, binding) => promotion.promote(p, s, b, binding), close: async () => { objects.close(); await partitions.close(); } };
};

/** `built` is the provenance tools/legacy-import/m4-launch.mjs verified before loading this module. */
export const defaultDeps = (env: NodeJS.ProcessEnv, built: Provenance): CliDeps => ({
  env,
  lock: acquireSharedLock,
  reader: (e) => mirrorReader(parseDatabaseUrl(e.M4_LEGACY_MIRROR_URL, "mirror")),
  target: (e) => postgresTarget(e.M4_DATABASE_URL ?? "", e.M4_IMPORT_ACTOR ?? "", e.M4_OPERATOR_ORG_ID ?? "", contactKeysFrom(e, "write")),
  bucket: envBucket,
  staging: envStaging,
  promoter: envPromoter,
  halt: (code) => process.exit(code),
  provenance: () => built,
  now: () => new Date(),
  log: (line) => console.log(line),
  error: (line) => console.error(line),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

class Refusal extends Error {}

export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  const { env } = deps;
  const mode = argv[0];
  if (mode !== "plan" && mode !== "write" && mode !== "keycheck" && mode !== "promote" && mode !== "linkreport" && mode !== "doccheck" && mode !== "doccopy" && mode !== "docpromote" && mode !== "staffwork" && mode !== "candidatework" && mode !== "payhistory" && mode !== "paycontracts" && mode !== "recruit" && mode !== "dispose" && mode !== "accessdecision" && mode !== "accessstatus" && mode !== "ownerreport") { deps.error("m4: refused.usage"); return 2; }
  if ((mode === "accessdecision" || mode === "accessstatus") && argv.length !== 1) { deps.error("m4: refused.usage"); return 2; }
  // `dispose` takes one optional flag, --confirm, and nothing else.
  if (mode === "dispose" && (argv.length > 2 || (argv.length === 2 && argv[1] !== "--confirm"))) { deps.error("m4: refused.usage"); return 2; }
  const invocation = env.M4_INVOCATION ?? "";
  // Without a fresh, unclaimed name there is nowhere this run's outcome could be published.
  if (!UUID.test(invocation)) { deps.error("m4: refused.invocation"); return 2; }
  const dir = env.M4_OUTPUT_DIR || DEFAULT_M4_OUTPUT_DIR;
  if (!claimInvocation(dir, invocation)) { deps.error("m4: refused.invocationUsed"); return 2; }

  const receiptPath = path.join(dir, `${invocation}.${mode}.receipt.json`);
  const reportPath = path.join(dir, `${invocation}.${mode}.report.json`);
  let abandon = false;
  let bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps"> = {};
  const confirmed: M4Step[] = [];
  let order: readonly string[] = [];
  let links: M4Receipt["links"];
  let owners: M4Receipt["owners"];
  let documents: M4Receipt["documents"];
  let copy: M4Receipt["copy"];
  let docPromotion: M4Receipt["docPromotion"];
  let staffWork: M4Receipt["staffWork"];
  let candidateWork: M4Receipt["candidateWork"];
  let payHistory: M4Receipt["payHistory"];
  let payContracts: M4Receipt["payContracts"];
  let recruit: M4Receipt["recruit"];
  let vanished: M4Receipt["vanished"];
  let stale: M4Receipt["stale"];
  let disposition: M4Receipt["disposition"];
  let access: M4Receipt["access"];
  let accessWrite: string | undefined;
  // Set from the activation's start until its receipt is on disk: an error then leaves access unknown, not off.
  let activating = false;
  const publish = (status: M4Receipt["status"], code?: string, promotion?: PromotionCounts) => {
    const unconfirmed = status === "failed" && mode !== "promote" ? order.slice(confirmed.length) : undefined;
    writeWhole(receiptPath, { schemaVersion: 2, invocation, kind: mode, status, at: deps.now().toISOString(), ...bound,
      steps: confirmed.map(receiptStep), ...(unconfirmed ? { unconfirmed } : {}), ...(code ? { code } : {}),
      ...(promotion ? { promotion } : {}), ...(links ? { links } : {}), ...(owners ? { owners } : {}), ...(documents ? { documents } : {}), ...(copy ? { copy } : {}), ...(docPromotion ? { docPromotion } : {}), ...(staffWork ? { staffWork } : {}), ...(candidateWork ? { candidateWork } : {}), ...(payHistory ? { payHistory } : {}), ...(payContracts ? { payContracts } : {}), ...(recruit ? { recruit } : {}), ...(vanished ? { vanished } : {}), ...(stale ? { stale } : {}), ...(disposition ? { disposition } : {}), ...(access ? { access } : {}), ...(accessWrite ? { accessWrite } : {}) } satisfies M4Receipt);
  };
  const refuse = (code: string): never => { throw new Refusal(code); };

  let lock: SharedLock = { held: false };
  let target: WriteTarget | undefined;
  let writing = false;
  try {
    const revision = env.M4_REVISION ?? "";
    if (!/^[0-9a-f]{40}$/.test(revision)) refuse("revision");
    const targetId = env.M4_TARGET_ID ?? "";
    if (mode === "keycheck") return await keycheck(deps, revision, targetId, publish, (b) => { bound = b; }, (t) => { target = t; });
    if (mode === "linkreport") return await linkReport(deps, revision, targetId, publish, reportPath, (b, l) => { bound = b; links = l; }, (t) => { target = t; });
    if (mode === "ownerreport") return await ownerReport(deps, revision, targetId, publish, reportPath, (b, o) => { bound = b; owners = o; }, (t) => { target = t; });
    if (mode === "doccheck") {
      return await docCheck(deps, revision, publish, reportPath, (b, d) => { bound = b; documents = d; }, (l) => { lock = l; });
    }
    if (mode === "doccopy") {
      return await docCopy(deps, revision, publish, reportPath, (b, c) => { bound = b; copy = c; }, (l) => { lock = l; }, (t) => { target = t; }, () => { abandon = true; });
    }
    if (mode === "docpromote") {
      return await docPromote(deps, revision, publish, reportPath, (b, c) => { bound = b; docPromotion = c; }, (l) => { lock = l; }, (t) => { target = t; });
    }
    if (mode === "staffwork") {
      return await staffWorkRun(deps, revision, targetId, publish, reportPath, (b, w) => { bound = b; staffWork = w; }, (l) => { lock = l; }, (t) => { target = t; }, (o) => { order = o; });
    }
    if (mode === "candidatework") {
      return await candidateWorkRun(deps, revision, targetId, publish, reportPath, (b, w) => { bound = b; candidateWork = w; }, (l) => { lock = l; }, (t) => { target = t; }, (o) => { order = o; });
    }
    if (mode === "payhistory") {
      return await payHistoryRun(deps, revision, targetId, publish, reportPath, (b, c) => { bound = b; payHistory = c; }, (l) => { lock = l; }, (t) => { target = t; }, (o) => { order = o; });
    }
    if (mode === "paycontracts") {
      return await payContractsRun(deps, revision, targetId, publish, reportPath, (b, c) => { bound = b; payContracts = c; }, (l) => { lock = l; }, (t) => { target = t; }, (o) => { order = o; });
    }
    if (mode === "recruit") {
      return await recruitRun(deps, revision, targetId, publish, reportPath, (b, c) => { bound = b; recruit = c; }, (l) => { lock = l; }, (t) => { target = t; }, (o) => { order = o; });
    }
    if (mode === "promote") return await promote(deps, revision, targetId, publish, (b) => { bound = b; }, (t) => { target = t; }, (d) => { disposition = d; });
    if (mode === "dispose") {
      return await dispose(deps, argv[1] === "--confirm", revision, targetId, publish, reportPath, (b, d) => { bound = b; if (d) disposition = d; }, (t) => { target = t; });
    }
    const operator = env.M4_OPERATOR_ORG_ID ?? "";
    if (!UUID.test(targetId) || !ORG_ID.test(operator)) refuse("destination");
    const expected = env.M4_EXPECTED_PLAN ?? "";
    if (mode === "write" && !HEX64.test(expected)) refuse("writeConfig");
    if (mode !== "plan" && (!HEX64.test(env.M4_IMPORT_ACTOR ?? "") || !env.M4_DATABASE_URL)) refuse("writeConfig");
    const keys = contactKeysFrom(env, mode === "plan" ? "plan" : "write");
    if (!keys) refuse("contactKeys");
    // The approved build, as the launcher verified it before loading this module: a clean checkout
    // at the stated revision whose installed runtime matches the digest CI pinned for that commit.
    const artifact = env.M4_ARTIFACT_DIGEST ?? "";
    if (!HEX64.test(artifact)) refuse("provenance");
    const built = deps.provenance();
    if (built.head !== revision || !built.clean || built.artifact !== artifact) refuse("provenance");

    // The command records one reviewed decision and reads no mirror or plan.
    // It shares every destination check and the one-writer session with `write`.
    const claimWriteTarget = async (db: WriteTarget) => {
      const marker = await db.marker();
      if (marker?.environment !== "staging" || marker.targetId !== targetId) refuse("target");
      if (!await db.hasOperator(operator)) refuse("operator");
      if (!await db.schemaReady() || !await db.lastWriteReady() || !await db.accessReady()) refuse("schema");
      if (await db.civilKey(keys!.civilId!) !== "ok") refuse("civilKey");
      if (!await db.claimWriter()) refuse("writerBusy");
    };
    if (mode === "accessdecision") {
      // Pinned off in code, never an env setting; tests inject their own. When on, the recorder is the
      // principal the gateway authorized after a fresh sign-in, never a typed id.
      if (!(deps.accessDecisions ?? ACCESS_DECISIONS_ENABLED)) return refuse("decisionUnpinned");
      const { M4_ACCESS_DECISION: decision, M4_ACCESS_VALUE: value, M4_ACCESS_DESK_URL: deskUrl, M4_ACCESS_LINEAR_ID: linearId,
        M4_ACCESS_AUTHORIZATION: token } = env;
      if (!decision || !value || !deskUrl || !linearId || !token) return refuse("decision");
      bound = { revision, artifact, target: targetId, operator };
      target = deps.target(env);
      await claimWriteTarget(target);
      const recorded = await target.recordDecision(token, { decision, value, deskUrl, linearId }, operator);
      if (recorded.kind === "refused") return refuse(recorded.code);
      // The decision is committed and its authorization used: bind it before the lock check, so even a failed
      // (m4.writerLost) receipt names it and nobody retries with an authorization that is already spent.
      bound = { ...bound, decision: { revision: recorded.revision, recorder: recorded.recorder, authorization: recorded.authorizationId } };
      if (!await target.stillHeld()) throw new Error("m4.writerLost");
      publish("ok");
      return 0;
    }
    if (mode === "accessstatus") {
      // Reconciles one write's legacy access from the durable handoff row, without replaying the write: it finishes an
      // activation the write could not confirm (the same idempotent statement), and rewrites that write's receipt.
      const write = env.M4_ACCESS_WRITE ?? "";
      if (!UUID.test(write) || write === invocation) return refuse("accessWrite");
      bound = { revision, artifact, target: targetId, operator };
      accessWrite = write;
      target = deps.target(env);
      await claimWriteTarget(target);
      // The write's own receipt, if it is still on disk, must be this destination's and build's ok write receipt.
      const writeReceipt = path.join(dir, `${write}.write.receipt.json`);
      let prior: Partial<M4Receipt> | undefined;
      let parsed: unknown, present = true;
      try { parsed = JSON.parse(readFileSync(writeReceipt, "utf8")); } catch (error) {
        // Only a receipt that is not there is absent; an unreadable or corrupt one is refused.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse("accessWriteReceipt");
        present = false;
      }
      // A file that is there must hold a receipt object: null, false, 0, "" or an array is refused, never read as absent.
      if (present) {
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refuse("accessWriteReceipt");
        prior = parsed as Partial<M4Receipt>;
      }
      if (prior && (prior.schemaVersion !== 2 || prior.kind !== "write" || prior.invocation !== write || prior.status !== "ok"
        || prior.target !== targetId || prior.revision !== revision || prior.artifact !== artifact || typeof prior.plan !== "string")) return refuse("accessWriteReceipt");
      const last = await target.lastWrite();
      if (last?.invocation === write && last.status === "ok") {
        const handoff = await target.accessHandoff();
        if (handoff.reconciled !== write) return refuse("accessNotReconciled");
        // A new activation needs durable evidence that the write was accepted: its own ok receipt, checked above. The
        // ok stamp alone is committed before any receipt, so without the receipt only an activation the handoff row
        // already records is confirmed; none is started.
        if (handoff.activated !== write) {
          if (!prior) return refuse("accessWriteUnaccepted");
          await target.activateAccess(write);
        }
        access = "activated";
      } else access = "superseded";
      if (!await target.stillHeld()) throw new Error("m4.writerLost");
      // Activated: the run's failure code is settled with it. Superseded: the code stays, with the receipt's history.
      if (prior) {
        const { code: _settled, ...rest } = prior;
        writeWhole(writeReceipt, access === "activated" ? { ...rest, access } : { ...prior, access });
      }
      publish("ok");
      deps.log(`m4 accessstatus write=${write} access=${access} receipt=${prior ? "updated" : "absent"}`);
      return 0;
    }

    lock = await deps.lock(lockPathFrom(env));
    if (!lock.held) refuse("locked");
    // Under the lock: the refresh identity and the copy it describes are read together.
    let last: unknown;
    try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
    const refresh = refreshIdentity(last);
    if (!refresh) refuse("refreshNotOk");
    bound = { revision, artifact, refresh, target: targetId, operator };
    const sources = await readM4Sources(deps.reader(env));
    // One date for the whole run, taken once: a write on another Kuwait day computes another
    // identity and is refused as planMismatch, so it needs a fresh, reviewed plan.
    const today = kuwaitDay(deps.now().toISOString());
    const plan = planM4(sources, today, keys!.digest);
    const identity = planIdentity(plan, { revision, artifact, refresh: refresh!, target: targetId, operator, today },
      (row) => personContactDigest(keys!.digest, row), keys!.digest);
    bound = { ...bound, today, plan: identity,
      contacts: contactSetDigest(plan.personContacts.contacts.map((r) => [r.legacyId, personContactDigest(keys!.digest, r)] as const)),
      digestKey: digestKeyFingerprint(keys!.digest) };
    const planned = await runM4(sources, null, deps.now().toISOString(), plan);
    if (!receiptSafe(planned)) throw new Error("m4.report.unsafe");

    if (mode === "plan") {
      writeWhole(reportPath, { ...planned, schemaVersion: 2, invocation, ...bound });
      confirmed.push(...planned.steps);
      publish("ok");
      for (const line of receipt(planned)) deps.log(line);
      deps.log(`m4 plan ok invocation=${invocation} plan=${identity}`);
      return 0;
    }

    if (identity !== expected) refuse("planMismatch");
    target = deps.target(env);
    await claimWriteTarget(target);
    const policy = await target.accessPolicy();
    bound = { ...bound, accessPolicy: policy };
    order = planned.steps.map((s) => s.step);
    // Before any step: this write is now the target's latest, so no earlier accepted write can be promoted.
    await target.recordWrite(invocation, "started");
    publish("started");
    writing = true;
    const { staleAccess, ...report } = await runM4(sources, { writers: target.writers(), invocation, policy },
      deps.now().toISOString(), plan, (s) => confirmed.push(s));
    if (!receiptSafe(report)) throw new Error("m4.report.unsafe");
    // M-7 deletions: rows earlier runs imported that legacy no longer has, read from the id map on the writer
    // session. Nothing is deleted or changed; they are reported for disposition.
    const tables = [...new Set(Object.values(M4_ID_MAPPED).map((m) => m.table))];
    const mapped = await target.mappedLegacyIds([...tables, "brand_company"]);
    const vanishedIds = vanishedFromLegacy(sources, mapped);
    if (!Object.values(vanishedIds).every((ids) => ids.every((id) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)))) throw new Error("m4.report.unsafe");
    vanished = Object.fromEntries(Object.entries(vanishedIds).map(([step, ids]) => [step, ids.length]));
    const gone = Object.values(vanishedIds).reduce((n, ids) => n + ids.length, 0);
    // Brand links and staged person contacts are keyed otherwise: a row an earlier run wrote that this plan no longer
    // writes (legacy cleared the brand's company or the candidate's values, or archived or deleted it) is kept as it
    // is and reported, never deleted.
    const linked = new Set(plan.brandLinks.links.map((r) => r.brandLegacyId));
    // Company contacts: imported, still in legacy (else vanished), and no longer planned as a contact.
    const contactMap = M4_ID_MAPPED.company_contact, contactGone = new Set(vanishedIds.company_contact);
    const contactsPlanned = new Set(plan.contacts.contacts.map((r) => r.legacyId));
    const stagedByPlan = new Set(plan.personContacts.contacts.map((r) => r.legacyId));
    const staleIds = {
      legacy_access: [...staleAccess!].sort(),
      brand_company: [...new Set(mapped.filter((m) => m.legacyTable === "brand_company" && m.entity === "organization_brand" && !linked.has(m.legacyId)).map((m) => m.legacyId))].sort(),
      candidate_contact: (await target.stagedContactIds()).filter((id) => !stagedByPlan.has(id)),
      company_contact: [...new Set(mapped.filter((m) => m.legacyTable === contactMap.table && m.entity === contactMap.entity
        && !contactGone.has(m.legacyId) && !contactsPlanned.has(m.legacyId)).map((m) => m.legacyId))].sort(),
    };
    if (!Object.values(staleIds).every((ids) => ids.every((id) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)))) throw new Error("m4.report.unsafe");
    stale = { legacy_access: staleIds.legacy_access.length, brand_company: staleIds.brand_company.length, candidate_contact: staleIds.candidate_contact.length, company_contact: staleIds.company_contact.length };
    const left = stale.brand_company + stale.candidate_contact + stale.company_contact + stale.legacy_access;
    // The lock is checked once more immediately before the outcome is published.
    if (!await target.stillHeld()) throw new Error("m4.writerLost");
    writeWhole(reportPath, { ...report, schemaVersion: 2, invocation, ...bound, vanished: vanishedIds, stale: staleIds });
    // Refused rows win over every finding, held access included: a write with a conflict or a refusal is never
    // `incomplete`, so neither dispose nor promote accepts it. Its stale ids stay in the report for the re-run.
    const status = !report.ok ? "refused_rows" : gone > 0 || left > 0 ? "incomplete" : "ok";
    await target.recordWrite(invocation, status);
    // The activation point (0417): only once the `ok` receipt is on disk does legacy access go live for this write,
    // and the receipt is published again to say so. The first `ok` receipt already says `pending`, so no `ok` receipt
    // on disk is ever without an access state: from here until the `activated` receipt is on disk, a failure or a
    // lost receipt means unknown until reconciled (`m4 accessstatus` reads the durable handoff row), never off and
    // never a reason to replay the write. Until then the receipt on disk is `started`, which nothing accepts.
    if (status === "ok") { activating = true; access = "pending"; }
    publish(status);
    if (status === "ok") {
      await target.activateAccess(invocation);
      access = "activated";
      publish(status);
      activating = false;
    }
    for (const line of receipt(report)) deps.log(line);
    deps.log(`m4 write vanished=${gone} stale=${left}`);
    deps.log(`m4 write ${status} ok=${status === "ok"} access=${access ?? "off"} invocation=${invocation} plan=${identity}`);
    return status === "ok" ? 0 : 3;
  } catch (error) {
    if (error instanceof Refusal && !writing) {
      deps.error(`m4: refused.${error.message}`);
      try { publish("refused", error.message); } catch { return 1; }
      return 2;
    }
    const code = target?.lost() ? "m4.writerLost" : errorCode(error);
    if (activating) {
      // The write is stamped ok and its activation may have committed: the receipt stays `ok` and says so.
      if (access !== "activated") access = "unknown";
      deps.error(`m4: ${code} access=${access}`);
      try { publish("ok", code); } catch { /* the pending receipt on disk already says unknown until reconciled */ }
      return 1;
    }
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  } finally {
    // The writer lock is held until the terminal receipt above is published. After an unsettled
    // storage write nothing is released in-process: the process ends and its connections close.
    if (abandon) (deps.halt ?? ((code: number) => process.exit(code)))(1);
    else {
      await target?.close();
      if (lock.held) lock.release();
    }
  }
}

/**
 * `keycheck`: provisions, once, the target's civil ID key check (migration 0656), or confirms the
 * supplied key against it. The key comes from staging's platform configuration (the gateway's
 * CIVIL_ID_ENCRYPTION_KEY), never from a card. It reads no legacy data and writes nothing else.
 * Exit 0 when the check was set or the key opens it; 2 when refused (a mismatch is `civilKey`).
 */
async function keycheck(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void,
  bind: (bound: { revision: string; artifact: string; target: string }) => void, track: (target: WriteTarget) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  if (!UUID.test(targetId)) return refuse("destination");
  if (!env.M4_DATABASE_URL) return refuse("writeConfig");
  const key = keyFrom(env.M4_CIVIL_ID_ENCRYPTION_KEY);
  if (!key) return refuse("contactKeys");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  // From here every receipt names the verified build and the target it ran against: the evidence
  // a staging write's review requires that the check was provisioned by this exact artifact.
  bind({ revision, artifact, target: targetId });
  const target = deps.target(env);
  track(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.schemaReady()) return refuse("schema");
  const result = await target.provisionCivilKeyCheck(key, targetId);
  if (result === "mismatch") return refuse("civilKey");
  publish("ok");
  deps.log(`m4 keycheck ok invocation=${env.M4_INVOCATION} target=${targetId} revision=${revision} artifact=${artifact} check=${result === "set" ? "set" : "matched"}`);
  return 0;
}

/**
 * `promote`: moves linked people's staged contact values into the person-owned tables
 * (PostgresContactPromotion, migrations 0657-0659), one principal per transaction, under the
 * target's one-writer lock, so it never runs beside a `write`. It reads no legacy data.
 *
 * It consumes one accepted write only: M4_ACCEPTED_WRITE names a write invocation whose own
 * terminal receipt in M4_OUTPUT_DIR says ok for M4_EXPECTED_PLAN, for this target, revision and
 * artifact. Its contact digest key must have the fingerprint that write recorded (so a wrong but
 * well-formed key never records `mismatch`), and the staged table must hold exactly the contact
 * set that write recorded (so rows left by a partial, failed or other write are never consumed),
 * and the target's latest-write stamp (0665) must still name that write as ok, so a later write
 * stops it even when the staged set did not change.
 * The civil ID key must open the target's check. Then it walks every pending principal once, in
 * id order with a cursor, so repeats and skipped principals never end the walk early. The receipt
 * carries counts per outcome only. Exit 0 when the walk finished, 1 when it failed part way (a
 * re-run promotes only the rest), 2 when refused before any promotion.
 *
 * The M-7 gate (dormant; docs/lanes/cutover/M7-DISPOSITIONS.md). With M4_DISPOSITION, M4_DISPOSITION_CONFIRM and
 * M4_K6_BINDING all set, and only then, it accepts an `incomplete` write instead of an `ok` one, for that exact
 * invocation only: the write's receipt and report show nothing vanished, no stale brand link and exactly the
 * disposed stale contacts; a recorded and a confirmed disposition (`dispose`) by two distinct operators cover those
 * findings exactly; and the K-6 binding names the target, write, build, refresh, report digest, record, its digest,
 * the confirmation and both operators. Under the writer lock it checks again that both are operators, that every
 * disposed contact is still staged, that the staged set without them equals the write's contact digest, and that
 * the write is still the latest and still incomplete. Disposed contacts are never promoted. Without any of the three
 * the ordinary rule above applies unchanged; with only some of them, it refuses.
 */
async function promote(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string, promotion?: PromotionCounts) => void,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">) => void, track: (target: WriteTarget) => void,
  setDisposition: (d: NonNullable<M4Receipt["disposition"]>) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  if (!UUID.test(targetId)) return refuse("destination");
  const accepted = env.M4_ACCEPTED_WRITE ?? "";
  const expected = env.M4_EXPECTED_PLAN ?? "";
  if (!env.M4_DATABASE_URL || !UUID.test(accepted) || accepted === env.M4_INVOCATION || !HEX64.test(expected)) return refuse("writeConfig");
  const keys = contactKeysFrom(env, "write");
  if (!keys) return refuse("contactKeys");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  bind({ revision, artifact, target: targetId });
  const dir = env.M4_OUTPUT_DIR || DEFAULT_M4_OUTPUT_DIR;
  const gated = [env.M4_DISPOSITION, env.M4_DISPOSITION_CONFIRM, env.M4_K6_BINDING].filter((v) => v !== undefined).length;
  if (gated !== 0 && gated !== 3) return refuse("dispositionConfig");
  // The accepted write, by its own terminal receipt: ok for the reviewed plan, same target and build (incomplete under the gate).
  let write: Partial<M4Receipt> | undefined;
  try {
    write = JSON.parse(readFileSync(path.join(dir, `${accepted}.write.receipt.json`), "utf8")) as Partial<M4Receipt>;
  } catch { write = undefined; }
  const wanted = gated ? "incomplete" : "ok";
  if (!write || write.schemaVersion !== 2 || write.kind !== "write" || write.invocation !== accepted || write.status !== wanted || write.plan !== expected
    || write.target !== targetId || write.revision !== revision || write.artifact !== artifact
    || typeof write.contacts !== "string" || !HEX64.test(write.contacts) || typeof write.digestKey !== "string") return refuse("acceptedWrite");
  // A write whose access is not reconciled (0417), or whose run ended with a code, is never consumed: `m4 accessstatus` first.
  if (!accessSettled(write)) return refuse("accessUnreconciled");
  const base = { revision, artifact, target: targetId, plan: expected, acceptedWrite: accepted };
  bind(base);
  let gate: DispositionGate | undefined;
  if (gated) {
    const g = readGate(dir, env, deps.k6Signers ?? K6_SIGNERS, write as M4Receipt & { contacts: string }, { targetId, revision, artifact, accepted, expected });
    if (typeof g === "string") return refuse(g);
    gate = g;
    setDisposition({ step: "promote", findings: g.record.entries.length, decisions: decisionCounts(g.record.entries), digest: g.digest, k6: g.k6 });
  }
  if (digestKeyFingerprint(keys.digest) !== write.digestKey) return refuse("digestKey");
  const target = deps.target(env);
  track(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.promotionReady()) return refuse("promotionSchema");
  if (await target.civilKey(keys.civilId!) !== "ok") return refuse("civilKey");
  if (!await target.claimWriter()) return refuse("writerBusy");
  // Under the writer lock, so no write can change the staged set from here to the end.
  if (gate) {
    // Both approvals are still by distinct operators, judged together on one snapshot, and every disposed contact is still staged.
    if (!await target.operatorAdmins([gate.record.recordedBy, gate.confirmation.confirmedBy], write.operator!)) return refuse("operatorRole");
    let ids: readonly string[];
    try { ids = await target.stagedContactIds(); } catch { ids = []; }
    const present = new Set(ids);
    if (!gate.excluded.every((id) => present.has(id))) return refuse("stagedInput");
  }
  // Under the gate, exactly the disposed ids are removed first; every other difference still refuses.
  let staged: string;
  try { staged = await target.stagedContacts(gate?.excluded); } catch { staged = ""; }
  if (staged !== write.contacts) return refuse("stagedInput");
  // Under the writer lock: the accepted write must still be the target's latest, and ok (incomplete under the gate). A
  // later write (whatever it found, and whoever ran it) or one that failed or was killed after it stops this promotion.
  let last: { readonly invocation: string; readonly status: string } | null;
  try { last = await target.lastWrite(); } catch { last = null; }
  if (last?.invocation !== accepted || last.status !== wanted) return refuse("notLatestWrite");
  const counts: PromotionCounts = { promoted: 0, skipped: {}, phone: {}, handle: {}, civilId: {}, email: {} };
  const moved: string[] = [], unlinked: string[] = [];
  publish("started", undefined, counts);
  try {
    const promoter = target.promoter(gate?.excluded);
    let after: string | undefined;
    for (;;) {
      const batch = await promoter.pending(PROMOTE_BATCH, after);
      if (batch.length === 0) break;
      for (const id of batch) {
        if (after !== undefined && !(id > after)) throw new Error("m4.promoteOrder");
        countPromotion(counts, await promoter.promote(id));
        after = id;
      }
    }
    // M-7 (dispositions v2, A1): contacts earlier runs promoted whose legacy candidate is linked to another person now,
    // or to nobody, read under the writer lock once the walk ended. Nothing promoted is moved or removed: the person
    // keeps the values, and the run is reported incomplete until staff remediation (outside the importer) resolves it.
    let promoted: Awaited<ReturnType<WriteTarget["promotedContacts"]>>;
    try { promoted = await target.promotedContacts(); } catch { throw new Error("m4.promotedRead"); }
    for (const p of promoted) {
      if (!/^[1-9][0-9]{0,17}$/.test(p.legacyId)) throw new Error("m4.report.unsafe");
      if (p.linkedTo === null) unlinked.push(p.legacyId);
      else if (p.linkedTo !== p.principalId) moved.push(p.legacyId);
    }
    const byId = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
    moved.sort(byId); unlinked.sort(byId);
    if (!await target.stillHeld()) throw new Error("m4.writerLost");
  } catch (error) {
    const code = target.lost() ? "m4.writerLost" : error instanceof ContactPromotionError ? error.code : errorCode(error);
    deps.error(`m4: ${code}`);
    try { publish("failed", code, counts); } catch { /* the exit code still says failed */ }
    return 1;
  }
  const since = { moved: moved.length, unlinked: unlinked.length };
  const status = since.moved + since.unlinked === 0 ? "ok" : "incomplete";
  bind({ ...base, contactsSincePromoted: since });
  // The private report: legacy ids only, never a principal or a value.
  writeWhole(path.join(dir, `${env.M4_INVOCATION}.promote.report.json`), { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "promote",
    at: deps.now().toISOString(), contactsSincePromoted: { moved, unlinked } });
  publish(status, undefined, counts);
  const line = (name: string, m: Record<string, number>) => `${name} ${Object.entries(m).sort().map(([k, n]) => `${k}=${n}`).join(" ")}`.trimEnd();
  for (const l of [line("phone", counts.phone), line("handle", counts.handle), line("civilId", counts.civilId), line("email", counts.email), line("skipped", counts.skipped)]) deps.log(l);
  if (gate) deps.log(`m4 promote disposition=${gate.digest} k6=${gate.k6} disposed=${gate.excluded.length}`);
  deps.log(`promote sincePromoted moved=${since.moved} unlinked=${since.unlinked}`);
  deps.log(`m4 promote ${status} invocation=${env.M4_INVOCATION} target=${targetId} revision=${revision} artifact=${artifact} write=${accepted} promoted=${counts.promoted}`);
  return status === "ok" ? 0 : 3;
}

interface DispositionGate {
  readonly record: DispositionRecord;
  readonly confirmation: DispositionConfirmation;
  /** The record's digest. */
  readonly digest: string;
  /** The K-6 binding file's sha256. */
  readonly k6: string;
  /** The disposed legacy candidate ids, sorted. */
  readonly excluded: readonly string[];
}

const readJsonFile = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } };

/**
 * A recorded disposition and its own terminal receipt: ok, step record, and the receipt's digest is the record's.
 * Returns the record and digest, or null.
 */
function loadRecord(dir: string, invocation: string): { record: DispositionRecord; digest: string } | null {
  const record = readRecord(readJsonFile(path.join(dir, `${invocation}.dispose.report.json`)));
  const receipt = readJsonFile(path.join(dir, `${invocation}.dispose.receipt.json`)) as Partial<M4Receipt> | undefined;
  if (!record || record.invocation !== invocation) return null;
  const digest = digestOf("m4-disposition", record);
  if (receipt?.schemaVersion !== 2 || receipt.kind !== "dispose" || receipt.invocation !== invocation || receipt.status !== "ok"
    || receipt.disposition?.step !== "record" || receipt.disposition.digest !== digest) return null;
  return { record, digest };
}

/**
 * The write's private report, read once: its bytes' digest and its findings. Refuses when it is unreadable, or when
 * its findings disagree with the receipt's counts.
 */
function loadWriteReport(dir: string, write: Partial<M4Receipt>): { digest: string; findings: ReturnType<typeof findingsOfWriteReport> & object } | string {
  let bytes: Buffer;
  try { bytes = readFileSync(path.join(dir, `${write.invocation}.write.report.json`)); } catch { return "writeReport"; }
  let findings: ReturnType<typeof findingsOfWriteReport>;
  try { findings = findingsOfWriteReport(JSON.parse(bytes.toString("utf8")), write.invocation!); } catch { findings = null; }
  if (!findings || !write.vanished || !write.stale) return "writeReport";
  const counted = Object.values(write.vanished).reduce((n, v) => n + v, 0) + Object.values(write.stale).reduce((n, v) => n + v, 0);
  const per = (bucket: "vanished" | "stale", step: string) => findings!.filter((f) => f.bucket === bucket && f.step === step).length;
  if (counted !== findings.length || Object.entries(write.vanished).some(([step, n]) => per("vanished", step) !== n)
    || Object.entries(write.stale).some(([step, n]) => per("stale", step) !== n)) return "writeReport";
  return { digest: bytesDigest(bytes), findings };
}

/** The promotion gate's files, checked against each other and the accepted write; a refusal code or the gate. */
function readGate(dir: string, env: NodeJS.ProcessEnv, signers: readonly string[], write: M4Receipt,
  at: { targetId: string; revision: string; artifact: string; accepted: string; expected: string }): DispositionGate | string {
  const disp = env.M4_DISPOSITION ?? "", conf = env.M4_DISPOSITION_CONFIRM ?? "", k6Path = env.M4_K6_BINDING ?? "";
  if (!UUID.test(disp) || !UUID.test(conf) || disp === conf || !path.isAbsolute(k6Path)) return "dispositionConfig";
  const loaded = loadRecord(dir, disp);
  if (!loaded) return "disposition";
  const { record, digest } = loaded;
  if (record.target !== at.targetId || record.write !== at.accepted || record.plan !== at.expected || record.buildRevision !== at.revision
    || record.artifact !== at.artifact || digestOf("refresh", record.refresh) !== digestOf("refresh", write.refresh ?? null)) return "disposition";
  const confirmation = readConfirmation(readJsonFile(path.join(dir, `${conf}.dispose.report.json`)));
  const confReceipt = readJsonFile(path.join(dir, `${conf}.dispose.receipt.json`)) as Partial<M4Receipt> | undefined;
  if (!confirmation || confirmation.invocation !== conf || confirmation.disposition !== disp || confirmation.dispositionDigest !== digest
    || confirmation.target !== at.targetId || confirmation.write !== at.accepted
    || confReceipt?.schemaVersion !== 2 || confReceipt.kind !== "dispose" || confReceipt.invocation !== conf || confReceipt.status !== "ok"
    || confReceipt.disposition?.step !== "confirm" || confReceipt.disposition.digest !== digest) return "dispositionConfirm";
  if (confirmation.confirmedBy === record.recordedBy) return "sameOperator";
  const report = loadWriteReport(dir, write);
  if (typeof report === "string") return report;
  if (report.digest !== record.reportDigest) return "reportChanged";
  const coverage = checkCoverage(report.findings, record.entries);
  if (coverage) return coverage;
  // Only a binding signed by a pinned K-6 signer stands for the go/no-go; none is pinned until the cutover decision.
  if (signers.length === 0) return "k6Unpinned";
  let k6Bytes: Buffer;
  try { k6Bytes = readFileSync(k6Path); } catch { return "k6Binding"; }
  let k6: unknown;
  try { k6 = JSON.parse(k6Bytes.toString("utf8")); } catch { return "k6Binding"; }
  if (!k6Binds(k6, { target: at.targetId, write: at.accepted, buildRevision: at.revision, artifact: at.artifact, refresh: write.refresh ?? null,
    reportDigest: record.reportDigest, disposition: disp, dispositionDigest: digest, confirmation: conf, recordedBy: record.recordedBy, confirmedBy: confirmation.confirmedBy })) return "k6Binding";
  if (!k6Signed(k6, signers)) return "k6Signature";
  return { record, confirmation, digest, k6: bytesDigest(k6Bytes), excluded: disposedContactIds(record.entries) };
}

/**
 * `dispose` (M-7, dormant): an operator's disposition of one incomplete write's findings, recorded by one operator
 * and confirmed by another. It reads no legacy data and changes nothing in the database: it takes the writer lock
 * only so the write it covers stays the target's latest while it checks. See docs/lanes/cutover/M7-DISPOSITIONS.md.
 *
 *   dispose            M4_DISPOSE_WRITE names an incomplete write (its own terminal receipt, for M4_EXPECTED_PLAN, this
 *                      target, revision and artifact), M4_DISPOSE_INPUT the operator's entries (one per finding: mode,
 *                      bucket, step, legacyId, kind, decision, reason; optional SHU ticket), M4_DISPOSE_OPERATOR the
 *                      operator's principal. The entries must cover the write report's findings exactly, and every
 *                      finding must be eligible (only stale.candidate_contact in this version). The private report
 *                      is the record, bound to the write report's bytes by digest.
 *   dispose --confirm  M4_DISPOSITION names that record; M4_DISPOSE_OPERATOR a second, distinct operator. Everything
 *                      is checked again (write, report bytes, coverage, latest write); the private report is the
 *                      confirmation, bound to the record's digest.
 *
 * Each operator must exist, have an OIDC-verified current address and hold an admin grant on the write's operator
 * organization (OPERATOR_ADMIN_SQL). Neither step promotes anything; promotion also needs a K-6 binding (see
 * `promote`). The receipt carries counts and digests only. Exit 0 ok, 2 refused, 1 failed.
 */
async function dispose(deps: CliDeps, confirm: boolean, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, d?: NonNullable<M4Receipt["disposition"]>) => void,
  track: (target: WriteTarget) => void): Promise<number> {
  const { env } = deps;
  const invocation = env.M4_INVOCATION!;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  if (!UUID.test(targetId)) return refuse("destination");
  const operator = env.M4_DISPOSE_OPERATOR ?? "";
  if (!env.M4_DATABASE_URL || !PRINCIPAL_ID.test(operator)) return refuse("disposeConfig");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  let bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps"> = { revision, artifact, target: targetId };
  bind(bound);
  const dir = env.M4_OUTPUT_DIR || DEFAULT_M4_OUTPUT_DIR;

  let recorded: { record: DispositionRecord; digest: string } | undefined;
  let writeInvocation: string, expected: string;
  if (!confirm) {
    writeInvocation = env.M4_DISPOSE_WRITE ?? "";
    expected = env.M4_EXPECTED_PLAN ?? "";
    if (!UUID.test(writeInvocation) || writeInvocation === invocation || !HEX64.test(expected) || !env.M4_DISPOSE_INPUT || env.M4_DISPOSITION !== undefined) return refuse("disposeConfig");
  } else {
    const disp = env.M4_DISPOSITION ?? "";
    if (!UUID.test(disp) || disp === invocation || env.M4_DISPOSE_WRITE !== undefined || env.M4_DISPOSE_INPUT !== undefined) return refuse("disposeConfig");
    recorded = loadRecord(dir, disp) ?? undefined;
    if (!recorded || recorded.record.target !== targetId || recorded.record.buildRevision !== revision || recorded.record.artifact !== artifact) return refuse("disposition");
    if (recorded.record.recordedBy === operator) return refuse("sameOperator");
    writeInvocation = recorded.record.write;
    expected = recorded.record.plan;
  }
  // The write, by its own terminal receipt: incomplete for the reviewed plan, same target and build.
  const write = readJsonFile(path.join(dir, `${writeInvocation}.write.receipt.json`)) as Partial<M4Receipt> | undefined;
  if (!write || write.schemaVersion !== 2 || write.kind !== "write" || write.invocation !== writeInvocation || write.status !== "incomplete" || write.plan !== expected
    || write.target !== targetId || write.revision !== revision || write.artifact !== artifact || typeof write.operator !== "string" || !ORG_ID.test(write.operator)) return refuse("dispositionWrite");
  if (!accessSettled(write)) return refuse("accessUnreconciled");
  bound = { ...bound, plan: expected, acceptedWrite: writeInvocation };
  bind(bound);
  const report = loadWriteReport(dir, write);
  if (typeof report === "string") return refuse(report);
  if (recorded && (report.digest !== recorded.record.reportDigest)) return refuse("reportChanged");
  if (recorded && digestOf("refresh", recorded.record.refresh) !== digestOf("refresh", write.refresh ?? null)) return refuse("disposition");
  let entries: DispositionRecord["entries"], ticket: string | null;
  if (recorded) {
    ({ entries, ticket } = recorded.record);
  } else {
    let input: ReturnType<typeof parseDispositionInput>;
    try { input = parseDispositionInput(JSON.parse(readFileSync(env.M4_DISPOSE_INPUT!, "utf8"))); } catch { input = null; }
    if (!input) return refuse("dispositionInput");
    ({ entries, ticket } = input);
  }
  const coverage = checkCoverage(report.findings, entries);
  if (coverage) return refuse(coverage);

  const target = deps.target(env);
  track(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.lastWriteReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");
  // The recorder alone, or the recorder and the confirmer together on one snapshot.
  if (!await target.operatorAdmins(recorded ? [recorded.record.recordedBy, operator] : [operator], write.operator)) return refuse("operatorRole");
  let last: { readonly invocation: string; readonly status: string } | null;
  try { last = await target.lastWrite(); } catch { last = null; }
  if (last?.invocation !== writeInvocation || last.status !== "incomplete") return refuse("notLatestWrite");
  let ids: readonly string[];
  try { ids = await target.stagedContactIds(); } catch { ids = []; }
  const present = new Set(ids);
  if (!disposedContactIds(entries).every((id) => present.has(id))) return refuse("stagedInput");

  const sorted = [...entries].sort((a, b) => (a.step < b.step ? -1 : a.step > b.step ? 1 : a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0));
  const record: DispositionRecord = recorded?.record ?? { schemaVersion: 1, kind: "m4-disposition", revision: DISPOSITION_REVISION, invocation, target: targetId,
    write: writeInvocation, plan: expected, buildRevision: revision, artifact, refresh: write.refresh ?? null, reportDigest: report.digest,
    recordedBy: operator, ticket, entries: sorted };
  const digest = recorded?.digest ?? digestOf("m4-disposition", record);
  const file: DispositionRecord | DispositionConfirmation = recorded
    ? { schemaVersion: 1, kind: "m4-disposition-confirmation", invocation, disposition: recorded.record.invocation, dispositionDigest: digest,
      target: targetId, write: writeInvocation, confirmedBy: operator }
    : record;
  // The lock is checked once more immediately before the outcome is published.
  if (!await target.stillHeld()) {
    deps.error("m4: m4.writerLost");
    try { publish("failed", "m4.writerLost"); } catch { /* the exit code still says failed */ }
    return 1;
  }
  const step = recorded ? "confirm" : "record";
  writeWhole(reportPath, file);
  bind(bound, { step, findings: entries.length, decisions: decisionCounts(entries), digest });
  publish("ok");
  deps.log(`m4 dispose ${step} ok invocation=${invocation} target=${targetId} write=${writeInvocation} findings=${entries.length} disposition=${digest}`);
  return 0;
}

/**
 * `linkreport` (M-3): the identity link report for staff follow-up (readLinkReport): imported
 * candidates with no link, links to candidates the import does not carry, candidates linked to
 * more than one person over time, and promoted people whose contact values another person holds or
 * whose address did not match. It reads the target only, in one read-only snapshot, takes no lock
 * and writes nothing to the database. The private report (mode 600, never attached anywhere) holds
 * legacy candidate ids by rule; the receipt holds totals and counts per rule only. Exit 0 when the
 * report was written, 2 when refused, 1 when the read failed (`m3.link.reportFailed`).
 */
async function linkReport(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, links?: M4Receipt["links"]) => void,
  track: (target: WriteTarget) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  if (!UUID.test(targetId)) return refuse("destination");
  if (!env.M4_DATABASE_URL) return refuse("writeConfig");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const bound = { revision, artifact, target: targetId };
  bind(bound);
  const target = deps.target(env);
  track(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.linkReportReady()) return refuse("schema");
  let report: LinkReport;
  try { report = await target.linkReport(); } catch {
    deps.error("m4: m3.link.reportFailed");
    try { publish("failed", "m3.link.reportFailed"); } catch { /* the exit code still says failed */ }
    return 1;
  }
  const counts = linkReportCounts(report);
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "linkreport", at: deps.now().toISOString(), ...bound, ...report });
  bind(bound, counts);
  publish("ok");
  deps.log(`links imported=${counts.imported} linked=${counts.linked} ${Object.entries(counts.rules).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  deps.log(`m4 linkreport ok invocation=${env.M4_INVOCATION} target=${targetId} revision=${revision} artifact=${artifact}`);
  return 0;
}

/**
 * `doccheck` (M-2): checks each imported person's legacy documents, read-only, and records what a
 * copy step must find again. Under the refresh lock and bound to the refresh identity, it reads
 * the whole candidate table (counted before and after, readM2Sources), maps the documents of the
 * people M-1 imports with ownership over every row (planM2), then reads each object once through
 * the legacy bucket adapter (ranged GetObject only) and admits it with the platform's own rules.
 * It writes nothing to any database and copies nothing.
 *
 * When the refresh report carries provenance (mirror server id, schema and generation, lock path,
 * candidate count), the run refuses unless it holds the same lock file (`lockMismatch`), reads the
 * same server and schema (`mirrorMismatch`), finds the same generation in the mirror's own marker
 * (`generationMismatch`) and the candidate count the refresh recorded (`staleCount`), all before
 * any object read. A report without that provenance yields `documents.diagnostic: true`, which no
 * copy accepts.
 *
 * The private report (mode 600, on the staging host only) lists each checked document's legacy id,
 * kind, type, size and sha256, and each issue's legacy id, column and rule; never a key, name or
 * byte. The receipt holds counts per rule and the checked set's digest only.
 * Exit 0 when the report was written, 2 when refused before any object was read, 1 when failed.
 */
async function docCheck(deps: CliDeps, revision: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, documents?: DocCheckCounts) => void,
  track: (lock: SharedLock) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  let bucket: LegacyObjectReader;
  try { bucket = (deps.bucket ?? envBucket)(env); } catch { return refuse("bucketConfig"); }

  const lock = await deps.lock(lockPathFrom(env));
  track(lock);
  if (!lock.held) return refuse("locked");
  // Under the lock: the refresh identity and the copy it describes are read together.
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const today = kuwaitDay(deps.now().toISOString());
  const bound = { revision, artifact, refresh, today };
  bind(bound);

  // Bind the report to the mirror actually read: the same lock file the refresh held, the same
  // server it copied into, and the candidate table it counted. All before any object read.
  const provenance = refreshProvenance(last);
  const reader = deps.reader(env);
  if (provenance) {
    const bad = await mirrorBinding(env, reader, provenance);
    if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  }
  let sources;
  try { sources = await readM2Sources(reader); } catch (error) {
    if (error instanceof M2InputError && error.code === "m2.ownershipIncomplete") return refuse("ownershipIncomplete");
    return fail(error instanceof M2InputError ? error.code : "m2.read");
  }
  if (provenance && sources.candidate.length !== provenance.candidates) return refuse("staleCount");
  // Every equality check passed: only now is the generation this run read bound to its outcome.
  const verified = provenance ? { generation: provenance.generation } : undefined;
  const plan = planM2(sources, today);
  let check;
  try { check = await checkLegacyDocuments(plan.documents, bucket); } catch { return fail("m2.check"); }

  const counts = documentCheckCounts(check);
  const rules = { "document.badKey": 0, "document.sharedObject": 0, ...counts.rules } as Record<DocumentIssueRule | DocumentCheckRule, number>;
  for (const issue of plan.issues) rules[issue.rule]++;
  const documents: DocCheckCounts = { candidates: plan.candidates, mapped: plan.documents.length, checked: counts.checked,
    bytes: counts.bytes, rules, set: documentSetDigest(check.checked), ...(provenance ? {} : { diagnostic: true as const }) };
  // The private report names the whole verified mirror; the receipt carries the generation only.
  // A diagnostic result names none, and says so.
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "doccheck", at: deps.now().toISOString(), ...bound,
    revisions: { mapper: M2_DOCUMENT_MAPPER_REVISION, check: M2_DOCUMENT_CHECK_REVISION }, set: documents.set,
    ...(provenance ? { mirror: { serverId: provenance.serverId, schema: provenance.schema, generation: provenance.generation } } : { diagnostic: true }),
    documents: check.checked.map(({ legacyId, kind, mime, size, sha256 }) => ({ legacyId, kind, mime, size, sha256 })),
    issues: [...plan.issues, ...check.issues].map(({ rule, legacyId, field }) => ({ rule, legacyId, field })) });
  bind(verified ? { ...bound, mirror: verified } : bound, documents);
  publish("ok");
  deps.log(`documents candidates=${documents.candidates} mapped=${documents.mapped} checked=${documents.checked} bytes=${documents.bytes} ${Object.entries(rules).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  deps.log(`m4 doccheck ok invocation=${env.M4_INVOCATION} set=${documents.set}${verified ? ` generation=${verified.generation}` : " diagnostic=true"} revision=${revision} artifact=${artifact}`);
  return 0;
}

/**
 * Binds a refresh report's provenance to the mirror actually read: the same lock file the refresh
 * held, the same server and schema it copied into, and the generation it wrote into the mirror's
 * own marker (exactly one row). Null when all hold.
 */
async function mirrorBinding(env: NodeJS.ProcessEnv, reader: LegacyReader, provenance: NonNullable<ReturnType<typeof refreshProvenance>>):
  Promise<{ refuse: string } | { fail: string } | null> {
  if (path.resolve(lockPathFrom(env)) !== provenance.lock) return { refuse: "lockMismatch" };
  let mirror: Readonly<Record<string, unknown>> | undefined;
  try { mirror = (await reader.rows(MIRROR_IDENTITY_SQL, []))[0]; } catch { return { fail: "m2.read.mirror" }; }
  if (mirror?.id !== provenance.serverId || mirror?.schema !== provenance.schema) return { refuse: "mirrorMismatch" };
  if (Number(mirror?.markers) !== 1 || mirror?.generation !== provenance.generation) return { refuse: "generationMismatch" };
  return null;
}

/** Positive whole number from the environment, or the default; null when set but invalid. */
function envBound(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return /^[1-9][0-9]{0,12}$/.test(value) && Number.isSafeInteger(n) ? n : null;
}

/**
 * `doccopy` (M-2): stages the documents an accepted doccheck approved into the staging bucket and
 * `legacy_candidate_documents` (migration 0660), read again from the same mirror generation
 * (m2-copy). Nothing reaches a person's documents; promotion is a later step that takes only a
 * complete receipt whose staged set equals the accepted set.
 *
 * Before any object is read it requires:
 * - the accepted doccheck (`M4_ACCEPTED_DOCCHECK`): its ok receipt and private report, both for that
 *   invocation, with this run's verified build, a verified generation (never diagnostic), and the
 *   same set in the receipt, the report and recomputed from the report's documents (`acceptedDoccheck`);
 * - the staging database by its marker (`target`), the 0660 schema (`schema`), and a staging
 *   identity (`M4_STAGING_DOCUMENT_ACCOUNT_ID` and `M4_STAGING_DOCUMENT_BUCKET` together) that is the
 *   account and bucket both recorded on the marker, compared under the target gate before any object
 *   I/O, with a bucket that differs from legacy's and the live document bucket
 *   (`M4_LIVE_DOCUMENT_BUCKET`, required) (`documentBucket`), then the one-writer lock (`writerBusy`);
 * - under the refresh lock, a refresh whose generation is the accepted one, bound to the mirror read
 *   (`generationMismatch`, `lockMismatch`, `mirrorMismatch`), the whole candidate table at the
 *   refresh's count (`ownershipIncomplete`, `staleCount`), and an approved subset the fresh plan
 *   names exactly (`selection`).
 * The refresh lock is held from selection through the last source read. The run is bounded by
 * M4_DOCCOPY_MAX_DOCS (200), M4_DOCCOPY_MAX_APPROVED_BYTES (256 MiB of approved sizes),
 * M4_DOCCOPY_MAX_OBJECT_BYTES (10 MiB, hard per object, at most the approved-byte budget),
 * M4_DOCCOPY_MAX_MS (15 min), M4_DOCCOPY_OP_TIMEOUT_MS (60 s per storage call), M4_DOCCOPY_SETTLE_MS
 * (30 s for an aborted call to settle) and M4_DOCCOPY_MAX_LIST_PAGES (100 pages of 1000 keys).
 * It resumes only from its own checkpoint in the target (`legacy_document_copy_checkpoints`), keyed
 * by the accepted doccheck, target, staging account and bucket, generation, build and order. The
 * receipt carries only an opaque fingerprint of that identity (`staging`), never the account or bucket. A storage call that does
 * not settle publishes `failed` (`m2.copy.unsettled`) and ends the process without releasing locks.
 * Exit 0 when the checkpoint is complete, the staged set equals the accepted set and the orphan scan was
 * not truncated; 3 otherwise (resume with a fresh M4_INVOCATION and the same M4_ACCEPTED_DOCCHECK,
 * target, staging account and bucket, and build, never the invocation that already claimed the run);
 * 2 refused; 1 failed.
 */
async function docCopy(deps: CliDeps, revision: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, copy?: DocCopyCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, abandonLocks: () => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const targetId = env.M4_TARGET_ID ?? "";
  if (!UUID.test(targetId) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const limits = { maxDocuments: envBound(env.M4_DOCCOPY_MAX_DOCS, 200), maxApprovedBytes: envBound(env.M4_DOCCOPY_MAX_APPROVED_BYTES, 256 * 1024 * 1024),
    maxObjectBytes: envBound(env.M4_DOCCOPY_MAX_OBJECT_BYTES, 10 * 1024 * 1024), maxMs: envBound(env.M4_DOCCOPY_MAX_MS, 15 * 60 * 1000),
    opTimeoutMs: envBound(env.M4_DOCCOPY_OP_TIMEOUT_MS, 60 * 1000), settleMs: envBound(env.M4_DOCCOPY_SETTLE_MS, 30 * 1000),
    maxListPages: envBound(env.M4_DOCCOPY_MAX_LIST_PAGES, 100) };
  if (Object.values(limits).some((n) => n === null) || limits.maxObjectBytes! > limits.maxApprovedBytes!) return refuse("bounds");

  // The accepted doccheck, by its own receipt and private report.
  const accepted = env.M4_ACCEPTED_DOCCHECK ?? "";
  if (!UUID.test(accepted) || accepted === env.M4_INVOCATION) return refuse("acceptedDoccheck");
  const dir = env.M4_OUTPUT_DIR || DEFAULT_M4_OUTPUT_DIR;
  let check: Partial<M4Receipt> | undefined, checkReport: Record<string, unknown> | undefined;
  try {
    check = JSON.parse(readFileSync(path.join(dir, `${accepted}.doccheck.receipt.json`), "utf8")) as Partial<M4Receipt>;
    checkReport = JSON.parse(readFileSync(path.join(dir, `${accepted}.doccheck.report.json`), "utf8")) as Record<string, unknown>;
  } catch { check = undefined; }
  const generation = check?.mirror?.generation;
  const reportMirror = checkReport?.mirror as { generation?: unknown } | undefined;
  if (!check || !checkReport || check.schemaVersion !== 2 || check.kind !== "doccheck" || check.invocation !== accepted || check.status !== "ok"
    || checkReport.kind !== "doccheck" || checkReport.invocation !== accepted
    || check.revision !== revision || check.artifact !== artifact || checkReport.revision !== revision || checkReport.artifact !== artifact
    || typeof generation !== "string" || !GENERATION.test(generation) || reportMirror?.generation !== generation
    || check.documents?.diagnostic || checkReport.diagnostic !== undefined
    || typeof check.documents?.set !== "string" || checkReport.set !== check.documents.set || !Array.isArray(checkReport.documents)) return refuse("acceptedDoccheck");
  const acceptedSet = check.documents.set;
  let recomputed: string;
  try { recomputed = documentSetDigest(checkReport.documents as never); } catch { recomputed = ""; }
  if (recomputed !== acceptedSet) return refuse("acceptedDoccheck");
  const base = { revision, artifact, target: targetId, acceptedDoccheck: accepted, mirror: { generation } };
  bind(base);


  // The staging side: its account and bucket, distinct from legacy's and the live one, and the
  // staging database. The account and bucket together are the staging identity.
  const bucketName = env.M4_STAGING_DOCUMENT_BUCKET ?? "";
  const accountId = env.M4_STAGING_DOCUMENT_ACCOUNT_ID ?? "";
  const identity = stagingIdentity(accountId, bucketName);
  // The operator names the live document bucket too, so the run can prove it is not writing there.
  const live = env.M4_LIVE_DOCUMENT_BUCKET ?? "";
  if (!identity || !live || bucketName === live || bucketName === env.M4_LEGACY_BUCKET) return refuse("documentBucket");
  let objects: StagingObjects, legacy: LegacyObjectReader;
  try { objects = (deps.staging ?? envStaging)(env); } catch { return refuse("stagingConfig"); }
  try { legacy = (deps.bucket ?? envBucket)(env); } catch { return refuse("bucketConfig"); }
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.documentsReady()) return refuse("schema");
  // Under the target gate, before any object I/O: the recorded account and bucket, both.
  const recorded = await target.documentBucket();
  if (!recorded || recorded.account !== accountId || recorded.bucket !== bucketName) return refuse("documentBucket");
  const bound = { ...base, staging: stagingFingerprint(identity) };
  bind(bound);
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance || provenance.generation !== generation) return refuse("generationMismatch");
  const today = kuwaitDay(deps.now().toISOString());
  bind({ ...bound, refresh, today });
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  let sources;
  try { sources = await readM2Sources(reader); } catch (error) {
    if (error instanceof M2InputError && error.code === "m2.ownershipIncomplete") return refuse("ownershipIncomplete");
    return fail(error instanceof M2InputError ? error.code : "m2.read");
  }
  if (sources.candidate.length !== provenance.candidates) return refuse("staleCount");
  const selection = selectApproved(checkReport.documents, planM2(sources, today).documents);
  if (!selection) return refuse("selection");

  publish("started");
  let result;
  try {
    result = await copyLegacyDocuments(selection, { legacy, objects, store: target.documentStaging(), checkpoints: target.copyCheckpoints() },
      { generation, build: artifact, target: { id: targetId, bucket: identity }, invocations: { doccheck: accepted, copy: env.M4_INVOCATION! } },
      { maxDocuments: limits.maxDocuments!, maxApprovedBytes: limits.maxApprovedBytes!, maxObjectBytes: limits.maxObjectBytes!, maxMs: limits.maxMs!,
        opTimeoutMs: limits.opTimeoutMs!, settleMs: limits.settleMs!, maxListPages: limits.maxListPages!, listPageSize: 1000, now: () => Date.now() });
  } catch (error) {
    if (error instanceof M2CopyError && error.code === "m2.copy.unsettled") { abandonLocks(); return fail(error.code); }
    // Every staging row and checkpoint is written on the writer session, so a lost session surfaces as
    // a failed store call (`m2.copy.staging`); it is reported as the lost writer it is.
    return fail(target.lost() ? "m4.writerLost" : error instanceof M2CopyError ? error.code : "m2.copy");
  }
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const rules = copyCounts(result);
  const staged = documentSetDigest(result.verified);
  const counts: DocCopyCounts = { approved: selection.length, handled: result.outcomes.length, approvedBytes: result.approvedBytes, rules,
    checkpoint: result.checkpoint, staged, matchesAccepted: staged === acceptedSet, complete: result.complete,
    orphans: result.orphans.count, orphansTruncated: result.orphans.truncated };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "doccopy", at: deps.now().toISOString(), ...bound, refresh, today,
    revisions: { copy: M2_DOCUMENT_COPY_REVISION }, accepted: acceptedSet, staged, complete: result.complete, checkpoint: result.checkpoint,
    outcomes: result.outcomes, orphans: result.orphans });
  bind({ ...bound, refresh, today }, counts);
  const done = result.complete && counts.matchesAccepted && !result.orphans.truncated;
  publish(done ? "ok" : "incomplete");
  deps.log(`copy approved=${counts.approved} handled=${counts.handled} from=${result.checkpoint.from} credit=${result.checkpoint.credit} approvedBytes=${counts.approvedBytes} orphans=${counts.orphans} ${Object.entries(rules).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  deps.log(`m4 doccopy ${done ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} accepted=${accepted} generation=${generation} staged=${staged} complete=${result.complete}`);
  return done ? 0 : 3;
}

const DOC_PROMOTION_RULES: readonly DocPromotionRule[] = ["promoted", "personHeld", "alreadyPromoted", "notLinked", "linkChanged", "stagedChanged", "uploadInProgress", "ineligible", "stagingUnreadable", "promotedElsewhere"];
/**
 * Outcomes nothing later changes: recorded (promoted, personHeld, alreadyPromoted), or a principal
 * id the document store cannot own (ineligible, counted on every run, never a stall).
 */
const SETTLED = new Set<DocPromotionRule>(["promoted", "personHeld", "alreadyPromoted", "ineligible"]);
/** The database's C order (byte order of UTF-8), which JavaScript's UTF-16 comparison does not always match. */
const cOrder = (a: { principalId: string; kind: string }, b: { principalId: string; kind: string }): number =>
  Buffer.compare(Buffer.from(a.principalId), Buffer.from(b.principalId)) || Buffer.compare(Buffer.from(a.kind), Buffer.from(b.kind));

/**
 * `staffwork` (M-5 staff time): the legacy internal staff's work sessions, stand-up questions and
 * answers, and hours per day, through the work lane's mapper and import store (m5-staff.ts).
 *
 * Before any mirror read it requires the verified build (`provenance`), the operator organization
 * (`destination`, `operator`), the staging marker and target (`target`), migrations 0505, 0506,
 * 0508, 0509 and 0658 (`schema`) and the one-writer lock (`writerBusy`). Under the refresh lock
 * (`locked`) it requires an ok refresh with provenance (`refreshNotOk`, `refreshProvenance`) and
 * the mirror it names (`lockMismatch`, `mirrorMismatch`, `generationMismatch`), then reads the four
 * tables whole (`m5.inputIncomplete` refuses a read that is not the whole, unchanged table).
 *
 * Legacy staff resolve to principals by the one rule in m5-staff.ts (verified address key and an
 * operator staff or admin grant, one to one); everything else is reported. The writes are keyed by
 * legacy reference with a digest, so a re-run writes nothing new and a changed row is held, never
 * overwritten; the one update is ending an imported open session once legacy gives its end (counted as
 * `updated`). Nothing sends a notice. A failed write leaves the receipt listing the tables, in write
 * order, as unconfirmed: any of them may hold rows this run committed. The private report (mode 600, on the staging host only)
 * holds legacy staff ids by reason and legacy refs per table by code; the receipt holds counts.
 * Exit 0 when nothing is unexplained (no missing, extra or held row in any table), 3 when something
 * is, 2 refused, 1 failed.
 */
async function staffWorkRun(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, staffWork?: StaffWorkCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, trackOrder: (order: readonly string[]) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const operator = env.M4_OPERATOR_ORG_ID ?? "";
  if (!UUID.test(targetId) || !ORG_ID.test(operator) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const base = { revision, artifact, target: targetId, operator };
  bind(base);
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.hasOperator(operator)) return refuse("operator");
  if (!await target.staffWorkReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance) return refuse("refreshProvenance");
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  const bound = { ...base, refresh, mirror: { generation: provenance.generation } };
  bind(bound);
  let sources;
  try { sources = await readM5StaffSources(reader); } catch (error) {
    if (error instanceof M5InputError && error.code === "m5.inputIncomplete") return refuse("inputIncomplete");
    return fail(error instanceof M5InputError ? error.code : "m5.read");
  }

  publish("started");
  const { candidates, badIds } = staffCandidates(sources.staff);
  let resolution;
  try { resolution = await resolveStaff(candidates, target.staffMatcher(), operator); } catch { return fail("m5.staff.resolve"); }
  const plan = planStaffWork(sources, resolution);
  // Recorded before the first write: a failure from here lists every table as unconfirmed.
  trackOrder(M5_STAFF_TABLES);
  let outcome: StaffWorkOutcome;
  try { outcome = await runStaffWork(target.workImport(), plan); } catch { return fail(await target.stillHeld() ? "m5.staff.write" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const unresolved: Partial<Record<StaffUnresolved, number>> = badIds ? { badId: badIds } : {};
  const byReason: Partial<Record<StaffUnresolved, string[]>> = {};
  for (const [id, why] of [...resolution.unresolved].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    unresolved[why] = (unresolved[why] ?? 0) + 1;
    (byReason[why] ??= []).push(id);
  }
  const counts: StaffWorkCounts = { staff: { rows: sources.staff.length, resolved: resolution.principals.size, unresolved },
    tables: outcome.tables, clean: outcome.clean, complete: outcome.complete };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "staffwork", at: deps.now().toISOString(), ...bound,
    revisions: { staff: M5_STAFF_REVISION }, staff: { unresolved: byReason }, tables: outcome.refs });
  bind(bound, counts);
  publish(outcome.complete ? "ok" : "incomplete");
  for (const [table, t] of Object.entries(outcome.tables)) {
    deps.log(`staffwork ${table} legacy=${t.legacy} inserted=${t.inserted} unchanged=${t.unchanged} updated=${t.updated} conflicts=${t.conflicts} skipped=${t.skipped} missing=${t.missing} extra=${t.extra} held=${t.held} clean=${t.clean}`);
  }
  deps.log(`m4 staffwork ${outcome.complete ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} staff=${counts.staff.rows} resolved=${counts.staff.resolved} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);
  return outcome.complete ? 0 : 3;
}

/**
 * `candidatework` (M-5 candidate hours): legacy candidates' placements, work sessions and employer
 * decisions, through the work lane's mapper and import store (m5-candidate.ts).
 *
 * It has the gates of `staffwork`, with migrations 0202, 0215, 0500 to 0502, 0504 and 0650
 * (`schema`), and reads `candidate`, `candidate_working_hour`, `candidate_work_log_feedback` and
 * `candidate_working_date` whole (`m5.inputIncomplete`). A candidate imports only through the link
 * its person made (`legacy_account_links`) and a store only through the M-4 id map; everything else
 * is reported. The writes are keyed by legacy reference with a digest, so a re-run writes nothing
 * new and a changed row is held, never overwritten (ending an imported open placement is the one update);
 * nothing sends a notice. A failed write lists every table, in write order, as unconfirmed. The private report
 * (mode 600, on the staging host only) holds legacy refs per table by code and the candidates whose
 * current store could not be placed; the receipt holds counts. Still under the writer lock it reads the
 * imported sessions' totals per legacy candidate, store, Kuwait month and status and compares them with an
 * independent reading of legacy's hour rows (`compareLegacyHours`): a row not imported is a named gap, a
 * total_time that differs from the times a named adjustment. Exit 0 when nothing is unexplained (in any
 * table or in the totals), 3 when something is, 2 refused, 1 failed.
 */
async function candidateWorkRun(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, candidateWork?: CandidateWorkCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, trackOrder: (order: readonly string[]) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const operator = env.M4_OPERATOR_ORG_ID ?? "";
  if (!UUID.test(targetId) || !ORG_ID.test(operator) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const base = { revision, artifact, target: targetId, operator };
  bind(base);
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.hasOperator(operator)) return refuse("operator");
  if (!await target.candidateWorkReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance) return refuse("refreshProvenance");
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  const bound = { ...base, refresh, mirror: { generation: provenance.generation } };
  bind(bound);
  let sources;
  try { sources = await readM5CandidateSources(reader); } catch (error) {
    if (error instanceof M5CandidateInputError && error.code === "m5.inputIncomplete") return refuse("inputIncomplete");
    return fail(error instanceof M5CandidateInputError ? error.code : "m5.read");
  }

  publish("started");
  const ids = candidateLookupIds(sources);
  let links: ReadonlyMap<string, string>, stores: ReadonlyMap<string, MappedStore>;
  try { links = await target.candidateLinks()(ids.candidates); stores = await target.storeMap()(ids.stores); } catch { return fail("m5.candidate.resolve"); }
  const plan = planCandidateWork(sources, links, stores);
  // Recorded before the first write: a failure from here lists every table as unconfirmed.
  trackOrder(M5_CANDIDATE_TABLES);
  let outcome: CandidateWorkOutcome;
  try { outcome = await runCandidateWork(target.workImport(links), plan); } catch { return fail(await target.stillHeld() ? "m5.candidate.write" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");
  // Reads only: legacy day totals against the imported sessions now in force.
  let days: Awaited<ReturnType<typeof checkCandidateDays>>;
  try { days = await checkCandidateDays(target.workImport(links), plan, outcome.acceptedSessions); } catch { return fail(await target.stillHeld() ? "m5.candidate.days" : "m4.writerLost"); }
  // The read-back is part of this invocation's evidence: it counts only while this run still holds the writer.
  if (!await target.stillHeld()) return fail("m4.writerLost");
  // Legacy's hours, read independently of the planner from the same hour rows, against the imported sessions' totals
  // read back on the writer session (M-5 "reconciled"). The importer's reasons are the run's own: the plan's issues,
  // the sessions held back because their placement was not accepted (placement_not_accepted), and the sessions the
  // store refused. It reports codes on rows it also writes, so only rows this run did not accept are held. A stored
  // conflict is not a reason: legacy and the store disagree, so it stays unexplained.
  const accepted = new Set(outcome.acceptedSessions);
  const sessionRefs = outcome.refs.work_sessions;
  const notWritten = [...Object.entries(sessionRefs.issues), ...Object.entries(sessionRefs.refused)]
    .flatMap(([code, refs]) => (refs ?? []).filter((legacyRef) => !accepted.has(legacyRef)).map((legacyRef) => ({ legacyRef, code })));
  let totals: LegacyHoursReport;
  try {
    totals = compareLegacyHours(readLegacyHours(sources.candidate_working_hour, links, stores), await target.candidateWorkTotals()(), notWritten);
  } catch { return fail(await target.stillHeld() ? "m5.candidate.totals" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const totalsAgree = totals.unexplained.length === 0 && totals.unreadable.length === 0;
  const complete = outcome.complete && totalsAgree;
  const counts: CandidateWorkCounts = {
    candidates: { looked: ids.candidates.length, linked: links.size, people: outcome.people, unplaced: plan.unplaced.length, unplacedUnlinked: plan.unplacedUnlinked.length },
    stores: { looked: ids.stores.length, mapped: stores.size },
    tables: outcome.tables, days: days.counts,
    legacyTotals: {
      keys: totals.keys.length, matching: totals.keys.filter((k) => k.matches).length,
      gaps: Object.fromEntries(Object.entries(totals.gaps).map(([code, sum]) => [code, sum.sessions])),
      unexplained: totals.unexplained.length, unreadable: totals.unreadable.length, unusable: totals.unusable, clean: totals.clean,
    },
    clean: outcome.clean && totals.clean, complete,
  };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "candidatework", at: deps.now().toISOString(), ...bound,
    revisions: { candidate: M5_CANDIDATE_REVISION }, unplaced: plan.unplaced, unplacedUnlinked: plan.unplacedUnlinked, tables: outcome.refs, dayDrift: days.drift, legacyTotals: totals });
  bind(bound, counts);
  publish(complete ? "ok" : "incomplete");
  for (const [table, t] of Object.entries(outcome.tables)) {
    deps.log(`candidatework ${table} legacy=${t.legacy} inserted=${t.inserted} unchanged=${t.unchanged} updated=${t.updated} conflicts=${t.conflicts} skipped=${t.skipped} missing=${t.missing} extra=${t.extra} held=${t.held} clean=${t.clean}`);
  }
  deps.log(`candidatework days compared=${days.counts.compared} notCompared=${days.counts.notCompared} drift=${Object.values(days.counts.drift).reduce((a, b) => a + (b ?? 0), 0)} clean=${days.counts.clean}`);
  deps.log(`candidatework legacyTotals keys=${counts.legacyTotals.keys} matching=${counts.legacyTotals.matching} unexplained=${counts.legacyTotals.unexplained} unreadable=${counts.legacyTotals.unreadable} clean=${counts.legacyTotals.clean}`);
  deps.log(`m4 candidatework ${complete ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} linked=${links.size} people=${outcome.people} unplaced=${plan.unplaced.length} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);
  return complete ? 0 : 3;
}

/**
 * `payhistory` (M-5 finance history): legacy pay transfers into the tagged, immutable legacy pay
 * history read model (migration 0664), never into the pay lane's own tables.
 *
 * Before any mirror read it requires the verified build (`provenance`), the destination and operator,
 * the staging marker and target, the read model, links, stores and id maps (`schema`), the one-writer
 * lock (`writerBusy`), the refresh lock and an `ok` refresh with provenance, and the mirror bound to
 * that refresh's generation. It then reads `transfer`, `transfer_candidate` and `contract` whole with
 * fixed columns (`inputIncomplete` when a table changes during its read), resolves people through
 * `legacy_account_links` only, stores and companies through the M-4 id map, plans (`planPayHistory`),
 * writes every planned transfer whole on the lock-holding session (a replay with the same digest is
 * unchanged; another digest is a conflict, never overwritten), and reconciles the stored read model to
 * the plan from its persisted rows while it still holds the writer lock. Still under the lock, it reads the
 * read model's totals per legacy company, period and status and compares them with an independent reading of
 * the same legacy rows (`compareLegacyPayTotals`): a transfer not held as history must be a named gap.
 *
 * The receipt carries counts per code only; refs, digests and sums are in the private report. Exit 0
 * when the store holds exactly the plan, the write refused nothing and met no conflict, and the totals
 * leave nothing unexplained or unreadable (held source rows are reported for disposition, not hidden);
 * 3 when not; 2 refused; 1 failed.
 */
async function payHistoryRun(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, counts?: PayHistoryCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, trackOrder: (order: readonly string[]) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const operator = env.M4_OPERATOR_ORG_ID ?? "";
  if (!UUID.test(targetId) || !ORG_ID.test(operator) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const base = { revision, artifact, target: targetId, operator };
  bind(base);
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.hasOperator(operator)) return refuse("operator");
  if (!await target.payHistoryReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance) return refuse("refreshProvenance");
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  const bound = { ...base, refresh, mirror: { generation: provenance.generation } };
  bind(bound);
  let sources;
  try { sources = await readM5PaySources(reader); } catch (error) {
    if (error instanceof M5PayInputError && error.code === "m5pay.inputIncomplete") return refuse("inputIncomplete");
    return fail(error instanceof M5PayInputError ? error.code : "m5pay.read");
  }

  publish("started");
  const ids = payLookupIds(sources);
  let links: ReadonlyMap<string, string>, stores: ReadonlyMap<string, MappedStore>, companies: PayCompanyMap;
  try {
    links = await target.candidateLinks()(ids.candidates);
    stores = await target.storeMap()(ids.stores);
    companies = await target.companyMap()(ids.companies);
  } catch { return fail("m5pay.resolve"); }
  const plan = planPayHistory(sources, links, stores, companies);
  // Recorded before the write: a failure from here lists the read model as unconfirmed.
  trackOrder(["legacy_pay_history"]);
  let written: Awaited<ReturnType<PostgresLegacyPayHistoryStore["importTransfers"]>>;
  try { written = await target.payHistory().importTransfers(plan.transfers, plan.lineCandidates); } catch { return fail(await target.stillHeld() ? "m5pay.write" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");
  // Reads only, on the writer session: the read model as persisted, against this plan.
  let reconciled: HistoryReconciliation;
  try { reconciled = reconcilePayHistory(plan, await target.payHistory().stored()); } catch { return fail(await target.stillHeld() ? "m5pay.reconcile" : "m4.writerLost"); }
  // The read-back is part of this invocation's evidence: it counts only while this run still holds the writer.
  if (!await target.stillHeld()) return fail("m4.writerLost");
  // Legacy's totals, read independently of the planner from the same source rows, against the read model's totals
  // read back on the writer session: every transfer not held as history must be a named gap (M-5 "reconciled").
  let totals: LegacyPayTotalsReport;
  try {
    totals = compareLegacyPayTotals(readLegacyPayTotals({ transfer: sources.transfer, transfer_candidate: sources.transfer_candidate }),
      await target.payHistoryTotals()(), plan.held.transfers);
  } catch { return fail(await target.stillHeld() ? "m5pay.totals" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const refused: Record<string, number> = {};
  for (const r of written.refused) refused[r.code] = (refused[r.code] ?? 0) + 1;
  const t = reconciled.transfers, l = reconciled.lines;
  const totalsAgree = totals.unexplained.length === 0 && totals.unreadable.length === 0;
  const complete = reconciled.storeMatchesPlan && written.conflicts.length === 0 && written.refused.length === 0 && totalsAgree;
  const counts: PayHistoryCounts = {
    lookups: {
      candidates: { looked: ids.candidates.length, linked: links.size },
      stores: { looked: ids.stores.length, mapped: stores.size },
      companies: { looked: ids.companies.length, mapped: companies.size },
    },
    plan: payHistoryCounts(plan),
    write: { inserted: written.inserted, unchanged: written.unchanged, conflicts: written.conflicts.length, refused: Object.fromEntries(Object.entries(refused).sort(([a], [b]) => a.localeCompare(b))) },
    reconciliation: {
      transfers: { missing: t.missing.length, extra: t.extra.length, changed: t.changed.length, duplicated: t.duplicated.length, childrenDiffer: t.childrenDiffer.length },
      lines: { missing: l.missing.length, extra: l.extra.length, changed: l.changed.length, duplicated: l.duplicated.length, badAmount: l.badAmount.length,
        amountDiffers: l.amountDiffers.length, settlementDiffers: l.settlementDiffers.length, groupingDiffers: l.groupingDiffers.length },
      totalsAgree: JSON.stringify(reconciled.totals.planned) === JSON.stringify(reconciled.totals.stored),
      storeMatchesPlan: reconciled.storeMatchesPlan, sourceComplete: reconciled.sourceComplete,
    },
    legacyTotals: {
      keys: totals.keys.length, matching: totals.keys.filter((k) => k.matches).length,
      gaps: Object.fromEntries(Object.entries(totals.gaps).map(([code, sum]) => [code, sum.transfers])),
      unexplained: totals.unexplained.length, unreadable: totals.unreadable.length,
      excluded: totals.excluded, orphanLines: totals.orphanLines, unusable: totals.unusable, clean: totals.clean,
    },
    complete, clean: complete && reconciled.sourceComplete && totals.clean,
  };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "payhistory", at: deps.now().toISOString(), ...bound,
    revisions: { pay: M5_PAY_REVISION }, held: plan.held, tracked: plan.tracked, excluded: plan.excluded,
    excludedUnaccounted: plan.excludedUnaccounted, unaccounted: plan.unaccounted,
    write: { inserted: written.inserted, unchanged: written.unchanged, conflicts: written.conflicts, refused: written.refused },
    reconciliation: reconciled, legacyTotals: totals });
  bind(bound, counts);
  publish(complete ? "ok" : "incomplete");
  deps.log(`payhistory plan transfers=${counts.plan.transfers} lines=${counts.plan.lines} settledLines=${counts.plan.settledLines} heldTransfers=${plan.held.transfers.length} heldLines=${plan.held.lines.length} excluded=${counts.plan.excluded}`);
  deps.log(`payhistory write inserted=${written.inserted} unchanged=${written.unchanged} conflicts=${written.conflicts.length} refused=${written.refused.length}`);
  deps.log(`payhistory legacyTotals keys=${counts.legacyTotals.keys} matching=${counts.legacyTotals.matching} unexplained=${counts.legacyTotals.unexplained} unreadable=${counts.legacyTotals.unreadable} clean=${counts.legacyTotals.clean}`);
  deps.log(`m4 payhistory ${complete ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} storeMatchesPlan=${reconciled.storeMatchesPlan} sourceComplete=${reconciled.sourceComplete} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);
  return complete ? 0 : 3;
}

/**
 * `paycontracts` (M-5 pay contracts): legacy `contract` rows and their one detail row, written as `pay_contracts`
 * rows (0182) and mapped in `legacy_id_maps` ('contract'). Dormant: synthetic tests only until a staging run is
 * authorized by the plan. Design: /mnt/project-files/importer/paycontracts/DESIGN.md.
 *
 * It has the gates of `payhistory` (staging marker, operator, writer claim, refresh lock and mirror generation), with
 * migrations 0182, 0202, 0215, 0422 and 0650 (`schema`). A candidate resolves to the live legacy link, else the held
 * person (`m4 heldpeople`), rechecked `FOR SHARE` in the store's commit; a company and a store through the M-4 maps; a
 * currency through the catalogue. Values are copied exactly; anything the 0182 checks would refuse is held by code,
 * never altered. A changed legacy row is a conflict, never an overwrite. The private report (mode 600) holds legacy
 * contract refs and codes; the receipt holds counts per type and code. Exit 0 when every legacy row is planned or held,
 * the store refused nothing and met no conflict, and the persisted rows match the plan; 3 when not, 2 refused, 1 failed.
 */
async function payContractsRun(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, counts?: PayContractCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, trackOrder: (order: readonly string[]) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const operator = env.M4_OPERATOR_ORG_ID ?? "";
  if (!UUID.test(targetId) || !ORG_ID.test(operator) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const base = { revision, artifact, target: targetId, operator };
  bind(base);
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.hasOperator(operator)) return refuse("operator");
  if (!await target.payContractsReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance) return refuse("refreshProvenance");
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  const bound = { ...base, refresh, mirror: { generation: provenance.generation } };
  bind(bound);
  let sources;
  try { sources = await readM5ContractSources(reader); } catch (error) {
    if (error instanceof M5ContractInputError && error.code === "m5contract.inputIncomplete") return refuse("inputIncomplete");
    return fail(error instanceof M5ContractInputError ? error.code : "m5contract.read");
  }

  publish("started");
  const ids = contractLookupIds(sources);
  let people: ContractPeople, companies: PayCompanyMap, stores: ReadonlyMap<string, MappedStore>, currencies: ContractCurrencies;
  try {
    people = await target.contractPeople()(ids.candidates);
    companies = await target.companyMap()(ids.companies);
    stores = await target.storeMap()(ids.stores);
    currencies = await target.currencyMap()(ids.currencies);
  } catch { return fail("m5contract.resolve"); }
  const plan = planPayContracts(sources, people, companies, new Map([...stores].map(([k, v]) => [k, v.storeId])), currencies, kuwaitDay(deps.now().toISOString()));
  if (plan.unexplained !== 0) return fail("m5contract.unexplained");
  // Recorded before the write: a failure from here lists the contracts as unconfirmed.
  trackOrder(["pay_contracts"]);
  let written: Awaited<ReturnType<PostgresLegacyPayContractStore["importContracts"]>>;
  try { written = await target.payContracts().importContracts(plan.contracts); } catch { return fail(await target.stillHeld() ? "m5contract.write" : "m4.writerLost"); }
  if (!await target.stillHeld()) return fail("m4.writerLost");
  let reconciled: ReturnType<typeof reconcileContracts>;
  try {
    const legacyRefs = new Set(sources.contract.map((r) => r.contract_uuid).filter((v): v is string => typeof v === "string"));
    reconciled = reconcileContracts(plan, await target.payContracts().stored(), legacyRefs);
  } catch { return fail(await target.stillHeld() ? "m5contract.reconcile" : "m4.writerLost"); }
  // The read-back is part of this invocation's evidence: it counts only while this run still holds the writer.
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const refused: Record<string, number> = {};
  for (const r of written.refused) refused[r.code] = (refused[r.code] ?? 0) + 1;
  const complete = reconciled.storeMatchesPlan && written.conflicts.length === 0 && written.refused.length === 0;
  const counts: PayContractCounts = {
    lookups: {
      candidates: { looked: ids.candidates.length, resolved: people.size },
      companies: { looked: ids.companies.length, mapped: companies.size },
      stores: { looked: ids.stores.length, mapped: stores.size },
      currencies: { looked: ids.currencies.length, mapped: currencies.size },
    },
    byType: Object.fromEntries([...PAY_MODELS, "unknown" as const].map((t) => [t, plan.byType[t]])),
    held: contractHeldCounts(plan),
    autoGenerateIgnored: plan.autoGenerateIgnored,
    unexplained: plan.unexplained,
    write: { inserted: written.inserted, unchanged: written.unchanged, conflicts: written.conflicts.length, refused: Object.fromEntries(Object.entries(refused).sort(([a], [b]) => a.localeCompare(b))) },
    reconciliation: { missing: reconciled.missing.length, changed: reconciled.changed.length, vanished: reconciled.vanished.length,
      heldButStored: reconciled.heldButStored.length, storeMatchesPlan: reconciled.storeMatchesPlan },
    complete, clean: complete && plan.held.length === 0,
  };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "paycontracts", at: deps.now().toISOString(), ...bound,
    revisions: { contracts: M5_CONTRACT_REVISION }, held: plan.held,
    billingCompanies: plan.contracts.filter((c) => c.billingCompanyLegacyId !== "").map((c) => ({ legacyRef: c.legacyRef, billingCompany: c.billingCompanyLegacyId })),
    write: { inserted: written.inserted, unchanged: written.unchanged, conflicts: written.conflicts, refused: written.refused },
    reconciliation: reconciled });
  bind(bound, counts);
  publish(complete ? "ok" : "incomplete");
  for (const t of [...PAY_MODELS, "unknown" as const]) {
    const c = plan.byType[t];
    deps.log(`paycontracts type=${t} legacy=${c.legacy} notDeleted=${c.notDeleted} activeToday=${c.activeToday} planned=${c.planned} held=${c.held}`);
  }
  deps.log(`paycontracts write inserted=${written.inserted} unchanged=${written.unchanged} conflicts=${written.conflicts.length} refused=${written.refused.length}`);
  deps.log(`m4 paycontracts ${complete ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} storeMatchesPlan=${reconciled.storeMatchesPlan} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);
  return complete ? 0 : 3;
}

/**
 * `recruit` (M-5 recruit history): the whole recruit import chain in one run, through the recruit
 * planners and `PostgresRecruitImportStore` (recruit-run.ts): requests, full-timers, suggestions,
 * stories, invitations, applications, interviews, jobs, job interests, checklist steps and ticks.
 * Dormant: no run on real data until the recruit activation gates (immutable source or snapshot
 * proof, reconciliation and its own authorization) are met.
 *
 * It has the gates of `staffwork`, with migrations 0450 to 0468, 0650, 0658, 0710 and 0711
 * (`schema`), and reads every recruit source table whole, then legacy `staff`
 * (`inputIncomplete` when a table changes during its read). Organizations, people and catalogue
 * items resolve only through the M-4 and M-1 id maps, and legacy staff only by the M-5 staff rule;
 * nothing is created to make a row fit. Each slice after the first is planned against only the
 * parents this run accepted. The writes are insert only and digest-keyed, so a re-run writes nothing
 * new and a changed row is a conflict, never overwritten; no stage, status, outbox row or notice is
 * made. Every slice is then reconciled from its persisted rows while the run still holds the writer.
 * A failed write lists every slice, in write order, as unconfirmed. The private report (mode 600, on
 * the staging host only) holds legacy refs per slice and code and the unresolved staff ids; the
 * receipt holds counts and codes. Exit 0 when every slice reconciles to its plan and the store
 * refused nothing and met no conflict (held source rows are reported for disposition, not hidden),
 * 3 when not, 2 refused, 1 failed.
 */
async function recruitRun(deps: CliDeps, revision: string, targetId: string,
  publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, counts?: RecruitCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void, trackOrder: (order: readonly string[]) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const operator = env.M4_OPERATOR_ORG_ID ?? "";
  if (!UUID.test(targetId) || !ORG_ID.test(operator) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const base = { revision, artifact, target: targetId, operator };
  bind(base);
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.hasOperator(operator)) return refuse("operator");
  if (!await target.recruitReady()) return refuse("schema");
  if (!await target.claimWriter()) return refuse("writerBusy");

  const lock = await deps.lock(lockPathFrom(env));
  trackLock(lock);
  if (!lock.held) return refuse("locked");
  let last: unknown;
  try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
  const refresh = refreshIdentity(last);
  if (!refresh) return refuse("refreshNotOk");
  const provenance = refreshProvenance(last);
  if (!provenance) return refuse("refreshProvenance");
  const reader = deps.reader(env);
  const bad = await mirrorBinding(env, reader, provenance);
  if (bad) return "refuse" in bad ? refuse(bad.refuse) : fail(bad.fail);
  const today = kuwaitDay(deps.now().toISOString());
  const bound = { ...base, refresh, mirror: { generation: provenance.generation }, today };
  bind(bound);
  let sources;
  try { sources = await readRecruitSources(reader); } catch (error) {
    if (error instanceof RecruitRunInputError && error.code === "recruit.inputIncomplete") return refuse("inputIncomplete");
    return fail(error instanceof RecruitRunInputError ? error.code : "recruit.read");
  }

  publish("started");
  const ids = recruitLookupIds(sources);
  const { candidates: staffRows, badIds } = staffCandidates(sources.staff);
  let companies: ReadonlyMap<string, string>, people: ReadonlyMap<string, string>, catalogue: ReadonlyMap<string, string>, staff;
  const maps = target.recruitMaps();
  try {
    companies = await maps.companies(ids.companies);
    people = await maps.people(ids.candidates);
    catalogue = await maps.catalogue(ids.catalogue);
    staff = await resolveStaff(staffRows, target.staffMatcher(), operator);
  } catch { return fail("recruit.resolve"); }
  // Recorded before the first write: a failure from here lists every slice as unconfirmed.
  trackOrder(RECRUIT_SLICES);
  let outcome: RecruitOutcome;
  try { outcome = await runRecruitChain(target.recruitImport(people), sources, { companies, people, catalogue, staff }, today); }
  catch { return fail(await target.stillHeld() ? "recruit.write" : "m4.writerLost"); }
  // The reconciliation is part of this invocation's evidence: it counts only while this run still holds the writer.
  if (!await target.stillHeld()) return fail("m4.writerLost");

  const unresolved: Partial<Record<StaffUnresolved, number>> = badIds ? { badId: badIds } : {};
  const byReason: Partial<Record<StaffUnresolved, string[]>> = {};
  for (const [id, why] of [...staff.unresolved].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    unresolved[why] = (unresolved[why] ?? 0) + 1;
    (byReason[why] ??= []).push(id);
  }
  const counts: RecruitCounts = {
    lookups: {
      companies: { looked: ids.companies.length, mapped: companies.size },
      people: { looked: ids.candidates.length, mapped: people.size },
      catalogue: { looked: ids.catalogue.length, mapped: catalogue.size },
      staff: { rows: sources.staff.length, resolved: staff.principals.size, unresolved,
        referenced: ids.staff.length, referencedResolved: ids.staff.filter((id) => staff.principals.has(id)).length },
    },
    slices: outcome.slices, unaccounted: outcome.unaccounted, evaluationsHeld: outcome.evaluationsHeld, stories: outcome.stories,
    complete: outcome.complete, clean: outcome.clean,
  };
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "recruit", at: deps.now().toISOString(), ...bound,
    revisions: RECRUIT_RUN_REVISIONS, staff: { unresolved: byReason }, slices: outcome.refs });
  // The run's evidence counts only while its people read still holds the links. Each write rechecked its person's link
  // in its own transaction (linkChanged), so a lost hold leaves no stale row; the private report above names any refusal.
  if (!await maps.peopleHeld()) return fail("recruit.linksLost");
  // The people probe waits on its own session, so the writer is checked again at the receipt boundary: a writer lost
  // during that wait fails the run, never an ok receipt. Fencing and the receipt file are still not one atomic step.
  if (!await target.stillHeld()) return fail("m4.writerLost");
  bind(bound, counts);
  publish(outcome.complete ? "ok" : "incomplete");
  for (const k of RECRUIT_SLICES) {
    const c = outcome.slices[k];
    deps.log(`recruit ${k} planned=${c.planned} issues=${Object.values(c.issues).reduce((a, b) => a + b, 0)} inserted=${c.inserted} unchanged=${c.unchanged} conflicts=${c.conflicts} refused=${Object.values(c.refused).reduce((a, b) => a + b, 0)} missing=${c.missing} changed=${c.changed} extra=${c.extra} held=${c.held} edited=${c.edited} matches=${c.receiptMatchesPlan && c.liveMatchesPlan}`);
  }
  deps.log(`m4 recruit ${outcome.complete ? "ok" : "incomplete"} invocation=${env.M4_INVOCATION} clean=${outcome.clean} generation=${provenance.generation} revision=${revision} artifact=${artifact}`);
  return outcome.complete ? 0 : 3;
}

/**
 * `docpromote` (M-2): promotes the staged documents of one complete doccopy into linked people's
 * empty slots (legacy-promotion, migration 0662). It reads no legacy data and needs no refresh lock.
 *
 * Before any object read it requires:
 * - the verified build (`provenance`) and bounds (`bounds`);
 * - the accepted doccopy (`M4_ACCEPTED_DOCCOPY`): its version-2 receipt and private report, status
 *   ok, complete, staged set equal to its accepted set, orphan scan not truncated, the same build and
 *   target, and a staged digest equal to `M4_EXPECTED_STAGED`, the digest the operator accepted; and
 *   the doccheck it consumed, whose report's documents recompute to that digest: that is the selected
 *   set (`acceptedCopy`);
 * - the staging identity (`M4_STAGING_DOCUMENT_ACCOUNT_ID` and `_BUCKET`) whose fingerprint is the
 *   receipt's and which the marker records, and a live bucket (`M4_LIVE_DOCUMENT_BUCKET`) that is
 *   neither the staging nor the legacy bucket (`documentBucket`), and the live store's settings
 *   (`promoterConfig`);
 * - the staging marker and target (`target`), migrations 0661 (authoritative) and 0662 (`schema`);
 * - the destination (M4_LIVE_DOCUMENT_ACCOUNT_ID, M4_LIVE_DOCUMENT_BUCKET, M4_DOCUMENT_ORG_ID) equal
 *   to the one this database records for its staging environment (0662), account, bucket and
 *   organization, never the staging copy's (`promotionDestination`); the receipt carries its
 *   fingerprint only;
 * - then the one-writer lock (`writerBusy`), and under it every selected document staged in the
 *   receipt's generation exactly as selected (`stagedInput`).
 * It then walks the linked, unrecorded (person, kind) pairs of that generation in C order with a
 * cursor, only those the selected set names, reads each staged object back from staging (bounded by
 * its recorded size) and hands it to the promotion, which rechecks link, staged row and slot under
 * the person's lock. Before each pair, and again after its staged read, it checks that the writer
 * lock is still held, because the promotion commits on the document store's own sessions: once the
 * lock is lost the run stops and fails `m4.writerLost`, whatever error the walk then meets. A lock
 * lost between the last check and the promotion's commit lets that one pair commit (recorded, never
 * twice; see the walk). Bounded by M4_DOCPROMOTE_MAX_DOCS (500)
 * and M4_DOCPROMOTE_MAX_MS (15 min).
 * The receipt carries counts per outcome only. Exit 0 when the walk reached the end and every pair
 * it met is settled; 3 when bounded or a pair is left to retry (an upload in progress, a link that
 * changed, a staged object that did not read back); 2 refused; 1 failed (the promotion's fixed
 * code; each person commits on their own, so a re-run takes only the rest).
 */
async function docPromote(deps: CliDeps, revision: string, publish: (status: M4Receipt["status"], code?: string) => void, reportPath: string,
  bind: (bound: Omit<M4Receipt, "schemaVersion" | "invocation" | "kind" | "status" | "at" | "steps">, counts?: DocPromotionCounts) => void,
  trackLock: (lock: SharedLock) => void, trackTarget: (target: WriteTarget) => void): Promise<number> {
  const { env } = deps;
  const refuse = (code: string): number => {
    deps.error(`m4: refused.${code}`);
    try { publish("refused", code); } catch { return 1; }
    return 2;
  };
  const fail = (code: string): number => {
    deps.error(`m4: ${code}`);
    try { publish("failed", code); } catch { /* the exit code still says failed */ }
    return 1;
  };
  const targetId = env.M4_TARGET_ID ?? "";
  if (!UUID.test(targetId) || !env.M4_DATABASE_URL) return refuse("destination");
  const artifact = env.M4_ARTIFACT_DIGEST ?? "";
  const built = deps.provenance();
  if (!HEX64.test(artifact) || built.head !== revision || !built.clean || built.artifact !== artifact) return refuse("provenance");
  const maxDocs = envBound(env.M4_DOCPROMOTE_MAX_DOCS, 500), maxMs = envBound(env.M4_DOCPROMOTE_MAX_MS, 15 * 60 * 1000);
  if (maxDocs === null || maxMs === null) return refuse("bounds");

  // The accepted copy, by its own receipt and report, and the selection its doccheck approved.
  const accepted = env.M4_ACCEPTED_DOCCOPY ?? "";
  const expected = env.M4_EXPECTED_STAGED ?? "";
  if (!UUID.test(accepted) || accepted === env.M4_INVOCATION || !HEX64.test(expected)) return refuse("acceptedCopy");
  const dir = env.M4_OUTPUT_DIR || DEFAULT_M4_OUTPUT_DIR;
  const readJson = (name: string): Record<string, any> | undefined => {
    try { return JSON.parse(readFileSync(path.join(dir, name), "utf8")) as Record<string, any>; } catch { return undefined; }
  };
  const copy = readJson(`${accepted}.doccopy.receipt.json`) as Partial<M4Receipt> | undefined;
  const copyReport = readJson(`${accepted}.doccopy.report.json`);
  const generation = copy?.mirror?.generation;
  const doccheck = copy?.acceptedDoccheck;
  const c = copy?.copy;
  if (!copy || !copyReport || copy.schemaVersion !== 2 || copy.kind !== "doccopy" || copy.invocation !== accepted || copy.status !== "ok"
    || copy.revision !== revision || copy.artifact !== artifact || copy.target !== targetId
    || typeof generation !== "string" || !GENERATION.test(generation) || typeof doccheck !== "string" || !UUID.test(doccheck)
    || typeof copy.staging !== "string" || !HEX64.test(copy.staging)
    || !c || c.complete !== true || c.matchesAccepted !== true || c.orphansTruncated !== false || c.staged !== expected
    || copyReport.kind !== "doccopy" || copyReport.invocation !== accepted || copyReport.acceptedDoccheck !== doccheck
    || copyReport.mirror?.generation !== generation || copyReport.staging !== copy.staging || copyReport.target !== targetId
    || copyReport.complete !== true || copyReport.staged !== expected || copyReport.accepted !== expected) return refuse("acceptedCopy");
  const checkReport = readJson(`${doccheck}.doccheck.report.json`);
  if (!checkReport || checkReport.kind !== "doccheck" || checkReport.invocation !== doccheck || checkReport.mirror?.generation !== generation
    || checkReport.diagnostic !== undefined || !Array.isArray(checkReport.documents)) return refuse("acceptedCopy");
  const selected = checkReport.documents as CheckedDocument[];
  let recomputed: string;
  try { recomputed = documentSetDigest(selected); } catch { recomputed = ""; }
  if (recomputed !== expected) return refuse("acceptedCopy");
  const tuple = (legacyId: string, kind: string) => `${legacyId}\u0000${kind}`;
  const selection = new Map(selected.map((d) => [tuple(d.legacyId, d.kind), d] as const));
  if (selection.size !== selected.length) return refuse("acceptedCopy");
  let base: Parameters<typeof bind>[0] = { revision, artifact, target: targetId, acceptedCopy: accepted, acceptedDoccheck: doccheck, mirror: { generation }, staging: copy.staging };
  bind(base);

  // The staging identity the copy wrote to, the live bucket apart from it and from legacy's.
  const bucketName = env.M4_STAGING_DOCUMENT_BUCKET ?? "";
  const accountId = env.M4_STAGING_DOCUMENT_ACCOUNT_ID ?? "";
  const identity = stagingIdentity(accountId, bucketName);
  const live = env.M4_LIVE_DOCUMENT_BUCKET ?? "";
  if (!identity || stagingFingerprint(identity) !== copy.staging || !live || live === bucketName || live === env.M4_LEGACY_BUCKET) return refuse("documentBucket");
  // The destination as configured for this run: account, bucket and organization, all well formed.
  const destination: PromotionDestination = { account: env.M4_LIVE_DOCUMENT_ACCOUNT_ID ?? "", bucket: live, org: env.M4_DOCUMENT_ORG_ID ?? "" };
  if (!DESTINATION_ACCOUNT.test(destination.account) || !DESTINATION_BUCKET.test(destination.bucket) || !DESTINATION_ORG.test(destination.org)
    || (destination.account === accountId && destination.bucket === bucketName)) return refuse("promotionDestination");
  let objects: StagingObjects;
  try { objects = (deps.staging ?? envStaging)(env); } catch { return refuse("stagingConfig"); }
  const target = deps.target(env);
  trackTarget(target);
  const marker = await target.marker();
  if (marker?.environment !== "staging" || marker.targetId !== targetId) return refuse("target");
  if (!await target.docPromotionReady()) return refuse("schema");
  const recorded = await target.documentBucket();
  if (!recorded || recorded.account !== accountId || recorded.bucket !== bucketName) return refuse("documentBucket");
  // The destination must be exactly the one this database records for its own environment (0662):
  // the same account, not only a bucket of the same name, and the same organization. Checked before
  // any storage read or write and before the writer lock, so a mismatch reads, writes and records nothing.
  const bound = await target.promotionDestination();
  if (!bound || bound.account !== destination.account || bound.bucket !== destination.bucket || bound.org !== destination.org) return refuse("promotionDestination");
  base = { ...base, promotionDestination: promotionDestinationFingerprint(destination) };
  bind(base);
  if (!await target.claimWriter()) return refuse("writerBusy");

  // Under the writer lock, before any staged read: the accepted copy must be of the mirror's current generation, as the
  // last ok refresh recorded it, for the whole run. A copy of an earlier generation would promote bytes legacy has since
  // replaced. The boundary is each promotion: the shared refresh lock is taken here and held until the terminal receipt
  // (the refresh takes it exclusively, so no refresh can start or finish meanwhile), and the report is read again just
  // before every pair goes to the promotion step, so a generation that changed anyway stops the walk.
  const refreshLock = await deps.lock(lockPathFrom(env));
  trackLock(refreshLock);
  if (!refreshLock.held) return refuse("locked");
  const current = (): { ok: boolean; generation?: string; lock?: string } => {
    let last: unknown;
    try { last = JSON.parse(readFileSync(env.LEGACY_REFRESH_REPORT || REFRESH_REPORT_PATH, "utf8")); } catch { last = undefined; }
    const provenance = refreshProvenance(last);
    return { ok: refreshIdentity(last) !== undefined, generation: provenance?.generation, lock: provenance?.lock };
  };
  const admitted = current();
  if (!admitted.ok) return refuse("refreshNotOk");
  // The lock held must be the one that last ok refresh took (as doccopy's mirrorBinding checks): another lock file would
  // not keep that refresh's successor out for the walk.
  if (admitted.lock !== path.resolve(lockPathFrom(env))) return refuse("lockMismatch");
  if (admitted.generation !== generation) return refuse("generationMismatch");

  // Under the writer lock: every selected document is staged in this generation exactly as selected.
  const staged = new Map<string, StagedDocument>();
  try {
    for (const row of await target.stagedGeneration(generation)) staged.set(tuple(row.legacyId, row.kind), row);
  } catch { return fail("m4.stagedRead"); }
  const rows: StagedDocument[] = [];
  for (const [key, d] of selection) {
    const row = staged.get(key);
    if (!row || row.mime !== d.mime || row.size !== d.size || row.sha256 !== d.sha256) return refuse("stagedInput");
    rows.push(row);
  }
  if (documentSetDigest(rows) !== expected) return refuse("stagedInput");

  // Under the writer lock, before any pair: the files earlier runs promoted, by digest, with the legacy ids and people they
  // went to, and the legacy ids this selection names each file under. A file belongs to one legacy candidate and one person
  // for the whole run: one already promoted to another legacy candidate or another person (legacy relinked its candidate),
  // or one this selection also names under another legacy id (the same bytes in two objects; so nothing this run promotes
  // can reach a second person either), is never promoted to a second person. Legacy moving a file or relinking a candidate
  // may be a correction, which needs a disposition, not a copy. The promotion step enforces the same one-person rule at its
  // own commit, under a lock keyed by the digest, so a run that lost the writer lock cannot race its successor past it.
  const selectedUnder = new Map<string, Set<string>>();
  for (const d of selection.values()) { const ids = selectedUnder.get(d.sha256) ?? new Set<string>(); ids.add(d.legacyId); selectedUnder.set(d.sha256, ids); }
  const promotedTo = new Map<string, Set<string>>(), promotedFor = new Map<string, Set<string>>();
  try {
    for (const p of await target.promotedDocuments()) {
      const ids = promotedTo.get(p.sha256) ?? new Set<string>();
      ids.add(p.legacyId); promotedTo.set(p.sha256, ids);
      const people = promotedFor.get(p.sha256) ?? new Set<string>();
      people.add(p.principalId); promotedFor.set(p.sha256, people);
    }
  } catch { return fail(target.lost() ? "m4.writerLost" : "m4.promotedRead"); }
  // Whether a digest bucket holds any legacy id other than this one: membership and size only, never a copy of the bucket.
  const hasOther = (ids: ReadonlySet<string> | undefined, legacyId: string) => ids !== undefined && (ids.size > 1 || (ids.size === 1 && !ids.has(legacyId)));
  const elsewhere = (principalId: string, legacyId: string, sha256: string) =>
    hasOther(promotedTo.get(sha256), legacyId) || hasOther(promotedFor.get(sha256), principalId) || hasOther(selectedUnder.get(sha256), legacyId);
  // The (legacy id, kind) of every pair this run held as promotedElsewhere: at most one per selected pair.
  const held = new Set<string>();

  let promoter: DocumentPromoter;
  try { promoter = (deps.promoter ?? envPromoter)(env); } catch { return refuse("promoterConfig"); }
  const rules = Object.fromEntries(DOC_PROMOTION_RULES.map((r) => [r, 0])) as Record<DocPromotionRule, number>;
  let handled = 0, spent = 0, ended = false, bounded = false, open = 0;
  const counts = (): DocPromotionCounts => ({ selected: selection.size, handled, rules: { ...rules }, staged: expected,
    complete: ended && !bounded && open === 0, bounded });
  publish("started");
  const startedAt = Date.now();
  const binding = { acceptedCopy: accepted, invocation: env.M4_INVOCATION! };
  try {
    let after: { principalId: string; kind: string } | undefined;
    walk: for (;;) {
      const batch = await target.pendingDocPromotions(generation, PROMOTE_BATCH, after);
      if (batch.length === 0) { ended = true; break; }
      for (const pair of batch) {
        if (after && cOrder(pair, after) <= 0) throw new Error("m4.promoteOrder");
        after = { principalId: pair.principalId, kind: pair.kind };
        const row = staged.get(tuple(pair.legacyId, pair.kind));
        if (!row || !selection.has(tuple(pair.legacyId, pair.kind))) continue;
        if (Date.now() - startedAt >= maxMs) { bounded = true; break walk; }
        // A held pair reads nothing from staging and promotes nothing, so it spends no document budget: a re-run stopped by
        // M4_DOCPROMOTE_MAX_DOCS still reaches the pairs after it, and the hold stays open. The M4_DOCPROMOTE_MAX_MS deadline
        // is checked first and still applies to held pairs.
        // A principal the document store cannot own can receive no copy at all: that is the store's settled `ineligible`
        // outcome, decided here from the id alone (no read), before any ownership hold could leave it open on every run.
        if (!ownablePrincipal(pair.principalId)) { handled++; rules.ineligible++; continue; }
        if (elsewhere(pair.principalId, pair.legacyId, row.sha256)) { handled++; rules.promotedElsewhere++; open++; held.add(tuple(pair.legacyId, pair.kind)); continue; }
        if (spent >= maxDocs) { bounded = true; break walk; }
        // The promotion commits on the document store's own sessions, not on the writer session, so the
        // writer lock is checked before each pair: once it is lost, no further pair is promoted.
        if (!await target.stillHeld()) throw new Error("m4.writerLost");
        handled++; spent++;
        const bytes = await objects.read(row.objectKey, row.size, AbortSignal.timeout(60_000)).catch(() => null);
        if (!bytes || bytes.kind !== "found" || bytes.bytes.length !== row.size || createHash("sha256").update(bytes.bytes).digest("hex") !== row.sha256) {
          rules.stagingUnreadable++; open++; continue;
        }
        // Again after the staged read (up to 60 s), just before the pair goes to the promotion. What is
        // left is the window from this check to the promotion's commit: the lock is not fenced inside the
        // promotion's transaction, so a lock lost there lets that one pair commit. It is the person's own
        // transaction, rechecked under the person's lock and recorded in legacy_document_promotions, so
        // it is never promoted twice and a re-run skips it; the run still ends m4.writerLost at the next pair.
        if (!await target.stillHeld()) throw new Error("m4.writerLost");
        // At the write boundary: still the generation this run was admitted for (one small file read per pair).
        const now = current();
        if (!now.ok || now.generation !== generation) throw new Error("m4.generationChanged");
        const outcome = await promoter.promote(pair.principalId, row as StagedLegacyDocument, bytes.bytes, binding);
        rules[outcome]++;
        if (outcome === "promotedElsewhere") held.add(tuple(pair.legacyId, pair.kind));
        if (!SETTLED.has(outcome)) open++;
      }
    }
  } catch (error) {
    bind(base, counts());
    await promoter.close().catch(() => {});
    const lost = target.lost() || (error instanceof Error && error.message === "m4.writerLost");
    return fail(lost ? "m4.writerLost" : error instanceof DocumentPromotionError ? error.code : error instanceof Error && (error.message === "m4.promoteOrder" || error.message === "m4.generationChanged") ? error.message : "m2.promote");
  }
  await promoter.close().catch(() => {});
  // M-7: documents earlier runs promoted that this selection no longer has as promoted, read on the writer session once
  // the walk ended. Nothing promoted is replaced or removed; they are reported for disposition.
  const changed: { legacyId: string; kind: string }[] = [], gone: { legacyId: string; kind: string }[] = [];
  // A moved row names its destination by group: each digest's sorted legacy ids (those now selecting the file) are listed
  // once in `movedTo`, however many earlier promotions point at them.
  // `own` marks a copy whose candidate was relinked (its bytes unchanged, or its slot now holding other bytes): its
  // destination is its own legacy id alone, never the digest's other selections.
  const moved: { legacyId: string; kind: string; sha256: string; own?: true }[] = [];
  // A promoted copy whose candidate has no current link at all: the person keeps a document of a candidate no longer
  // theirs. Reported apart from what happened to the file itself (M-7 dispositions v2, A2); it blocks like the others.
  const unlinked: { legacyId: string; kind: string }[] = [];
  if (ended && !bounded) {
    let promoted: Awaited<ReturnType<WriteTarget["promotedDocuments"]>>;
    try { promoted = await target.promotedDocuments(); } catch { bind(base, counts()); return fail(target.lost() ? "m4.writerLost" : "m4.promotedRead"); }
    for (const p of promoted) {
      if (!/^[1-9][0-9]{0,17}$/.test(p.legacyId) || !DOC_KINDS.has(p.kind)) { bind(base, counts()); return fail("m4.report.unsafe"); }
      const now = selection.get(tuple(p.legacyId, p.kind));
      // The selection's own index by digest (built before the walk): one lookup per promoted document, never a rescan.
      const selectedElsewhere = hasOther(selectedUnder.get(p.sha256), p.legacyId);
      // The candidate is linked to another person now. Their own slot may already be filled, so no pair of theirs is pending
      // and nothing was held: the earlier copy is still reported (a swap of two candidates' links reports both).
      const relinked = p.linkedTo != null && p.linkedTo !== p.principalId;
      if (p.linkedTo === null) unlinked.push({ legacyId: p.legacyId, kind: p.kind });
      if (!now && selectedElsewhere) moved.push({ legacyId: p.legacyId, kind: p.kind, sha256: p.sha256 });
      // The same legacy id and file, held for another person or linked to another person: legacy relinked its candidate.
      // A relink's destination is that candidate alone, kept apart from any other legacy id that selects the same digest.
      else if (now && now.sha256 === p.sha256 && (held.has(tuple(p.legacyId, p.kind)) || relinked)) moved.push(relinked ? { legacyId: p.legacyId, kind: p.kind, sha256: p.sha256, own: true } : { legacyId: p.legacyId, kind: p.kind, sha256: p.sha256 });
      else if (!now) gone.push({ legacyId: p.legacyId, kind: p.kind });
      else if (now.sha256 !== p.sha256) {
        changed.push({ legacyId: p.legacyId, kind: p.kind });
        // Other bytes now fill this slot and the earlier file is selected under another legacy id: changed and moved both.
        if (selectedElsewhere) moved.push({ legacyId: p.legacyId, kind: p.kind, sha256: p.sha256 });
        // Other bytes, and the candidate is linked to another person now: the ownership change is reported apart from the
        // content change, to its own legacy id.
        else if (relinked) moved.push({ legacyId: p.legacyId, kind: p.kind, sha256: p.sha256, own: true });
      }
    }
    const order = (a: { legacyId: string; kind: string }, b: { legacyId: string; kind: string }) => (a.legacyId.length - b.legacyId.length || (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0)) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
    changed.sort(order); gone.sort(order); moved.sort(order); unlinked.sort(order);
  }
  const byId = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  const groupOf = new Map<string, number>(), movedTo: string[][] = [];
  const movedRows = moved.map(({ legacyId, kind, sha256, own }) => {
    const key = own ? `own:${legacyId}` : sha256;
    let group = groupOf.get(key);
    if (group === undefined) { group = movedTo.length; groupOf.set(key, group); movedTo.push(own ? [legacyId] : [...selectedUnder.get(sha256)!].sort(byId)); }
    return { legacyId, kind, to: group };
  });
  if (!await target.stillHeld()) { bind(base, counts()); return fail("m4.writerLost"); }
  const walked = counts();
  const result: DocPromotionCounts = ended && !bounded ? { ...walked, sincePromoted: { changed: changed.length, gone: gone.length, moved: moved.length, unlinked: unlinked.length } } : walked;
  const status = result.complete && changed.length + gone.length + moved.length + unlinked.length === 0 ? "ok" : "incomplete";
  bind(base, result);
  writeWhole(reportPath, { schemaVersion: 2, invocation: env.M4_INVOCATION, kind: "docpromote", at: deps.now().toISOString(), ...base, ...result, sincePromoted: { changed, gone, moved: movedRows, movedTo, unlinked } });
  publish(status);
  deps.log(`docpromote selected=${result.selected} handled=${result.handled} ${DOC_PROMOTION_RULES.map((r) => `${r}=${rules[r]}`).join(" ")} bounded=${bounded}`);
  deps.log(`docpromote sincePromoted changed=${changed.length} gone=${gone.length} moved=${moved.length} unlinked=${unlinked.length}`);
  deps.log(`m4 docpromote ${status} invocation=${env.M4_INVOCATION} accepted=${accepted} generation=${generation} staged=${expected}`);
  return status === "ok" ? 0 : 3;
}
