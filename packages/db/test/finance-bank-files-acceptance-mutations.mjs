import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-19 (Finance bank files, the built half) on the real gateway over PostgreSQL. Each
// mutation rewrites one built module in place, the named journey test must fail by its pinned assertion, and the module
// is restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the bank files acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The stores are reached through @studenthub/db (packages/db/dist), the page and the access rule through the root build.
const batches = new URL("../dist/billing/postgres-bank-file-batch-store.js", import.meta.url);
const invoices = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const gate = new URL("../dist/billing/postgres-bank-result-store.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const http = built("apps/gateway/src/billing/finance-bank-files-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-finance-bank-files-acceptance.test.js"));
const N = "BANK_FILES_ACCEPT_NORMAL", D = "BANK_FILES_ACCEPT_DENIED";
const mutations = [
  ["list sent transfers as waiting", N, http, "waiting: \"locked\", sent: \"payment_sent\"", "waiting: \"locked\", sent: \"locked\"", "sent: September"],
  ["show a deleted transfer on the list", N, invoices, "WHERE NOT t.deleted AND", "WHERE true AND", "waiting: November then October"],
  ["show the oldest prepared file first", N, batches, "WHERE b.transfer_id = $1 ORDER BY b.prepared_at DESC", "WHERE b.transfer_id = $1 ORDER BY b.prepared_at ASC", "the first page and its cursor"],
  ["never offer an older page of prepared files", N, batches, "next: rows.length > BANK_FILE_SUMMARY_PAGE_SIZE ?", "next: false ?", "the first page and its cursor"],
  ["continue after another transfer's prepared file", N, batches, "SELECT 1 FROM pay_bank_file_batches WHERE id = $1 AND transfer_id = $2", "SELECT 1 FROM pay_bank_file_batches WHERE id = $1 OR transfer_id = $2", "not found"],
  ["hide that the transfer was deleted", N, batches, "transferDeleted: t.deleted,", "transferDeleted: false,", "the deleted transfer's manifest, as history"],
  ["show a voided file as live", N, http, "const state = m.voided ?", "const state = false ?", "the live manifest, then the newest voided one, whole"],
  ["show frozen payees as not frozen", N, http, "const payees = m.payees ?", "const payees = false ?", "the live manifest, then the newest voided one, whole"],
  ["drop the older link", N, http, "result.next ? `<a href=\"${esc(afterHref(transferId, result.next))}\">Older</a>`", "false ? \"\"", "the older page"],
  ["settle a company outside StudentHub", N, access,
    "operators.includes(row.org_id)\n        && (row.org_id === orgId || (row.scope === \"subtree\" && ancestors.includes(row.org_id))));", "operators.includes(row.org_id));", "Outside Co never appears"],
  ["let a self-scoped finance grant through the gate", D, gate, "AND role = $2 AND scope = 'subtree' AND org_id", "AND role = $2 AND org_id", "financeSelf /finance/bank-files"],
  ["let anyone through the central gate", D, gate, "return operators.every((operator) =>", "return true || operators.every((operator) =>", "/finance/bank-files"],
  ["accept any query on the list", D, http, "keys.some((k) => k !== \"page\" && k !== \"stage\")", "false", "/finance/bank-files?x=1"],
  ["accept any query on the prepared files page", D, http, "if (keys.length > 1 || keys.some((k) => k !== \"after\"))", "if (false)", "&after="],
  ["answer signed-out callers as not found", D, http, "if (!viewer)\n            return reply(req, res, 401,", "if (!viewer)\n            return reply(req, res, 404,", "signed out /finance/bank-files"],
  ["answer a POST like a GET", D, http, "if (req.method !== \"GET\") {", "if (false) {", "from https://studenthub.test.invalid"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error carrying the mutant's pinned text. A setup or hook failure, a timeout, a signal, a spawn error or any
 * other failure is not a kill.
 */
function verdict(result, pattern, expected) {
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (the suite's own payee freeze expects a kind it never gets, so before()
// fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "randomUUID())).kind, \"frozen\", \"the live manifest's payees freeze\"", "randomUUID())).kind, \"held\", \"the live manifest's payees freeze\"", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} bank files acceptance mutations killed\n`);
