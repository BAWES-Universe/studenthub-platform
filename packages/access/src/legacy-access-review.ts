import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  LegacyReviewRequest, LegacyReviewRow, LegacyStaffSnapshot, PostgresLegacyAccessReview,
} from "@studenthub/db/legacy-access-review";
import { GRANT_TOKEN_TTL_MS, REASON_MAX, REASON_MIN } from "./grant-change.js";
import { catalogueAllows, grantCatalogue, mayOpenAccessAdmin } from "./grant-catalogue.js";
import { mayManageStoreAccess } from "./store-access.js";

/** Reused for preview and under the grant transaction's locks on confirmation. */
export function mayAssignLegacyAccess(snapshot: LegacyStaffSnapshot, operatorOrgIds?: readonly string[]): boolean {
  const { callerGrants, orgId, ancestors, storeId, role, scope } = snapshot;
  if (!mayOpenAccessAdmin(callerGrants, operatorOrgIds)) return false;
  if (storeId !== null) return role === "store-manager" && scope === "self" && mayManageStoreAccess(callerGrants, orgId, ancestors);
  return catalogueAllows(grantCatalogue({ callerGrants, targetOrgId: orgId, targetAncestors: ancestors, operatorOrgIds }), role, scope);
}

export const DISMISSAL_REASONS = {
  duplicate: "Duplicate entry",
  notConfirmed: "Couldn’t verify this person",
  noLongerNeeded: "Access no longer needed",
} as const;

const tokenFields = ["tokenId", "version", "expiresAt", "mac"] as const;
type Token = Readonly<Record<typeof tokenFields[number], string>>;
const hex64 = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const note = (value: string) => {
  const normalized = value.trim().replace(/\r\n?/g, "\n");
  const length = [...normalized].length;
  return length >= REASON_MIN && length <= REASON_MAX && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)
    ? normalized : undefined;
};

function parse(form: Readonly<Record<string, string>>, confirm: boolean): LegacyReviewRequest | undefined {
  const { id, action } = form;
  if (!uuid.test(id ?? "") || (action !== "assign" && action !== "dismiss")) return undefined;
  const expected = ["id", "action", "reason", ...(action === "assign" ? ["target", "evidence"] : []), ...(confirm ? tokenFields : [])];
  if (Object.keys(form).length !== expected.length || !expected.every((field) => Object.hasOwn(form, field))) return undefined;
  if (action === "dismiss") {
    return Object.hasOwn(DISMISSAL_REASONS, form.reason!) ? { id: id!, action, reason: form.reason!, target: "", evidence: "" } : undefined;
  }
  const reason = note(form.reason!), evidence = note(form.evidence!);
  if (!reason || !evidence || !/^[a-zA-Z0-9@._:+-]{1,256}$/.test(form.target!)) return undefined;
  return { id: id!, action, target: form.target!, reason, evidence };
}

// Bind even the free text (which can include an address) inside the MAC. The
// browser never receives a guessable digest of it. The version covers the
// server's preview of the record, target and signed-off role.
function mac(secret: Buffer, caller: string, request: LegacyReviewRequest, token: Omit<Token, "mac">): Buffer {
  return createHmac("sha256", secret).update(JSON.stringify([
    "legacy-access-review-confirm:v1", caller, request.id, request.action, request.target, request.reason, request.evidence,
    token.tokenId, token.version, token.expiresAt,
  ])).digest();
}

type ReviewResult =
  | { kind: "refused"; reason: string }
  | { kind: "preview"; row: LegacyReviewRow; request: LegacyReviewRequest; token: Token }
  | { kind: "applied" };

export function legacyReviewWrites(store: Pick<PostgresLegacyAccessReview, "act">, secret: Buffer, now = Date.now) {
  return async (caller: string, form: Readonly<Record<string, string>>, confirm: boolean): Promise<ReviewResult> => {
    const refuse = (reason: string): ReviewResult => ({ kind: "refused", reason });
    const request = parse(form, confirm);
    if (!request) return refuse("invalid_request");
    if (request.target === caller) return refuse("self_change");
    if (!confirm) {
      const preview = await store.act(caller, request);
      if (preview.kind !== "preview") return preview;
      const body = {
        version: preview.version, tokenId: randomBytes(32).toString("hex"),
        expiresAt: String(now() + GRANT_TOKEN_TTL_MS),
      };
      return { kind: "preview", row: preview.row, request, token: { ...body, mac: mac(secret, caller, request, body).toString("hex") } };
    }
    const { tokenId, version, expiresAt, mac: given } = form as Token;
    if (!hex64.test(tokenId) || !hex64.test(version) || !hex64.test(given) || !/^\d{1,15}$/.test(expiresAt)
      || !timingSafeEqual(mac(secret, caller, request, { tokenId, version, expiresAt }), Buffer.from(given, "hex"))) {
      return refuse("token_invalid");
    }
    if (Number(expiresAt) <= now()) return refuse("token_expired");
    // The store checks expiry again after waiting for locks and consumes the token atomically.
    const result = await store.act(caller, request, { tokenId, version, expiresAt: Number(expiresAt) });
    return result.kind === "preview" ? refuse("state_changed") : result;
  };
}
