import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the A-28 platform operations acceptance journey (postgres-platform-operations-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the platform operations acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/platform/operations-page.js");
const jobs = built("packages/observability/src/jobs.js");
const runs = new URL("../dist/postgres-job-runs-store.js", import.meta.url);
const outbox = new URL("../dist/postgres-email-outbox-store.js", import.meta.url);
const suiteFile = built("packages/db/test/postgres-platform-operations-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const OPERATOR_ADMIN = 'g.role === "admin" && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)';
const NORMAL = "OPERATIONS_ACCEPT_NORMAL", DENIED = "OPERATIONS_ACCEPT_DENIED";
const mutations = [
  ["count a failed latest run only when the job is late", NORMAL, page, 'j.late || j.lastRun?.outcome === "failed"', "j.late"],
  ["leave overdue email out of the count", NORMAL, page, "(email.overdue > 0 ? 1 : 0)", "0"],
  ["leave failed attempts out of the count", NORMAL, page, "(email.last24Hours.failed > 0 ? 1 : 0)", "0"],
  ["call a job late only after twice its interval", NORMAL, jobs, "JOB_MISSED_GRACE_FACTOR = 1.5", "JOB_MISSED_GRACE_FACTOR = 2"],
  ["call a job late on the boundary", NORMAL, jobs, "now.getTime() - lastSuccess.getTime() > job.intervalMs", "now.getTime() - lastSuccess.getTime() >= job.intervalMs"],
  ["show a job's oldest run as its latest", NORMAL, runs, "ORDER BY job_name,started_at DESC", "ORDER BY job_name,started_at ASC"],
  ["count a message due exactly 15 minutes ago as overdue", NORMAL, outbox, "next_attempt_at<$1::timestamptz", "next_attempt_at<=$1::timestamptz"],
  ["count sent messages as waiting", NORMAL, outbox, "WHERE state IN ('pending','sending')", "WHERE state IN ('pending','sending','sent')"],
  ["show the newest waiting message as the oldest", NORMAL, outbox, "min(created_at) AS oldest", "max(created_at) AS oldest"],
  ["count attempts from exactly 24 hours ago", NORMAL, outbox, "at>$1::timestamptz-interval '24 hours'", "at>=$1::timestamptz-interval '24 hours'"],
  ["count attempts after now", NORMAL, outbox, " AND at<=$1::timestamptz", ""],
  ["show times in UTC", NORMAL, page, 'timeZone: "Asia/Kuwait"', 'timeZone: "UTC"'],
  ["drop the emphasis on a failed run", NORMAL, page, 'j.lastRun.outcome === "failed" ? `<strong>', "false ? `<strong>"],
  ["show a job's duration in seconds", NORMAL, page, "${job.lastRun.durationMs} ms", "${job.lastRun.durationMs / 1000} s"],
  ["drop lateness from a job's page", NORMAL, page, '${job.late ? "Late" : "On time"}</dd></div></dl>', "On time</dd></div></dl>"],
  ["let operator staff read operations", DENIED, page, OPERATOR_ADMIN, '(g.role === "admin" || g.role === "staff") && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)'],
  ["let any organization's admin read operations", DENIED, page, OPERATOR_ADMIN, 'g.role === "admin"'],
  ["let any signed-in person read operations", DENIED, page, "                return null;\n            const at = now();", "                void 0;\n            const at = now();"],
  ["let a visitor with no session read operations", DENIED, page, "if (!session)\n                return null;", "if (!session)\n                return { checkedAt: new Date().toISOString(), needsAttention: 0, jobs: [], email: { waiting: 0, overdue: 0, oldestWaitingSince: null, last24Hours: { sent: 0, failed: 0, not_sent: 0, suppressed: 0 } } };"],
  ["answer other methods like GET", DENIED, page, 'if (request.method !== "GET" && request.method !== "HEAD")\n        return false;', "if (false)\n        return false;"],
  ["serve a job with a query string", DENIED, page, "if (!match || url.search)", "if (!match)"],
  ["match job names in any case", DENIED, page, "askedName = decodeURIComponent(match[1]);", "askedName = decodeURIComponent(match[1]).toLowerCase();"],
  ["show the operations page for an unknown job", DENIED, page, "if (askedName !== undefined && !job)\n        return false;", "if (false)\n        return false;"],
  ["answer a refused caller with 403 instead of not found", DENIED, page, "if (!view)\n        return false;", "if (!view) {\n        response.writeHead(403);\n        response.end();\n        return true;\n    }"],
  ["keep a person's grants after they are taken back", DENIED, page, "const grants = await deps.authz.listGrantsForPrincipal(session.personId);", "const cache = (globalThis.__operationsGrants ??= new Map());\n            const grants = cache.get(session.personId) ?? await deps.authz.listGrantsForPrincipal(session.personId);\n            cache.set(session.personId, grants);"],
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
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, "await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });",
  () => run(NORMAL));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, NORMAL), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, NORMAL).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} platform operations acceptance mutations killed\n`);
