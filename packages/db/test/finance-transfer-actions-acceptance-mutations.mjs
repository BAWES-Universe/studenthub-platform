import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-18 transfer actions on the real gateway over PostgreSQL. Each mutation rewrites one
// built module in place, the named journey test must fail by assertion, and the module is restored before the next.
// This shows the journeys would notice each fault; it is not release verification. The central finance gate is not
// mutated alone: with one operator organization the company settle rule refuses everyone the gate refuses.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the finance transfer actions acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The gateway loads the store through @studenthub/db, so its own dist is the one that runs.
const store = new URL("../dist/billing/postgres-finance-transfer-actions.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const http = built("apps/gateway/src/billing/finance-transfer-actions-http.js");
const page = built("apps/gateway/src/billing/finance-transfers-http.js");
const reads = new URL("../dist/billing/postgres-finance-transfer-reads.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-finance-transfer-actions-acceptance.test.js"));
const mutations = [
  ["act on a company outside the settle rule", "TRANSFER_ACTIONS_ACCESS", store, "if (!await companyGrantDecided(client, actor.principalId, transfer.companyId, settle))\n                return false;", ""],
  ["let Finance take a step back without the administrator rule", "TRANSFER_ACTIONS_JOURNEY", store, "return !ADMIN_ACTIONS.has(action) || companyGrantDecided(", "return true || companyGrantDecided("],
  ["count any finance grant as an administrator's", "TRANSFER_ACTIONS_JOURNEY", access, "rows.filter((row) => row.role === TRANSFER_ADMIN_ROLE)", "rows"],
  ["count only the company's own stores, not its sub-companies'", "TRANSFER_ACTIONS_JOURNEY", store, "\n           UNION SELECT o.id FROM organizations o JOIN tree ON o.parent_org_id = tree.id)", ")"],
  ["count an ended assignment as working there", "TRANSFER_ACTIONS_LEFT", store, " AND (a.end_date IS NULL OR a.end_date >= today.d)", ""],
  ["count an assignment at another company", "TRANSFER_ACTIONS_LEFT", store, " AND s.org_id IN (SELECT id FROM tree)", ""],
  ["act although the transfer moved since the page", "TRANSFER_ACTIONS_JOURNEY", store, 'if (now !== version)\n                return { kind: "refused", code: "stale" };', ""],
  ["take the version the page showed as any version", "TRANSFER_ACTIONS_JOURNEY", store, "if (now !== version)", "if (now < 0)"],
  ["offer actions the viewer may not take", "TRANSFER_ACTIONS_JOURNEY", store, "if (await this.policy.authorize(client, actor, transfer, action))", "if (true)"],
  ["show the page at a version its lines weren't read at", "TRANSFER_ACTIONS_JOURNEY", reads, "paidCount: totals.paidCount, version, lines", "paidCount: totals.paidCount, version: version + 1, lines"],
  ["offer a form without the version it showed", "TRANSFER_ACTIONS_JOURNEY", page, '<input type="hidden" name="version" value="${version}">', ""],
  ["accept a cross-site post", "TRANSFER_ACTIONS_ACCESS", http, "if (!service.origin || !sameOrigin(req, service.origin))", "if (false)"],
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
assert.match(baseline.stdout, /^# pass 4$/m);
let killed = 0;
for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, async () => verdict(run(pattern), pattern));
  assert.equal(result, "killed", `${name}: ${result}`);
  killed++;
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.equal(restored.status, 0, `the restored suite passes\n${restored.stdout}`);
process.stdout.write(`${killed}/${mutations.length} finance transfer actions acceptance mutations killed\n`);
