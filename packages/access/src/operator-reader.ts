import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isGrantScope } from "@studenthub/contracts";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import type { HeldGrant } from "./grant-catalogue.js";
import { accessCallerRef, GRANT_TOKEN_TTL_MS, REASON_MAX, REASON_MIN, type GrantToken } from "./grant-change.js";

/**
 * Access lane A-20: read-only admin (legacy admin_limited_access).
 *
 * Read-only admin is a row of operator_read_access (migration 0412), never a
 * row of grants: it adds no role and no scope to the closed unions, so it can
 * never satisfy resolveActiveContext, an operator write route or a company
 * page. By itself it opens nothing. A read-only page opts in by asking
 * `operatorReadAccess` (reports, people and organizations are separate
 * opt-ins, each with its own review).
 *
 * It is named operator-reader in code and data, and "Read-only admin" on
 * pages. Only operator admins give it and take it away, on the Access pages,
 * through the same preview and single-use confirm as a role change.
 */

export const OPERATOR_READER = "operator-reader";
export const OPERATOR_READER_LABEL = "Read-only admin";

/** The one rule: read-only admin holds while the row is live and the person's access is not paused. */
export function operatorReadAccessHolds(state: { readonly live: boolean; readonly paused: boolean }): boolean {
  return state.live && !state.paused;
}

/** The read port a read-only page uses: true only while the rule above holds, read now. */
export interface OperatorReadAccessReads {
  operatorReadAccess(principalId: string): Promise<boolean>;
}

/**
 * The operator organization of an admin grant the caller holds, or undefined.
 * Only operator admins give and take away read-only admin; operator staff and
 * finance do not, and no company role does.
 */
export function operatorReaderManagerOrg(
  callerGrants: readonly HeldGrant[],
  operatorOrgIds: readonly string[] = DEFAULT_OPERATOR_ORG_IDS,
): string | undefined {
  return [...callerGrants]
    .filter((grant) => grant.role === "admin" && isGrantScope(grant.scope) && operatorOrgIds.includes(grant.orgId))
    .map((grant) => grant.orgId)
    .sort()[0];
}

export function mayManageOperatorReaders(
  callerGrants: readonly HeldGrant[],
  operatorOrgIds: readonly string[] = DEFAULT_OPERATOR_ORG_IDS,
): boolean {
  return operatorReaderManagerOrg(callerGrants, operatorOrgIds) !== undefined;
}

export type OperatorReaderAction = "grant" | "revoke";

export interface OperatorReaderRequest {
  readonly targetPrincipalId: string;
  readonly action: OperatorReaderAction;
  readonly reason: string;
}

const ID = /^[A-Za-z0-9@._:+-]{1,256}$/;

/** Validates untrusted form fields into a read-only admin change, or undefined. */
export function parseOperatorReaderChange(raw: Readonly<Record<string, unknown>>): OperatorReaderRequest | undefined {
  const { targetPrincipalId, action, reason } = raw;
  if (typeof targetPrincipalId !== "string" || !ID.test(targetPrincipalId)) return undefined;
  if (action !== "grant" && action !== "revoke") return undefined;
  if (typeof reason !== "string") return undefined;
  const trimmed = reason.trim().replace(/\r\n?/g, "\n");
  const length = [...trimmed].length;
  if (length < REASON_MIN || length > REASON_MAX) return undefined;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return undefined;
  return Object.freeze({ targetPrincipalId, action, reason: trimmed });
}

export const OPERATOR_READER_REFUSALS = [
  "self_change",
  "unknown_person",
  "not_allowed",
  "not_held",
  "paused",
  "token_invalid",
  "token_expired",
  "token_already_used",
  "state_changed",
] as const;
export type OperatorReaderRefusal = (typeof OPERATOR_READER_REFUSALS)[number];

/** Everything the decision needs, read in one place (inside the transaction for a write). */
export interface OperatorReaderSnapshot {
  readonly callerGrants: readonly HeldGrant[];
  readonly targetExists: boolean;
  /** Whether the target holds a live operator_read_access row now. */
  readonly held: boolean;
  /** Whether the target's access is paused now: nothing is given while paused (A6). */
  readonly paused: boolean;
}

export type OperatorReaderDecision =
  | { readonly kind: "refused"; readonly reason: OperatorReaderRefusal }
  | { readonly kind: "unchanged" }
  /** `orgId` is the operator organization the change is recorded at. */
  | { readonly kind: "apply"; readonly before: boolean; readonly after: boolean; readonly orgId: string };

