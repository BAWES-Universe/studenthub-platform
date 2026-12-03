import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-08 My requests (store): only a lead reads another recruiter's list, a recruiter reads their own only while
// they may recruit, the two states split open/filling from filled/closed, withdrawn cards are not counted, and
// the cursor pages without repeats; a lead names only a current or former recruiter. Each mutation rewrites the built store in place, the named test must fail by
// assertion, and the store is restored.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-08 My requests mutations");
const store = new URL("../dist/recruit/postgres-recruit-requests-store.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-recruit-my-requests.test.js", import.meta.url));
const mutations = [
  ["let a recruiter read a peer's list", "MYREQ_PG_ACCESS", "!(query.recruiterId === principalId && recruiterEligible(grants))", "!recruiterEligible(grants)"],
  ["let a revoked recruiter read their own list", "MYREQ_PG_ACCESS", "&& recruiterEligible(grants)))", "))"],
  ["answer an unknown recruiter with an empty list", "MYREQ_PG_ACCESS", "if (!target)\n            return null;", "if (!target)\n            return { recruiter: { id: query.recruiterId, name: null }, rows: [], seesAllRequests: false };"],
  ["let a lead name any principal", "MYREQ_PG_TARGET", "if (query.recruiterId !== principalId && !target.assigned && !recruiterEligible(", "if (false && !recruiterEligible("],
  ["forget a former recruiter's assignments", "MYREQ_PG_TARGET", "!target.assigned && ", ""],
  ["show the all-staff queue to a recruiter", "MYREQ_PG_TARGET", "seesAllRequests: this.options.staffDecision(grants)", "seesAllRequests: true"],
  ["list every recruiter's requests", "MYREQ_PG_OWN", "WHERE r.assigned_recruiter_principal_id = $1::text AND", "WHERE $1::text IS NOT NULL AND r.assigned_recruiter_principal_id IS NOT NULL AND"],
  ["put filled requests among the active ones", "MYREQ_PG_OWN", "? [\"open\", \"filling\"]", "? [\"open\", \"filling\", \"filled\"]"],
  ["count withdrawn cards as suggested", "MYREQ_PG_CARDS", "FILTER (WHERE c.stage = 'suggested')", "FILTER (WHERE c.stage IN ('suggested', 'withdrawn'))"],
  ["repeat the cursor row on the next page", "MYREQ_PG_PAGES", "< ($3::timestamptz, $4::uuid))\n       GROUP BY", "<= ($3::timestamptz, $4::uuid))\n       GROUP BY"],
];
const original = await readFile(store, "utf8");
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to] of mutations) {
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(store, original.replace(from, () => to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.doesNotMatch(output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: infrastructure failure\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await writeFile(store, original);
  }
} finally {
  await writeFile(store, original);
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} A-08 My requests store mutations killed\n`);
