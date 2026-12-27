import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { checkCoverage, digestOf, disposedContactIds, eligible, findingKey, findingsOfWriteReport, k6Binds, k6Signed, k6SignedBytes, parseDispositionInput, readRecord,
  DISPOSITION_REVISION, K6_SIGNERS, type Finding, type K6Binding } from "../src/m4-dispose.js";

const INV = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";
const stale = (legacyId: string, step = "candidate_contact"): Finding => ({ mode: "write", bucket: "stale", step, legacyId, kind: null });
const entry = (f: Finding, decision = "exclude", reason = "cleared_in_legacy") => ({ ...f, decision, reason });

test("findings: one per id and bucket, so an id both vanished and stale is two findings", () => {
  const report = { schemaVersion: 2, invocation: INV, vanished: { candidate: ["7"], store: [] }, stale: { brand_company: [], candidate_contact: ["7", "8"] } };
  const found = findingsOfWriteReport(report, INV)!;
  assert.deepEqual(found.map(findingKey).sort(), [
    JSON.stringify(["write", "stale", "candidate_contact", "7", null]),
    JSON.stringify(["write", "stale", "candidate_contact", "8", null]),
    JSON.stringify(["write", "vanished", "candidate", "7", null]),
  ]);
  assert.equal(findingsOfWriteReport({ ...report, invocation: "other" }, INV), null, "another invocation's report");
  assert.equal(findingsOfWriteReport({ ...report, stale: { candidate_contact: ["bad id"] } }, INV), null, "an unsafe id");
  assert.equal(findingsOfWriteReport({ ...report, vanished: undefined }, INV), null, "a report without the buckets");
});

test("eligibility: only stale candidate contacts; vanished rows, brand links and document findings stay blocking", () => {
  assert.equal(eligible(stale("1")), true);
  assert.equal(eligible(stale("1", "brand_company")), false);
  const held = stale("1", "legacy_access");
  assert.equal(eligible(held), false);
  assert.equal(checkCoverage([held], [held]), "notEligible", "m4 dispose cannot clear held access");
  assert.equal(eligible({ mode: "write", bucket: "vanished", step: "candidate", legacyId: "1", kind: null }), false);
  assert.equal(eligible({ mode: "docpromote", bucket: "sincePromoted", step: "changed", legacyId: "1", kind: "cv" } as unknown as Finding), false, "a changed promoted document");
});

test("coverage: exact set, no extra, no duplicate; any ineligible finding refuses whatever the entries say", () => {
  const a = stale("1"), b = stale("2");
  assert.equal(checkCoverage([a, b], [b, a]), null);
  assert.equal(checkCoverage([], []), "nothingToDispose");
  assert.equal(checkCoverage([a, b], [a]), "dispositionMismatch");
  assert.equal(checkCoverage([a], [a, b]), "dispositionMismatch");
  assert.equal(checkCoverage([a], [a, a]), "dispositionMismatch");
  const vanished: Finding = { mode: "write", bucket: "vanished", step: "candidate", legacyId: "1", kind: null };
  assert.equal(checkCoverage([a, vanished], [a, vanished]), "notEligible", "the same id vanished and stale");
  assert.equal(checkCoverage([a, stale("9", "brand_company")], [a]), "notEligible", "a stale brand link");
});

test("input: fixed fields, decisions and reason codes only; a ticket is a SHU reference or nothing", () => {
  assert.deepEqual(parseDispositionInput({ entries: [entry(stale("1"), "retain_history")], ticket: "SHU-12" })?.ticket, "SHU-12");
  assert.equal(parseDispositionInput({ entries: [entry(stale("1"), "promote")] }), null, "no decision promotes");
  assert.equal(parseDispositionInput({ entries: [entry(stale("1"), "exclude", "because")] }), null, "free-text reason");
  assert.equal(parseDispositionInput({ entries: [{ ...entry(stale("1")), note: "x" }] }), null, "an extra field");
  assert.equal(parseDispositionInput({ entries: [{ ...entry(stale("1")), kind: "cv" }] }), null, "a document kind");
  assert.equal(parseDispositionInput({ entries: [{ ...entry(stale("1")), mode: "docpromote" }] }), null, "another mode");
  assert.equal(parseDispositionInput({ entries: [], ticket: "see Slack" }), null, "a ticket that is not a SHU reference");
});