export function decideOperatorReader(
  callerId: string,
  request: OperatorReaderRequest,
  snapshot: OperatorReaderSnapshot,
  operatorOrgIds: readonly string[] = DEFAULT_OPERATOR_ORG_IDS,
): OperatorReaderDecision {
  const refuse = (reason: OperatorReaderRefusal): OperatorReaderDecision => ({ kind: "refused", reason });
  if (request.targetPrincipalId === callerId) return refuse("self_change");
  const orgId = operatorReaderManagerOrg(snapshot.callerGrants, operatorOrgIds);
  if (orgId === undefined) return refuse("not_allowed");
  if (!snapshot.targetExists) return refuse("unknown_person");
  if (request.action === "grant") {
    if (snapshot.held) return { kind: "unchanged" };
    return snapshot.paused ? refuse("paused") : { kind: "apply", before: false, after: true, orgId };
  }
  return snapshot.held ? { kind: "apply", before: true, after: false, orgId } : refuse("not_held");
}

// --- Single-use token -------------------------------------------------------
// The same token shape as a role change, under its own domain, so a read-only
// admin token never verifies as a role or store token or the other way round.
// `before` is "self" when the person held it and "none" when not.

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** Digest of the exact change a person reviewed, reason included. */
export function operatorReaderDigest(request: OperatorReaderRequest): string {
  return sha256(JSON.stringify(["access-operator-reader-change:v1", request.targetPrincipalId, request.action, request.reason]));
}

function readerTokenMac(secret: Buffer, token: Omit<GrantToken, "mac">): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["access-operator-reader-token:v1", token.tokenId, token.callerRef, token.changeDigest,
      token.before, token.issuedAt, token.expiresAt]))
    .digest("hex");
}

export function issueOperatorReaderToken(input: {
  readonly secret: Buffer;
  readonly callerId: string;
  readonly request: OperatorReaderRequest;
  readonly held: boolean;
  readonly now: Date;
  readonly entropy?: (length: number) => Buffer;
}): GrantToken {
  const body = {
    tokenId: (input.entropy ?? randomBytes)(32).toString("hex"),
    callerRef: accessCallerRef(input.callerId),
    changeDigest: operatorReaderDigest(input.request),
    before: input.held ? "self" : "none",
    issuedAt: input.now.toISOString(),
    expiresAt: new Date(input.now.getTime() + GRANT_TOKEN_TTL_MS).toISOString(),
  } satisfies Omit<GrantToken, "mac">;
  return Object.freeze({ ...body, mac: readerTokenMac(input.secret, body) });
}

/** Issued by us, to this caller, for exactly this change, and not expired. Single use is the store's. */
export function verifyOperatorReaderToken(input: {
  readonly secret: Buffer;
  readonly token: GrantToken;
  readonly callerId: string;
  readonly request: OperatorReaderRequest;
  readonly now: Date;
}): { readonly ok: true; readonly held: boolean } | { readonly ok: false; readonly reason: "token_invalid" | "token_expired" } {
  const { token } = input;
  const expected = Buffer.from(readerTokenMac(input.secret, token), "hex");
  const given = Buffer.from(token.mac, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "token_invalid" };
  if (token.callerRef !== accessCallerRef(input.callerId)) return { ok: false, reason: "token_invalid" };
  if (token.changeDigest !== operatorReaderDigest(input.request)) return { ok: false, reason: "token_invalid" };
  if (token.before !== "none" && token.before !== "self") return { ok: false, reason: "token_invalid" };
  const expires = Date.parse(token.expiresAt);
  if (!Number.isFinite(expires) || input.now.getTime() >= expires) return { ok: false, reason: "token_expired" };
  return { ok: true, held: token.before === "self" };
}

// --- Service ------------------------------------------------------------------

export type OperatorReaderOutcome =
  | { readonly kind: "applied"; readonly before: boolean; readonly after: boolean }
  | { readonly kind: "unchanged" }
  | { readonly kind: "refused"; readonly reason: OperatorReaderRefusal };

export interface OperatorReaderWriteStore {
  readerSnapshot(callerId: string, request: OperatorReaderRequest): Promise<OperatorReaderSnapshot>;
  applyReader(input: {
    readonly callerId: string;
    readonly request: OperatorReaderRequest;
    readonly tokenId: string;
    readonly expectedHeld: boolean;
    readonly decide: (snapshot: OperatorReaderSnapshot) => OperatorReaderDecision;
    readonly expiresAt: number;
    readonly now: () => number;
  }): Promise<OperatorReaderOutcome>;
}

