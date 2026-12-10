import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for C-14 (a person's own pay) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the pay history acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const reads = new URL("../dist/billing/postgres-pay-history-reads.js", import.meta.url);
const http = built("apps/gateway/src/billing/pay-history-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-pay-history-acceptance.test.js"));
const mutations = [
  ["list the oldest period first", "PAY_HISTORY_ACCEPT_NORMAL", reads, "ORDER BY t.period_end DESC, t.period_start DESC, l.id DESC", "ORDER BY t.period_end, t.period_start DESC, l.id DESC"],
  ["break a same-period tie the other way", "PAY_HISTORY_ACCEPT_NORMAL", reads, "ORDER BY t.period_end DESC, t.period_start DESC, l.id DESC", "ORDER BY t.period_end DESC, t.period_start DESC, l.id"],
  ["show an unpaid line", "PAY_HISTORY_ACCEPT_NORMAL", reads, "WHERE l.person_id = $1 AND l.paid AND", "WHERE l.person_id = $1 AND"],
  ["count a locked transfer as paid out", "PAY_HISTORY_ACCEPT_NORMAL", reads, "t.status IN ('distributing', 'complete')", "t.status IN ('distributing', 'complete', 'locked')"],
  ["show the company's amount as the person's", "PAY_HISTORY_ACCEPT_NORMAL", reads, "l.candidate_total::text AS total", "l.company_total::text AS total"],
  ["round the page count down", "PAY_HISTORY_ACCEPT_NORMAL", reads, "Math.ceil(total / PAY_HISTORY_PAGE_SIZE)", "Math.floor(total / PAY_HISTORY_PAGE_SIZE)"],
  ["put eleven on a page", "PAY_HISTORY_ACCEPT_NORMAL", reads, "PAY_HISTORY_PAGE_SIZE = 10", "PAY_HISTORY_PAGE_SIZE = 11"],
  ["drop the worked time", "PAY_HISTORY_ACCEPT_NORMAL", reads, "rate.payModel !== \"hourly\"", "rate.payModel !== \"daily\""],
  ["show a rate other than the person's own", "PAY_HISTORY_ACCEPT_NORMAL", reads, "hourlyRate: rate.candidateHourlyRate", "hourlyRate: rate.companyHourlyRate ?? \"0.000\""],
  ["accept any number as a page", "PAY_HISTORY_ACCEPT_NORMAL", http, "const PAGE = /^[1-9][0-9]{0,5}$/;", "const PAGE = /^[0-9]+$/;"],
  ["never offer an older page", "PAY_HISTORY_ACCEPT_NORMAL", http, "page.page < page.pageCount ?", "false ?"],
  ["let a person open anyone's paid line", "PAY_HISTORY_ACCEPT_DENIED", reads, "WHERE l.person_id = $1 AND l.paid AND", "WHERE $1::text IS NOT NULL AND l.paid AND"],
  ["answer a POST like a GET", "PAY_HISTORY_ACCEPT_DENIED", http, "if (req.method !== \"GET\") {", "if (false) {"],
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
const control = await mutate(suite, "\"changed\", action);", "\"unchanged\", action);", () => run("PAY_HISTORY_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "PAY_HISTORY_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "PAY_HISTORY_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} pay history acceptance mutations killed\n`);
