import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit O-08 synthetic acceptance: a company's staff requests, on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named acceptance test must fail by its own assertion with the pinned message
// (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit O-08 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/recruit/src/requests.js");
const pages = built("apps/gateway/src/recruit/requests-http.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/postgres-recruit-requests-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-requests-acceptance.test.js"));
const mutations = [
  ["the list ignores the status filter", "status filter: drafts only", "O08_ACCEPT_CREATE", store,
    "r.org_id = $1::text AND ($2::text IS NULL OR r.status = $2::text)", "r.org_id = $1::text AND (true OR r.status = $2::text)"],
  ["the form drops the draft box", "create draft: kept as a draft", "O08_ACCEPT_CREATE", pages,
    'request.draft = request.draft === "on"', "request.draft = false"],
  ["backwards dates are taken", "invalid form: status", "O08_ACCEPT_CREATE", rules,
    "periodEnd < periodStart", "false"],
  ["no status change is offered", "draft page: Move to Open", "O08_ACCEPT_STATUS", rules,
    "allowedTransitions: canTransition ?", "allowedTransitions: false ?"],
  ["any status change is allowed", "open to filled: refused", "O08_ACCEPT_STATUS", rules,
    "return REQUEST_TRANSITIONS.some(([a, b]) => a === from && b === to);", "return true;"],
  ["status changes are not recorded", "close as cancelled: every change is an event", "O08_ACCEPT_STATUS", store,
    "await this.#event(c, requestId, current.status, to, closeReason, principalId);", "void 0;"],
  ["the close reason is not shown", "closed page: status with the reason", "O08_ACCEPT_STATUS", pages,
    "reason ? `${STATUS_LABEL[status]} (${CLOSE_LABEL[reason]})`", "reason ? STATUS_LABEL[status]"],
  ["anyone signed in reads a company's requests", "denied: rival /recruit/requests?org=", "O08_ACCEPT_DENIED", rules,
    "export const requestReadDecision = requestCreateDecision;", "export const requestReadDecision = () => true;"],
  ["any role changes a request's status", "denied: rival posts /recruit/requests/", "O08_ACCEPT_DENIED", rules,
    "return !operators.includes(orgId) && covers(rows, CLOSE_ROLES, orgId, ancestors);", "return !operators.includes(orgId);"],
  ["a store of another company is taken", "a store of another company: refused", "O08_ACCEPT_DENIED", store,
    "AND s.org_id = $2::text", "AND $2::text IS NOT NULL"],
  ["a cross-site post is taken", "cross-site create status", "O08_ACCEPT_DENIED", pages,
    'if (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site")', "if (false)"],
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("O08_ACCEPT_STATUS"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "O08_ACCEPT_STATUS", "move to open: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "O08_ACCEPT_STATUS", "move to open: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} recruit O-08 acceptance mutations killed\n`);
