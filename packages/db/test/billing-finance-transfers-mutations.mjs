import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Finance transfers (A-18), read part: every rule between a reader and a company's transfers must be
// load-bearing. Each mutant rewrites the built reads, the named test must fail by assertion, and the
// file is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the finance transfer mutations");
const store = new URL("../dist/billing/postgres-finance-transfer-reads.js", import.meta.url);
// The transfer row columns are shared with the company transfer pages.
const shared = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-billing-finance-transfers.test.js", import.meta.url));
const mutations = [
  ["let anyone past the central finance gate", "FINANCE_TRANSFERS_PG_DETAIL", "if (!await gate(client, principalId))\n        return null;", "if (false)\n        return null;"],
  ["show every company's transfers", "FINANCE_TRANSFERS_PG", "chains.filter((c) => decision(grants, c.company, c.ancestors))", "chains.filter(() => true)"],
  ["ignore the status filter", "FINANCE_TRANSFERS_PG", "($2::text IS NULL OR t.status = $2)", "($2::text IS NULL OR true)"],
  ["hide that an older page exists", "FINANCE_TRANSFERS_PG", "const more = rows.length > limit;", "const more = false;"],
  ["count unpaid lines as paid", "FINANCE_TRANSFERS_PG_DETAIL", "FILTER (WHERE paid), 0)", "FILTER (WHERE true), 0)"],
  ["count unpaid lines in the paid count", "FINANCE_TRANSFERS_PG_DETAIL", "count(*) FILTER (WHERE paid)", "count(*)"],
  ["count lines as people", "FINANCE_TRANSFERS_PG", "count(DISTINCT l.person_id)", "count(l.person_id)", shared],
  ["list the oldest period first", "FINANCE_TRANSFERS_PG", "ORDER BY t.period_end DESC, t.period_start DESC", "ORDER BY t.period_end ASC, t.period_start ASC"],
  // Transfers with wrong hourly.
  ["compare with an inactive contract's rate", "FINANCE_WRONG_HOURLY_PG", "AND c.pay_model = 'hourly' AND c.status = 'active'", "AND c.pay_model = 'hourly'"],
  ["compare with a contract at another store", "FINANCE_WRONG_HOURLY_PG", "AND lower(c.store_id) = l.store_id::text AND", "AND"],
  ["take a contract that starts in the future as current", "FINANCE_WRONG_HOURLY_PG", "AND c.start_date <= ${asOf}::date", ""],
  ["take a contract whose term ended as current", "FINANCE_WRONG_HOURLY_PG", "AND (c.end_date IS NULL OR c.end_date >= ${asOf}::date)", ""],
  ["read the as-of date in another time zone", "FINANCE_WRONG_HOURLY_PG", "SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d", "SELECT ((clock_timestamp() AT TIME ZONE 'Pacific/Kiritimati')::date + 2)::text AS d"],
  ["take a monthly contract as the current hourly one", "FINANCE_WRONG_HOURLY_PG", "AND c.pay_model = 'hourly' AND c.status = 'active'", "AND c.status = 'active'"],
  ["ignore a change of the contract's currency", "FINANCE_WRONG_HOURLY_PG", " OR (${RECORDED_RATE} IS NOT NULL AND cur.currency_code <> l.currency_code)", ""],
  ["label the current rate with the line's currency", "FINANCE_WRONG_HOURLY_PG", "w.current_currency AS \"currentCurrency\"", "'KWD' AS \"currentCurrency\""],
  ["list lines at their current rate too", "FINANCE_WRONG_HOURLY_PG", "${RECORDED_RATE} <> cur.rate", "${RECORDED_RATE} IS NOT NULL AND cur.rate IS NOT NULL"],
  ["ignore the status filter on the wrong hourly list", "FINANCE_WRONG_HOURLY_PG", "(t.status = $2 OR $2::text IS NULL)", "(true OR $2::text IS NULL)"],
  ["hide that an older wrong hourly page exists", "FINANCE_WRONG_HOURLY_PG", "const older = rows.length > limit;", "const older = false;"],
  ["show every listed transfer's lines under each", "FINANCE_WRONG_HOURLY_PG", "lines.filter((l) => l.transferId === t.transferId)", "lines.filter(() => true)"],
  ["list wrong hourly transfers oldest first", "FINANCE_WRONG_HOURLY_PG", '"periodEnd" DESC, "periodStart" DESC', '"periodEnd" ASC, "periodStart" ASC'],
];
const originals = new Map([[store.href, await readFile(store, "utf8")], [shared.href, await readFile(shared, "utf8")]]);
const restore = async () => { for (const [href, text] of originals) await writeFile(new URL(href), text); };
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
let killed = 0;
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to, file = store] of mutations) {
    const original = originals.get(file.href);
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(file, original.replace(from, () => to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.equal(result.error, undefined, `${name}: runner error`);
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.doesNotMatch(output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: infrastructure failure\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    killed++;
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await restore();
  }
} finally { await restore(); }
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${killed}/${mutations.length} finance transfer read mutations killed\n`);
