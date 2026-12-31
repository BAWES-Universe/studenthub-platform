import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { BankFileManifest, BankFilePayees } from "@studenthub/db/billing";
import type { BankFileRender } from "@studenthub/pay-contracts";
import { createFinanceBankFileWritesHttp, handleFinanceBankFileWrites, type FinanceBankFileWritePorts } from "../src/billing/finance-bank-file-writes-http.js";

// A-19 bank file writes, the handler over a fake store. Synthetic people, accounts and bytes only.
const FIN = "f".repeat(43), OTHER = "o".repeat(43);
const ORIGIN = "https://studenthub.test.invalid";
const BATCH = "11111111-1111-4111-8111-111111111111", COMMAND = "22222222-2222-4222-8222-222222222222";
const DEBIT = "SYNTHETIC-DEBIT-0000", IBAN = "KW81CBKU0000000000001234560101";
const MANIFEST: BankFileManifest = { batchId: BATCH, transferId: "t:nov.1", transferVersion: 4, currencyCode: "KWD", lineCount: 1, candidateTotal: "1.250",
  manifestSha256: "ab".repeat(32), preparedBy: "fin", preparedAt: "2026-12-01T09:00:00.000Z", voided: null,
  lines: [{ position: 1, lineId: "L-secret-line", personId: "amal-secret", candidateTotal: "1.250" }] };
const PAYEES: BankFilePayees = { batchId: BATCH, payeeCount: 1, payeesSha256: "cd".repeat(32), frozenBy: "fin", frozenAt: "2026-12-02T09:00:00.000Z",
  payees: [{ position: 1, bankId: "b", bankName: "Synthetic Bank", swiftCode: null, ibanBankCode: null, abkCode: null, transferType: null, iban: IBAN, beneficiaryName: "Synthetic Payee One" }] };
const BYTES = new TextEncoder().encode("synthetic,file\n");
const RENDERED: BankFileRender = { kind: "rendered", formatId: "test-only", formatVersion: "1", lineCount: 1, candidateTotal: "1.250",
  files: [{ name: "salary-7.csv", mediaType: "text/csv", bytes: BYTES, sha256: "ef".repeat(32) }] };

