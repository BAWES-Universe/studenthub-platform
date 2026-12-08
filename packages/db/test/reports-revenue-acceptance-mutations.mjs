import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-31 (the revenue report) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the revenue acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/reports/postgres-revenue-store.js", import.meta.url);
const revenue = built("packages/reports/src/revenue.js");
const access = built("packages/access/src/report-access.js");
const http = built("apps/gateway/src/reports/revenue-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-reports-revenue-acceptance.test.js"));
const mutations = [
  ["count deleted transfers", "REV_ACCEPT_NORMAL", store, "WHERE NOT t.deleted GROUP BY t.id", "WHERE true GROUP BY t.id"],
  ["count drafts in the months", "REV_ACCEPT_NORMAL", store, "WHERE status NOT IN ('draft','cancelled') AND", "WHERE status NOT IN ('cancelled') AND"],
  ["count a locked month as received", "REV_ACCEPT_NORMAL", store,
    "FILTER (WHERE status IN ('payment_sent','distributing','complete'))", "FILTER (WHERE status IN ('locked','payment_sent','distributing','complete'))"],
  ["count lines as transfers per status", "REV_ACCEPT_NORMAL", store,
    "count(*)::int AS transfers, sum(lines)::int AS lines", "sum(lines)::int AS transfers, sum(lines)::int AS lines"],
  ["count locked transfers as payment received", "REV_ACCEPT_NORMAL", revenue,
    "REVENUE_RECEIVED = [\"payment_sent\", \"distributing\", \"complete\"]", "REVENUE_RECEIVED = [\"locked\", \"payment_sent\", \"distributing\", \"complete\"]"],
  ["show finance the staff-only operations link", "REV_ACCEPT_NORMAL", http, "(staff ? `<p><a href=", "(true ? `<p><a href="],
  ["open a month page with a query string", "REV_ACCEPT_NORMAL", http, "|| url.search !== \"\")", "|| false)"],
  ["let operator staff read money figures", "REV_ACCEPT_DENIED", access, "finance: admin || roles.has(\"finance\")", "finance: admin || roles.has(\"finance\") || roles.has(\"staff\")"],
  ["let a self-scoped grant read reports", "REV_ACCEPT_DENIED", access, "grant.scope === \"subtree\" && operatorOrgIds", "operatorOrgIds"],
  ["let a grant at any organization read reports", "REV_ACCEPT_DENIED", access, "&& operatorOrgIds.includes(grant.orgId))", ")"],
  ["answer a POST like a GET", "REV_ACCEPT_DENIED", http, "if (req.method !== \"GET\") {", "if (false) {"],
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
process.stdout.write(`${mutations.length}/${mutations.length} revenue acceptance mutations killed\n`);
