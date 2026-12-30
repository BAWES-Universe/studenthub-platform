import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-13 (a company's transfers: the earlier transfers imported from the old system) on the
// real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named test must fail by
// assertion, and the module is restored before the next. This shows the suite would notice each fault; it is not
// release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company earlier transfers acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const reads = new URL("../dist/billing/postgres-transfer-invoice-reads.js", import.meta.url);
const http = built("apps/gateway/src/billing/invoices-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-company-earlier-transfers-acceptance.test.js"));
const N = "COMPANY_EARLIER_ACCEPT_NORMAL", D = "COMPANY_EARLIER_ACCEPT_DENIED", V = "COMPANY_EARLIER_ACCEPT_VOLUME";
const mutations = [
  ["skip the company read rule", D, reads, "const visible = await this.#visible(principalId, orgId);\n        if (!visible)\n            return null;\n        const limit",
    "const visible = (await this.#pool.query(\"SELECT id FROM organizations\")).rows.map((r) => r.id);\n        if (!visible)\n            return null;\n        const limit"],
  ["list a sub-company's share twice", N, reads, "WHERE c.org_id = ANY($1::text[]) AND NOT t.org_id = ANY($1::text[]))`;", "WHERE c.org_id = ANY($1::text[]))`;"],
  ["hide a sub-company's share from it", N, reads, "WHERE c.org_id = ANY($1::text[]) AND NOT t.org_id = ANY($1::text[]))`;", "WHERE false)`;"],
  ["count every line of the transfer", N, reads, "FROM legacy_pay_history_lines h WHERE h.transfer_ref = x.ref AND h.org_id = ANY(x.scope)) shown", "FROM legacy_pay_history_lines h WHERE h.transfer_ref = x.ref) shown"],
  ["show legacy's own transfer total", N, reads, "shown.billed AS \"companyTotal\"`;", "(SELECT t.company_total::text FROM legacy_pay_history_transfers t WHERE t.legacy_ref = x.ref) AS \"companyTotal\"`;"],
  ["show lines of companies the reader does not see", N, reads, "WHERE h.transfer_ref = $1 AND h.org_id = ANY($2::text[]) ORDER BY", "WHERE h.transfer_ref = $1 ORDER BY"],
  ["show splits with unseen sub-companies", N, reads, "WHERE c.transfer_ref = $1 AND c.org_id = ANY($2::text[]) ORDER BY", "WHERE c.transfer_ref = $1 ORDER BY"],
  ["show the person's amount", N, reads, "AS \"companyName\", h.paid, h.company_total::text AS \"companyTotal\"",
    "AS \"companyName\", h.paid, h.company_total::text AS \"companyTotal\", h.candidate_total::text AS \"candidateTotal\""],
  ["order legacy ids as text", N, reads, "${a}.period_start DESC, length(${a}.id) DESC, ${a}.id DESC", "${a}.period_start DESC, ${a}.id DESC"],
  ["read a transfer's lines without the transfer index", V, reads, "WHERE h.transfer_ref = $1 AND h.org_id = ANY($2::text[]) ORDER BY", "WHERE h.transfer_ref || '' = $1 AND h.org_id = ANY($2::text[]) ORDER BY"],
  ["count the list's lines without the transfer index", V, reads, "WHERE h.transfer_ref = x.ref AND h.org_id = ANY(x.scope)) shown", "WHERE h.transfer_ref || '' = x.ref AND h.org_id = ANY(x.scope)) shown"],
  ["accept page 0", N, http, "(rawPage !== null && !/^[1-9][0-9]{0,5}$/.test(rawPage))", "(rawPage !== null && !/^[0-9]{1,6}$/.test(rawPage))"],
  ["accept a query string on an earlier transfer", N, http, "if (!earlierOne || [...url.searchParams.keys()].length)", "if (!earlierOne)"],
  ["let the native routes read earlier paths", N, http, "const earlier = list || pdf || voiding || statement ? null : EARLIER_ANY.exec(path);",
    "const earlier = list || pdf || voiding || statement ? null : EARLIER_LIST.exec(path) ?? EARLIER_ONE.exec(path);"],
  ["drop the link from the transfers page", N, http, "<a href=\"${esc(earlierBase(page.orgId))}\">Earlier transfers (from the old system)</a> · ", ""],
  ["never offer an older page", N, http, "page.more ? `<a href=\"${esc(`${base}?page=${page.page + 1}`)}\">Older</a>`", "false ? `<a href=\"${esc(`${base}?page=${page.page + 1}`)}\">Older</a>`"],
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
const control = await mutate(suite, "await earlier(\"9300\", \"C\", \"2025-10\", \"locked\"", "await earlier(\"9300\", \"C\", \"2025-10\", \"drafted\"", () => run(N));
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
process.stdout.write(`${mutations.length}/${mutations.length} company earlier transfers acceptance mutations killed\n`);