/** The debit accounts the store's render was handed, in order (the test's synthetic value only). */
const seen: (string | null)[] = [];
async function rig(t: TestContext, store: Partial<FinanceBankFileWritePorts> = {}, debit: string | undefined = undefined) {
  const calls: string[] = [];
  const base: FinanceBankFileWritePorts = {
    async prepare(who, id, version, command) { calls.push(`prepare:${who}:${id}:${version}:${command}`); return who === "fin" ? { kind: "prepared", manifest: MANIFEST } : { kind: "refused", code: "not_found" }; },
    async freezePayees(who, batch, command) { calls.push(`payees:${who}:${batch}:${command}`); return who === "fin" ? { kind: "frozen", payees: PAYEES } : { kind: "refused", code: "not_found" }; },
    async freezeFacts(who, batch, chosen, command, debitAccount) {
      calls.push(`facts:${who}:${batch}:${chosen.formatId}:${chosen.formatVersion}:${chosen.effectiveDate}:${command}`); seen.push(debitAccount);
      return who === "fin" ? { kind: "refused", code: "format_not_approved" } : { kind: "refused", code: "not_found" };
    },
    async void(who, batch, command) { calls.push(`void:${who}:${batch}:${command}`); return who === "fin" ? { kind: "voided", manifest: { ...MANIFEST, voided: { reason: "prepared_in_error", by: "fin", at: "2026-12-03T09:00:00.000Z" } } } : { kind: "refused", code: "not_found" }; },
    async render(who, batch, debitAccount) { calls.push(`render:${who}:${batch}`); seen.push(debitAccount); return who === "fin" ? { kind: "hold", code: "format_not_approved" } : { kind: "refused", code: "not_found" }; },
  };
  const service = createFinanceBankFileWritesHttp({ sessions: { get: async (id: string) => ({ [FIN]: { personId: "fin" }, [OTHER]: { personId: "company-fin" } } as Record<string, { personId: string }>)[id] as never },
    store: { ...base, ...store }, origin: ORIGIN, debitAccount: () => debit });
  const server = createServer(async (req, res) => { if (!await handleFinanceBankFileWrites(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base_ = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session: string | undefined, body?: Record<string, string>, opts: { origin?: string; accept?: string; method?: string } = {}) =>
    fetch(base_ + path, { method: opts.method ?? (body ? "POST" : "GET"), headers: { accept: opts.accept ?? "application/json", origin: opts.origin ?? ORIGIN,
      ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}) });
  return { call, calls };
}
const never = (text: string) => { for (const word of [DEBIT, IBAN, "Synthetic Payee One", "amal-secret", "L-secret-line"]) assert.equal(text.includes(word), false, word); };

test("BANK_FILE_WRITES_PREPARE Finance prepares a locked transfer at the version it saw, and gets the manifest's header only", async (t) => {
  const x = await rig(t);
  const res = await x.call("/finance/bank-files/transfers/t%3Anov.1/prepare", FIN, { version: "4", command: COMMAND });
  assert.equal(res.status, 201); assert.equal(res.headers.get("cache-control"), "no-store");
  const text = await res.text(); never(text);
  assert.deepEqual(JSON.parse(text), { batchId: BATCH, transferId: "t:nov.1", transferVersion: 4, currencyCode: "KWD", lineCount: 1, candidateTotal: "1.250",
    manifestSha256: "ab".repeat(32), preparedAt: "2026-12-01T09:00:00.000Z", voided: null });
  assert.deepEqual(x.calls, [`prepare:fin:t:nov.1:4:${COMMAND}`]);
  // Someone the store does not admit, and a transfer it does not find, read alike.
  assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1/prepare", OTHER, { version: "4", command: COMMAND })).status, 404);
  for (const code of ["version_changed", "not_locked", "no_lines", "command_conflict"] as const) {
    const y = await rig(t, { prepare: async () => ({ kind: "refused", code }) });
    const r = await y.call("/finance/bank-files/transfers/t%3Anov.1/prepare", FIN, { version: "4", command: COMMAND });
    assert.deepEqual([r.status, await r.json()], [409, { error: code }], code);
  }
  const y = await rig(t, { prepare: async () => ({ kind: "refused", code: "already_prepared", batchId: BATCH }) });
  const again = await y.call("/finance/bank-files/transfers/t%3Anov.1/prepare", FIN, { version: "4", command: COMMAND });
  assert.deepEqual([again.status, await again.json()], [409, { error: "already_prepared", batchId: BATCH }]);
});

test("BANK_FILE_WRITES_REFUSED a cross-site post, no session, a bad form or another method reach no store", async (t) => {
  const x = await rig(t);
  const posts = [["/finance/bank-files/transfers/t%3Anov.1/prepare", { version: "4", command: COMMAND }], [`/finance/bank-files/batches/${BATCH}/payees`, { command: COMMAND }],
    [`/finance/bank-files/batches/${BATCH}/facts`, { format: "bank-native", formatVersion: "1", effectiveDate: "2027-01-05", command: COMMAND }]] as const;
  for (const [path, form] of posts) {
    assert.equal((await x.call(path, FIN, form, { origin: "https://elsewhere.test.invalid" })).status, 403, `${path} cross-site`);
    assert.equal((await x.call(path, undefined, form)).status, 401, `${path} signed out`);
    assert.equal((await x.call(path, FIN)).status, 405, `${path} GET`);
    assert.equal((await x.call(`${path}?x=1`, FIN, form)).status, 404, `${path} query`);
    assert.equal((await x.call(path, FIN, { ...form, extra: "1" })).status, 400, `${path} extra field`);
    assert.equal((await x.call(path, FIN, { ...form, command: "not-a-uuid" })).status, 400, `${path} bad command`);
  }
  assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1/prepare", FIN, { version: "-1", command: COMMAND })).status, 400);
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/download`, FIN, { command: COMMAND })).status, 405, "download is GET");
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/download`, undefined)).status, 401);
  assert.equal((await x.call("/finance/bank-files/batches/not-a-batch/download", FIN)).status, 404);
  assert.deepEqual(x.calls, [], "no store was reached");
  assert.equal((await x.call("/finance/bank-files/transfers/t%3Anov.1", FIN)).status, 418, "the read pages are another handler's");
});

