import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for a company's invoices page, its invoice and receipt PDFs and StudentHub Finance's void
// with a credit note, on the real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named
// journey test must fail by its pinned assertion, and the module is restored before the next. This shows the journey
// would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company invoices acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The stores are reached through @studenthub/db (packages/db/dist); the pages, the PDF and the access rules through the root build.
const reads = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const voids = new URL("../dist/billing/postgres-transfer-invoice-voids.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const http = built("apps/gateway/src/billing/invoices-http.js");
const pdf = built("apps/gateway/src/billing/invoice-pdf.js");
const suite = fileURLToPath(built("packages/db/test/postgres-company-invoices-acceptance.test.js"));
const N = "COMPANY_INVOICES_ACCEPT_NORMAL", V = "COMPANY_INVOICES_ACCEPT_VOID", D = "COMPANY_INVOICES_ACCEPT_DENIED";
const mutations = [
  ["list the oldest invoice first", N, reads, "ORDER BY i.invoice_date DESC, i.issued_at DESC, i.invoice_number DESC", "ORDER BY i.invoice_date ASC, i.issued_at ASC, i.invoice_number ASC",
    "owner: every standing invoice, newest first"],
  ["list an invoice whose transfer went back to draft", N, reads, "t.status IN ('locked', 'payment_sent')", "t.status IN ('locked', 'payment_sent', 'draft')",
    "6.666 never appears"],
  ["list an invoice a relock replaced", N, reads, "WHERE (NOT i.deleted OR i.void_reason = 'credited')", "WHERE (true OR i.void_reason = 'credited')",
    "8.888 never appears"],
  ["let a grant on the company reach its sub-companies", N, reads, "node.id === orgId || this.#decision(", "true || this.#decision(", "finance on Sultan Co itself: Sultan Co only"],
  ["link a PDF on an invoice the viewer may only void", N, http, "documents && \"paidOn\" in entry", "documents", "mixed: Sultan Kids'"],
  ["label a receipt as an invoice on the list", N, http, "${i.status === \"paid\" ? \"Receipt\" : \"Invoice\"} (PDF)", "${\"Invoice\"} (PDF)", "the owner's row for"],
  ["print the bank block on a receipt", N, pdf, "if (!paid && !credit && bank)", "if (bank)", "Bank Info never on a receipt"],
  ["name every PDF an invoice", N, http, "studenthub-${document.paid ? \"receipt\" : \"invoice\"}", "studenthub-invoice", ": a receipt"],
  ["void from another site", V, http, "!service.origin || !sameOrigin(req, service.origin)", "!service.origin", "a cross-site void is forbidden"],
  ["accept a reason on two lines", V, voids, "/[\\u0000-\\u001f\\u007f]/", "/[\\u0000]/", "a reason on two lines: refused"],
  ["count the reason in UTF-16 units", V, voids, "[...value].length > CREDIT_REASON_MAX", "value.length > CREDIT_REASON_MAX", "a paid receipt is credited"],
  ["forget an invoice was already credited", V, voids, "if (invoice.void_reason === \"credited\")", "if (false)", "voiding again answers the first credit note"],
  ["answer a new credit note as a repeat", V, http, "result.kind === \"credited\" ? 201 : 200", "200", "a paid receipt is credited"],
  ["answer a form void in JSON", V, http, "if (body.form) {", "if (false) {", "the form post goes back to the list"],
  ["void an invoice the void list does not show", D, http, "if (!voids || !await voids.reads.document(viewer, orgId, invoiceNumber))", "if (!voids)",
    "operatorFinance POST /organization/invoices/P/"],
  ["let StudentHub finance read as company finance", D, access, "&& !operators.includes(row.org_id))));", ")));", "operatorFinance GET /organization/invoices/P/"],
  ["read StudentHub itself as a company", D, access, "    if (operators.includes(orgId))\n        return false;\n    const covers", "    const covers", "admin GET /organization/invoices/root"],
  ["let a recruiter read the company's invoices", D, access, "Object.freeze([\"org-owner\", \"finance\"])", "Object.freeze([\"org-owner\", \"finance\", \"recruiter\"])", "recruiter GET"],
  ["answer signed-out readers as not found", D, http, "return reply(req, res, 401, \"unauthorized\", \"Sign in\", \"Sign in to see your company's invoices.\")",
    "return reply(req, res, 404, \"unauthorized\", \"Sign in\", \"Sign in to see your company's invoices.\")", "signed out GET"],
  ["answer a POST like a GET", D, http, "if (req.method !== \"GET\") {", "if (false) {", "owner POST /organization/invoices/P"],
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own credit note expects a kind it never gets, so before()
// fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(credit.kind, \"credited\", \"the fixture's credit note is issued\")",
  "assert.equal(credit.kind, \"already_credited\", \"the fixture's credit note is issued\")", () => run(N));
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
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} company invoices acceptance mutations killed\n`);
