import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-18 (Finance transfers: the earlier transfers imported from the old system) on the
// real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named test must fail by
// assertion, and the module is restored before the next. This shows the suite would notice each fault; it is not
// release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the earlier transfers acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const reads = new URL("../dist/billing/postgres-finance-legacy-transfer-reads.js", import.meta.url);
const http = built("apps/gateway/src/billing/finance-transfers-http.js");
const wiring = built("apps/gateway/src/wiring/billing.js");
const suite = fileURLToPath(built("packages/db/test/postgres-finance-earlier-transfers-acceptance.test.js"));
const N = "EARLIER_TRANSFERS_ACCEPT_NORMAL", D = "EARLIER_TRANSFERS_ACCEPT_DENIED", V = "EARLIER_TRANSFERS_ACCEPT_VOLUME";
const mutations = [
  ["let anyone through the central finance gate", D, reads,
    "return centralFinanceCompanies(client, this.#gate, this.#decision, principalId, \"SELECT DISTINCT org_id FROM legacy_pay_history_transfers\");",
    "return client.query(\"SELECT DISTINCT org_id FROM legacy_pay_history_transfers\").then((r) => r.rows.map((x) => x.org_id));"],
  ["show a company outside StudentHub", N, reads, "WHERE t.org_id = ANY($1::text[])`;", "WHERE (t.org_id = ANY($1::text[]) OR true)`;"],
  ["order legacy ids as text", N, reads, "t.period_start DESC, length(t.legacy_transfer_id) DESC, t.legacy_transfer_id DESC", "t.period_start DESC, t.legacy_transfer_id DESC"],
  ["count lines before choosing the page", V, reads,
    "`SELECT ${ENTRY} ${FROM} AND t.legacy_ref IN (SELECT t.legacy_ref ${FROM}\n          AND ($2::text IS NULL OR t.legacy_status = $2) ${NEWEST_FIRST} LIMIT $3 OFFSET $4)\n        ${NEWEST_FIRST}`",
    "`SELECT ${ENTRY} ${FROM}\n          AND ($2::text IS NULL OR t.legacy_status = $2) ${NEWEST_FIRST} LIMIT $3 OFFSET $4`"],
  ["drop the sub-company split", N, reads, "WHERE c.transfer_ref = $1 ORDER BY", "WHERE c.transfer_ref = $1 AND false ORDER BY"],
  ["bill every line to the parent", N, reads, "l.org_id AS \"orgId\", ${NAME(\"o\", \"p\")} AS \"companyName\",", "l.org_id AS \"orgId\", 'Sultan Co' AS \"companyName\","],
  ["ignore the status filter", N, reads, "AND ($2::text IS NULL OR t.legacy_status = $2)", "AND ($2::text IS NULL OR true)"],
  ["accept a query string on an earlier transfer", N, http, "if ([...url.searchParams.keys()].length)\n                return notFound(req, res);", "if (false)\n                return notFound(req, res);"],
  ["accept page 0", N, http, "if (rawPage !== null && !/^[1-9][0-9]{0,5}$/.test(rawPage))\n        return undefined;\n    if (rawStatus !== null && !LEGACY_TRANSFER_STATUSES",
    "if (rawPage !== null && !/^[0-9]{1,6}$/.test(rawPage))\n        return undefined;\n    if (rawStatus !== null && !LEGACY_TRANSFER_STATUSES"],
  ["drop the link from the transfers list", N, http, "<a href=\"${FINANCE_EARLIER_TRANSFERS_PATH}\">Earlier transfers (from the old system)</a> · ", ""],
  ["lose the status on the next page", N, http, "result.more ? `<a href=\"${esc(earlierHref({ ...(status ? { status } : {}), page: result.page + 1 }))}\">Older</a>`",
    "result.more ? `<a href=\"${esc(earlierHref({ page: result.page + 1 }))}\">Older</a>`"],
  ["lose the status on the previous page", N, http, "result.page > 1 ? `<a href=\"${esc(earlierHref({ ...(status ? { status } : {}), page: result.page - 1 }))}\">Newer</a>`",
    "result.page > 1 ? `<a href=\"${esc(earlierHref({ page: result.page - 1 }))}\">Newer</a>`"],
  ["leave the earlier transfers unwired", N, wiring, "legacy: new PostgresFinanceLegacyTransferReads(pool, fileGate, voidDecision) }", "legacy: undefined }"],
  ["answer a POST like a GET", D, http, "if (req.method !== \"GET\") {", "if (false) {"],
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (a legacy status the read model refuses, so before() throws) fails the
// named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "await earlier(\"9200\", \"P\", \"2025-12\", \"locked\"", "await earlier(\"9200\", \"P\", \"2025-12\", \"drafted\"", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} earlier transfers acceptance mutations killed\n`);
