/**
 * M-7 operator dispositions, first version (docs/lanes/cutover/M7-DISPOSITIONS.md): the pure rules
 * `m4 dispose`, `m4 dispose --confirm` and the separate promotion gate in `m4 promote` share.
 * Dormant: nothing here runs unless an operator names a disposition, and the gate also needs a
 * K-6 binding, which only the cutover go/no-go produces.
 *
 * - A finding is (mode, bucket, step, legacyId, kind). Only `write` / `stale` / `candidate_contact`
 *   with kind null is eligible. `vanished.*` and `stale.brand_company` stay blocking.
 * - A disposition lists exactly the write report's findings: none missing, none extra, none twice.
 * - Both decisions keep the staged row as it is and never promote it.
 * - Every file is bound by digest: the write report's bytes, the record, its confirmation, the K-6 binding.
 *
 * Legacy ids appear only in the private files (the write report, the disposition record). Receipts
 * and logs carry counts, codes and digests.
 */

import { createHash, createPublicKey, verify } from "node:crypto";

export const DISPOSITION_REVISION = "m7-disposition-v1";

export type DispositionDecision = "retain_history" | "exclude";
export const DISPOSITION_DECISIONS: readonly DispositionDecision[] = ["retain_history", "exclude"];
/** Fixed reason codes; free text is never recorded. */
export const DISPOSITION_REASONS = ["cleared_in_legacy", "archived_in_legacy", "deleted_in_legacy"] as const;
export type DispositionReason = (typeof DISPOSITION_REASONS)[number];

export interface Finding {
  readonly mode: "write";
  readonly bucket: "vanished" | "stale";
  readonly step: string;
  readonly legacyId: string;
  readonly kind: null;
}

export interface DispositionEntry extends Finding {
  readonly decision: DispositionDecision;
  readonly reason: DispositionReason;
}

/** The record `m4 dispose` writes to its private report (mode 600, on the host). */
export interface DispositionRecord {
  readonly schemaVersion: 1;
  readonly kind: "m4-disposition";
  readonly revision: typeof DISPOSITION_REVISION;
  readonly invocation: string;
  readonly target: string;
  /** The write invocation whose receipt this covers. One receipt only. */
  readonly write: string;
  readonly plan: string;
  readonly buildRevision: string;
  readonly artifact: string;
  readonly refresh: unknown;
  /** sha256 of the write's private report file, byte for byte. */
  readonly reportDigest: string;
  readonly recordedBy: string;
  /** A Linear SHU reference for tracing only; never an approval. */
  readonly ticket: string | null;
  readonly entries: readonly DispositionEntry[];
}

/** What `m4 dispose --confirm` writes: a second, distinct operator confirming one exact record. */
export interface DispositionConfirmation {
  readonly schemaVersion: 1;
  readonly kind: "m4-disposition-confirmation";
  readonly invocation: string;
  readonly disposition: string;
  readonly dispositionDigest: string;
  readonly target: string;
  readonly write: string;
  readonly confirmedBy: string;
}

/**
 * The K-6 signers: base64 DER (SPKI) Ed25519 public keys whose holders issue K-6 bindings. A binding counts only when
 * one of these keys signed it. Empty until the cutover decision pins its key here in a reviewed commit, so the gate
 * refuses every binding (`k6Unpinned`) and no file a promotion caller supplies can stand for K-6.
 */
export const K6_SIGNERS: readonly string[] = [];

/** The bytes a K-6 signer signs: the binding without its signature, keys sorted. */
export const k6SignedBytes = (binding: Omit<K6Binding, "signature">): Buffer => Buffer.from(canonical(["m4-k6-binding-v1", binding]));

/**
 * Whether one of `signers` signed this binding (Ed25519 over k6SignedBytes). False for no signers, an unusable key,
 * a missing or malformed signature, or any other signer.
 */
export function k6Signed(binding: unknown, signers: readonly string[]): boolean {
  if (!binding || typeof binding !== "object") return false;
  const { signature, ...rest } = binding as Record<string, unknown>;
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  const bytes = k6SignedBytes(rest as Omit<K6Binding, "signature">);
  return signers.some((key) => {
    try {
      const k = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
      return k.asymmetricKeyType === "ed25519" && verify(null, bytes, k, Buffer.from(signature, "base64"));
    } catch { return false; }
  });
}

