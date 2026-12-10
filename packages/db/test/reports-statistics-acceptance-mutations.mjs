import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the A-25 statistics and firing hit map acceptance journey (postgres-reports-statistics-acceptance).
// Each mutation rewrites one built module in place, the named journey test must fail by assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the statistics acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/reports/postgres-statistics-store.js", import.meta.url);
const spike = new URL("../dist/reports/postgres-firing-spike-store.js", import.meta.url);
const map = built("packages/reports/src/firing-hit-map.js");
const http = built("apps/gateway/src/reports/statistics-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-reports-statistics-acceptance.test.js"));
const postGuard = `if (!req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
            req.resume();
            return json(res, 403, { status: "forbidden" });`;
const mutations = [
  // The levels: each comparison is strict, and the fixture has a month exactly on each boundary.
  ["mark a month at exactly twice the average as danger", "STAT_ACCEPT_NORMAL", map, "if (total * 12 > 2 * sum)", "if (total * 12 >= 2 * sum)"],
  ["mark a month at exactly the average as warning", "STAT_ACCEPT_NORMAL", map, 'return total * 12 > sum ? "warning" : null;', 'return total * 12 >= sum ? "warning" : null;'],
  ["show thirteen months", "STAT_ACCEPT_NORMAL", map, "Array.from({ length: 12 }, (_, i) => {", "Array.from({ length: 13 }, (_, i) => {"],
  // Dropping the lower bound (end_date >= the oldest month's first day) is not a mutant here: the month list filter
  // leaves out the same rows. The upper bound has no such second check:
  ["count placements that end later this month", "STAT_ACCEPT_NORMAL", store, "a.end_date >= $2::date AND a.end_date <= $3::date AND", "a.end_date >= $2::date AND"],
  ["keep deleted top-level companies", "STAT_ACCEPT_NORMAL", store, "WHERE NOT EXISTS (SELECT 1 FROM organization_deletions d WHERE d.org_id = o.id))", "WHERE $1::text[] IS NOT NULL)"],
  ["give a sub-company its own row", "STAT_ACCEPT_NORMAL", store, "top AS (SELECT org_id, at AS company_id FROM up WHERE parent IS NULL OR parent = ANY($1::text[]))",
    "top AS (SELECT org_id, at AS company_id FROM up WHERE depth = 0)"],
  ["open a company's detail with a query string", "STAT_ACCEPT_NORMAL", http, ' || new URL(req.url ?? "/", "http://gateway.invalid").search)', ")"],
  ["switch the spike email with no Origin", "STAT_ACCEPT_NORMAL", http, postGuard, postGuard.replace("!req.headers.origin || !origin || req.headers.origin !== origin || ", "!origin || ")],
  ["switch the spike email from a cross-site request", "STAT_ACCEPT_NORMAL", http, postGuard, postGuard.replace(' || req.headers["sec-fetch-site"] === "cross-site"', "")],
  ["accept a switch with extra fields", "STAT_ACCEPT_NORMAL", http, 'if (keys.length !== 1 || keys[0] !== "email")', 'if (keys[0] !== "email")'],
  ["never turn the spike email off", "STAT_ACCEPT_NORMAL", spike, "DELETE FROM firing_spike_subscriptions WHERE principal_id = $1", "SELECT $1::text"],
  ["turn the spike email off for everyone", "STAT_ACCEPT_NORMAL", spike, "DELETE FROM firing_spike_subscriptions WHERE principal_id = $1", "DELETE FROM firing_spike_subscriptions WHERE $1::text IS NOT NULL"],
  ["let anyone signed in read statistics", "STAT_ACCEPT_DENIED", http, "if (!service || !person || !allowed || (", "if (!service || !person || ("],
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
process.stdout.write(`${mutations.length}/${mutations.length} statistics acceptance mutations killed\n`);
