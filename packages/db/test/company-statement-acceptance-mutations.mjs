import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-14 (a company's account statement) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company statement acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const reads = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const http = built("apps/gateway/src/billing/invoices-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-company-statement-acceptance.test.js"));
const mutations = [
  ["count today's movements in the opening balance", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "FROM moves WHERE on_date < $2::date", "FROM moves WHERE on_date <= $2::date"],
  ["list movements after the window", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "FROM moves WHERE on_date BETWEEN $2::date AND $3::date", "FROM moves WHERE on_date >= $2::date"],
  ["order a day's movements by invoice number alone", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "ORDER BY sort_date NULLS FIRST, sort_kind, \"invoiceNumber\"", "ORDER BY sort_date NULLS FIRST, \"invoiceNumber\""],
  ["count payments as credit notes", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "else if (row.kind === \"payment\")", "else if (row.kind === \"credit\")"],
  ["leave credit notes out of the closing balance", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "const closing = m.opening + m.invoiced - m.paid - m.credited;", "const closing = m.opening + m.invoiced - m.paid;"],
  ["count an invoice whose transfer went back to draft", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "t.status IN ('locked', 'payment_sent')", "t.status IN ('locked', 'payment_sent', 'draft')"],
  ["count an invoice voided by a relock", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "WHERE (NOT i.deleted OR i.void_reason = 'credited')", "WHERE (true OR i.void_reason = 'credited')"],
  ["let a grant on the company reach its sub-companies", "COMPANY_STATEMENT_ACCEPT_NORMAL", reads, "node.id === orgId || this.#decision(", "true || this.#decision("],
  ["show payments and credit notes as additions", "COMPANY_STATEMENT_ACCEPT_NORMAL", http, "${e.kind === \"invoice\" ? \"\" : \"−\"}", "${\"\"}"],
  ["let StudentHub finance read as company finance", "COMPANY_STATEMENT_ACCEPT_DENIED", access, "&& !operators.includes(row.org_id))));", ")));"],
  ["let a recruiter read the company's statement", "COMPANY_STATEMENT_ACCEPT_DENIED", access, "Object.freeze([\"org-owner\", \"finance\"])", "Object.freeze([\"org-owner\", \"finance\", \"recruiter\"])"],
  ["read StudentHub itself as a company", "COMPANY_STATEMENT_ACCEPT_DENIED", access,
    "    if (operators.includes(orgId))\n        return false;\n    const covers", "    const covers"],
  ["allow a period longer than 366 days", "COMPANY_STATEMENT_ACCEPT_DENIED", http, "|| days(from, to) > STATEMENT_DAYS)", ")"],
  ["answer a POST like a GET", "COMPANY_STATEMENT_ACCEPT_DENIED", http, "if (req.method !== \"GET\") {", "if (false) {"],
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
// Harness check: a fixture that fails in setup (the suite's own lifecycle step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "\"changed\", action);", "\"unchanged\", action);", () => run("COMPANY_STATEMENT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "COMPANY_STATEMENT_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "COMPANY_STATEMENT_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} company statement acceptance mutations killed\n`);
