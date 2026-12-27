import { createHmac } from "node:crypto";

/** A plain printable ASCII address with no upper case: what normaliseVerifiedEmail produces. */
const EMAIL = /^[\x21-\x3f\x41-\x7e]+@[\x21-\x3f\x41-\x7e]+$/;
export const isNormalisedEmail = (v: unknown) => typeof v === "string" && v.length <= 254 && EMAIL.test(v) && !/[A-Z]/.test(v);

/**
 * The one address normalisation the verified-address fact uses, the same rule as the mapper's
 * normaliseEmail: outer spaces trimmed, the trimmed input must be plain printable ASCII before any
 * case change (so no non-ASCII spelling folds into an ASCII address), then only A-Z lowered, which
 * is locale-invariant. null when the address is outside that form. The cutover compare runs this
 * in JavaScript on principals.email, never a collation-dependent SQL lower().
 */
export function normaliseVerifiedEmail(raw: string): string | null {
  const trimmed = raw.replace(/^ +| +$/g, "");
  if (trimmed.length > 254 || !EMAIL.test(trimmed)) return null;
  return trimmed.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** The M-1 match format is also the lookup key for M-4 offers. */
export function emailDigest(key: Buffer, normalisedEmail: string): Buffer {
  if (!isNormalisedEmail(normalisedEmail)) throw new TypeError("not a normalised address");
  if (key.length !== 32) throw new TypeError("invalid digest key");
  return createHmac("sha256", key).update(JSON.stringify(["m1-verified-email-v1", normalisedEmail])).digest();
}

export function accessFingerprint(key: Buffer): string {
  return createHmac("sha256", key).update("m4-access-key-check-v1").digest("hex");
}