/** The K-6 go/no-go binding the gate requires. Issued and signed by the cutover decision (K6_SIGNERS), never by this tool. */
export interface K6Binding {
  readonly schemaVersion: 1;
  readonly kind: "m4-k6-binding";
  readonly target: string;
  readonly write: string;
  readonly buildRevision: string;
  readonly artifact: string;
  readonly refresh: unknown;
  readonly reportDigest: string;
  readonly disposition: string;
  readonly dispositionDigest: string;
  readonly confirmation: string;
  readonly recordedBy: string;
  readonly confirmedBy: string;
  /** Base64 Ed25519 signature over k6SignedBytes by one of K6_SIGNERS. */
  readonly signature: string;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TICKET = /^SHU-[0-9]{1,6}$/;
/** A principal id as the platform stores it: no whitespace, at most 256 characters. */
export const PRINCIPAL_ID = /^[^\s]{1,256}$/;

/** JSON with object keys sorted, so a digest does not depend on key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const digestOf = (label: string, value: unknown): string => createHash("sha256").update(canonical([label, value])).digest("hex");
export const bytesDigest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export const findingKey = (f: Finding): string => JSON.stringify([f.mode, f.bucket, f.step, f.legacyId, f.kind]);

export const eligible = (f: Finding): boolean =>
  f.mode === "write" && f.bucket === "stale" && f.step === "candidate_contact" && f.kind === null;

/**
 * Every finding in a write's private report: each `vanished` and `stale` id, as its own finding, so
 * one legacy id in two buckets is two findings. Null when the report is not a write report of that
 * invocation or any id is unsafe.
 */
export function findingsOfWriteReport(report: unknown, invocation: string): Finding[] | null {
  if (!report || typeof report !== "object") return null;
  const r = report as { schemaVersion?: unknown; invocation?: unknown; vanished?: unknown; stale?: unknown };
  if (r.schemaVersion !== 2 || r.invocation !== invocation) return null;
  const out: Finding[] = [];
  for (const bucket of ["vanished", "stale"] as const) {
    const byStep = r[bucket];
    if (!byStep || typeof byStep !== "object" || Array.isArray(byStep)) return null;
    for (const [step, ids] of Object.entries(byStep as Record<string, unknown>)) {
      if (!SAFE_ID.test(step) || !Array.isArray(ids)) return null;
      for (const id of ids) {
        if (typeof id !== "string" || !SAFE_ID.test(id)) return null;
        out.push({ mode: "write", bucket, step, legacyId: id, kind: null });
      }
    }
  }
  return out;
}

/** The operator's input: one entry per finding, with a decision and a reason code. */
export function parseDispositionInput(input: unknown): { entries: DispositionEntry[]; ticket: string | null } | null {
  if (!input || typeof input !== "object") return null;
  const i = input as { entries?: unknown; ticket?: unknown };
  if (i.ticket !== undefined && i.ticket !== null && (typeof i.ticket !== "string" || !TICKET.test(i.ticket))) return null;
  if (!Array.isArray(i.entries)) return null;
  const entries: DispositionEntry[] = [];
  for (const e of i.entries as unknown[]) {
    if (!e || typeof e !== "object") return null;
    const x = e as Record<string, unknown>;
    const keys = Object.keys(x).sort().join(",");
    if (keys !== "bucket,decision,kind,legacyId,mode,reason,step") return null;
    if (x.mode !== "write" || (x.bucket !== "vanished" && x.bucket !== "stale") || typeof x.step !== "string" || !SAFE_ID.test(x.step)
      || typeof x.legacyId !== "string" || !SAFE_ID.test(x.legacyId) || x.kind !== null
      || !DISPOSITION_DECISIONS.includes(x.decision as DispositionDecision) || !DISPOSITION_REASONS.includes(x.reason as DispositionReason)) return null;
    entries.push({ mode: "write", bucket: x.bucket, step: x.step, legacyId: x.legacyId, kind: null, decision: x.decision as DispositionDecision, reason: x.reason as DispositionReason });
  }
  return { entries, ticket: (i.ticket as string | null | undefined) ?? null };
}

export type CoverageRefusal = "nothingToDispose" | "notEligible" | "dispositionMismatch";

/**
 * Whether the entries cover exactly the report's findings, and all of them are eligible. A report
 * with any ineligible finding is refused whatever the entries say, so an id in both `vanished` and
 * `stale` keeps the receipt blocked.
 */
export function checkCoverage(findings: readonly Finding[], entries: readonly Finding[]): CoverageRefusal | null {
  if (findings.length === 0) return "nothingToDispose";
  if (!findings.every(eligible)) return "notEligible";
  const want = new Set(findings.map(findingKey));
  const got = entries.map(findingKey);
  if (new Set(got).size !== got.length || got.length !== want.size || !got.every((k) => want.has(k))) return "dispositionMismatch";
  return null;
}

/** The decisions as counts, for a receipt. */
export function decisionCounts(entries: readonly DispositionEntry[]): Record<DispositionDecision, number> {
  const counts: Record<DispositionDecision, number> = { retain_history: 0, exclude: 0 };
  for (const e of entries) counts[e.decision]++;
  return counts;
}

/** The legacy candidate ids promotion leaves out: every disposed stale contact, whatever its decision. */
export const disposedContactIds = (entries: readonly DispositionEntry[]): string[] =>
  [...new Set(entries.filter(eligible).map((e) => e.legacyId))].sort();

/** A disposition record read back from its file, checked field by field; null when anything is off. */
export function readRecord(value: unknown): DispositionRecord | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Partial<DispositionRecord>;
  if (r.schemaVersion !== 1 || r.kind !== "m4-disposition" || r.revision !== DISPOSITION_REVISION) return null;
  if (typeof r.invocation !== "string" || !UUID.test(r.invocation) || typeof r.target !== "string" || !UUID.test(r.target)
    || typeof r.write !== "string" || !UUID.test(r.write) || typeof r.plan !== "string" || !HEX64.test(r.plan)
    || typeof r.buildRevision !== "string" || !/^[0-9a-f]{40}$/.test(r.buildRevision) || typeof r.artifact !== "string" || !HEX64.test(r.artifact)
    || typeof r.reportDigest !== "string" || !HEX64.test(r.reportDigest) || typeof r.recordedBy !== "string" || !PRINCIPAL_ID.test(r.recordedBy)) return null;
  const parsed = parseDispositionInput({ entries: r.entries, ticket: r.ticket });
  if (!parsed) return null;
  return r as DispositionRecord;
}

