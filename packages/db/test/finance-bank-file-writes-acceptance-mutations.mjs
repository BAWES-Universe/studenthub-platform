import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-19 bank file writes on the real gateway over PostgreSQL. Each mutation rewrites one
// built module in place, the named journey test must fail by assertion, and the module is restored before the next.
// This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the finance bank file writes acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const http = built("apps/gateway/src/billing/finance-bank-file-writes-http.js");
const wiring = built("apps/gateway/src/wiring/billing.js");
const abk = built("packages/payroll/src/abk-legacy-format.js");
const store = new URL("../dist/billing/postgres-bank-file-batch-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-finance-bank-file-writes-acceptance.test.js"));
const mutations = [
  ["approve no format on the gateway", "BANK_FILE_WRITES_ACCEPT_ABK", wiring, "new PostgresBankFileBatchStore(pool, fileGate, voidDecision, APPROVED_DEPLOY_BANK_FILE_FORMATS)", "new PostgresBankFileBatchStore(pool, fileGate, voidDecision)"],
  ["write a fixed debit account into the ABK file", "BANK_FILE_WRITES_ACCEPT_ABK", abk, "debitAccount: input.debitAccount }", 'debitAccount: "0000000000000" }'],
  // The render-side shape check stays as defence in depth: through the store, the account is always the one the facts were
  // frozen with, which the freeze already accepted, so removing it alone is equivalent. The freeze check is mutated instead.
  ["freeze ABK facts with an account of any shape", "BANK_FILE_WRITES_ACCEPT_ABK", abk, "acceptsDebitAccount: (account) => DEBIT_ACCOUNT.test(account)", "acceptsDebitAccount: () => true"],
  ["freeze ABK facts without the deploy's account", "BANK_FILE_WRITES_ACCEPT_ABK", store,
    "if (format.acceptsDebitAccount && (debitAccount === null || !format.acceptsDebitAccount(debitAccount)))", "if (false)"],
  ["keep no fingerprint of the account the facts were frozen with", "BANK_FILE_WRITES_ACCEPT_ABK", store,
    "const fingerprint = format.acceptsDebitAccount ? await debitAccountFingerprint(batchId, debitAccount) : null;", "const fingerprint = null;"],
  ["make a frozen file again with another account", "BANK_FILE_WRITES_ACCEPT_ABK", store,
    "await debitAccountFingerprint(batchId, debitAccount) !== bound", "false"],
  ["name the ABK file other than legacy does", "BANK_FILE_WRITES_ACCEPT_ABK", abk, "name: `T${input.facts.serial}V1.xlsx`", "name: `T${input.facts.serial}.xlsx`"],
  ["leave Finance no way to void a file whose account changed", "BANK_FILE_WRITES_ACCEPT_ABK", http, 'if (batch[2] === "void") {', "if (false) {"],
  ["read a value the format won't take as a changed account", "BANK_FILE_WRITES_ACCEPT_ABK", store,
    "if (bound !== null && frozen?.acceptsDebitAccount && (debitAccount === null || !frozen.acceptsDebitAccount(debitAccount))) {", "if (false) {"],
  ["accept a cross-site post", "BANK_FILE_WRITES_ACCEPT_DENIED", http, "if (!download && (!service.origin || !sameOrigin(req, service.origin)))", "if (false)"],
  ["write without a session", "BANK_FILE_WRITES_ACCEPT_DENIED", http, "if (!viewer) {", "if (false) {"],
  ["let a file leave without the debit account", "BANK_FILE_WRITES_ACCEPT_RENDER", http, "if (!service.debitAccountSet())", "if (false)"],
  ["answer a prepare with the manifest's lines and people", "BANK_FILE_WRITES_ACCEPT_NORMAL", http, "const m = r.manifest;", "const m = r.manifest; return json(res, 201, m);"],
  ["answer a payee freeze with the accounts and names", "BANK_FILE_WRITES_ACCEPT_NORMAL", http,
    "return json(res, 201, { batchId: p.batchId, payeeCount: p.payeeCount, payeesSha256: p.payeesSha256, frozenAt: p.frozenAt });", "return json(res, 201, p);"],
  ["show the format hold as an ordinary conflict", "BANK_FILE_WRITES_ACCEPT_NORMAL", http,
    'return r.code === "format_not_approved" || r.code === "debit_account_unset" ? held(req, res, r.code) : conflict(req, res, r.code);', "return conflict(req, res, r.code);"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Harness check: a fixture that fails in setup (its first company insert names a parent that does not exist, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "('P','P legal','root')", "('P','P legal','missing')", () => run("BANK_FILE_WRITES_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "BANK_FILE_WRITES_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "BANK_FILE_WRITES_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 4$/m, "the restored suite runs every test");
process.stdout.write(`${mutations.length}/${mutations.length} finance bank file writes acceptance mutations killed\n`);
