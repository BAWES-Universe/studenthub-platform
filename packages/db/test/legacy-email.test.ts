import test from "node:test";
import assert from "node:assert/strict";
import { emailDigest, normaliseVerifiedEmail } from "@studenthub/db/import";

test("M-1 verified address match is byte-identical for M-4 and claims", () => {
  const key = Buffer.alloc(32, 42);
  assert.equal(emailDigest(key, normaliseVerifiedEmail("  Alex@EXAMPLE.invalid ")!).toString("hex"),
    "483f1cfb9e46f39458f0e1817f2fd0b167b6e1e959030b9c4ecc49e161f9f9a4");
  assert.throws(() => emailDigest(key, "A@example.invalid"));
});