export function readConfirmation(value: unknown): DispositionConfirmation | null {
  if (!value || typeof value !== "object") return null;
  const c = value as Partial<DispositionConfirmation>;
  if (c.schemaVersion !== 1 || c.kind !== "m4-disposition-confirmation") return null;
  if (typeof c.invocation !== "string" || !UUID.test(c.invocation) || typeof c.disposition !== "string" || !UUID.test(c.disposition)
    || typeof c.dispositionDigest !== "string" || !HEX64.test(c.dispositionDigest) || typeof c.target !== "string" || !UUID.test(c.target)
    || typeof c.write !== "string" || !UUID.test(c.write) || typeof c.confirmedBy !== "string" || !PRINCIPAL_ID.test(c.confirmedBy)) return null;
  return c as DispositionConfirmation;
}

/** Whether the K-6 binding names every one of these values exactly. */
export function k6Binds(binding: unknown, expected: Omit<K6Binding, "schemaVersion" | "kind" | "signature">): boolean {
  if (!binding || typeof binding !== "object") return false;
  const b = binding as Record<string, unknown>;
  if (b.schemaVersion !== 1 || b.kind !== "m4-k6-binding") return false;
  const keys = Object.keys(b).sort().join(",");
  if (keys !== "artifact,buildRevision,confirmation,confirmedBy,disposition,dispositionDigest,kind,recordedBy,refresh,reportDigest,schemaVersion,signature,target,write") return false;
  return (Object.keys(expected) as (keyof typeof expected)[]).every((k) => canonical(b[k]) === canonical(expected[k]));
}
