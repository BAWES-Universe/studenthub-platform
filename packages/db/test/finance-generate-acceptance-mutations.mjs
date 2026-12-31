import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-18 Staff Generate on the real gateway over PostgreSQL. Each mutation rewrites one
// built module in place, the named journey test must fail by assertion, and the module is restored before the next.
// This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the finance generate acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const generation = new URL("../dist/payroll/postgres-finance-generation.js", import.meta.url);
const reads = new URL("../dist/payroll/postgres-locked-generation-reads.js", import.meta.url);
const http = built("apps/gateway/src/billing/finance-generate-http.js");
const lateHttp = built("apps/gateway/src/billing/finance-late-hours-http.js");
const late = new URL("../dist/payroll/postgres-late-hours.js", import.meta.url);
const rebuild = built("packages/payroll/src/locked-staff-rebuild.js");
const suite = fileURLToPath(built("packages/db/test/postgres-finance-generate-acceptance.test.js"));
const mutations = [
  ["generate for a company outside the settle rule", "GENERATE_ACCEPT_DENIED", generation, "return decision(grants, companyId, after.slice(1));", "return true;"],
  ["preview a transfer without the write rule", "GENERATE_ACCEPT_DENIED", generation, "if (!t || !await this.#policy(client, actorId, t.company_id))", "if (!t)"],
  ["show the form to anyone signed in", "GENERATE_ACCEPT_DENIED", generation, "if (!ids)\n                return null;", "if (!ids)\n                return [];"],
  ["accept a cross-site post", "GENERATE_ACCEPT_DENIED", http, "if (post && (!service.origin || !sameOrigin(req, service.origin)))", "if (false)"],
  ["pay a sub-company's hours on the company's transfer", "GENERATE_ACCEPT_NORMAL", reads, "includeSubtree: false }", "includeSubtree: true }"],
  ["make a new draft each time the same form is sent", "GENERATE_ACCEPT_LOST_REPLY", generation, "const transferId = generationDraftId(actorId, command, companyId, periodStart, periodEnd);", "const transferId = globalThis.crypto.randomUUID();"],
  ["share one draft id between people", "GENERATE_ACCEPT_LOST_REPLY", generation, '"f2-generate-draft-v1", actorId, command,', '"f2-generate-draft-v1", command,'],
  ["show a changed preview as an outage", "GENERATE_ACCEPT_CHANGED", http, "generation_snapshot_changed: \"snapshot_changed\", ", ""],
  ["generate past hours approved after their period was generated", "GENERATE_ACCEPT_LATE_HOURS", rebuild, "const late = await reads.lateHours(orgId);", "const late = [];"],
  ["hold on late hours without pointing to them", "GENERATE_ACCEPT_LATE_HOURS", http, 'p.blocked.some((b) => b.reason === "late_hours_after_generation" || b.reason === "settled_late_hours_changed")', "false"],
  ["list late hours without the write rule", "GENERATE_ACCEPT_LATE_HOURS", late, "await this.#policy(c, actorId, companyId) ? lateHoursOf(c, companyId) : null", "lateHoursOf(c, companyId)"],
  ["record late hours without the write rule", "GENERATE_ACCEPT_LATE_HOURS", late, 'if (!await this.#policy(c, actorId, companyId))\n                return { kind: "refused", code: "not_found" };', 'if (false)\n                return { kind: "refused", code: "not_found" };'],
  ["accept a cross-site late hours post", "GENERATE_ACCEPT_LATE_HOURS", lateHttp, "if (post && (!service.origin || !sameOrigin(req, service.origin)))", "if (false)"],
  ["show a changed settlement's hold without saying why", "GENERATE_ACCEPT_LATE_HOURS", http, "settled_late_hours_changed: ", "settled_late_hours_unexplained: "],
  ["point the hold to the late hours without the draft", "GENERATE_ACCEPT_LATE_HOURS", http, "&transfer=${encodeURIComponent(p.transferId)}", ""],
  // decide checks the version, and the insert check refuses it too (mapped to stale), so both go.
  ["record a decision for hours that changed since they were shown", "GENERATE_ACCEPT_LATE_HOURS", late, 'if (late.version !== input.version)\n                return { kind: "refused", code: "stale" };', "",
    [['    ["pay_late_hours_stale", "stale"],\n', ""]]],
  ["send the form without the version it showed", "GENERATE_ACCEPT_LATE_HOURS", lateHttp, '<input type="hidden" name="version" value="${esc(l.version)}">', ""],
  ["record without the confirmation", "GENERATE_ACCEPT_LATE_HOURS", lateHttp, 'f.confirm !== "yes" || ', ""],
  ["send the receipt back somewhere other than the draft", "GENERATE_ACCEPT_LATE_HOURS", lateHttp, "const generate = transfer ? `${FINANCE_GENERATE_PATH}/${encodeURIComponent(transfer)}` : FINANCE_GENERATE_PATH;", "const generate = FINANCE_GENERATE_PATH;"],
  ["offer late hours lines in any currency", "GENERATE_ACCEPT_LATE_HOURS_KWD", late, "\n           AND l.currency_code = $3 AND t.currency_code = $3", "\n           AND $3::text IS NOT NULL"],
  // decide's currency checks and the insert check's named refusal each refuse the line, so all go.
  ["settle late hours from a line in any currency", "GENERATE_ACCEPT_LATE_HOURS_KWD", late, "AND t.company_id = $2 AND t.currency_code = $3 AND NOT t.deleted", "AND t.company_id = $2 AND $3::text IS NOT NULL AND NOT t.deleted",
    [["AND l.person_id = $3 AND l.currency_code = $4 AND l.candidate_total > 0", "AND l.person_id = $3 AND $4::text IS NOT NULL AND l.candidate_total > 0"], ['    ["pay_late_hours_invalid_line", "invalid_line"],\n', ""]]],
  ["refuse a resent late hours form", "GENERATE_ACCEPT_LATE_HOURS", late, "replay.root_id === input.rootId && replay.work_version === input.version", "false"],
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
assert.match(baseline.stdout, /^# pass 6$/m);
// Harness check: a fixture that fails in setup (its first company insert names a parent that does not exist, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "('P','P legal','root')", "('P','P legal','missing')", () => run("GENERATE_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "GENERATE_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "GENERATE_ACCEPT_NORMAL").split("\n")[0]}\n`);

/** One mutation, with any further edits of the same module that must go with it. */
const mutateAll = (file, edits, work) => edits.length ? mutate(file, edits[0][0], edits[0][1], () => mutateAll(file, edits.slice(1), work)) : work();
for (const [name, pattern, file, from, to, also = []] of mutations) {
  const result = await mutateAll(file, [[from, to], ...also], () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 6$/m, "the restored suite runs every test");
process.stdout.write(`${mutations.length}/${mutations.length} finance generate acceptance mutations killed\n`);
