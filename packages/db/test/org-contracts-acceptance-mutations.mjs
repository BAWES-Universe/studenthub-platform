import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-12 (a company's contracts) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by its pinned assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company contracts acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const reads = new URL("../../pay-contracts/dist/contract-reads.js", import.meta.url);
const store = new URL("../dist/postgres-pay-contract-store.js", import.meta.url);
const http = built("apps/gateway/src/pay-contracts-http.js");
const wiring = built("apps/gateway/src/wiring/pay-contracts.js");
const suite = fileURLToPath(built("packages/db/test/postgres-org-contracts-acceptance.test.js"));
const N = "ORG_CONTRACTS_ACCEPT_NORMAL", D = "ORG_CONTRACTS_ACCEPT_DENIED";
const mutations = [
  ["list the earliest start first", N, reads, "b.startDate.localeCompare(a.startDate)", "a.startDate.localeCompare(b.startDate)", "owner: the company view"],
  ["show a deleted contract", N, reads, "contracts.filter((contract) => contract.status !== \"deleted\")", "contracts.filter(() => true)", "owner: the company view"],
  ["list every company's contracts", N, store, "FROM pay_contracts WHERE company_org_id = $1`", "FROM pay_contracts WHERE (company_org_id = $1 OR true)`", "application/json: 1.900 never leaves"],
  ["refuse StudentHub staff", N, reads, "(row.role === \"staff\" || row.role === \"admin\")", "(row.role === \"admin\")", "staff /organization/P/contracts application/json"],
  ["show the person's rate on the page", N, http, "${String(terms.companyHourlyRate ?? \"\")} per hour", "${String(terms.candidateHourlyRate ?? terms.companyHourlyRate ?? \"\")} per hour",
    "staff /organization/P/contracts text/html: 1.250 never leaves"],
  ["give a contract's page both sides", N, http, "status: raw.status, terms: companyTerms };", "status: raw.status, terms: raw.terms };", "application/json: candidateTotal never leaves"],
  ["open another contract on a contract's page", N, http, "entry.id === contractId", "entry.id !== contractId", "on its own page"],
  ["let the operator's own contracts be read", D, wiring, "payContractReadAccess(rows, company, ancestors, DEFAULT_OPERATOR_ORG_IDS)", "payContractReadAccess(rows, company, ancestors, [])",
    "staff /organization/root/contracts"],
  ["let a self-scoped owner read a sub-company", D, reads, "(row.scope === \"subtree\" && ancestors.includes(row.org_id))", "ancestors.includes(row.org_id)", "ownerSelf /organization/C/contracts"],
  ["let a recruiter read contracts", D, reads, "(row.role === \"org-owner\" || row.role === \"finance\")", "(row.role === \"org-owner\" || row.role === \"finance\" || row.role === \"recruiter\")",
    "recruiter /organization/P/contracts"],
  ["accept a query string", D, http, "if (url.search)", "if (false)", "a query string on"],
  ["answer signed-out callers as not found", D, http, "if (result.status === 401)", "if (false)", "signed out /organization/P/contracts"],
  ["answer a POST like a GET", D, http, "if ((pageMatch || detailMatch) && req.method !== \"GET\" && req.method !== \"HEAD\")", "if ((pageMatch || detailMatch) && req.method === \"PATCH\")", "is refused"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern, expected) {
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
// Harness check: a fixture that fails in setup (the suite's own removal step expects a status it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, ".status, \"deleted\");", ".status, \"removed\");", () => run(N));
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
process.stdout.write(`${mutations.length}/${mutations.length} company contracts acceptance mutations killed\n`);
