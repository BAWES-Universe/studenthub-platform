import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Legacy pay history on /pay: the person's own pay from the previous system (migration 0664), read by the pay history
// store and shown by the page in its own section. Each mutation rewrites one built module in place, the named test (the
// store's, over PostgreSQL, or the page's) must fail by its pinned assertion, and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the legacy pay history mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The store is reached through @studenthub/db (packages/db/dist), the page through the gateway's own build.
const reads = new URL("../dist/billing/postgres-pay-history-reads.js", import.meta.url);
const page = built("apps/gateway/src/billing/pay-history-http.js");
const storeSuite = fileURLToPath(built("packages/db/test/postgres-billing-legacy-pay-history-reads.test.js"));
const pageSuite = fileURLToPath(built("apps/gateway/test/billing-pay-history-http.test.js"));
const S = "LEGACY_PAY_HISTORY_READS_OWN", B = "LEGACY_PAY_HISTORY_READS_BOUNDED", T = "LEGACY_PAY_HISTORY_READS_TIMEOUT_CHECKED", H = "PAY_HISTORY_HTTP_LEGACY", F = "PAY_HISTORY_HTTP_LEGACY_DOWN", W = "PAY_HISTORY_HTTP_LEGACY_SLOW";
const mutations = [
  ["read everyone's earlier pay", S, storeSuite, reads, "WHERE lp.person_id = $1 AND lp.paid AND tr.legacy_status", "WHERE $1::text IS NOT NULL AND lp.paid AND tr.legacy_status", "fourteen received lines, two pages"],
  ["show an unpaid earlier line", S, storeSuite, reads, "WHERE lp.person_id = $1 AND lp.paid AND tr.legacy_status", "WHERE lp.person_id = $1 AND tr.legacy_status", "fourteen received lines, two pages"],
  ["show lines of a transfer not yet distributed", S, storeSuite, reads, "tr.legacy_status IN ('distributing', 'complete')", "tr.legacy_status IN ('payment_sent', 'distributing', 'complete')", "fourteen received lines, two pages"],
  ["name the transfer's company instead of the line's", S, storeSuite, reads, "JOIN organizations o ON o.id = lp.org_id LEFT JOIN organization_profiles p ON p.org_id = lp.org_id", "JOIN organizations o ON o.id = tr.org_id LEFT JOIN organization_profiles p ON p.org_id = tr.org_id", "the line's own company"],
  ["order legacy line ids as text", S, storeSuite, reads, "length(lp.legacy_line_id) DESC, ", "", "within a period, the newest legacy line first"],
  ["run the earlier pay with no statement timeout", B, storeSuite, reads, "await client.query(`SET LOCAL statement_timeout = ${this.#legacyTimeoutMs}`);", "", "cancelled by its statement timeout"],
  ["ignore the configured statement timeout", B, storeSuite, reads, "options.legacyStatementTimeoutMs ?? LEGACY_STATEMENT_TIMEOUT_MS", "LEGACY_STATEMENT_TIMEOUT_MS", "cancelled near its own bound"],
  ["raise the default statement timeout past the page's wait", B, storeSuite, reads, "LEGACY_STATEMENT_TIMEOUT_MS = 2000;", "LEGACY_STATEMENT_TIMEOUT_MS = 20000;", "the default bound matches"],
  ["accept a statement timeout past PostgreSQL's ceiling", T, storeSuite, reads, " || timeout > MAX_STATEMENT_TIMEOUT_MS)", ")", "2147483648 is refused"],
  ["put earlier pay in every JSON answer", H, pageSuite, page, "(html || rawLegacy !== null)", "true", "no legacy key by default"],
  ["ignore the earlier pay's page", H, pageSuite, page, "rawLegacy === null ? 1 : Number(rawLegacy)", "1", "native older keeps the earlier page"],
  ["show the section to someone with no earlier pay", H, pageSuite, page, "if (legacy.total === 0)", "if (false)", "previous system"],
  ["send a malformed earlier page to the store", H, pageSuite, page, "(!PAGE.test(rawLegacy) || !service.legacyList)", "(!service.legacyList)", "/pay?legacy=0"],
  ["drop the native page from the earlier pager", H, pageSuite, page, "${page > 1 ? `page=${page}&amp;` : \"\"}", "", "earlier newer keeps the native page"],
  ["let a failed earlier-pay read take native pay down", F, pageSuite, page, ".catch(() => \"unavailable\")", "", "native pay still answers"],
  ["show a failed earlier-pay read as no section", F, pageSuite, page, "`${LEGACY_HEADING}<p role=\"status\">Earlier pay is temporarily unavailable. Please try again later.</p></section>`", "\"\"", "marked unavailable"],
  ["drop the unavailable earlier pay from JSON", F, pageSuite, page, "legacy === \"unavailable\" ? { ...page, legacy: { error: \"legacy_pay_history_unavailable\" } } :", "legacy === \"unavailable\" ? page :", "native pay and the unavailable earlier pay"],
  ["wait as long as the earlier-pay read takes", W, pageSuite, page, "Promise.race([read.catch(() => \"unavailable\"), late])", "read.catch(() => \"unavailable\")", "native pay answered without waiting"],
  ["ignore the page's wait for the earlier pay", W, pageSuite, page, "options.legacyWaitMs ?? LEGACY_READ_WAIT_MS", "LEGACY_READ_WAIT_MS", "native pay answered without waiting"],
];
const run = (suite, pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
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

for (const [suite, n] of [[storeSuite, 3], [pageSuite, 9]]) {
  const baseline = run(suite);
  assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
  assert.match(baseline.stdout, new RegExp(`^# pass ${n}$`, "m"));
}
// Harness check: a fixture that fails in setup (the store suite's own empty-database check expects a line it never has, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(storeSuite, "[{ n: 0 }], \"the suite's own", "[{ n: 1 }], \"the suite's own", () => run(storeSuite, S));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, S), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, S).split("\n")[0]}\n`);

for (const [name, pattern, suite, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(suite, pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
for (const [suite, n] of [[storeSuite, 3], [pageSuite, 9]]) {
  const restored = run(suite);
  assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
  assert.match(restored.stdout, new RegExp(`^# pass ${n}$`, "m"), "the restored suite runs every test");
}
process.stdout.write(`${mutations.length}/${mutations.length} legacy pay history mutations killed\n`);
