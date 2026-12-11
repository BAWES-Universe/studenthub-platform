import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// People C-15 synthetic acceptance: a candidate's own bank details page, on the real gateway over PostgreSQL. Each
// mutation rewrites one built module in place, the named acceptance test must fail by its own assertion with the pinned
// message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the people C-15 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const pages = built("apps/gateway/src/bank-details.js");
// What @studenthub/pay-contracts resolves to.
const rules = new URL("../../pay-contracts/dist/bank.js", import.meta.url);
const owners = new URL("../../pay-contracts/dist/bank-write.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-people-bank-details-acceptance.test.js"));
// Confirming another session's review: with the review list's session and person check removed, the confirm step
// behind it still answers 409, so no single mutant changes that outcome; C15_ACCEPT_DENIED pins it.
const mutations = [
  ["the full IBAN reaches the review page", "review: no full IBAN", "C15_ACCEPT_ADD", pages,
    "ibanMasked: `${parsed.iban.slice(0, 4)}", "ibanMasked: `${parsed.iban}${parsed.iban.slice(0, 4)}"],
  ["a hand-typed receipt shows the saved notice", "a hand-typed receipt: no saved notice", "C15_ACCEPT_ADD", pages,
    "const saved = receiptRef !== undefined && (await service.receipt(sessionId, receiptRef)).status === 200;", "const saved = receiptRef !== undefined;"],
  ["a replaced review stays usable", "replaced review: status", "C15_ACCEPT_CHANGE", pages,
    "if (review.sessionDigest === sessionDigest)\n                    reviews.delete(ref);", "if (false)\n                    reviews.delete(ref);"],
  ["missing parts are not named", 'blank form: says "Choose your bank."', "C15_ACCEPT_INVALID", pages,
    "if (missing.length) {", "if (false) {"],
  ["an IBAN with bad check digits is accepted", "bad IBAN: status", "C15_ACCEPT_INVALID", rules,
    "return ibanChecksumValid(iban) ? iban : undefined;", "return iban;"],
  ["a cross-site form post is taken", "cross-site review: status", "C15_ACCEPT_DENIED", pages,
    'if (request.headers["sec-fetch-site"] === "cross-site" || request.headers.origin !== origin) {', "if (false) {"],
  ["anyone signed in has bank details", "no candidate role: page status", "C15_ACCEPT_DENIED", owners,
    'return rows.some((row) => row.role === "candidate");', "return true;"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });

/**
 * The #934 classifier, with the expected message pinned. A mutant counts as killed only when the child ran and exited
 * normally with status 1, exactly one test failed, that failure is the named test's own assertion (its TAP record says
 * `failureType: 'testCodeFailure'`, `code: 'ERR_ASSERTION'`, `name: 'AssertionError'`), and its error line is the
 * assertion this mutant targets. A setup or hook failure, a timeout, a signal, a spawn error, another test's failure or
 * another assertion is not a kill.
 */
function verdict(result, pattern, expected) {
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
  // The error value is one quoted line, or a YAML block scalar (`error: |-`) whose lines are indented further.
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith("  error: "));
  if (at < 0) return "no error line for the failure";
  const head = lines[at].slice("  error: ".length);
  let error = head;
  if (/^[|>]-?$/.test(head)) {
    const body = [];
    for (let index = at + 1; index < end && lines[index].startsWith("    "); index++) body.push(lines[index].trim());
    error = body.join(" ");
  }
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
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
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("C15_ACCEPT_ADD"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "C15_ACCEPT_ADD", "page: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "C15_ACCEPT_ADD", "page: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} people C-15 acceptance mutations killed\n`);
