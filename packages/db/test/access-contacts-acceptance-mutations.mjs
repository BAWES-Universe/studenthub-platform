import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A3 synthetic acceptance: company contacts and switching between companies, on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own assertion
// with the pinned message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A3 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/access/src/company-contacts.js");
const pages = built("apps/gateway/src/access/company-contacts.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/access/postgres-access-contacts-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-access-contacts-acceptance.test.js"));
const mutations = [
  ["a recruiter may change contacts", "recruiter: no add form", "A3_ACCEPT_CONTACTS", rules,
    '(grant.role === "org-owner" || OPERATOR_ROLES.has(grant.role))', "(MEMBER_ROLES.has(grant.role) || OPERATOR_ROLES.has(grant.role))"],
  ["anyone signed in may read a company's contacts", "denied: caller GET /workspace/companies/", "A3_ACCEPT_DENIED", rules,
    "return grants.some((grant) => (MEMBER_ROLES.has(grant.role) || OPERATOR_ROLES.has(grant.role)) && grantCovers(grant, orgId, ancestors));", "return true;"],
  ["a reader opens the edit form", "recruiter: GET /workspace/companies/", "A3_ACCEPT_CONTACTS", pages,
    'if (suffix === "/edit" && !view.writable)\n            return false;', ""],
  ["a cross-site change is applied", "cross-site add status", "A3_ACCEPT_DENIED", pages,
    'if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {', "if (!origin) {"],
  ["a removed contact is still listed", "remove: no longer listed", "A3_ACCEPT_CONTACTS", store,
    "WHERE org_id = $1 AND removed_at IS NULL ORDER BY lower(name), id", "WHERE org_id = $1 ORDER BY lower(name), id"],
  ["the header offers no other workspace", "switch: the header offers the other workspace", "A3_ACCEPT_SWITCH", built("apps/gateway/src/web-ui.js"),
    'if (contexts.length < 2)\n        return "";', 'if (true)\n        return "";'],
  ["a workspace the person does not hold is selected", "refused: a role not held at a held company status", "A3_ACCEPT_SWITCH", built("apps/gateway/src/context-navigation.js"),
    'if (resolution.kind !== "authorized") {', "if (false) {"],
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
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("A3_ACCEPT_SWITCH"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "A3_ACCEPT_SWITCH", "switch: the header offers the other workspace"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "A3_ACCEPT_SWITCH", "switch: the header offers the other workspace").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A3 acceptance mutations killed\n`);