export type OperatorReaderPreview =
  | { readonly ok: true; readonly kind: "unchanged" }
  | { readonly ok: true; readonly kind: "change"; readonly before: boolean; readonly after: boolean; readonly token: GrantToken }
  | { readonly ok: false; readonly reason: OperatorReaderRefusal };

export interface OperatorReaderService {
  preview(callerId: string, request: OperatorReaderRequest): Promise<OperatorReaderPreview>;
  confirm(callerId: string, request: OperatorReaderRequest, token: GrantToken): Promise<OperatorReaderOutcome>;
}

export function createOperatorReaderService(options: {
  readonly store: OperatorReaderWriteStore;
  readonly secret: Buffer;
  readonly now?: () => Date;
  readonly entropy?: (length: number) => Buffer;
  readonly operatorOrgIds?: readonly string[];
}): OperatorReaderService {
  const now = options.now ?? (() => new Date());
  const operatorOrgIds = options.operatorOrgIds ?? DEFAULT_OPERATOR_ORG_IDS;
  return {
    async preview(callerId, request) {
      const snapshot = await options.store.readerSnapshot(callerId, request);
      const decision = decideOperatorReader(callerId, request, snapshot, operatorOrgIds);
      if (decision.kind === "refused") return { ok: false, reason: decision.reason };
      if (decision.kind === "unchanged") return { ok: true, kind: "unchanged" };
      const token = issueOperatorReaderToken({
        secret: options.secret, callerId, request, held: decision.before, now: now(),
        ...(options.entropy ? { entropy: options.entropy } : {}),
      });
      return { ok: true, kind: "change", before: decision.before, after: decision.after, token };
    },
    async confirm(callerId, request, token) {
      const verified = verifyOperatorReaderToken({ secret: options.secret, token, callerId, request, now: now() });
      if (!verified.ok) return { kind: "refused", reason: verified.reason };
      return options.store.applyReader({
        callerId, request, tokenId: token.tokenId, expectedHeld: verified.held,
        decide: (snapshot) => decideOperatorReader(callerId, request, snapshot, operatorOrgIds),
        expiresAt: Date.parse(token.expiresAt),
        now: () => now().getTime(),
      });
    },
  };
}

/** Read-only admin as the Access person page shows it: who gave it and when, or null. */
export interface OperatorReaderGrant {
  readonly grantedBy: { readonly principalId: string; readonly displayName: string | null };
  readonly grantedAt: string;
}

export interface OperatorReaderReads {
  /** The person's live read-only admin row, or null. */
  operatorReader(principalId: string): Promise<OperatorReaderGrant | null>;
}

// --- Read-page opt-ins ----------------------------------------------------------
// Each read-only page that admits read-only admin is named here and switched on
// by OPERATOR_READER_PAGES, a comma-separated list. Unset or empty, no page
// admits it and nothing reads operator_read_access outside the Access pages.

export const OPERATOR_READER_PAGES = ["operations", "people"] as const;
export type OperatorReaderPage = (typeof OPERATOR_READER_PAGES)[number];

/** The pages switched on; an unknown page name stops startup rather than being ignored. */
export function parseOperatorReaderPages(raw: string | undefined): ReadonlySet<OperatorReaderPage> {
  const names = (raw ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");
  for (const name of names) {
    if (!(OPERATOR_READER_PAGES as readonly string[]).includes(name)) {
      throw new Error(`OPERATOR_READER_PAGES names an unknown page: ${JSON.stringify(name)} (known: ${OPERATOR_READER_PAGES.join(", ")})`);
    }
  }
  return Object.freeze(new Set(names as OperatorReaderPage[]));
}

/**
 * The staff check one read-only page uses: staff as before, and also a live,
 * unpaused read-only admin when this page is switched on. Staff is asked
 * first; the reader is read only when the page is on. Use it only for a page's
 * reads, never for a write.
 */
export function operatorReaderAuthority(
  staff: { isStaff(principalId: string): Promise<boolean> },
  readers: OperatorReadAccessReads | undefined,
  pages: ReadonlySet<OperatorReaderPage>,
  page: OperatorReaderPage,
): { isStaff(principalId: string): Promise<boolean>; isReaderOnly(principalId: string): Promise<boolean> } {
  const open = readers !== undefined && pages.has(page);
  const reader = async (principalId: string) => open && await readers!.operatorReadAccess(principalId);
  return {
    async isStaff(principalId) { return (await staff.isStaff(principalId)) || await reader(principalId); },
    async isReaderOnly(principalId) { return open && !(await staff.isStaff(principalId)) && await reader(principalId); },
  };
}