test("BANK_FILE_WRITES_PAYEES a payee freeze answers its count and digest, never an account or a name", async (t) => {
  const x = await rig(t);
  const res = await x.call(`/finance/bank-files/batches/${BATCH}/payees`, FIN, { command: COMMAND });
  const text = await res.text(); never(text);
  assert.deepEqual([res.status, JSON.parse(text)], [201, { batchId: BATCH, payeeCount: 1, payeesSha256: "cd".repeat(32), frozenAt: "2026-12-02T09:00:00.000Z" }]);
  const y = await rig(t, { freezePayees: async () => ({ kind: "held", code: "payee_missing", positions: [2, 5] }) });
  const held = await y.call(`/finance/bank-files/batches/${BATCH}/payees`, FIN, { command: COMMAND });
  assert.deepEqual([held.status, await held.json()], [409, { error: "payee_missing", positions: [2, 5] }]);
});

test("BANK_FILE_WRITES_HOLD a facts freeze in a format the deploy did not approve holds, and so does a download, and they say so", async (t) => {
  const x = await rig(t, {}, DEBIT);
  const facts = await x.call(`/finance/bank-files/batches/${BATCH}/facts`, FIN, { format: "bank-native", formatVersion: "1", effectiveDate: "2027-01-05", command: COMMAND });
  assert.deepEqual([facts.status, await facts.json()], [409, { error: "format_not_approved", hold: true }]);
  const down = await x.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
  assert.deepEqual([down.status, await down.json()], [409, { error: "format_not_approved", hold: true }]);
  const page = await (await x.call(`/finance/bank-files/batches/${BATCH}/download`, FIN, undefined, { accept: "text/html" })).text();
  assert.ok(page.includes("This bank file can&#39;t be made in that format."), page);
  assert.deepEqual(x.calls, [`facts:fin:${BATCH}:bank-native:1:2027-01-05:${COMMAND}`, `render:fin:${BATCH}`, `render:fin:${BATCH}`]);
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/download`, OTHER)).status, 404, "another reader's batch is not found");
});

test("BANK_FILE_WRITES_DOWNLOAD a rendered file leaves only with the deploy's debit account set, which no answer carries", async (t) => {
  const unset = await rig(t, { render: async () => RENDERED });
  const held = await unset.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
  assert.deepEqual([held.status, await held.json()], [409, { error: "debit_account_unset", hold: true }]);
  const blank = await rig(t, { render: async () => RENDERED }, "  ");
  assert.equal((await blank.call(`/finance/bank-files/batches/${BATCH}/download`, FIN)).status, 409, "a blank account is no account");
  const set = await rig(t, { render: async () => RENDERED }, DEBIT);
  const file = await set.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
  assert.equal(file.status, 200);
  assert.deepEqual([file.headers.get("content-type"), file.headers.get("content-disposition"), file.headers.get("x-content-sha256"), file.headers.get("cache-control")],
    ["text/csv", 'attachment; filename="salary-7.csv"', "ef".repeat(32), "no-store"]);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.deepEqual(bytes, BYTES); never(new TextDecoder().decode(bytes)); never(JSON.stringify([...file.headers]));
  const two = await rig(t, { render: async () => ({ ...RENDERED, files: [...(RENDERED as Extract<BankFileRender, { kind: "rendered" }>).files, { name: "b.csv", mediaType: "text/csv", bytes: BYTES, sha256: "00".repeat(32) }] }) }, DEBIT);
  const many = await two.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
  assert.deepEqual([many.status, await many.json()], [409, { error: "format_mismatch", hold: true }]);
  for (const code of ["voided", "transfer_changed", "not_frozen", "facts_missing"] as const) {
    const y = await rig(t, { render: async () => ({ kind: "refused", code }) }, DEBIT);
    const r = await y.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
    assert.deepEqual([r.status, await r.json()], [409, { error: code }], code);
  }
});

test("BANK_FILE_WRITES_DEBIT the store's facts freeze and render are handed the deploy's debit account, trimmed, or null without one", async (t) => {
  seen.length = 0;
  for (const debit of [undefined, "   ", ` ${DEBIT} `]) {
    const x = await rig(t, {}, debit);
    await x.call(`/finance/bank-files/batches/${BATCH}/facts`, FIN, { format: "abk-legacy-xlsx", formatVersion: "legacy-55119d36", effectiveDate: "2027-01-05", command: COMMAND });
    await x.call(`/finance/bank-files/batches/${BATCH}/download`, FIN);
  }
  assert.deepEqual(seen, [null, null, null, null, DEBIT, DEBIT]);
  const unset = await rig(t, { freezeFacts: async () => ({ kind: "refused", code: "debit_account_unset" }) });
  const r = await unset.call(`/finance/bank-files/batches/${BATCH}/facts`, FIN, { format: "abk-legacy-xlsx", formatVersion: "legacy-55119d36", effectiveDate: "2027-01-05", command: COMMAND }, { accept: "text/html" });
  assert.equal(r.status, 409);
  assert.ok((await r.text()).includes("until the debit account is set up for this deploy"));
});

test("BANK_FILE_WRITES_VOID Finance voids a prepared file through the store, and every refusal says why", async (t) => {
  const x = await rig(t);
  const res = await x.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, { command: COMMAND });
  assert.equal(res.status, 200);
  const text = await res.text(); never(text);
  assert.deepEqual(JSON.parse(text), { batchId: BATCH, transferId: MANIFEST.transferId, transferVersion: MANIFEST.transferVersion,
    voided: { reason: "prepared_in_error", at: "2026-12-03T09:00:00.000Z" } });
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/void`, OTHER, { command: COMMAND })).status, 404);
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, { command: "nope" })).status, 400);
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, { command: COMMAND }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await x.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, undefined, { method: "GET" })).status, 405);
  assert.deepEqual(x.calls, [`void:fin:${BATCH}:${COMMAND}`, `void:company-fin:${BATCH}:${COMMAND}`]);
  for (const [code, words] of [["in_use", "in use at the bank"], ["already_voided", "already voided"], ["command_conflict", "already used"]] as const) {
    const y = await rig(t, { void: async () => ({ kind: "refused", code }) });
    const page = await y.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, { command: COMMAND }, { accept: "text/html" });
    assert.equal(page.status, 409, code); assert.ok((await page.text()).includes(words), code);
    assert.deepEqual(await (await y.call(`/finance/bank-files/batches/${BATCH}/void`, FIN, { command: COMMAND })).json(), { error: code });
  }
});

test("BANK_FILE_WRITES_CHANGED a file held because the account changed points Finance to the void route", async (t) => {
  const x = await rig(t, { render: async () => ({ kind: "hold", code: "format_hold", reason: "debit_account_changed" }) }, DEBIT);
  const page = await x.call(`/finance/bank-files/batches/${BATCH}/download`, FIN, undefined, { accept: "text/html" });
  assert.equal(page.status, 409);
  const html = await page.text(); never(html);
  assert.ok(html.includes("Void this file (POST /finance/bank-files/batches/&lt;file id&gt;/void) and prepare a new one"), html);
});
