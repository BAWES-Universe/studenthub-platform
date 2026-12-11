import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the A-04 staff ID cards acceptance journey (postgres-people-id-cards-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the ID cards acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/reports/postgres-id-cards-store.js", import.meta.url);
const service = built("packages/reports/src/id-cards.js");
const http = built("apps/gateway/src/reports/id-cards-http.js");
const wiring = built("apps/gateway/src/comms/wiring.js");
const suiteFile = built("packages/db/test/postgres-people-id-cards-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const mutations = [
  ["write the rest of a refused batch", "ID_ACCEPT_NORMAL", store, "if (refusals.length) {\n                await c.query(\"ROLLBACK\");\n                return refusals;\n            }", ""],
  ["stop counting someone on their last day", "ID_ACCEPT_NORMAL", store, "(a.end_date IS NULL OR a.end_date >= ${day}::date))`", "(a.end_date IS NULL OR a.end_date > ${day}::date))`"],
  ["make cards valid for four months", "ID_ACCEPT_NORMAL", service, "export const ID_CARD_VALID_MONTHS = 3;", "export const ID_CARD_VALID_MONTHS = 4;"],
  ["expire a card on its last day", "ID_ACCEPT_NORMAL", service, "valid: card.expiresOn >= today", "valid: card.expiresOn > today"],
  ["record a re-issue as an issue", "ID_ACCEPT_NORMAL", store, 'r.has_card ? "reissued" : "issued"', '"issued"'],
  ["renew a card that was never issued", "ID_ACCEPT_NORMAL", store, 'action === "renew" && !r.has_card ?', "false ?"],
  ["list names in reverse", "ID_ACCEPT_NORMAL", store, "lower(name) NULLS LAST, person_id", "lower(name) DESC NULLS LAST, person_id"],
  ["drop the escape on the company and store", "ID_ACCEPT_NORMAL", http, "${esc(r.placement ? `${r.placement.company}, ${r.placement.store}` : \"Not assigned\")}", "${r.placement ? `${r.placement.company}, ${r.placement.store}` : \"Not assigned\"}"],
  ["treat everyone signed in as staff", "ID_ACCEPT_DENIED", wiring, "async isStaff(principalId) { return hasOperatorStaffGrant(", "async isStaff(principalId) { return true || hasOperatorStaffGrant("],
  ["accept a write from any Origin", "ID_ACCEPT_DENIED", http, "req.headers.origin !== origin || ", ""],
  ["accept a cross-site write", "ID_ACCEPT_DENIED", http, ' || req.headers["sec-fetch-site"] === "cross-site") {', ") {"],
  ["accept a person twice in a batch", "ID_ACCEPT_DENIED", service, "unique.length !== batch.length || ", ""],
  ["answer a PUT like a GET", "ID_ACCEPT_DENIED", http, 'if (req.method !== "GET") {\n        req.resume();\n        res.writeHead(405, { allow: "GET, POST" });', 'if (false) {\n        req.resume();\n        res.writeHead(405, { allow: "GET, POST" });'],
  ["answer a signed-out own card with not found", "ID_ACCEPT_DENIED", http, 'return reply(req, res, 401, { status: "unauthenticated" }, "Sign in", "Sign in to see your ID card."', 'return notFound(req, res) || reply(req, res, 401, { status: "unauthenticated" }, "Sign in", "Sign in to see your ID card."'],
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
// Harness check: a fixture that fails in setup (an assignment ending before it starts is refused, so before() throws)
// fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, 'await assign(who.dana, org, store, "1990-01-01", "1990-06-14");', 'await assign(who.dana, org, store, "1990-07-01", "1990-06-14");',
  () => run("ID_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "ID_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "ID_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} ID cards acceptance mutations killed\n`);
