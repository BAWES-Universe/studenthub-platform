import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-20 (Finance settled) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the settled acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const settled = new URL("../dist/billing/postgres-finance-settled-reads.js", import.meta.url);
const invoices = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const gate = new URL("../dist/billing/postgres-bank-result-store.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const voids = new URL("../dist/billing/postgres-transfer-invoice-voids.js", import.meta.url);
const http = built("apps/gateway/src/billing/finance-settled-http.js");
const wiring = built("apps/gateway/src/wiring/billing.js");
const suite = fileURLToPath(built("packages/db/test/postgres-finance-settled-acceptance.test.js"));
const mutations = [
  ["file a credited invoice under its payment status", "SETTLED_ACCEPT_NORMAL", settled, "OR (c.credit_number IS NULL AND i.status = $2))", "OR (i.status = $2))"],
  ["leave credit notes out of the balances", "SETTLED_ACCEPT_NORMAL", invoices, "FROM docs WHERE credit_number IS NOT NULL)", "FROM docs WHERE false)"],
  ["list an unlocked transfer's invoice as due", "SETTLED_ACCEPT_NORMAL", invoices, "t.status IN ('locked', 'payment_sent')", "t.status IN ('locked', 'payment_sent', 'draft')"],
  ["forget that a company was deleted", "SETTLED_ACCEPT_NORMAL", settled, "FROM organization_deletions WHERE org_id = ANY($1::text[])", "FROM organization_deletions WHERE false AND org_id = ANY($1::text[])"],
  ["never offer an older page", "SETTLED_ACCEPT_NORMAL", settled, "const more = rows.length > limit;", "const more = false;"],
  ["list the oldest issued first", "SETTLED_ACCEPT_NORMAL", settled, "ORDER BY i.invoice_date DESC, i.issued_at DESC, i.invoice_number DESC", "ORDER BY i.invoice_date DESC, i.issued_at, i.invoice_number"],
  ["show the first page again as the second", "SETTLED_ACCEPT_NORMAL", settled, "(page - 1) * limit]", "0]"],
  ["link a deleted company's closed invoices page", "SETTLED_ACCEPT_NORMAL", http, "const company = (orgId, name) => deleted.has(orgId) ?", "const company = (orgId, name) => false ?"],
  ["accept a repeated filter", "SETTLED_ACCEPT_NORMAL", http, "if (new Set(keys).size !== keys.length || ", "if ("],
  ["settle a company outside StudentHub", "SETTLED_ACCEPT_NORMAL", access,
    "operators.includes(row.org_id)\n        && (row.org_id === orgId || (row.scope === \"subtree\" && ancestors.includes(row.org_id))));", "operators.includes(row.org_id));"],
  ["let a self-scoped finance grant through the gate", "SETTLED_ACCEPT_DENIED", gate, "AND role = $2 AND scope = 'subtree' AND org_id", "AND role = $2 AND org_id"],
  ["let anyone through the central gate", "SETTLED_ACCEPT_DENIED", gate, "return operators.every((operator) =>", "return true || operators.every((operator) =>"],
  ["gate on the operator admin role", "SETTLED_ACCEPT_DENIED", wiring, "const fileGate = operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, TRANSFER_INVOICE_VOID_ROLE);",
    "const fileGate = operatorFinanceGate(DEFAULT_OPERATOR_ORG_IDS, \"admin\");"],
  ["answer a POST like a GET", "SETTLED_ACCEPT_DENIED", http, "if (req.method !== \"GET\") {", "if (false) {"],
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
  if (!failed[0].startsWith("not ok ") || !new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (the credit note is refused, so before() fails its own assertion) fails
// the named test as a hook failure. That must not count as a kill.
const control = await mutate(voids, "return { kind: \"credited\", credit };", "return { kind: \"refused\", credit };", () => run("SETTLED_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "SETTLED_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "SETTLED_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} settled acceptance mutations killed\n`);
