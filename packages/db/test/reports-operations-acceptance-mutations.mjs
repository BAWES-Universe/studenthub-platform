import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-24 (the operations report) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the operations acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const summary = new URL("../dist/reports/postgres-morning-summary-store.js", import.meta.url);
const statistics = new URL("../dist/reports/postgres-statistics-store.js", import.meta.url);
const cards = new URL("../dist/reports/postgres-id-cards-store.js", import.meta.url);
const http = built("apps/gateway/src/reports/statistics-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-reports-operations-acceptance.test.js"));
const mutations = [
  ["count interviews on the UTC day", "OPS_ACCEPT_NORMAL", summary,
    "`scheduled_at >= (${p}::date::timestamp AT TIME ZONE 'Asia/Kuwait') AND scheduled_at < ((${p}::date + 1)::timestamp AT TIME ZONE 'Asia/Kuwait')`",
    "`scheduled_at >= (${p}::date::timestamp AT TIME ZONE 'UTC') AND scheduled_at < ((${p}::date + 1)::timestamp AT TIME ZONE 'UTC')`"],
  ["count the team's day on the UTC day", "OPS_ACCEPT_NORMAL", statistics,
    "WITH r AS (SELECT ($2::date::timestamp AT TIME ZONE 'Asia/Kuwait') AS lo, (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kuwait') AS hi)",
    "WITH r AS (SELECT ($2::date::timestamp AT TIME ZONE 'UTC') AS lo, (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS hi)"],
  ["leave filling requests out of active requests", "OPS_ACCEPT_NORMAL", summary,
    "WHERE r.status IN ('open','filling') AND COALESCE(t.value, 'KWD') = 'KWD') AS \"activeRequests\"",
    "WHERE r.status IN ('open') AND COALESCE(t.value, 'KWD') = 'KWD') AS \"activeRequests\""],
  ["count requests at a USD company as active", "OPS_ACCEPT_NORMAL", summary,
    "AND COALESCE(t.value, 'KWD') = 'KWD') AS \"activeRequests\"", "AND true) AS \"activeRequests\""],
  ["count a civil ID that expires today as expired", "OPS_ACCEPT_NORMAL", summary, "p.expiry_date < $1::date", "p.expiry_date <= $1::date"],
  ["count an ID card that expires today as expired", "OPS_ACCEPT_NORMAL", cards,
    "c.expires_on < ${day}::date AND ${idCardAssigned(\"c.person_principal_id\", day)}", "c.expires_on <= ${day}::date AND ${idCardAssigned(\"c.person_principal_id\", day)}"],
  ["give every staff member the admin-only links", "OPS_ACCEPT_NORMAL", built("packages/reports/src/operations.js"), "operatorAdmin };", "operatorAdmin: true };"],
  ["let anyone signed in read the page", "OPS_ACCEPT_DENIED", http, "allowed = await isStaff(person);", "allowed = true;"],
  ["show a read-only admin the staff report links", "OPS_ACCEPT_READER", http, "(readerOnly ? `<p>Read-only view.", "(false ? `<p>Read-only view."],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, to));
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
process.stdout.write(`${mutations.length}/${mutations.length} operations acceptance mutations killed\n`);
