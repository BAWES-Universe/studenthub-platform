import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the C-16 experience certificates acceptance journey (postgres-people-certificates-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the certificates acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/reports/postgres-id-cards-store.js", import.meta.url);
const service = built("packages/reports/src/certificates.js");
const pdf = built("packages/reports/src/certificate-pdf.js");
const http = built("apps/gateway/src/reports/certificates-http.js");
const suiteFile = built("packages/db/test/postgres-people-certificates-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const mutations = [
  ["keep an assignment running on its last day", "CERT_ACCEPT_NORMAL", service, "row.endDate > today;", "row.endDate >= today;"],
  ["date a running assignment to its end date", "CERT_ACCEPT_NORMAL", service, "until: ongoing ? today : row.endDate,", "until: row.endDate ?? today,"],
  ["leave out an assignment that starts today", "CERT_ACCEPT_NORMAL", store, "a.start_date <= $2::date", "a.start_date < $2::date"],
  ["list the oldest first", "CERT_ACCEPT_NORMAL", store, "ORDER BY a.start_date DESC, a.id", "ORDER BY a.start_date, a.id"],
  ["print the legal name over the trading name", "CERT_ACCEPT_NORMAL", store, 'const COMPANY = "coalesce(op.name_en, o.name)::text";', 'const COMPANY = "coalesce(o.name, op.name_en)::text";'],
  ["drop the escape on the detail page's company", "CERT_ACCEPT_NORMAL", http, "<dd>${esc(row.company)}</dd>", "<dd>${row.company}</dd>"],
  ["drop the escape on the list's store", "CERT_ACCEPT_NORMAL", http, "<td>${esc(r.store)}</td>", "<td>${r.store}</td>"],
  ["send the PDF without its referrer policy", "CERT_ACCEPT_NORMAL", http, ', "referrer-policy": "no-referrer"', ""],
  ["print the start date as the end date", "CERT_ACCEPT_NORMAL", pdf, "to ${longDate(certificate.to)}", "to ${longDate(certificate.from)}"],
  ["show the person's first certificate for any id", "CERT_ACCEPT_DENIED", http, "list.rows.find(r => r.assignmentId === detailId)", "list.rows.find(r => true)"],
  ["give a person someone else's certificate", "CERT_ACCEPT_DENIED", service, "(!staff && facts.personId !== viewer) || ", ""],
  ["print a certificate before its assignment starts", "CERT_ACCEPT_DENIED", service, " || facts.startDate > today", ""],
  ["let anyone signed in onto the staff paths", "CERT_ACCEPT_DENIED", http, "if (!service || !person || !allowed)", "if (!service || !person)"],
  ["answer a signed-out caller with not found", "CERT_ACCEPT_DENIED", http, 'return reply(req, res, 401, { status: "unauthenticated" }', 'return notFound(req, res) || reply(req, res, 401, { status: "unauthenticated" }'],
  ["accept an upper-case id on the person's PDF path", "CERT_ACCEPT_DENIED", http, "OWN_PDF = /^\\/profile\\/certificates\\/([0-9a-f-]{36})\\.pdf$/,", "OWN_PDF = /^\\/profile\\/certificates\\/([0-9a-fA-F-]{36})\\.pdf$/,"],
  ["answer a POST on the person's paths like a GET", "CERT_ACCEPT_DENIED", http, 'notFound(req, res);\n    if (req.method !== "GET") {', "notFound(req, res);\n    if (false) {"],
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
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (an assignment that overlaps another of the same person is refused, so
// before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, 'await assign(A.tomorrow, who.worker, sultan, "1990-06-16", null);', 'await assign(A.tomorrow, who.worker, sultan, "1989-06-16", null);',
  () => run("CERT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "CERT_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "CERT_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} certificates acceptance mutations killed\n`);
