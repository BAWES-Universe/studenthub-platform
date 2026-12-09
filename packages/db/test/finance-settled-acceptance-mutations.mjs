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
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, () => to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  } finally {
    await writeFile(file, original);
  }
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} settled acceptance mutations killed\n`);