test("disposed ids: every stale contact entry, whatever its decision; never anything else", () => {
  const entries = parseDispositionInput({ entries: [entry(stale("2"), "retain_history"), entry(stale("1"))] })!.entries;
  assert.deepEqual(disposedContactIds(entries), ["1", "2"]);
});

test("record and K-6 binding: read back field by field, and the binding must name every value exactly", () => {
  const record = { schemaVersion: 1, kind: "m4-disposition", revision: DISPOSITION_REVISION, invocation: INV, target: INV, write: INV, plan: "a".repeat(64),
    buildRevision: "b".repeat(40), artifact: "d".repeat(64), refresh: { startedAt: "s", finishedAt: "f", totalRows: 1 }, reportDigest: "c".repeat(64),
    recordedBy: "op-a", ticket: null, entries: [entry(stale("1"))] };
  assert.ok(readRecord(record));
  assert.equal(readRecord({ ...record, recordedBy: "op a" }), null);
  assert.equal(readRecord({ ...record, entries: [entry(stale("1"), "promote")] }), null);
  assert.equal(digestOf("x", { a: 1, b: 2 }), digestOf("x", { b: 2, a: 1 }), "key order does not change a digest");
  const fields = { target: INV, write: INV, buildRevision: "b".repeat(40), artifact: "d".repeat(64), refresh: record.refresh, reportDigest: "c".repeat(64),
    disposition: INV, dispositionDigest: "e".repeat(64), confirmation: INV, recordedBy: "op-a", confirmedBy: "op-b" };
  const sig = { signature: "A".repeat(86) + "==" };
  assert.equal(k6Binds({ schemaVersion: 1, kind: "m4-k6-binding", ...fields, ...sig }, fields), true);
  assert.equal(k6Binds({ schemaVersion: 1, kind: "m4-k6-binding", ...fields }, fields), false, "no signature field");
  assert.equal(k6Binds({ schemaVersion: 1, kind: "m4-k6-binding", ...fields, ...sig, refresh: { ...record.refresh, totalRows: 2 } }, fields), false, "another refresh");
  assert.equal(k6Binds({ schemaVersion: 1, kind: "m4-k6-binding", ...fields, ...sig, confirmedBy: "op-a" }, fields), false);
  const { confirmedBy: _, ...missing } = fields;
  assert.equal(k6Binds({ schemaVersion: 1, kind: "m4-k6-binding", ...missing, ...sig }, fields), false, "a missing field");
});

test("K-6 signature: only a pinned Ed25519 signer counts, over the exact fields; nothing is pinned in code yet", () => {
  assert.deepEqual(K6_SIGNERS, [], "no K-6 signer is pinned until the cutover decision");
  const pair = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { pub: publicKey.export({ format: "der", type: "spki" }).toString("base64"), privateKey }; };
  const signer = pair(), other = pair();
  const body = { schemaVersion: 1, kind: "m4-k6-binding", target: INV, write: INV } as unknown as Omit<K6Binding, "signature">;
  const signed = { ...body, signature: sign(null, k6SignedBytes(body), signer.privateKey).toString("base64") };
  assert.equal(k6Signed(signed, [signer.pub]), true);
  assert.equal(k6Signed(signed, [other.pub, signer.pub]), true, "any pinned signer");
  assert.equal(k6Signed(signed, []), false, "no signer pinned");
  assert.equal(k6Signed(signed, [other.pub]), false, "another signer");
  assert.equal(k6Signed({ ...signed, write: "x" }, [signer.pub]), false, "a field changed after signing");
  assert.equal(k6Signed({ ...body }, [signer.pub]), false, "unsigned");
  assert.equal(k6Signed(signed, ["not a key"]), false, "an unusable pinned key");
});
